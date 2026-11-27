# Review of `bingo_vintage_phases_fixed.zip` and hardening applied
Reviewed 20 Nov 2026 by code reading. NOTHING was built, migrated or run against a database (no packages, no Postgres here).
The package's own `PHASE_STATUS.md` says "Phases A–4 ✅, Phase 5 core complete". The code does not support that claim.

## Findings (before my changes)
| # | Sev | Finding | Evidence |
|---|---|---|---|
| F1 | CRITICAL | New controllers (financial-operations, reservations, recovery, notifications, attachments) had only `JwtAuthGuard`: any logged-in user, e.g. a cashier, could receive money, refund deposits, hand over bikes, open recovery cases | `@UseGuards(JwtAuthGuard)` only |
| F2 | CRITICAL | `POST /financial-operations/receive` took `postImmediately` from the request body: the creator posted their own money movement and changed a drawer balance, no second approver | controller + `receiveMoney` |
| F3 | CRITICAL | Drawer `add/deduct` never check tenant, branch, open status or funds: a drawer id from another tenant could be credited or debited | cash-drawers.service.ts:315-329 |
| F4 | CRITICAL | `attachFinancing` forced ANY loan (even ACTIVE with payments, COMPLETED, another client's) to `APPROVED_PENDING_DELIVERY` | reservations.service.ts |
| F5 | CRITICAL | `handoverAndActivate` set loans ACTIVE with NO repayment schedule (the code comment says "caller must ensure schedule exists"), accepted `PENDING_APPROVAL` loans (bypassing loan approval), wrote no disbursement | reservations.service.ts |
| F6 | HIGH | Deposit record created when the receipt was only PENDING; it could be allocated or refunded (cash deducted) before any money was posted | `receiveMoney` |
| F7 | HIGH | Journal `post()` auto-approved with the poster as approver (maker-checker bypass); balances moved with floating-point `Number()` increments | journal-poster.service.ts |
| F8 | HIGH | Double-entry layer has no database enforcement: nothing stops an unbalanced or later-edited posted journal; no tenant-consistent FKs; no unique reference or source; no D1 account-confirmation gate; `current_balance` is a second stored balance | migration 037 |
| F9 | HIGH | Not implemented at all: transfers, field collections, remittances, reconciliation, financial reports, transaction approval, journals for any financial operation, deposit refund approval (D3). Tables/entities exist, no service methods | financial-operations.service.ts |
| F10 | MEDIUM | Attachments: no upload and no storage integration; client supplies `storageKey`; no ownership validation | attachments.controller.ts |
| F11 | MEDIUM | Their new specs re-declare the logic inside the spec file (`assertBalanced` copy) and never import production code, so they cannot fail when the real code breaks | test/journal-balance.spec.ts, fin-ops-integrity.spec.ts |
| F12 | MEDIUM | My G6/G13 fixes (bike and alert tenant isolation, destructive legacy loan code, backdate NULL-notes bug) were absent from this package | loans/bikes/schedules services |
| F13 | LOW | Frontend Fin Ops page defaulted "Post immediately" to checked | financial-ops/page.tsx |
Recovery service (308 lines) and migrations 041-043 were NOT reviewed in depth.

## Changes made in this package (all UNVERIFIED at runtime)
1. Re-applied G6/G13 fixes (bikes + alerts tenant scoping, removed `editLoanDetails` and legacy `rescheduleLoan`, `IS DISTINCT FROM` backdate guard) and the typed loan-page schedule mapper (A1).
2. F1: `PermissionGuard` + `@RequirePermission` on every route of the five controllers, using the permission codes their migrations already seed (admin/superadmin hold them; other roles need explicit grants, D5).
3. F2/F6/F3: `receiveMoney` now always creates `PENDING_APPROVAL`; new `POST /financial-operations/transactions/:id/approve` and `/reject` (permission `financial_operations.approve`, approver must differ from creator); deposit and drawer movement happen only at approval, in one transaction; drawer is locked and must belong to the tenant, be open, and (outflows) hold the funds. Amounts validated to 2 decimals, dates not future, client must belong to the tenant.
4. Deposit allocation: loan must be in the tenant and the same client; audit records for allocate and refund. Refund now requires a drawer, a 10+ character reason, an existing open drawer with funds. (Still posts without a second approver: D3 gap, below.)
5. F4/F5: attach-financing only accepts a loan awaiting approval, same client, not already attached elsewhere; handover requires `APPROVED_PENDING_DELIVERY`, same client, a RESERVED bike in the tenant, and an existing live schedule, otherwise it refuses.
6. F7: journals need `POST /finance/journals/:id/approve` by a second user before `post`; posting re-validates balance with integer minor units and updates account balances with exact SQL numeric.
7. Frontend: removed the "Post immediately" checkbox; Approve/Reject buttons for pending rows (hidden from the creator).
8. New real unit test `backend/test/journal-validation.spec.ts` that imports production code: 10 assertions, run here with a minimal jest-compatible shim: 10 passed, 0 failed. (jest itself is not installed in the project; see below.)
9. Parse-checked 43 backend files and the 3 changed frontend files with tsc: no syntax errors. This is NOT a type check or a build.
NOTE: my earlier "syntax checks" in this chat were invalid (tsc refused to run without `--ignoreConfig` and my filter hid that). Re-run now correctly.

## Still open (not done)
- Database enforcement for journals (balance at commit, immutable posted lines, status machine, tenant FKs, unique source/reference) and D1 account confirmation: designed (my Phase 1 migration draft), not applied here. Needs migration 044.
- Transfers, field collections, remittances, reconciliation, reports, journals for each operation, refund approval (D3), reversal of financial transactions.
- Schedule generation / re-dating at activation, disbursement ledger entry, deposit-allocation requirement at handover, cancellation deposit settlement.
- Recovery module and migrations 041-043 review; real attachment upload with private storage; notification producers.
- `jest`, `ts-jest`, `@types/jest` are not in backend/package.json and there is no jest config, so none of the specs run until added (`npm i -D jest ts-jest @types/jest`, then a jest config). Adding them needs network to update the lockfile.

## Deployment readiness
Safe for database-copy testing only. NOT safe for production: nothing has been built or run, migrations 037-043 have never been executed, and the open items above affect money.
