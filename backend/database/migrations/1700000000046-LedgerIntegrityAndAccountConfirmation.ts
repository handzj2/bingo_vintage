import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration 044 — database-level protection for the double-entry layer and
 * financial transactions. ADDITIVE ONLY: no existing row is modified or deleted,
 * and migrations 037–043 are untouched.
 *
 *  1. D1 gate: fin_accounts.confirmed_at/confirmed_by_id. A journal cannot be POSTED
 *     until every account it touches has been confirmed by the accountant.
 *  2. Journal status machine + legal values (CHECK ... NOT VALID: applies to new/updated
 *     rows without rewriting or rejecting history).
 *  3. Posting trigger: at POSTED the journal must have >= 2 lines, debit = credit and > 0,
 *     all accounts in the same tenant, active and confirmed, and approved by someone other
 *     than its creator.
 *  4. Immutability: lines of a POSTED/REVERSED journal cannot be inserted, changed or deleted;
 *     a POSTED/REVERSED journal cannot be deleted; its financial fields cannot be edited
 *     (only POSTED -> REVERSED is allowed).
 *  5. One live journal per business source (tenant, source module, source id, type).
 *  6. fin_transactions: legal statuses, approver <> creator, immutable financial fields once
 *     posted, deposit link for refunds (so a refund can be approved by a second person).
 */
export class LedgerIntegrityAndAccountConfirmation1700000000046 implements MigrationInterface {
  name = 'LedgerIntegrityAndAccountConfirmation1700000000046';

