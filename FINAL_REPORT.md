# Bingo Vintage – completion report (applied on the deployed repo, bingo_vintage7.zip, commit v26)

Nothing here was built, type-checked, run against Postgres or deployed. This environment has no npm and no database.
Evidence available: syntax-only parse check of every changed file, and two pure specs run with a small jest shim.

## VERIFIED (executed)
- `backend/test/fin-journal-mapping.spec.ts`: 14 assertions pass (journal lines per operation, balanced, mirror for reversals). Run through a shim, not real jest.
- `backend/test/attachments-mime.spec.ts`: 2 pass (magic-byte detection).
- All changed `.ts/.tsx` files parse without syntax errors (not a type check).

## IMPLEMENTED BUT UNVERIFIED (needs build + staging DB)
- Tenant isolation: password-reset list/approve scoped to tenant (already in your repo, identical); loan approve/reject scoped to tenant; rejected loan releases bike.
- Bike double-issue guard (row lock + live-loan check, ignores recovered bikes).
- Migration `1700000000046-LedgerIntegrityAndAccountConfirmation` (renumbered from 044, which your repo now uses): account confirmation, journal state/balance/immutability triggers, maker-checker CHECKs (NOT VALID), field collection / remittance / deposit / recovery / attachment columns, new permissions. Never applied anywhere.
- Financial Operations: refund approval, transfers, reversal, field collections + remittances, journals per operation, reports, 9-check reconciliation, notifications.
- Reservations: handover (schedule regenerated from handover date, deposit required, acknowledgement), cancellation (reason, deposit released).
- Recovery: strict lifecycle, authoriser != opener, release to stock, frozen-at-open figures.
- Attachments: private bytea storage, 5 MB, magic-byte type, audited, never deleted.
- Module guards (`ModuleEntitlementGuard` / `RequireModule`) re-applied to my rewritten fin-ops, recovery and reservations controllers.
- Frontend: Fin Ops tabs (transfers, field collections, reports, reconciliation, confirm chart), refund/reverse actions; Recovery and Reservations send real reasons/acknowledgements.

## NOT IMPLEMENTED / OPEN
- Chart of accounts stays UNCONFIRMED until an admin presses "Confirm chart of accounts" (D1). Fin Ops approvals fail with a clear message until then.
- Deposit allocation is not journalled (accountant must choose the account).
- Ordinary loan approval writes no disbursement ledger entry; handover does not invent one (owner decision).
- Attachments in Postgres, not private Supabase (D6 deviation).
- No partial remittances (excess refused, shortage stays with officer); no remittance/field-collection reversal; field collections limited to FINE / OTHER_INCOME.
- Overdue-remittance threshold is a parameter, not policy. G12 (reversal vs superseded schedule versions) not done.
- jest not in package.json (would break `npm ci`); `backend/jest.config.js` added, install `jest ts-jest @types/jest` to run specs.
- Existing self-referential specs left. Users change-password route and a full cross-tenant test suite not reviewed.
- Rename to another product and HZ hybrid not started.
- Bikes showing AVAILABLE though given out: cause unknown until `production_bike_status_check.sql` results are seen. Recovery "Cannot POST /api/recovery": likely an old backend deploy; check Railway deploy and migrations 041-043.

## Deploy order
1. Staging only. Back up the DB. 2. Apply overlay, build backend and frontend, fix any type errors. 3. Run migrations (046 after 044/045). 4. Confirm chart of accounts. 5. Run `npm i -D jest ts-jest @types/jest` and the specs. 6. Test the flows with two users. No production deploy until you authorise it.

## Static checks run on the repo after applying (no build possible here)
- All relative and `@/` imports and named imports across 557 backend/frontend files resolve. 0 real problems.
- Module wiring, constructor injection and cross-module method calls for every changed service: consistent.
- Every column in the changed entities exists in some migration (migration 046 adds the new ones).
- Fixed during this check: the loan detail page used `sched.rows`; the schedule mapper's field is `sched.schedules`. Corrected.
- Loan approval FOR UPDATE / outer-join error fixed (row locked alone, relations loaded after).

## Before deploying migration 046 (important)
Railway runs `npm run migration:run:prod` at start. Migration 046 creates unique indexes; if production already holds
duplicates the migration fails and the backend does not boot. Run `PREFLIGHT_046.sql` (read-only) first.
Queries 1 and 2 must return zero rows.
Once 046 is applied, rolling back to older code is unsafe (triggers and CHECKs now guard journals and transactions).

## Apply
1. Back up the database. 2. Unzip over the repo root (51 files, some replaced and some new; deletes nothing). 3. Commit and push to a STAGING environment first.
4. After deploy, as admin: Financial Operations > Reports > Confirm chart of accounts.

## Incident 2026-11-27 (first deploy attempt) and fix
Railway log: migration 1700000000046 failed with "value too long for type character varying(20)" on the permissions INSERT.
Cause: permissions.action is VARCHAR(20) with a CHECK allow-list (migration 038); my new actions ('manage_field_collections', 'confirm', 'transfer', 'reconcile', 'report', 'confirm_remittance') broke both.
Fix: actions now use existing verbs (approve/create/manage/view); the permission code (what the app checks) is unchanged.
Also fixed: finance_core.confirm_accounts and finance_core.approve_journal are now granted to admin/superadmin (they were created but not granted).
The migration runs in one transaction, so the failed attempt changed nothing. All earlier steps (columns, unique indexes, triggers) passed on the real production schema before the final insert failed.
Each new permission row was checked against the length and allow-list rules by script. Not yet re-run on a real database.
