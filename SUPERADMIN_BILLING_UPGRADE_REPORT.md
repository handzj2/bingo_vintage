# Bingo Vintage — Super Admin Billing Incremental Upgrade

## Base and scope

This package is based on the supplied current repository archive `bingo_vintage6.zip` and applies the Super Admin subscription-billing enhancement to that codebase.

Changes are confined to:
- Super Admin subscription-billing frontend pages/API helper.
- The existing subscription-billing backend module.
- The existing subscription dashboard aggregate service, updated only to expose currency-separated totals.

No borrower payment, loan, cashier, drawer, journal, branch workflow, or normal staff UI files were changed.

This is an incremental patch, not a rewrite. Existing billing services, payment allocation/reversal logic, notification outbox, permissions and entities are reused.

## Corrections made to the original upgrade package

1. Removed the invalid escaped single quotes from both replacement TSX pages.
2. Removed the UGX-to-USD relabelling. A stored UGX amount is displayed as UGX; USD amounts are displayed as USD.
3. New subscription configuration defaults to USD but starts with a blank amount. The old `150000` amount is no longer silently paired with USD.
4. Payment entry uses the configured subscription currency. Amount presets are currency-aware for USD and UGX; custom amounts remain available.
5. Super Admin dashboard financial KPIs now display currency-separated totals. The backend dashboard query groups expected, outstanding and collected totals by currency rather than presenting a mixed-currency total as USD.
6. Preserved existing tenant profile details including agreement reference, unapplied credit and countdown indicators.
7. Added audited metadata-only payment correction. It does not alter payment amount, currency, invoice allocations or credit allocation.
8. Verified that the existing Audit entity defines `old_values`, `new_values`, `reason`, `tenant_id` and other columns used by the new audit insert.
9. The metadata endpoint is inside the existing controller protected by `JwtAuthGuard` and `SuperAdminGuard`.

## Files included

### Frontend
- `frontend/src/app/superadmin/billing/page.tsx`
- `frontend/src/app/superadmin/billing/tenant/[tenantId]/page.tsx`
- `frontend/src/app/superadmin/billing/configure/page.tsx`
- `frontend/src/lib/api/superadmin.ts`

### Backend
- `backend/src/modules/subscription-billing/dto/record-payment.dto.ts`
- `backend/src/modules/subscription-billing/subscription-payment.service.ts`
- `backend/src/modules/subscription-billing/subscription-billing.controller.ts`
- `backend/src/modules/subscription-billing/subscription.service.ts`

## Financial safety behaviour

- Payment amount and currency are not editable through the metadata endpoint.
- Incorrect payment totals must use the existing reverse-and-re-record workflow.
- Metadata corrections require a reason and are written to the existing audit table in the same database transaction as the update.
- Reversed payments cannot be metadata-edited.
- Existing historical currency values are not rewritten or converted.
- Dashboard financial totals are grouped by currency in the new Super Admin UI.
- No migration is added or run.

## Validation performed in this workspace

- Inspected the current repository versions of all affected files before applying changes.
- Confirmed the new endpoint remains under the existing Super Admin controller guards.
- Confirmed the payment metadata method does not assign to payment amount or allocation records.
- Confirmed the existing Audit entity contains the columns used by the new audit insert.
- Confirmed the two upgraded TSX files no longer contain the invalid escaped-apostrophe sequences.
- Confirmed frontend API method references in the upgraded pages exist in `superadminApi`.
- Confirmed the configure form no longer defaults to amount `150000` with USD.

## Not performed / outstanding

- Frontend and backend compilation were not run because dependencies (`node_modules`) are not present in the supplied source archive.
- Automated tests, UI/API end-to-end tests and normal application regression tests were not run.
- No production database connection, migration, deployment or live record modification was performed.
- Isolated database validation is still required before production deployment.

## Apply instructions

1. Back up the working repository and review the included diff.
2. Apply the eight files to the matching paths in the current repository.
3. Install/use the repository's locked dependencies and run frontend and backend builds/tests in an isolated development environment.
4. Test existing UGX subscription records, new USD subscriptions, payment recording, metadata correction, reversal, invoice allocations, and dashboard totals across mixed currencies.
5. Do not deploy until the build, regression and isolated runtime checks pass.

This package is a source-level incremental upgrade only. It is not production-deployment approval.
