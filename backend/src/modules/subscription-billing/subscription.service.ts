import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In, Not } from 'typeorm';
import {
  OrganisationSubscription,
  SubscriptionFrequency,
  SubscriptionStatus,
} from './entities/organisation-subscription.entity';
import {
  SubscriptionInvoice,
  InvoiceStatus,
} from './entities/subscription-invoice.entity';
import { SubscriptionReminder } from './entities/subscription-reminder.entity';
import { Audit } from '../audit/entities/audit-log.entity';
import {
  computeNextDueDate,
  dueDeadlineInstant,
  graceEndsInstant,
  countdownSeconds,
  formatCountdown,
  periodBounds,
  toDateOnlyString,
  parseDateOnly,
} from './billing-date.util';
import { CreateSubscriptionDto } from './dto/create-subscription.dto';
import { UpdateSubscriptionDto } from './dto/update-subscription.dto';

@Injectable()
export class SubscriptionService {
  private readonly logger = new Logger(SubscriptionService.name);

  constructor(
    @InjectRepository(OrganisationSubscription)
    private readonly subRepo: Repository<OrganisationSubscription>,
    @InjectRepository(SubscriptionInvoice)
    private readonly invRepo: Repository<SubscriptionInvoice>,
    @InjectRepository(SubscriptionReminder)
    private readonly remRepo: Repository<SubscriptionReminder>,
    @InjectRepository(Audit)
    private readonly auditRepo: Repository<Audit>,
    private readonly dataSource: DataSource,
  ) {}

  async listSubscriptions(filters?: {
    status?: string;
    search?: string;
    overdueOnly?: boolean;
  }) {
    const params: any[] = [];
    let where = `WHERE 1=1`;
    if (filters?.status) {
      params.push(filters.status);
      where += ` AND s.status = $${params.length}`;
    }
    if (filters?.search) {
      params.push(`%${filters.search}%`);
      where += ` AND (t.name ILIKE $${params.length} OR t.slug ILIKE $${params.length})`;
    }
    if (filters?.overdueOnly) {
      where += ` AND s.status IN ('OVERDUE','SUSPENDED') AND s.outstanding_balance > 0`;
    }

    const rows = await this.dataSource.query(
      `
      SELECT
        s.*,
        t.name AS organisation_name,
        t.slug AS organisation_slug,
        t.is_active AS tenant_is_active,
        (
          SELECT MAX(p.payment_date)
          FROM subscription_payments p
          WHERE p.subscription_id = s.id AND p.status = 'COMPLETED'
        ) AS last_payment_date
      FROM organisation_subscriptions s
      JOIN tenants t ON t.id = s.tenant_id
      ${where}
      ORDER BY s.next_due_at ASC NULLS LAST, t.name ASC
      `,
      params,
    );

    const now = new Date();
    return rows.map((r: any) => this.enrichRow(r, now));
  }

