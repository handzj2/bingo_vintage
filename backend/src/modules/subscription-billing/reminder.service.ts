import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, LessThanOrEqual } from 'typeorm';
import { SubscriptionReminder, ReminderStatus } from './entities/subscription-reminder.entity';
import { OrganisationSubscription } from './entities/organisation-subscription.entity';
import { SubscriptionInvoice } from './entities/subscription-invoice.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { dueDeadlineInstant } from './billing-date.util';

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
  async processDueReminders(limit = 50, now = new Date()): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;

    // Claim PENDING reminders whose scheduled_for <= now
    const due = await this.dataSource.query(
      `
      UPDATE subscription_reminders
      SET status = 'QUEUED', attempts = attempts + 1, updated_at = NOW()
      WHERE id IN (
        SELECT id FROM subscription_reminders
        WHERE scheduled_for <= $1
          AND (
            status = 'PENDING'
            -- retry failures, and recover claims abandoned by a crashed worker
            OR (status = 'FAILED' AND attempts < 10)
            OR (status = 'QUEUED' AND updated_at < NOW() - INTERVAL '10 minutes')
          )
        ORDER BY scheduled_for ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *
      `,
      [now, limit],
    );

    // TypeORM returns [rows, count] for UPDATE ... RETURNING
    const claimed: any[] = Array.isArray(due[0]) ? due[0] : due;

    for (const row of claimed) {
      try {
        if (await this.dispatchReminder(row, now)) {
          await this.remRepo.update(row.id, {
            status: 'SENT' as ReminderStatus,
            sentAt: new Date(),
            lastError: null,
          });
          sent += 1;
        } else {
          await this.remRepo.update(row.id, { status: 'SKIPPED' as ReminderStatus });
        }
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

  /** False means the reminder is no longer true and must not be shown. Throws when delivery fails. */
  private async dispatchReminder(row: any, now: Date): Promise<boolean> {
    const sub = await this.subRepo.findOne({ where: { id: row.subscription_id } });
    const inv = await this.invRepo.findOne({ where: { id: row.invoice_id } });
    if (!sub || !inv) return false;
    // Skip if already paid
    if (inv.status === 'PAID' || inv.status === 'VOID' || inv.status === 'REVERSED') return false;

    if (/^([DH]-|DUE$)/.test(row.reminder_type)) {
      // After an outage, do not announce "due in 48 hours" once the deadline or a later reminder has passed
      if (now > dueDeadlineInstant(inv.dueDate)) return false;
      const [newer] = await this.dataSource.query(
        `SELECT 1 FROM subscription_reminders
          WHERE invoice_id = $1 AND scheduled_for > $2 AND scheduled_for <= $3 LIMIT 1`,
        [row.invoice_id, row.scheduled_for, now],
      );
      if (newer) return false;
    }

    const outstanding = Number(inv.amountDue) - Number(inv.amountPaid);
    const title = reminderTitle(row.reminder_type);
    const body =
      `Invoice ${inv.invoiceNumber} is due on ${inv.dueDate}. ` +
      `Outstanding: ${sub.currency} ${outstanding.toLocaleString('en-US')}. ` +
      `Please arrange payment. Contact Bingo Vintage support if you need assistance.`;

    await this.notifications.deliverToAdmins({
      tenantId: sub.tenantId,
      type: 'BILLING_REMINDER',
      title,
      body,
      linkPath: '/dashboard/billing',
      persistent: true,
      severity: 'warning',
      eventKey: `reminder:${row.id}`,
      entityType: 'subscription_invoice',
      entityId: inv.id,
    });
    return true;
  }
}

function reminderTitle(type: string): string {
  const hours = /^H-(\d+)$/.exec(type);
  if (hours) return `Subscription payment due in ${hours[1]} hours`;
  const days = /^D-(\d+)$/.exec(type);
  if (days) return `Subscription payment due in ${days[1]} days`;
  return type === 'DUE' ? 'Subscription payment is due today' : 'Subscription payment reminder';
}