  public async up(q: QueryRunner): Promise<void> {
    // ── 1. D1 account confirmation ─────────────────────────────────────────
    await q.query(`ALTER TABLE fin_accounts ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ NULL`);
    await q.query(`ALTER TABLE fin_accounts ADD COLUMN IF NOT EXISTS confirmed_by_id INTEGER NULL`);

    // ── 2. Legal values ────────────────────────────────────────────────────
    await q.query(`
      ALTER TABLE fin_journals
        ADD CONSTRAINT chk_fin_journals_status CHECK
          (status IN ('DRAFT','PENDING_APPROVAL','APPROVED','POSTED','REVERSED','REJECTED','CANCELLED')) NOT VALID
    `);
    await q.query(`
      ALTER TABLE fin_journals
        ADD CONSTRAINT chk_fin_journals_maker_checker CHECK
          (status NOT IN ('APPROVED','POSTED','REVERSED')
           OR (approved_by_id IS NOT NULL AND approved_by_id IS DISTINCT FROM created_by_id)) NOT VALID
    `);
    await q.query(`
      ALTER TABLE fin_transactions
        ADD CONSTRAINT chk_fin_txn_status CHECK
          (status IN ('DRAFT','PENDING_APPROVAL','APPROVED','POSTED','REVERSED','REJECTED','CANCELLED')) NOT VALID
    `);
    await q.query(`
      ALTER TABLE fin_transactions
        ADD CONSTRAINT chk_fin_txn_maker_checker CHECK
          (approved_by_id IS NULL OR approved_by_id IS DISTINCT FROM created_by_id) NOT VALID
    `);
    await q.query(`
      ALTER TABLE fin_transactions
        ADD CONSTRAINT chk_fin_txn_type CHECK
          (type IN ('MONEY_IN','MONEY_OUT','TRANSFER','DEPOSIT','REFUND','FINE','FIELD_COLLECTION','REMITTANCE','OTHER')) NOT VALID
    `);
    await q.query(`
      ALTER TABLE fin_transactions
        ADD CONSTRAINT chk_fin_txn_transfer_accounts CHECK
          (type <> 'TRANSFER' OR (from_account_id IS NOT NULL AND to_account_id IS NOT NULL)) NOT VALID
    `);

    // ── 6a. Refund -> deposit link ─────────────────────────────────────────
    await q.query(`ALTER TABLE fin_transactions ADD COLUMN IF NOT EXISTS deposit_id INTEGER NULL REFERENCES client_deposits(id)`);
    await q.query(`CREATE INDEX IF NOT EXISTS idx_fin_txn_deposit ON fin_transactions (deposit_id) WHERE deposit_id IS NOT NULL`);
    await q.query(`ALTER TABLE fin_transactions ADD COLUMN IF NOT EXISTS field_collection_id INTEGER NULL REFERENCES field_collections(id)`);
    await q.query(`ALTER TABLE fin_transactions ADD COLUMN IF NOT EXISTS remittance_id INTEGER NULL REFERENCES remittance_batches(id)`);
    await q.query(`ALTER TABLE fin_transactions ADD COLUMN IF NOT EXISTS from_drawer_id INTEGER NULL`);
    await q.query(`ALTER TABLE fin_transactions ADD COLUMN IF NOT EXISTS to_drawer_id INTEGER NULL`);

    // Deposit allocations are never deleted; cancelling a reservation RELEASES them.
    await q.query(`ALTER TABLE deposit_allocations ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ NULL`);
    await q.query(`ALTER TABLE deposit_allocations ADD COLUMN IF NOT EXISTS released_by_id INTEGER NULL`);
    await q.query(`ALTER TABLE deposit_allocations ADD COLUMN IF NOT EXISTS release_reason TEXT NULL`);

    // Attachments: the file itself is stored privately in the database (never a public URL, never a client-supplied
    // storage key). A Supabase/S3 adapter can replace this later behind AttachmentsService.
    await q.query(`ALTER TABLE attachments ADD COLUMN IF NOT EXISTS content BYTEA NULL`);
    await q.query(`ALTER TABLE attachments ADD COLUMN IF NOT EXISTS sha256 CHAR(64) NULL`);
    await q.query(`ALTER TABLE attachments ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ NULL`);
    await q.query(`ALTER TABLE attachments ADD COLUMN IF NOT EXISTS removed_by_id INTEGER NULL`);

    // Recovery: figures frozen when the case is opened (decision D8: show frozen-at-recovery and accrued-to-now).
    await q.query(`ALTER TABLE recovery_cases ADD COLUMN IF NOT EXISTS balance_at_open NUMERIC(15,2) NULL`);
    await q.query(`ALTER TABLE recovery_cases ADD COLUMN IF NOT EXISTS penalties_at_open NUMERIC(15,2) NULL`);
    await q.query(`ALTER TABLE recovery_cases ADD COLUMN IF NOT EXISTS arrears_at_open NUMERIC(15,2) NULL`);
    await q.query(`ALTER TABLE recovery_cases ADD COLUMN IF NOT EXISTS custody_at TIMESTAMPTZ NULL`);
    await q.query(`ALTER TABLE recovery_cases ADD COLUMN IF NOT EXISTS custody_by_id INTEGER NULL`);
    await q.query(`ALTER TABLE recovery_cases ADD COLUMN IF NOT EXISTS released_to_stock_at TIMESTAMPTZ NULL`);
    await q.query(`ALTER TABLE recovery_cases ADD COLUMN IF NOT EXISTS released_to_stock_by_id INTEGER NULL`);
    await q.query(`
      ALTER TABLE recovery_cases
        ADD CONSTRAINT chk_recovery_status CHECK
          (status IN ('OPEN','AUTHORISED','IN_CUSTODY','INSPECTED','SETTLEMENT_PREPARED','CLOSED','CANCELLED')) NOT VALID
    `);
    await q.query(`
      ALTER TABLE recovery_cases
        ADD CONSTRAINT chk_recovery_maker_checker CHECK
          (authorised_by_id IS NULL OR authorised_by_id IS DISTINCT FROM opened_by_id) NOT VALID
    `);
    // One live case per loan, enforced by the database and not only by the service.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_recovery_one_live_case_per_loan
        ON recovery_cases (tenant_id, loan_id) WHERE status NOT IN ('CLOSED','CANCELLED')
    `);

    // Field collections: what was collected, from whom, and how it is recognised once remitted.
    await q.query(`ALTER TABLE field_collections ADD COLUMN IF NOT EXISTS client_id INTEGER NULL`);
    await q.query(`ALTER TABLE field_collections ADD COLUMN IF NOT EXISTS category_id INTEGER NULL REFERENCES fin_categories(id)`);
    await q.query(`ALTER TABLE field_collections ADD COLUMN IF NOT EXISTS collection_type VARCHAR(30) NOT NULL DEFAULT 'OTHER_INCOME'`);
    await q.query(`ALTER TABLE field_collections ADD COLUMN IF NOT EXISTS reference VARCHAR(64) NULL`);
    await q.query(`ALTER TABLE field_collections ADD COLUMN IF NOT EXISTS method VARCHAR(20) NOT NULL DEFAULT 'CASH'`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_field_coll_tenant_reference ON field_collections (tenant_id, reference) WHERE reference IS NOT NULL`);
    await q.query(`
      ALTER TABLE field_collections
        ADD CONSTRAINT chk_field_coll_status CHECK (status IN ('HELD','IN_BATCH','REMITTED','CANCELLED')) NOT VALID
    `);
    await q.query(`
      ALTER TABLE field_collections
        ADD CONSTRAINT chk_field_coll_type CHECK (collection_type IN ('FINE','OTHER_INCOME')) NOT VALID
    `);

