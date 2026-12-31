import { MigrationInterface, QueryRunner } from 'typeorm';

/** Adds an auditable, payment-linked ledger for subscription overpayment credit. */
export class SubscriptionCreditMovementLedger1700000000052 implements MigrationInterface {
  name = 'SubscriptionCreditMovementLedger1700000000052';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS subscription_credit_movements (
        id SERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL,
        subscription_id INTEGER NOT NULL REFERENCES organisation_subscriptions(id) ON DELETE RESTRICT,
        payment_id INTEGER NULL REFERENCES subscription_payments(id) ON DELETE RESTRICT,
        invoice_id INTEGER NULL REFERENCES subscription_invoices(id) ON DELETE RESTRICT,
        movement_type VARCHAR(16) NOT NULL,
        amount NUMERIC(18,2) NOT NULL,
        currency VARCHAR(8) NOT NULL,
        created_by INTEGER NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT chk_sub_credit_movement_type
          CHECK (movement_type IN ('CREATED', 'APPLIED', 'REVERSED', 'OPENING')),
        CONSTRAINT chk_sub_credit_movement_nonzero CHECK (amount <> 0)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_sub_credit_subscription_created
      ON subscription_credit_movements(subscription_id, created_at, id)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_sub_credit_payment
      ON subscription_credit_movements(payment_id)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_sub_credit_invoice
      ON subscription_credit_movements(invoice_id)
    `);

    // Preserve any pre-existing unapplied-credit balances without inventing payment lineage.
    // These OPENING lots remain unlinked and cannot be removed by reversing an unrelated payment.
    await queryRunner.query(`
      INSERT INTO subscription_credit_movements
        (tenant_id, subscription_id, payment_id, invoice_id, movement_type,
         amount, currency, created_by, created_at)
      SELECT tenant_id, id, NULL, NULL, 'OPENING', unapplied_credit,
             currency, NULL, NOW()
        FROM organisation_subscriptions
       WHERE unapplied_credit > 0
         AND NOT EXISTS (
           SELECT 1 FROM subscription_credit_movements m
            WHERE m.subscription_id = organisation_subscriptions.id
         )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS subscription_credit_movements`);
  }
}