  async getByTenant(tenantId: number) {
    const sub = await this.subRepo.findOne({
      where: {
        tenantId,
        status: Not(In(['CANCELLED', 'EXPIRED'] as SubscriptionStatus[])),
      },
    });
    if (!sub) return null;

    const invoices = await this.invRepo.find({
      where: { subscriptionId: sub.id },
      order: { dueDate: 'DESC' },
      take: 50,
    });
    const payments = await this.dataSource.query(
      `SELECT * FROM subscription_payments WHERE subscription_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [sub.id],
    );
    const reminders = await this.remRepo.find({
      where: { subscriptionId: sub.id },
      order: { scheduledFor: 'DESC' },
      take: 30,
    });

    const tenant = await this.dataSource.query(
      `SELECT id, name, slug, is_active, contact_email, contact_phone FROM tenants WHERE id = $1`,
      [tenantId],
    );

    const now = new Date();
    const graceEnds = sub.nextDueAt
      ? sub.nextDueAt
      : sub.nextDueAt; // already stored as deadline
    const secs = countdownSeconds(sub.nextDueAt, now);

    return {
      subscription: {
        ...sub,
        countdownSeconds: secs,
        countdownLabel: formatCountdown(secs),
      },
      organisation: tenant[0] ?? null,
      invoices,
      payments,
      reminders,
    };
  }

  async getById(id: number) {
    const sub = await this.subRepo.findOne({ where: { id } });
    if (!sub) throw new NotFoundException('Subscription not found');
    return this.getByTenant(sub.tenantId);
  }

  async create(dto: CreateSubscriptionDto, actorUserId: number) {
    if (dto.recurringDueDay < 1 || dto.recurringDueDay > 31) {
      throw new BadRequestException('recurringDueDay must be between 1 and 31');
    }
    if (dto.amount <= 0) {
      throw new BadRequestException('amount must be positive');
    }

    const tenant = await this.dataSource.query(
      `SELECT id, name FROM tenants WHERE id = $1`,
      [dto.tenantId],
    );
    if (!tenant.length) throw new NotFoundException('Tenant not found');

    const existing = await this.subRepo.findOne({
      where: {
        tenantId: dto.tenantId,
        status: Not(In(['CANCELLED', 'EXPIRED'] as SubscriptionStatus[])),
      },
    });
    if (existing) {
      throw new ConflictException(
        'Tenant already has an active or draft subscription. Update or cancel it first.',
      );
    }

    const nextDueAt = dueDeadlineInstant(dto.firstDueDate);
    // DTO only allows DRAFT | PENDING_ACTIVATION | ACTIVE; default ACTIVE
    const status: SubscriptionStatus = dto.status ?? 'ACTIVE';

    const sub = this.subRepo.create({
      tenantId: dto.tenantId,
      amount: dto.amount,
      currency: dto.currency ?? 'UGX',
      frequency: dto.frequency,
      customPeriodDays: dto.customPeriodDays ?? null,
      startDate: dto.startDate,
      firstDueDate: dto.firstDueDate,
      recurringDueDay: dto.recurringDueDay,
      gracePeriodDays: dto.gracePeriodDays ?? 0,
      reminderOffsets: dto.reminderOffsets ?? [7, 3, 1, 0],
      paymentMethods: dto.paymentMethods ?? ['MOBILE_MONEY', 'BANK_TRANSFER', 'CASH'],
      agreementRef: dto.agreementRef ?? null,
      notes: dto.notes ?? null,
      status,
      paidThroughDate: null,
      nextDueAt,
      outstandingBalance: dto.amount,
      unappliedCredit: 0,
      timezone: 'Africa/Kampala',
      createdBy: actorUserId,
      updatedBy: actorUserId,
    });

    return this.dataSource.transaction(async (em) => {
      const saved = await em.save(OrganisationSubscription, sub);

      // Issue first invoice
      const invoice = await this.issueInvoiceForDue(
        em,
        saved,
        dto.firstDueDate,
        actorUserId,
      );

      // Schedule reminders
      await this.scheduleRemindersForInvoice(em, saved, invoice);

      await em.save(
        Audit,
        em.create(Audit, {
          action: 'SUBSCRIPTION_CONFIGURED',
          tableName: 'organisation_subscriptions',
          recordId: saved.id,
          user: String(actorUserId),
          tenantId: saved.tenantId,
          description: `Subscription configured for tenant ${tenant[0].name}: ${saved.amount} ${saved.currency} ${saved.frequency}`,
          reason: dto.notes ?? null,
        }),
      );

      return { subscription: saved, invoice };
    });
  }

  async update(id: number, dto: UpdateSubscriptionDto, actorUserId: number) {
    const sub = await this.subRepo.findOne({ where: { id } });
    if (!sub) throw new NotFoundException('Subscription not found');

    // Future terms only — do not rewrite historical invoices/payments
    if (dto.amount !== undefined) sub.amount = dto.amount;
    if (dto.currency !== undefined) sub.currency = dto.currency;
    if (dto.frequency !== undefined) sub.frequency = dto.frequency;
    if (dto.customPeriodDays !== undefined) sub.customPeriodDays = dto.customPeriodDays;
    if (dto.recurringDueDay !== undefined) {
      if (dto.recurringDueDay < 1 || dto.recurringDueDay > 31) {
        throw new BadRequestException('recurringDueDay must be 1–31');
      }
      sub.recurringDueDay = dto.recurringDueDay;
    }
    if (dto.gracePeriodDays !== undefined) sub.gracePeriodDays = dto.gracePeriodDays;
    if (dto.reminderOffsets !== undefined) sub.reminderOffsets = dto.reminderOffsets;
    if (dto.paymentMethods !== undefined) sub.paymentMethods = dto.paymentMethods;
    if (dto.agreementRef !== undefined) sub.agreementRef = dto.agreementRef;
    if (dto.notes !== undefined) sub.notes = dto.notes;
    if (dto.status !== undefined) {
      // DTO already restricts to DRAFT | ACTIVE | CANCELLED | EXPIRED
      sub.status = dto.status;
    }
    sub.updatedBy = actorUserId;

    const saved = await this.subRepo.save(sub);
    await this.auditRepo.save(
      this.auditRepo.create({
        action: 'SUBSCRIPTION_UPDATED',
        tableName: 'organisation_subscriptions',
        recordId: saved.id,
        user: String(actorUserId),
        tenantId: saved.tenantId,
        description: `Subscription terms updated`,
        reason: dto.reason ?? null,
      }),
    );
    return saved;
  }

  /**
   * Issue (or return existing) invoice for a specific due date. Idempotent.
   */
  async issueInvoiceForDue(
    em: any,
    sub: OrganisationSubscription,
    dueDateStr: string,
    _actorUserId?: number,
  ): Promise<SubscriptionInvoice> {
    const existing = await em.findOne(SubscriptionInvoice, {
      where: {
        subscriptionId: sub.id,
        dueDate: dueDateStr,
        status: Not(In(['VOID', 'REVERSED'] as InvoiceStatus[])),
      },
    });
    if (existing) return existing;

    const { periodStart, periodEnd } = periodBounds(
      dueDateStr,
      sub.frequency,
      sub.recurringDueDay,
      sub.customPeriodDays,
    );
    const invoiceNumber = await this.nextInvoiceNumber(em, sub.tenantId);
    const graceEnds = graceEndsInstant(dueDateStr, sub.gracePeriodDays);

    const inv = em.create(SubscriptionInvoice, {
      subscriptionId: sub.id,
      tenantId: sub.tenantId,
      invoiceNumber,
      periodStart,
      periodEnd,
      dueDate: dueDateStr,
      graceEndsAt: graceEnds,
      amountDue: sub.amount,
      amountPaid: 0,
      status: 'ISSUED' as InvoiceStatus,
      issuedAt: new Date(),
    });
    return em.save(SubscriptionInvoice, inv);
  }

  async scheduleRemindersForInvoice(
    em: any,
    sub: OrganisationSubscription,
    invoice: SubscriptionInvoice,
  ) {
    // 48 and 24 hours before the deadline are always sent, timed to the hour. Other offsets are whole days.
    const offsets = [...new Set<number>([...(sub.reminderOffsets ?? [7, 3, 1, 0]), 2, 1])];
    const due = parseDateOnly(invoice.dueDate);
    const deadline = dueDeadlineInstant(invoice.dueDate);

    for (const offset of offsets) {
      const hourly = offset === 1 || offset === 2;
      const scheduled = new Date(due.getTime() - offset * 24 * 60 * 60 * 1000);
      // Day reminders go out at 06:00 UTC-3h, i.e. 06:00 Kampala
      const scheduledFor = hourly
        ? new Date(deadline.getTime() - offset * 24 * 60 * 60 * 1000)
        : new Date(
            Date.UTC(
              scheduled.getUTCFullYear(),
              scheduled.getUTCMonth(),
              scheduled.getUTCDate(),
              6,
              0,
              0,
            ) - 3 * 60 * 60 * 1000,
          );

      const type = hourly
        ? `H-${offset * 24}`
        : offset > 0 ? `D-${offset}` : offset === 0 ? 'DUE' : `OVERDUE${offset}`;
      const idem = `rem:${invoice.id}:${type}`;

      const exists = await em.findOne(SubscriptionReminder, {
        where: { idempotencyKey: idem },
      });
      if (exists) continue;

      await em.save(
        SubscriptionReminder,
        em.create(SubscriptionReminder, {
          invoiceId: invoice.id,
          subscriptionId: sub.id,
          tenantId: sub.tenantId,
          reminderType: type,
          scheduledFor,
          status: 'PENDING',
          channel: 'IN_APP',
          attempts: 0,
          idempotencyKey: idem,
        }),
      );
    }
  }

  private async nextInvoiceNumber(em: any, tenantId: number): Promise<string> {
    const year = new Date().getFullYear();
    const rows = await em.query(
      `SELECT COUNT(*)::int AS c FROM subscription_invoices WHERE tenant_id = $1 AND invoice_number LIKE $2`,
      [tenantId, `SUB-${tenantId}-${year}-%`],
    );
    const seq = (rows[0]?.c ?? 0) + 1;
    return `SUB-${tenantId}-${year}-${String(seq).padStart(5, '0')}`;
  }

  /**
   * Recalculate outstanding from open invoices and update subscription row.
   */
  async recalculateOutstanding(subscriptionId: number, em?: any): Promise<number> {
    const runner = em ?? this.dataSource;
    const rows = await runner.query(
      `
      SELECT COALESCE(SUM(amount_due - amount_paid), 0)::numeric AS outstanding
      FROM subscription_invoices
      WHERE subscription_id = $1
        AND status IN ('ISSUED', 'PARTIALLY_PAID', 'OVERDUE')
      `,
      [subscriptionId],
    );
    const outstanding = parseFloat(rows[0]?.outstanding ?? '0');
    const sub = await (em
      ? em.findOne(OrganisationSubscription, { where: { id: subscriptionId } })
      : this.subRepo.findOne({ where: { id: subscriptionId } }));
    if (sub) {
      const credit = Number(sub.unappliedCredit) || 0;
      sub.outstandingBalance = Math.max(0, outstanding - credit);
      if (em) await em.save(OrganisationSubscription, sub);
      else await this.subRepo.save(sub);
      return sub.outstandingBalance;
    }
    return outstanding;
  }

  async dashboardStats() {
    const rows = await this.dataSource.query(`
      SELECT
        COUNT(*) FILTER (WHERE status NOT IN ('CANCELLED','EXPIRED','DRAFT'))::int AS total_subscribed,
        COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
        COUNT(*) FILTER (WHERE status IN ('PAYMENT_DUE','OVERDUE'))::int AS payment_due,
        COUNT(*) FILTER (WHERE status = 'OVERDUE')::int AS overdue,
        COUNT(*) FILTER (WHERE status = 'SUSPENDED')::int AS suspended
      FROM organisation_subscriptions
    `);

    // Financial totals are grouped by currency. Never add unlike currencies together.
    const subscriptionTotals = await this.dataSource.query(`
      SELECT UPPER(currency) AS currency,
        COALESCE(SUM(amount) FILTER (WHERE status IN ('ACTIVE','PAYMENT_DUE','OVERDUE')), 0)::numeric AS expected,
        COALESCE(SUM(outstanding_balance) FILTER (WHERE status NOT IN ('CANCELLED','EXPIRED')), 0)::numeric AS outstanding
      FROM organisation_subscriptions
      GROUP BY UPPER(currency)
      ORDER BY UPPER(currency)
    `);

    const collectedTotals = await this.dataSource.query(`
      SELECT UPPER(currency) AS currency, COALESCE(SUM(amount), 0)::numeric AS collected
      FROM subscription_payments
      WHERE status = 'COMPLETED'
        AND payment_date >= date_trunc('month', NOW() AT TIME ZONE 'Africa/Kampala')::date
      GROUP BY UPPER(currency)
      ORDER BY UPPER(currency)
    `);

    const dueToday = await this.dataSource.query(`
      SELECT COUNT(*)::int AS c
      FROM organisation_subscriptions
      WHERE next_due_at::date = (NOW() AT TIME ZONE 'Africa/Kampala')::date
        AND status NOT IN ('CANCELLED','EXPIRED','SUSPENDED')
    `);

    const approaching = await this.dataSource.query(`
      SELECT COUNT(*)::int AS c
      FROM organisation_subscriptions
      WHERE next_due_at IS NOT NULL
        AND next_due_at > NOW()
        AND next_due_at <= NOW() + INTERVAL '7 days'
        AND status IN ('ACTIVE','PAYMENT_DUE')
    `);

    const s = rows[0] || {};
    const expectedByCurrency = subscriptionTotals.map((r: any) => ({
      currency: String(r.currency || 'USD'),
      total: Number(r.expected || 0),
    }));
    const outstandingByCurrency = subscriptionTotals.map((r: any) => ({
      currency: String(r.currency || 'USD'),
      total: Number(r.outstanding || 0),
    }));
    const collectedByCurrency = collectedTotals.map((r: any) => ({
      currency: String(r.currency || 'USD'),
      total: Number(r.collected || 0),
    }));

    return {
      totalSubscribed: s.total_subscribed ?? 0,
      active: s.active ?? 0,
      // Legacy scalar fields retained for existing API consumers. New billing UI uses
      // currency-separated totals below and never presents these mixed-currency sums.
      paymentsExpected: expectedByCurrency.reduce((sum, r) => sum + r.total, 0),
      paymentsCollected: collectedByCurrency.reduce((sum, r) => sum + r.total, 0),
      outstandingBalances: outstandingByCurrency.reduce((sum, r) => sum + r.total, 0),
      expectedByCurrency,
      collectedByCurrency,
      outstandingByCurrency,
      paymentsDueToday: dueToday[0]?.c ?? 0,
      overdueAccounts: s.overdue ?? 0,
      suspendedOrganisations: s.suspended ?? 0,
      approachingExpiry: approaching[0]?.c ?? 0,
    };
  }

  private enrichRow(r: any, now: Date) {
    const secs = countdownSeconds(r.next_due_at ? new Date(r.next_due_at) : null, now);
    return {
      ...r,
      countdownSeconds: secs,
      countdownLabel: formatCountdown(secs),
      amount: parseFloat(r.amount),
      outstandingBalance: parseFloat(r.outstanding_balance ?? r.outstandingBalance ?? 0),
      unappliedCredit: parseFloat(r.unapplied_credit ?? r.unappliedCredit ?? 0),
    };
  }
}