    // Remittance batches: declared vs actually received.
    await q.query(`ALTER TABLE remittance_batches ADD COLUMN IF NOT EXISTS actual_amount NUMERIC(15,2) NULL`);
    await q.query(`ALTER TABLE remittance_batches ADD COLUMN IF NOT EXISTS variance NUMERIC(15,2) NULL`);
    await q.query(`ALTER TABLE remittance_batches ADD COLUMN IF NOT EXISTS explanation TEXT NULL`);
    await q.query(`ALTER TABLE remittance_batches ADD COLUMN IF NOT EXISTS received_by_id INTEGER NULL`);
    await q.query(`
      ALTER TABLE remittance_batches
        ADD CONSTRAINT chk_remittance_status CHECK (status IN ('OPEN','SUBMITTED','COMPLETED','REJECTED')) NOT VALID
    `);
    await q.query(`
      ALTER TABLE remittance_batches
        ADD CONSTRAINT chk_remittance_receiver CHECK
          (received_by_id IS NULL OR (received_by_id IS DISTINCT FROM officer_id AND received_by_id IS DISTINCT FROM created_by_id)) NOT VALID
    `);

    // ── 5. One live journal per source ─────────────────────────────────────
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_fin_journals_live_source
        ON fin_journals (tenant_id, source_module, source_id, type)
       WHERE source_module IS NOT NULL AND source_id IS NOT NULL
         AND reversal_of_id IS NULL
         AND status NOT IN ('REJECTED','CANCELLED','REVERSED')
    `);

    // ── 3. Posting validation ──────────────────────────────────────────────
    await q.query(`
      CREATE OR REPLACE FUNCTION fin_journal_validate_posting() RETURNS trigger AS $$
      DECLARE
        v_lines   INTEGER;
        v_debit   NUMERIC(18,2);
        v_credit  NUMERIC(18,2);
        v_bad     INTEGER;
        v_unconf  INTEGER;
      BEGIN
        IF NEW.status <> 'POSTED' THEN RETURN NEW; END IF;

        SELECT COUNT(*), COALESCE(SUM(debit),0), COALESCE(SUM(credit),0)
          INTO v_lines, v_debit, v_credit
          FROM fin_journal_lines WHERE journal_id = NEW.id;

        IF v_lines < 2 THEN
          RAISE EXCEPTION 'Journal % cannot be posted: it needs at least two lines', NEW.id;
        END IF;
        IF v_debit <> v_credit OR v_debit <= 0 THEN
          RAISE EXCEPTION 'Journal % cannot be posted: debits (%) must equal credits (%) and be > 0', NEW.id, v_debit, v_credit;
        END IF;

        SELECT COUNT(*) INTO v_bad
          FROM fin_journal_lines l JOIN fin_accounts a ON a.id = l.account_id
         WHERE l.journal_id = NEW.id AND (a.tenant_id <> NEW.tenant_id OR a.is_active = false);
        IF v_bad > 0 THEN
          RAISE EXCEPTION 'Journal % cannot be posted: a line uses an inactive account or an account of another tenant', NEW.id;
        END IF;

        SELECT COUNT(*) INTO v_unconf
          FROM fin_journal_lines l JOIN fin_accounts a ON a.id = l.account_id
         WHERE l.journal_id = NEW.id AND a.confirmed_at IS NULL;
        IF v_unconf > 0 THEN
          RAISE EXCEPTION 'Journal % cannot be posted: the chart of accounts has not been confirmed by the accountant (D1)', NEW.id;
        END IF;

        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    // Deferred so the check runs at COMMIT, after all lines of the transaction exist.
    await q.query(`DROP TRIGGER IF EXISTS trg_fin_journal_validate_posting ON fin_journals`);
    await q.query(`
      CREATE CONSTRAINT TRIGGER trg_fin_journal_validate_posting
        AFTER INSERT OR UPDATE OF status ON fin_journals
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fin_journal_validate_posting()
    `);

