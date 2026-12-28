import { MigrationInterface, QueryRunner } from 'typeorm';

export class OrganisationSubscriptionBilling1700000000047 implements MigrationInterface {
  name = 'OrganisationSubscriptionBilling1700000000047';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS organisation_subscriptions (
        id SERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
        amount NUMERIC(18,2) NOT NULL,
        currency VARCHAR(8) NOT NULL DEFAULT 'UGX',
        frequency VARCHAR(20) NOT NULL,
        custom_period_days INTEGER NULL,
        start_date DATE NOT NULL,
        first_due_date DATE NOT NULL,
        recurring_due_day SMALLINT NOT NULL,
        grace_period_days INTEGER NOT NULL DEFAULT 0,
        reminder_offsets JSONB NOT NULL DEFAULT '[7,3,1,0]'::jsonb,
        payment_methods JSONB NOT NULL DEFAULT '[]'::jsonb,
        agreement_ref VARCHAR(128) NULL,
        notes TEXT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'DRAFT',
        paid_through_date DATE NULL,
        next_due_at TIMESTAMPTZ NULL,
        outstanding_balance NUMERIC(18,2) NOT NULL DEFAULT 0,
        unapplied_credit NUMERIC(18,2) NOT NULL DEFAULT 0,
        timezone VARCHAR(64) NOT NULL DEFAULT 'Africa/Kampala',
        created_by INTEGER NULL,
        updated_by INTEGER NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_org_subs_tenant ON organisation_subscriptions(tenant_id)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_org_subs_status ON organisation_subscriptions(status)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_org_subs_next_due ON organisation_subscriptions(next_due_at)
    `);
    // At most one non-terminal subscription per tenant (enforced in app + partial unique where practical)
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_org_subs_active_tenant
        ON organisation_subscriptions(tenant_id)
        WHERE status NOT IN ('CANCELLED', 'EXPIRED')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS subscription_invoices (
        id SERIAL PRIMARY KEY,
        subscription_id INTEGER NOT NULL REFERENCES organisation_subscriptions(id) ON DELETE RESTRICT,
        tenant_id INTEGER NOT NULL,
        invoice_number VARCHAR(64) NOT NULL,
        period_start DATE NOT NULL,
        period_end DATE NOT NULL,
        due_date DATE NOT NULL,
        grace_ends_at TIMESTAMPTZ NULL,
        amount_due NUMERIC(18,2) NOT NULL,
        amount_paid NUMERIC(18,2) NOT NULL DEFAULT 0,
        status VARCHAR(24) NOT NULL DEFAULT 'DRAFT',
        issued_at TIMESTAMPTZ NULL,
        paid_at TIMESTAMPTZ NULL,
        notes TEXT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_subscription_invoice_number UNIQUE (invoice_number)
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_inv_tenant ON subscription_invoices(tenant_id)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_inv_sub ON subscription_invoices(subscription_id)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_inv_status ON subscription_invoices(status)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_inv_due ON subscription_invoices(due_date)`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS subscription_payments (
        id SERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL,
        subscription_id INTEGER NOT NULL REFERENCES organisation_subscriptions(id) ON DELETE RESTRICT,
        amount NUMERIC(18,2) NOT NULL,
        currency VARCHAR(8) NOT NULL DEFAULT 'UGX',
        payment_date DATE NOT NULL,
        method VARCHAR(32) NOT NULL,
        transaction_ref VARCHAR(128) NULL,
        receipt_ref VARCHAR(128) NULL,
        notes TEXT NULL,
        recorded_by INTEGER NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'COMPLETED',
        reverses_payment_id INTEGER NULL,
        reversed_at TIMESTAMPTZ NULL,
        reversal_reason TEXT NULL,
        idempotency_key VARCHAR(64) NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_pay_tenant ON subscription_payments(tenant_id)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_pay_sub ON subscription_payments(subscription_id)`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_pay_txn_ref
        ON subscription_payments(transaction_ref)
        WHERE transaction_ref IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_pay_idem
        ON subscription_payments(idempotency_key)
        WHERE idempotency_key IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS subscription_payment_allocations (
        id SERIAL PRIMARY KEY,
        payment_id INTEGER NOT NULL REFERENCES subscription_payments(id) ON DELETE RESTRICT,
        invoice_id INTEGER NOT NULL REFERENCES subscription_invoices(id) ON DELETE RESTRICT,
        amount NUMERIC(18,2) NOT NULL,
        reversed_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_alloc_pay ON subscription_payment_allocations(payment_id)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_alloc_inv ON subscription_payment_allocations(invoice_id)`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS subscription_reminders (
        id SERIAL PRIMARY KEY,
        invoice_id INTEGER NOT NULL,
        subscription_id INTEGER NOT NULL,
        tenant_id INTEGER NOT NULL,
        reminder_type VARCHAR(16) NOT NULL,
        scheduled_for TIMESTAMPTZ NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
        channel VARCHAR(16) NOT NULL DEFAULT 'IN_APP',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NULL,
        sent_at TIMESTAMPTZ NULL,
        idempotency_key VARCHAR(96) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_sub_reminder_idem UNIQUE (idempotency_key)
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_rem_tenant ON subscription_reminders(tenant_id)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_rem_inv ON subscription_reminders(invoice_id)`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_sub_rem_sched ON subscription_reminders(scheduled_for, status)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS subscription_reminders`);
    await queryRunner.query(`DROP TABLE IF EXISTS subscription_payment_allocations`);
    await queryRunner.query(`DROP TABLE IF EXISTS subscription_payments`);
    await queryRunner.query(`DROP TABLE IF EXISTS subscription_invoices`);
    await queryRunner.query(`DROP TABLE IF EXISTS organisation_subscriptions`);
  }
}
