import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { BillingAccessService } from '../billing-access.service';
import { ReminderService } from '../reminder.service';
import { DataSource, QueryRunner } from 'typeorm';
import { NoticeOutboxService } from '../../notifications/notice-outbox.service';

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
    private readonly outbox: NoticeOutboxService,
  ) {}

  /** Redelivers any billing notice whose first delivery failed. Safe on several instances. */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleNoticeRetries() {
    const r = await this.outbox.dispatch();
    if (r.delivered || r.failed) this.logger.log(`Notice outbox: delivered=${r.delivered} failed=${r.failed}`);
  }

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

  // An advisory lock belongs to one database connection, so lock and unlock must use the same one
  private readonly held = new Map<number, QueryRunner>();

  private async tryLock(key = this.LOCK_KEY): Promise<boolean> {
    if (this.held.has(key)) return false;
    const runner = this.dataSource.createQueryRunner();
    try {
      await runner.connect();
      const rows = await runner.query(`SELECT pg_try_advisory_lock($1) AS ok`, [key]);
      if (!rows?.[0]?.ok) {
        await runner.release();
        return false;
      }
      this.held.set(key, runner);
      return true;
    } catch {
      await runner.release().catch(() => undefined);
      return false; // skip this run; the next one retries
    }
  }

  private async releaseLock(key = this.LOCK_KEY): Promise<void> {
    const runner = this.held.get(key);
    if (!runner) return;
    this.held.delete(key);
    try {
      await runner.query(`SELECT pg_advisory_unlock($1)`, [key]);
    } catch {
      /* the lock goes with the connection */
    } finally {
      await runner.release();
    }
  }
}
