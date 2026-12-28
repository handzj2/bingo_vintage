import { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive: the only restriction text a customer may see. Internal notes stay in audit. */
export class CustomerRestrictionReason1700000000050 implements MigrationInterface {
  name = 'CustomerRestrictionReason1700000000050';
  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS customer_restriction_reason VARCHAR(500) NULL`);
  }
  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE tenants DROP COLUMN IF EXISTS customer_restriction_reason`);
  }
}
