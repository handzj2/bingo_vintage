import { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive: resolved/seen state, announcements, and a retryable outbox for billing notices. */
export class NoticeTrackingAndOutbox1700000000051 implements MigrationInterface {
  name = 'NoticeTrackingAndOutbox1700000000051';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE notifications
      ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ NULL,
      ADD COLUMN IF NOT EXISTS resolution VARCHAR(60) NULL,
      ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ NULL`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS announcements (
        id SERIAL PRIMARY KEY,
        request_key VARCHAR(64) NOT NULL UNIQUE,
        title VARCHAR(200) NOT NULL,
        body TEXT NOT NULL,
        severity VARCHAR(10) NOT NULL,
        roles TEXT[] NOT NULL DEFAULT '{}',
        tenant_ids INTEGER[] NOT NULL,
        created_by INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS notice_outbox (
        id SERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL,
        event_key VARCHAR(120) NOT NULL UNIQUE,
        payload JSONB NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NULL,
        processed_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS idx_notice_outbox_pending
      ON notice_outbox(id) WHERE processed_at IS NULL`);
  }

  public async down(q: QueryRunner): Promise<void> {
    const rows = await q.query(`SELECT 1 FROM announcements LIMIT 1`);
    if (rows.length) throw new Error('Announcements hold live history; refusing to drop');
    await q.query(`DROP TABLE IF EXISTS notice_outbox`);
    await q.query(`DROP TABLE IF EXISTS announcements`);
    await q.query(`ALTER TABLE notifications DROP COLUMN resolved_at, DROP COLUMN resolution, DROP COLUMN seen_at`);
  }
}
