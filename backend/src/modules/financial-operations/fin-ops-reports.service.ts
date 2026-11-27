import { Injectable, BadRequestException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { kampalaDateString } from '../../common/utils/kampala-time';
import { fromMinor } from '../finance-core/money.util';

export interface ReportFilters {
  branchId?: number;
  from?: string;
  to?: string;
  status?: string;
  categoryId?: number;
  userId?: number;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Read-only reports and reconciliation. Every query is tenant-scoped and derives from the authoritative records
 * (fin_transactions, client_deposits, field_collections, remittance_batches, fin_journals/fin_journal_lines).
 *
 * Net-effect convention: an original that was reversed (status REVERSED) and its reversal row (reversal_of_id set,
 * status POSTED) both exist. For totals, forward rows count positive and reversal rows negative, so a reversed
 * transaction nets to zero and nothing is double counted.
 */
@Injectable()
export class FinOpsReportsService {
  constructor(private readonly dataSource: DataSource) {}

  private range(f: ReportFilters): { from: string; to: string } {
    const to = f.to ?? kampalaDateString();
    const from = f.from ?? to;
    if (!ISO_DATE.test(from) || !ISO_DATE.test(to)) throw new BadRequestException('Dates must be YYYY-MM-DD');
    if (from > to) throw new BadRequestException('"from" must not be after "to"');
    return { from, to };
  }

  /**
   * Daily position (spec §4.9). Components are kept distinct and are NOT added together across kinds:
   *   fin-ops cash movement = receipts (money in, other, fines, deposits) + confirmed remittances + transfers in
   *                           - payments - refunds - transfers out
   * Loan repayments, opening cash and counted cash come from the existing drawer/payment reports and are added to this
   * figure there. Unremitted field collections are NOT branch cash. Transfers are not income. Bank is never added to cash.
   */
  async dailyPosition(tenantId: number, f: ReportFilters) {
    const { from, to } = this.range(f);
    const rows: { kind: string; total: string; n: string }[] = await this.dataSource.query(
      `WITH eff AS (
         SELECT t.*, CASE WHEN t.reversal_of_id IS NULL THEN 1 ELSE -1 END AS sign
           FROM fin_transactions t
          WHERE t.tenant_id = $1 AND t.txn_date BETWEEN $2::date AND $3::date
            AND ($4::int IS NULL OR t.branch_id = $4)
            AND ((t.reversal_of_id IS NULL AND t.status IN ('POSTED','REVERSED'))
              OR (t.reversal_of_id IS NOT NULL AND t.status = 'POSTED'))
       )
       SELECT kind, SUM(amt)::text AS total, COUNT(*)::text AS n FROM (
         SELECT CASE
                  WHEN type IN ('MONEY_IN','OTHER') THEN 'RECEIPTS_OTHER'
                  WHEN type = 'FINE' THEN 'FINES'
                  WHEN type = 'DEPOSIT' THEN 'DEPOSITS_RECEIVED'
                  WHEN type = 'MONEY_OUT' THEN 'PAYMENTS'
                  WHEN type = 'REFUND' THEN 'REFUNDS'
                  WHEN type = 'REMITTANCE' THEN 'REMITTANCES_RECEIVED'
                END AS kind, amount * sign AS amt
           FROM eff WHERE type <> 'TRANSFER'
         UNION ALL
         SELECT 'TRANSFERS_IN_CASH', amount * sign FROM eff WHERE type = 'TRANSFER' AND to_drawer_id IS NOT NULL
         UNION ALL
         SELECT 'TRANSFERS_OUT_CASH', amount * sign FROM eff WHERE type = 'TRANSFER' AND from_drawer_id IS NOT NULL
       ) x WHERE kind IS NOT NULL GROUP BY kind`,
      [tenantId, from, to, f.branchId ?? null],
    );
    const sum = (k: string): bigint => {
      const r = rows.find((x) => x.kind === k);
      return r ? BigInt(r.total.replace('.', '')) : 0n; // NUMERIC(15,2) text → minor units (always two decimals below)
    };
    const fmt = fromMinor;
    const inflow = sum('RECEIPTS_OTHER') + sum('FINES') + sum('DEPOSITS_RECEIVED') + sum('REMITTANCES_RECEIVED') + sum('TRANSFERS_IN_CASH');
    const outflow = sum('PAYMENTS') + sum('REFUNDS') + sum('TRANSFERS_OUT_CASH');

    const [unremitted] = await this.dataSource.query(
      `SELECT COALESCE(SUM(amount),0)::text AS total, COUNT(*)::int AS n FROM field_collections
        WHERE tenant_id = $1 AND status IN ('HELD','IN_BATCH') AND ($2::int IS NULL OR branch_id = $2)`,
      [tenantId, f.branchId ?? null],
    );
    const [pending] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM fin_transactions WHERE tenant_id = $1 AND status = 'PENDING_APPROVAL' AND ($2::int IS NULL OR branch_id = $2)`,
      [tenantId, f.branchId ?? null],
    );
    return {
      from, to, branchId: f.branchId ?? null,
      components: {
        receiptsOther: fmt(sum('RECEIPTS_OTHER')), finesCollected: fmt(sum('FINES')), depositsReceived: fmt(sum('DEPOSITS_RECEIVED')),
        remittancesReceived: fmt(sum('REMITTANCES_RECEIVED')), transfersInCash: fmt(sum('TRANSFERS_IN_CASH')),
        payments: fmt(sum('PAYMENTS')), refunds: fmt(sum('REFUNDS')), transfersOutCash: fmt(sum('TRANSFERS_OUT_CASH')),
      },
      finOpsCashMovement: fmt(inflow - outflow),
      unremittedFieldCollections: { total: unremitted.total, count: unremitted.n, countedAsBranchCash: false },
      pendingApproval: pending.n,
      formula: 'finOpsCashMovement = receiptsOther + finesCollected + depositsReceived + remittancesReceived + transfersInCash - payments - refunds - transfersOutCash. Add loan repayments, opening cash and counted cash from the drawer reports. Unremitted collections, bank balances and transfers-as-income are excluded by definition.',
    };
  }

  /** Client deposit liability: sub-ledger detail and totals, compared with the ledger account. */
  async depositLiability(tenantId: number, f: ReportFilters & { clientId?: number }) {
    const detail = await this.dataSource.query(
      `SELECT d.id, d.client_id, d.status, d.amount_received, d.amount_allocated, d.amount_refunded,
              (d.amount_received - d.amount_allocated - d.amount_refunded) AS available, d.received_at
         FROM client_deposits d
        WHERE d.tenant_id = $1 AND d.status <> 'REVERSED' AND ($2::int IS NULL OR d.client_id = $2)
        ORDER BY d.received_at DESC LIMIT 500`,
      [tenantId, f.clientId ?? null],
    );
    const [tot] = await this.dataSource.query(
      `SELECT COALESCE(SUM(amount_received),0)::text AS received, COALESCE(SUM(amount_allocated),0)::text AS allocated,
              COALESCE(SUM(amount_refunded),0)::text AS refunded,
              COALESCE(SUM(amount_received - amount_allocated - amount_refunded),0)::text AS awaiting_allocation
         FROM client_deposits WHERE tenant_id = $1 AND status <> 'REVERSED'`,
      [tenantId],
    );
    const [ledger] = await this.dataSource.query(
      `SELECT COALESCE(SUM(-current_balance),0)::text AS ledger_liability FROM fin_accounts
        WHERE tenant_id = $1 AND subtype = 'CLIENT_DEPOSIT_LIABILITY'`,
      [tenantId],
    );
    return {
      totals: tot, ledgerLiability: ledger.ledger_liability, detail,
      note: 'Ledger liability = deposits received - refunds. Allocations to loans are tracked in the sub-ledger and are not journalled until the accountant confirms the down-payment account, so (ledger - awaitingAllocation) equals the allocated total.',
    };
  }

  async unremitted(tenantId: number, f: ReportFilters & { overdueDays?: number }) {
    const days = Number.isInteger(f.overdueDays) && (f.overdueDays as number) >= 0 ? (f.overdueDays as number) : 3;
    const rows = await this.dataSource.query(
      `SELECT c.id, c.officer_id, c.collection_date, c.amount, c.status, c.remittance_id, c.reference, c.collection_type,
              (CURRENT_DATE - c.collection_date) AS age_days, ((CURRENT_DATE - c.collection_date) > $3) AS overdue
         FROM field_collections c
        WHERE c.tenant_id = $1 AND c.status IN ('HELD','IN_BATCH') AND ($2::int IS NULL OR c.branch_id = $2)
        ORDER BY c.collection_date`,
      [tenantId, f.branchId ?? null, days],
    );
    return { overdueAfterDays: days, note: 'The overdue threshold is a parameter, not an approved company policy.', rows };
  }

  async remittanceDiscrepancies(tenantId: number, f: ReportFilters) {
    const { from, to } = this.range(f);
    return this.dataSource.query(
      `SELECT b.id, b.officer_id, b.received_by_id, b.total_amount AS declared, b.actual_amount AS received, b.variance, b.explanation, b.completed_at
         FROM remittance_batches b
        WHERE b.tenant_id = $1 AND b.status = 'COMPLETED' AND b.variance > 0
          AND b.completed_at::date BETWEEN $2::date AND $3::date AND ($4::int IS NULL OR b.branch_id = $4)
        ORDER BY b.completed_at DESC`,
      [tenantId, from, to, f.branchId ?? null],
    );
  }

  async transfers(tenantId: number, f: ReportFilters) {
    const { from, to } = this.range(f);
    return this.dataSource.query(
      `SELECT t.id, t.txn_date, t.amount, t.status, t.from_drawer_id, t.to_drawer_id, t.from_account_id, t.to_account_id,
              t.reference, t.created_by_id, t.approved_by_id, t.reversal_of_id
         FROM fin_transactions t
        WHERE t.tenant_id = $1 AND t.type = 'TRANSFER' AND t.txn_date BETWEEN $2::date AND $3::date
          AND ($4::int IS NULL OR t.branch_id = $4) AND ($5::text IS NULL OR t.status = $5)
        ORDER BY t.txn_date DESC, t.id DESC`,
      [tenantId, from, to, f.branchId ?? null, f.status ?? null],
    );
  }

  async incomeByCategory(tenantId: number, f: ReportFilters) {
    const { from, to } = this.range(f);
    return this.dataSource.query(
      `SELECT c.code, c.name, c.on_behalf, SUM(t.amount * CASE WHEN t.reversal_of_id IS NULL THEN 1 ELSE -1 END)::text AS net
         FROM fin_transactions t LEFT JOIN fin_categories c ON c.id = t.category_id
        WHERE t.tenant_id = $1 AND t.type IN ('MONEY_IN','OTHER','FINE') AND t.txn_date BETWEEN $2::date AND $3::date
          AND ((t.reversal_of_id IS NULL AND t.status IN ('POSTED','REVERSED')) OR (t.reversal_of_id IS NOT NULL AND t.status = 'POSTED'))
          AND ($4::int IS NULL OR t.branch_id = $4) AND ($5::int IS NULL OR t.category_id = $5)
        GROUP BY c.code, c.name, c.on_behalf ORDER BY c.code NULLS LAST`,
      [tenantId, from, to, f.branchId ?? null, f.categoryId ?? null],
    );
  }

  async statusSummary(tenantId: number, f: ReportFilters) {
    const { from, to } = this.range(f);
    return this.dataSource.query(
      `SELECT status, type, COUNT(*)::int AS n, SUM(amount)::text AS total FROM fin_transactions
        WHERE tenant_id = $1 AND txn_date BETWEEN $2::date AND $3::date AND ($4::int IS NULL OR branch_id = $4)
        GROUP BY status, type ORDER BY status, type`,
      [tenantId, from, to, f.branchId ?? null],
    );
  }

  /**
   * Integrity reconciliation of the financial-operations layer against the ledger. Read-only: it reports exceptions,
   * it never corrects them (corrections go through approved reversals or adjustments).
   */
  async reconcile(tenantId: number) {
    const checks: { name: string; ok: boolean; count: number; sample: unknown[] }[] = [];
    const add = async (name: string, sql: string): Promise<void> => {
      const rows: unknown[] = await this.dataSource.query(sql, [tenantId]);
      checks.push({ name, ok: rows.length === 0, count: rows.length, sample: rows.slice(0, 20) });
    };

    await add('Posted transactions without a journal (excluding drawer-to-drawer transfers)',
      `SELECT id, type, amount, reference FROM fin_transactions
        WHERE tenant_id = $1 AND status IN ('POSTED','REVERSED') AND journal_id IS NULL
          AND NOT (type = 'TRANSFER' AND from_drawer_id IS NOT NULL AND to_drawer_id IS NOT NULL)`);
    await add('Transactions approved by their own creator',
      `SELECT id, type, amount, reference FROM fin_transactions
        WHERE tenant_id = $1 AND approved_by_id IS NOT NULL AND approved_by_id = created_by_id`);
    await add('Posted journals that do not balance',
      `SELECT j.id, j.reference, SUM(l.debit) AS debit, SUM(l.credit) AS credit
         FROM fin_journals j JOIN fin_journal_lines l ON l.journal_id = j.id
        WHERE j.tenant_id = $1 AND j.status IN ('POSTED','REVERSED')
        GROUP BY j.id, j.reference HAVING SUM(l.debit) <> SUM(l.credit)`);
    await add('Account balances that differ from the sum of their posted lines',
      `SELECT a.id, a.code, a.current_balance, COALESCE(s.net,0) AS from_lines
         FROM fin_accounts a
         LEFT JOIN (SELECT l.account_id, SUM(l.debit - l.credit) AS net
                      FROM fin_journal_lines l JOIN fin_journals j ON j.id = l.journal_id
                     WHERE j.tenant_id = $1 AND j.status IN ('POSTED','REVERSED') GROUP BY l.account_id) s ON s.account_id = a.id
        WHERE a.tenant_id = $1 AND a.current_balance <> COALESCE(s.net,0)`);
    await add('Deposits whose amounts do not reconcile to their receipt',
      `SELECT d.id, d.amount_received, d.amount_allocated, d.amount_refunded FROM client_deposits d
        WHERE d.tenant_id = $1 AND d.status <> 'REVERSED' AND d.amount_allocated + d.amount_refunded > d.amount_received`);
    await add('Deposits without a posted receiving transaction',
      `SELECT d.id, d.client_id, d.amount_received FROM client_deposits d
         LEFT JOIN fin_transactions t ON t.id = d.fin_txn_id
        WHERE d.tenant_id = $1 AND (t.id IS NULL OR t.status NOT IN ('POSTED','REVERSED'))`);
    await add('Collections marked REMITTED without a completed remittance',
      `SELECT c.id, c.amount, c.remittance_id FROM field_collections c
         LEFT JOIN remittance_batches b ON b.id = c.remittance_id AND b.status = 'COMPLETED'
        WHERE c.tenant_id = $1 AND c.status = 'REMITTED' AND b.id IS NULL`);
    await add('Remittances whose received amount does not match the posted transaction',
      `SELECT b.id, b.actual_amount, t.amount FROM remittance_batches b
         JOIN fin_transactions t ON t.id = b.fin_txn_id
        WHERE b.tenant_id = $1 AND b.status = 'COMPLETED' AND b.actual_amount <> t.amount`);
    await add('Pending transactions older than 3 days',
      `SELECT id, type, amount, created_at FROM fin_transactions
        WHERE tenant_id = $1 AND status = 'PENDING_APPROVAL' AND created_at < now() - interval '3 days'`);

    return { ranAt: new Date().toISOString(), ok: checks.every((c) => c.ok), checks };
  }
}
