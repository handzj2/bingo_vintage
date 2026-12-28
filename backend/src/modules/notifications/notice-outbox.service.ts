import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { NoticeInput, NotificationsService } from './notifications.service';

export interface OutboxEvent {
  tenantId: number;
  eventKey: string;
  /** Older notices this event makes out of date. */
  resolve?: { types: string[]; resolution: string; entityIds?: number[]; eventKey?: string }[];
  notice?: Omit<NoticeInput, 'tenantId' | 'eventKey' | 'persistent'>;
}

/**
 * The event is written in the same transaction as the money or access change, then delivered after commit.
 * Anything that fails to deliver stays pending and is retried by the scheduler.
 */
@Injectable()
export class NoticeOutboxService {
  private readonly logger = new Logger(NoticeOutboxService.name);

  constructor(
    private readonly notifications: NotificationsService,
    private readonly dataSource: DataSource,
  ) {}

  async enqueue(em: EntityManager, event: OutboxEvent): Promise<void> {
    await em.query(
      `INSERT INTO notice_outbox (tenant_id, event_key, payload) VALUES ($1, $2, $3)
       ON CONFLICT (event_key) DO NOTHING`,
      [event.tenantId, event.eventKey, JSON.stringify(event)],
    );
  }

  /** Never throws. Each event is delivered all-or-nothing. */
  async dispatch(limit = 100): Promise<{ delivered: number; failed: number }> {
    let delivered = 0;
    let failed = 0;
    let pending: { id: number }[] = [];
    try {
      pending = await this.dataSource.query(
        `SELECT id FROM notice_outbox WHERE processed_at IS NULL ORDER BY id LIMIT $1`,
        [limit],
      );
    } catch (e: any) {
      this.logger.warn(`Notice outbox unavailable: ${e?.message}`);
      return { delivered, failed };
    }
    for (const { id } of pending) {
      try {
        const done = await this.dataSource.transaction(async (em) => {
          const [row] = await em.query(
            `SELECT payload FROM notice_outbox WHERE id = $1 AND processed_at IS NULL
             FOR UPDATE SKIP LOCKED`,
            [id],
          );
          if (!row) return false; // another worker has it
          const ev = row.payload as OutboxEvent;
          for (const r of ev.resolve ?? []) {
            await this.notifications.resolve(ev.tenantId, r.types, r.resolution, r, em);
          }
          if (ev.notice) {
            await this.notifications.deliverToAdmins(
              { ...ev.notice, tenantId: ev.tenantId, eventKey: ev.eventKey, persistent: true },
              em,
            );
          }
          await em.query(
            `UPDATE notice_outbox SET processed_at = NOW(), attempts = attempts + 1, last_error = NULL WHERE id = $1`,
            [id],
          );
          return true;
        });
        if (done) delivered += 1;
      } catch (e: any) {
        failed += 1;
        this.logger.warn(`Notice event ${id} failed, will retry: ${e?.message}`);
        await this.dataSource
          .query(`UPDATE notice_outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1`, [
            id,
            String(e?.message ?? e).slice(0, 1000),
          ])
          .catch(() => undefined);
      }
    }
    return { delivered, failed };
  }
}
