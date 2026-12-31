# Bingo Vintage — Subscription Billing Build Repair

## Scope
Repairs the missing subscription credit-ledger and coverage utility dependencies used by the existing subscription payment service. Registers the new entity with the existing SubscriptionBillingModule. No borrower payment, loan, cashier, drawer, or journal code was intentionally changed.

## Files added
- `backend/src/modules/subscription-billing/entities/subscription-credit-movement.entity.ts`
- `backend/src/modules/subscription-billing/credit-ledger.ts`
- `backend/src/modules/subscription-billing/coverage.util.ts`
- `backend/database/migrations/1700000000052-SubscriptionCreditMovementLedger.ts`

## Files modified
- `backend/src/modules/subscription-billing/subscription-billing.module.ts`

The previously prepared Super Admin billing upgrade files remain included.

## Credit-ledger behaviour
- Overpayment credit is represented by immutable movements linked to the originating payment where lineage exists.
- Credit application creates negative movements against the same originating payment lot.
- Payment reversal checks that the remaining unspent credit matches the payment's unallocated amount before reversing it.
- Existing `organisation_subscriptions.unapplied_credit` balances are migrated into unlinked `OPENING` credit lots. This preserves their value without inventing a payment source. Such opening credit cannot be removed by reversing an unrelated payment.
- A consistency check compares the movement ledger balance with the subscription summary before payment operations proceed.

## Migration warning
Migration `1700000000052-SubscriptionCreditMovementLedger` is additive and creates `subscription_credit_movements`, indexes it, and backfills existing positive unapplied-credit summaries as `OPENING` movements. It does not alter or delete existing subscription, invoice, payment, allocation, loan, or borrower records.

The backend's configured Railway start command runs pending migrations automatically. Production currently needs a verified backup/restore and an isolated migration test before deploying this package. Do not deploy this package to production until that gate is completed and approved.

## Validation status
- Source-level inspection: completed.
- Archive integrity: must be checked after packaging.
- Backend build: NOT VERIFIED in this environment. Dependency installation did not complete, so `nest build` could not be run after the repair.
- Frontend build: NOT RUN.
- Automated tests: NOT RUN.
- Database migration/runtime validation: NOT RUN.

This report deliberately does not claim the build or runtime tests passed.