    // ── 4a. Journal header immutability + status machine ───────────────────
    await q.query(`
      CREATE OR REPLACE FUNCTION fin_journal_guard() RETURNS trigger AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF OLD.status IN ('POSTED','REVERSED') THEN
            RAISE EXCEPTION 'Journal % is % and cannot be deleted; reverse it instead', OLD.id, OLD.status;
          END IF;
          RETURN OLD;
        END IF;

        IF OLD.status = NEW.status THEN
          IF OLD.status IN ('POSTED','REVERSED') AND (
               NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
            OR NEW.reference IS DISTINCT FROM OLD.reference
            OR NEW.type IS DISTINCT FROM OLD.type
            OR NEW.journal_date IS DISTINCT FROM OLD.journal_date
            OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
            OR NEW.source_module IS DISTINCT FROM OLD.source_module
            OR NEW.source_id IS DISTINCT FROM OLD.source_id
            OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
            OR NEW.approved_by_id IS DISTINCT FROM OLD.approved_by_id
            OR NEW.posted_by_id IS DISTINCT FROM OLD.posted_by_id
            OR NEW.posted_at IS DISTINCT FROM OLD.posted_at
          ) THEN
            RAISE EXCEPTION 'Journal % is % and its financial fields are immutable', OLD.id, OLD.status;
          END IF;
          RETURN NEW;
        END IF;

        IF NOT (
             (OLD.status = 'DRAFT'            AND NEW.status IN ('PENDING_APPROVAL','APPROVED','CANCELLED','REJECTED'))
          OR (OLD.status = 'PENDING_APPROVAL' AND NEW.status IN ('APPROVED','REJECTED','CANCELLED'))
          OR (OLD.status = 'APPROVED'         AND NEW.status IN ('POSTED','CANCELLED'))
          OR (OLD.status = 'POSTED'           AND NEW.status = 'REVERSED')
        ) THEN
          RAISE EXCEPTION 'Illegal journal status change % -> % (journal %)', OLD.status, NEW.status, OLD.id;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await q.query(`DROP TRIGGER IF EXISTS trg_fin_journal_guard ON fin_journals`);
    await q.query(`
      CREATE TRIGGER trg_fin_journal_guard
        BEFORE UPDATE OR DELETE ON fin_journals
        FOR EACH ROW EXECUTE FUNCTION fin_journal_guard()
    `);

    // ── 4b. Lines of posted journals are immutable ─────────────────────────
    await q.query(`
      CREATE OR REPLACE FUNCTION fin_journal_lines_guard() RETURNS trigger AS $$
      DECLARE
        v_journal INTEGER;
        v_status  VARCHAR(30);
        v_tenant  INTEGER;
        v_acct_t  INTEGER;
      BEGIN
        v_journal := CASE WHEN TG_OP = 'DELETE' THEN OLD.journal_id ELSE NEW.journal_id END;
        SELECT status, tenant_id INTO v_status, v_tenant FROM fin_journals WHERE id = v_journal;

        -- Deleting a journal cascades to its lines; the header guard already refused posted journals.
        IF v_status IS NULL THEN
          RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
        END IF;

        IF v_status IN ('POSTED','REVERSED') OR (TG_OP = 'UPDATE' AND OLD.journal_id <> NEW.journal_id) THEN
          RAISE EXCEPTION 'Journal % is % and its lines are immutable', v_journal, v_status;
        END IF;

        IF TG_OP <> 'DELETE' THEN
          SELECT tenant_id INTO v_acct_t FROM fin_accounts WHERE id = NEW.account_id;
          IF v_acct_t IS DISTINCT FROM v_tenant THEN
            RAISE EXCEPTION 'Account % belongs to another tenant than journal %', NEW.account_id, v_journal;
          END IF;
          RETURN NEW;
        END IF;
        RETURN OLD;
      END;
      $$ LANGUAGE plpgsql
    `);
    await q.query(`DROP TRIGGER IF EXISTS trg_fin_journal_lines_guard ON fin_journal_lines`);
    await q.query(`
      CREATE TRIGGER trg_fin_journal_lines_guard
        BEFORE INSERT OR UPDATE OR DELETE ON fin_journal_lines
        FOR EACH ROW EXECUTE FUNCTION fin_journal_lines_guard()
    `);

    // ── 6b. Posted financial transactions: financial fields are immutable ──
    await q.query(`
      CREATE OR REPLACE FUNCTION fin_txn_guard() RETURNS trigger AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF OLD.status IN ('POSTED','REVERSED') THEN
            RAISE EXCEPTION 'Financial transaction % is % and cannot be deleted; reverse it instead', OLD.id, OLD.status;
          END IF;
          RETURN OLD;
        END IF;

        IF OLD.status IN ('POSTED','REVERSED') THEN
          IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
             OR NEW.type IS DISTINCT FROM OLD.type
             OR NEW.amount IS DISTINCT FROM OLD.amount
             OR NEW.client_id IS DISTINCT FROM OLD.client_id
             OR NEW.loan_id IS DISTINCT FROM OLD.loan_id
             OR NEW.cash_drawer_id IS DISTINCT FROM OLD.cash_drawer_id
             OR NEW.from_account_id IS DISTINCT FROM OLD.from_account_id
             OR NEW.to_account_id IS DISTINCT FROM OLD.to_account_id
             OR NEW.txn_date IS DISTINCT FROM OLD.txn_date
             OR NEW.reference IS DISTINCT FROM OLD.reference
             OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
             OR NEW.approved_by_id IS DISTINCT FROM OLD.approved_by_id THEN
            RAISE EXCEPTION 'Financial transaction % is % and its financial fields are immutable', OLD.id, OLD.status;
          END IF;
          IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'POSTED' AND NEW.status = 'REVERSED') THEN
            RAISE EXCEPTION 'Illegal transaction status change % -> % (transaction %)', OLD.status, NEW.status, OLD.id;
          END IF;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await q.query(`DROP TRIGGER IF EXISTS trg_fin_txn_guard ON fin_transactions`);
    await q.query(`
      CREATE TRIGGER trg_fin_txn_guard
        BEFORE UPDATE OR DELETE ON fin_transactions
        FOR EACH ROW EXECUTE FUNCTION fin_txn_guard()
    `);

