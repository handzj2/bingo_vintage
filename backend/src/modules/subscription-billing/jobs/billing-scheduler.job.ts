import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { BillingAccessService } from '../billing-access.service';
import { ReminderService } from '../reminder.service';
import { DataSource } from 'typeorm';

/**
 * Background processing for organisation subscription billing.
 * Uses PostgreSQL advisory lock so multiple app instances do not double-process.
 */
@Injectable()
export class BillingSchedulerJob {
  private readonly logger = new Logger(BillingSchedulerJob.name);
  private readonly LOCK_KEY = 746283901; // arbitrary unique int for this job family

  constructor(
    private readonly billingAccess: BillingAccessService,
    private readonly reminders: ReminderService,
    private readonly dataSource: DataSource,
  ) {}

  @Cron(CronExpression.EVERY_30_MINUTES)
  async handleOverdueAndSuspend() {
    const gotLock = await this.tryLock();
    if (!gotLock) {
      this.logger.debug('Skipping overdue job — another instance holds the lock');
      return;
    }
    try {
      const result = await this.billingAccess.processOverdueAndSuspend();
      this.logger.log(
        `Billing overdue job: marked ${result.overdueMarked} invoices, suspended ${result.suspended} orgs`,
      );
    } catch (e: any) {
      this.logger.error(`Billing overdue job failed: ${e?.message}`, e?.stack);
    } finally {
      await this.releaseLock();
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async handleReminders() {
    const gotLock = await this.tryLock(this.LOCK_KEY + 1);
    if (!gotLock) return;
    try {
      const result = await this.reminders.processDueReminders(100);
      this.logger.log(`Billing reminders: sent=${result.sent} failed=${result.failed}`);
    } catch (e: any) {
      this.logger.error(`Billing reminder job failed: ${e?.message}`, e?.stack);
    } finally {
      await this.releaseLock(this.LOCK_KEY + 1);
    }
  }

  private async tryLock(key = this.LOCK_KEY): Promise<boolean> {
    try {
      const rows = await this.dataSource.query(
        `SELECT pg_try_advisory_lock($1) AS ok`,
        [key],
      );
      return !!rows?.[0]?.ok;
    } catch {
      return true; // proceed if advisory locks unavailable
    }
  }

  private async releaseLock(key = this.LOCK_KEY): Promise<void> {
    try {
      await this.dataSource.query(`SELECT pg_advisory_unlock($1)`, [key]);
    } catch {
      /* ignore */
    }
  }
}
