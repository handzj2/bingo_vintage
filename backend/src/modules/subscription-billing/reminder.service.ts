import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, LessThanOrEqual } from 'typeorm';
import { SubscriptionReminder, ReminderStatus } from './entities/subscription-reminder.entity';
import { OrganisationSubscription } from './entities/organisation-subscription.entity';
import { SubscriptionInvoice } from './entities/subscription-invoice.entity';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class ReminderService {
  private readonly logger = new Logger(ReminderService.name);

  constructor(
    @InjectRepository(SubscriptionReminder)
    private readonly remRepo: Repository<SubscriptionReminder>,
    @InjectRepository(OrganisationSubscription)
    private readonly subRepo: Repository<OrganisationSubscription>,
    @InjectRepository(SubscriptionInvoice)
    private readonly invRepo: Repository<SubscriptionInvoice>,
    private readonly notifications: NotificationsService,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Claim and process due reminders. Idempotent via status transitions.
   */
  async processDueReminders(limit = 50): Promise<{ sent: number; failed: number }> {
    const now = new Date();
    let sent = 0;
    let failed = 0;

    // Claim PENDING reminders whose scheduled_for <= now
    const due = await this.dataSource.query(
      `
      UPDATE subscription_reminders
      SET status = 'QUEUED', attempts = attempts + 1, updated_at = NOW()
      WHERE id IN (
        SELECT id FROM subscription_reminders
        WHERE status = 'PENDING'
          AND scheduled_for <= $1
        ORDER BY scheduled_for ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *
      `,
      [now, limit],
    );

    for (const row of due) {
      try {
        await this.dispatchReminder(row);
        await this.remRepo.update(row.id, {
          status: 'SENT' as ReminderStatus,
          sentAt: new Date(),
          lastError: null,
        });
        sent += 1;
      } catch (e: any) {
        this.logger.warn(`Reminder ${row.id} failed: ${e?.message}`);
        await this.remRepo.update(row.id, {
          status: 'FAILED' as ReminderStatus,
          lastError: String(e?.message ?? e).slice(0, 1000),
        });
        failed += 1;
      }
    }

    return { sent, failed };
  }

  private async dispatchReminder(row: any) {
    const sub = await this.subRepo.findOne({ where: { id: row.subscription_id } });
    const inv = await this.invRepo.findOne({ where: { id: row.invoice_id } });
    if (!sub || !inv) {
      await this.remRepo.update(row.id, { status: 'SKIPPED' as ReminderStatus });
      return;
    }
    // Skip if already paid
    if (inv.status === 'PAID' || inv.status === 'VOID' || inv.status === 'REVERSED') {
      await this.remRepo.update(row.id, { status: 'SKIPPED' as ReminderStatus });
      return;
    }

    const outstanding = Number(inv.amountDue) - Number(inv.amountPaid);
    const title = `Subscription payment reminder (${row.reminder_type})`;
    const body =
      `Organisation subscription payment of ${sub.currency} ${Number(sub.amount).toLocaleString()} ` +
      `is due on ${inv.dueDate}. Outstanding on this invoice: ${sub.currency} ${outstanding.toLocaleString()}. ` +
      `Please arrange payment. Contact support if you need assistance.`;

    await this.notifications.notifyAdmins({
      tenantId: sub.tenantId,
      type: 'BILLING_REMINDER',
      title,
      body,
      linkPath: '/dashboard/billing',
      entityType: 'subscription_invoice',
      entityId: inv.id,
    });
  }
}