    // ── Permissions for the new capabilities (additive) ────────────────────
    // permissions.action is VARCHAR(20) with a CHECK allow-list (migration 038), so `action` uses an existing verb;
    // the permission `code` (what the application checks) carries the specific capability.
    await q.query(`
      INSERT INTO permissions (code, name, resource, action, description, tenant_id)
      VALUES
        ('finance_core.confirm_accounts', 'Confirm chart of accounts', 'finance_core', 'approve', 'Accountant sign-off on the chart of accounts (D1)', NULL),
        ('finance_core.approve_journal',  'Approve journals',          'finance_core', 'approve', 'Approve a draft journal (second person)', NULL),
        ('financial_operations.transfer',                'Transfers',                 'financial_operations', 'create', 'Create cash/bank transfers', NULL),
        ('financial_operations.manage_field_collections','Field collections',         'financial_operations', 'manage', 'Record field collections and remittance batches', NULL),
        ('financial_operations.confirm_remittance',      'Confirm remittance',        'financial_operations', 'approve', 'Confirm the cash actually received from an officer', NULL),
        ('financial_operations.reconcile',               'Reconcile',                 'financial_operations', 'manage', 'Run financial reconciliation', NULL),
        ('financial_operations.report',                  'Financial reports',         'financial_operations', 'view', 'View financial operations reports', NULL)
      ON CONFLICT DO NOTHING
    `);
    await q.query(`
      INSERT INTO role_permissions (role_id, permission_code, tenant_id)
      SELECT r.id, p.code, r.tenant_id
        FROM roles r
        CROSS JOIN permissions p
       WHERE lower(r.name) IN ('admin', 'superadmin')
         AND p.code IN ('finance_core.confirm_accounts','finance_core.approve_journal','financial_operations.transfer','financial_operations.manage_field_collections',
                        'financial_operations.confirm_remittance','financial_operations.reconcile','financial_operations.report')
         AND NOT EXISTS (
           SELECT 1 FROM role_permissions rp
            WHERE rp.role_id = r.id AND rp.permission_code = p.code
         )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TRIGGER IF EXISTS trg_fin_txn_guard ON fin_transactions`);
    await q.query(`DROP FUNCTION IF EXISTS fin_txn_guard()`);
    await q.query(`DROP TRIGGER IF EXISTS trg_fin_journal_lines_guard ON fin_journal_lines`);
    await q.query(`DROP FUNCTION IF EXISTS fin_journal_lines_guard()`);
    await q.query(`DROP TRIGGER IF EXISTS trg_fin_journal_guard ON fin_journals`);
    await q.query(`DROP FUNCTION IF EXISTS fin_journal_guard()`);
    await q.query(`DROP TRIGGER IF EXISTS trg_fin_journal_validate_posting ON fin_journals`);
    await q.query(`DROP FUNCTION IF EXISTS fin_journal_validate_posting()`);
    await q.query(`DROP INDEX IF EXISTS uq_fin_journals_live_source`);
    await q.query(`ALTER TABLE fin_transactions DROP CONSTRAINT IF EXISTS chk_fin_txn_transfer_accounts`);
    await q.query(`ALTER TABLE fin_transactions DROP CONSTRAINT IF EXISTS chk_fin_txn_type`);
    await q.query(`ALTER TABLE fin_transactions DROP CONSTRAINT IF EXISTS chk_fin_txn_maker_checker`);
    await q.query(`ALTER TABLE fin_transactions DROP CONSTRAINT IF EXISTS chk_fin_txn_status`);
    await q.query(`ALTER TABLE fin_journals DROP CONSTRAINT IF EXISTS chk_fin_journals_maker_checker`);
    await q.query(`ALTER TABLE fin_journals DROP CONSTRAINT IF EXISTS chk_fin_journals_status`);
    await q.query(`ALTER TABLE remittance_batches DROP CONSTRAINT IF EXISTS chk_remittance_receiver`);
    await q.query(`ALTER TABLE remittance_batches DROP CONSTRAINT IF EXISTS chk_remittance_status`);
    for (const c of ['received_by_id', 'explanation', 'variance', 'actual_amount']) {
      await q.query(`ALTER TABLE remittance_batches DROP COLUMN IF EXISTS ${c}`);
    }
    for (const c of ['removed_by_id', 'removed_at', 'sha256', 'content']) {
      await q.query(`ALTER TABLE attachments DROP COLUMN IF EXISTS ${c}`);
    }
    await q.query(`DROP INDEX IF EXISTS uq_recovery_one_live_case_per_loan`);
    await q.query(`ALTER TABLE recovery_cases DROP CONSTRAINT IF EXISTS chk_recovery_maker_checker`);
    await q.query(`ALTER TABLE recovery_cases DROP CONSTRAINT IF EXISTS chk_recovery_status`);
    for (const c of ['released_to_stock_by_id', 'released_to_stock_at', 'custody_by_id', 'custody_at', 'arrears_at_open', 'penalties_at_open', 'balance_at_open']) {
      await q.query(`ALTER TABLE recovery_cases DROP COLUMN IF EXISTS ${c}`);
    }
    for (const c of ['release_reason', 'released_by_id', 'released_at']) {
      await q.query(`ALTER TABLE deposit_allocations DROP COLUMN IF EXISTS ${c}`);
    }
    await q.query(`ALTER TABLE field_collections DROP CONSTRAINT IF EXISTS chk_field_coll_type`);
    await q.query(`ALTER TABLE field_collections DROP CONSTRAINT IF EXISTS chk_field_coll_status`);
    await q.query(`DROP INDEX IF EXISTS uq_field_coll_tenant_reference`);
    for (const c of ['method', 'reference', 'collection_type', 'category_id', 'client_id']) {
      await q.query(`ALTER TABLE field_collections DROP COLUMN IF EXISTS ${c}`);
    }
    await q.query(`ALTER TABLE fin_transactions DROP COLUMN IF EXISTS to_drawer_id`);
    await q.query(`ALTER TABLE fin_transactions DROP COLUMN IF EXISTS from_drawer_id`);
    await q.query(`DROP INDEX IF EXISTS idx_fin_txn_deposit`);
    await q.query(`ALTER TABLE fin_transactions DROP COLUMN IF EXISTS remittance_id`);
    await q.query(`ALTER TABLE fin_transactions DROP COLUMN IF EXISTS field_collection_id`);
    await q.query(`ALTER TABLE fin_transactions DROP COLUMN IF EXISTS deposit_id`);
    await q.query(`ALTER TABLE fin_accounts DROP COLUMN IF EXISTS confirmed_by_id`);
    await q.query(`ALTER TABLE fin_accounts DROP COLUMN IF EXISTS confirmed_at`);
  }
}
