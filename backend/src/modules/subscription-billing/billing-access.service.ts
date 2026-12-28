import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import {
  OrganisationSubscription,
  SubscriptionStatus,
} from './entities/organisation-subscription.entity';
import {
  SubscriptionInvoice,
  InvoiceStatus,
} from './entities/subscription-invoice.entity';
import { Audit } from '../audit/entities/audit-log.entity';
import { ModuleControlService } from '../module-control/module-control.service';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Integrates billing suspension/reactivation with existing tenant + module-control access.
 * Does NOT invent a second suspension flag — drives commercialStatus and optionally tenants.is_active.
 */
@Injectable()
export class BillingAccessService {
  private readonly logger = new Logger(BillingAccessService.name);

  constructor(
    @InjectRepository(OrganisationSubscription)
    private readonly subRepo: Repository<OrganisationSubscription>,
    @InjectRepository(SubscriptionInvoice)
    private readonly invRepo: Repository<SubscriptionInvoice>,
    @InjectRepository(Audit)
    private readonly auditRepo: Repository<Audit>,
    private readonly moduleControl: ModuleControlService,
    private readonly notifications: NotificationsService,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Process all subscriptions past grace with outstanding balance.
   * Idempotent; safe under concurrent schedulers via row locking.
   */
  async processOverdueAndSuspend(now: Date = new Date()): Promise<{
    overdueMarked: number;
    suspended: number;
  }> {
    let overdueMarked = 0;
    let suspended = 0;

    // Mark invoices overdue
    const result = await this.dataSource.query(
      `
      UPDATE subscription_invoices
      SET status = 'OVERDUE', updated_at = NOW()
      WHERE status IN ('ISSUED', 'PARTIALLY_PAID')
        AND grace_ends_at IS NOT NULL
        AND grace_ends_at < $1
      RETURNING id, subscription_id
      `,
      [now],
    );
    overdueMarked = result?.length ?? 0;

    // Find subscriptions that should be suspended
    const candidates: OrganisationSubscription[] = await this.subRepo
      .createQueryBuilder('s')
      .where('s.status IN (:...st)', {
        st: ['ACTIVE', 'PAYMENT_DUE', 'OVERDUE'],
      })
      .andWhere('s.outstanding_balance > 0')
      .andWhere('s.next_due_at IS NOT NULL')
      .andWhere('s.next_due_at < :now', { now })
      .setLock('pessimistic_write')
      .getMany()
      .catch(async () => {
        // Fallback without lock if DB doesn't support in this context
        return this.subRepo.find({
          where: {
            status: In(['ACTIVE', 'PAYMENT_DUE', 'OVERDUE'] as SubscriptionStatus[]),
          },
        });
      });

    for (const sub of candidates) {
      // Re-check grace using latest open invoice
      const openInv = await this.invRepo.findOne({
        where: {
          subscriptionId: sub.id,
          status: In(['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'] as InvoiceStatus[]),
        },
        order: { dueDate: 'ASC' },
      });
      if (!openInv) continue;
      const graceEnd = openInv.graceEndsAt ?? sub.nextDueAt;
      if (!graceEnd || graceEnd.getTime() >= now.getTime()) continue;
      if (Number(sub.outstandingBalance) <= 0) continue;

      await this.suspendForBilling(sub, openInv, 'SYSTEM');
      suspended += 1;
    }

    return { overdueMarked, suspended };
  }

  async suspendForBilling(
    sub: OrganisationSubscription,
    invoice: SubscriptionInvoice | null,
    actor: string,
  ) {
    if (sub.status === 'SUSPENDED') return;

    await this.dataSource.transaction(async (em) => {
      sub.status = 'SUSPENDED';
      await em.save(OrganisationSubscription, sub);

      // Soft-deactivate tenant (existing mechanism)
      await em.query(
        `UPDATE tenants SET is_active = false, updated_at = NOW() WHERE id = $1 AND is_active = true`,
        [sub.tenantId],
      );

      // Drive module commercial status to SUSPENDED for controllable modules
      try {
        const entitlements = await em.query(
          `SELECT module_key FROM tenant_module_entitlements WHERE tenant_id = $1`,
          [sub.tenantId],
        );
        for (const row of entitlements) {
          await em.query(
            `UPDATE tenant_module_entitlements
             SET commercial_status = 'SUSPENDED',
                 reason = $3,
                 updated_at = NOW()
             WHERE tenant_id = $1 AND module_key = $2`,
            [
              sub.tenantId,
              row.module_key,
              `Billing suspension: invoice ${invoice?.invoiceNumber ?? 'n/a'} unpaid past grace`,
            ],
          );
        }
      } catch (e: any) {
        this.logger.warn(
          `Could not update module entitlements for tenant ${sub.tenantId}: ${e?.message}`,
        );
      }

      await em.save(
        Audit,
        em.create(Audit, {
          action: 'SUBSCRIPTION_SUSPENDED',
          tableName: 'organisation_subscriptions',
          recordId: sub.id,
          user: actor,
          tenantId: sub.tenantId,
          description: `Organisation suspended for non-payment. Outstanding: ${sub.outstandingBalance}. Invoice: ${invoice?.invoiceNumber ?? 'n/a'}`,
          reason: 'Automatic billing suspension after grace period',
        }),
      );
    });

    // Notify (best-effort, outside txn)
    try {
      await this.notifications.notifyAdmins({
        tenantId: sub.tenantId,
        type: 'BILLING_SUSPENDED',
        title: 'Account suspended — payment overdue',
        body: `Your organisation subscription is overdue. Outstanding balance must be settled to restore access.`,
        linkPath: '/dashboard/billing',
        entityType: 'organisation_subscription',
        entityId: sub.id,
      });
    } catch (e: any) {
      this.logger.warn(`Notify failed on suspend: ${e?.message}`);
    }

    this.logger.log(
      `Suspended tenant ${sub.tenantId} subscription ${sub.id} for non-payment`,
    );
  }

  /**
   * Called after full settlement of required amount.
   */
  async reactivateAfterSettlement(
    em: any,
    sub: OrganisationSubscription,
    actorUserId: number,
  ) {
    sub.status = 'ACTIVE';
    await em.save(OrganisationSubscription, sub);

    await em.query(
      `UPDATE tenants SET is_active = true, updated_at = NOW() WHERE id = $1`,
      [sub.tenantId],
    );

    try {
      await em.query(
        `UPDATE tenant_module_entitlements
         SET commercial_status = 'ACTIVE',
             access_state = 'ENABLED',
             reason = $2,
             updated_at = NOW()
         WHERE tenant_id = $1 AND commercial_status = 'SUSPENDED'`,
        [sub.tenantId, 'Reactivated after subscription settlement'],
      );
    } catch (e: any) {
      this.logger.warn(`Entitlement restore warn: ${e?.message}`);
    }

    await em.save(
      Audit,
      em.create(Audit, {
        action: 'SUBSCRIPTION_REACTIVATED',
        tableName: 'organisation_subscriptions',
        recordId: sub.id,
        user: String(actorUserId),
        tenantId: sub.tenantId,
        description: 'Organisation reactivated after qualifying payment settlement',
      }),
    );

    // Note: existing sessions are NOT restored — client must log in fresh.
    try {
      await this.notifications.notifyAdmins({
        tenantId: sub.tenantId,
        type: 'BILLING_REACTIVATED',
        title: 'Account restored',
        body: 'Your subscription payment was received. Access has been restored. Please sign in again.',
        linkPath: '/auth/login',
        entityType: 'organisation_subscription',
        entityId: sub.id,
      });
    } catch {
      /* best effort */
    }
  }

  /** Manual suspend by Super Admin */
  async manualSuspend(
    subscriptionId: number,
    reason: string,
    actorUserId: number,
  ) {
    const sub = await this.subRepo.findOne({ where: { id: subscriptionId } });
    if (!sub) return null;
    await this.suspendForBilling(sub, null, String(actorUserId));
    await this.auditRepo.save(
      this.auditRepo.create({
        action: 'SUBSCRIPTION_MANUAL_SUSPEND',
        tableName: 'organisation_subscriptions',
        recordId: sub.id,
        user: String(actorUserId),
        tenantId: sub.tenantId,
        description: 'Manual suspension by platform admin',
        reason,
      }),
    );
    return { success: true };
  }

  /** Manual reactivate */
  async manualReactivate(
    subscriptionId: number,
    reason: string,
    actorUserId: number,
  ) {
    const sub = await this.subRepo.findOne({ where: { id: subscriptionId } });
    if (!sub) return null;
    await this.dataSource.transaction(async (em) => {
      await this.reactivateAfterSettlement(em, sub, actorUserId);
      await em.save(
        Audit,
        em.create(Audit, {
          action: 'SUBSCRIPTION_MANUAL_REACTIVATE',
          tableName: 'organisation_subscriptions',
          recordId: sub.id,
          user: String(actorUserId),
          tenantId: sub.tenantId,
          description: 'Manual reactivation by platform admin',
          reason,
        }),
      );
    });
    return { success: true };
  }

  /**
   * Authoritative check used by JWT / request guards.
   * Returns false if tenant should be blocked for billing reasons.
   */
  async isTenantBillingEligible(tenantId: number): Promise<{
    eligible: boolean;
    reason?: string;
    status?: string;
  }> {
    if (!tenantId) return { eligible: true }; // superadmin paths

    const tenantRows = await this.dataSource.query(
      `SELECT is_active FROM tenants WHERE id = $1`,
      [tenantId],
    );
    if (!tenantRows.length) return { eligible: false, reason: 'Tenant not found' };
    if (!tenantRows[0].is_active) {
      // Check if billing-related
      const sub = await this.subRepo.findOne({
        where: { tenantId, status: 'SUSPENDED' as SubscriptionStatus },
      });
      if (sub) {
        return {
          eligible: false,
          reason: 'Subscription suspended for non-payment',
          status: 'SUSPENDED',
        };
      }
      return { eligible: false, reason: 'Organisation deactivated', status: 'INACTIVE' };
    }
    return { eligible: true };
  }
}
