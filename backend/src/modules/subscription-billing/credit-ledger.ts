import { EntityManager } from 'typeorm';
import { ConflictException } from '@nestjs/common';
import { OrganisationSubscription } from './entities/organisation-subscription.entity';

export const cents = (value: number | string | null | undefined): number =>
  Math.round((Number(value ?? 0) + Number.EPSILON) * 100);

export const total = (lots: Map<number | null, number>): number => {
  let sum = 0;
  for (const value of lots.values()) sum += value;
  return sum;
};

/** Returns remaining credit lots in creation order, preserving payment lineage. */
export async function creditLots(
  em: EntityManager,
  subscriptionId: number,
): Promise<Map<number | null, number>> {
  const rows: Array<{ payment_id: number | null; available_cents: string | number }> =
    await em.query(
      `SELECT payment_id, ROUND(SUM(amount) * 100)::bigint AS available_cents,
              MIN(created_at) AS first_created_at
         FROM subscription_credit_movements
        WHERE subscription_id = $1
        GROUP BY payment_id
       HAVING ROUND(SUM(amount) * 100) > 0
        ORDER BY MIN(created_at) ASC, payment_id ASC NULLS FIRST`,
      [subscriptionId],
    );
  return new Map(rows.map((row) => [
    row.payment_id === null ? null : Number(row.payment_id),
    Number(row.available_cents),
  ]));
}

/** Ensures the persisted credit summary agrees with the immutable movement ledger. */
export async function assertLedgerMatches(
  em: EntityManager,
  subscription: OrganisationSubscription,
): Promise<void> {
  const rows = await em.query(
    `SELECT COALESCE(ROUND(SUM(amount) * 100), 0)::bigint AS ledger_cents
       FROM subscription_credit_movements
      WHERE subscription_id = $1`,
    [subscription.id],
  );
  const ledgerCents = Number(rows[0]?.ledger_cents ?? 0);
  const summaryCents = cents(subscription.unappliedCredit);
  if (ledgerCents !== summaryCents) {
    throw new ConflictException(
      `Subscription credit ledger mismatch (ledger=${ledgerCents} cents, summary=${summaryCents} cents). Manual reconciliation is required.`,
    );
  }
}
