# Phase A fixes — G6 (tenant isolation) and G13 (destructive legacy paths)
Status: IMPLEMENTED BUT UNVERIFIED. Syntax-checked only (tsc parse, no type resolution). Not built, not run, no tests executed — this environment has no packages or database.

## G13 — legacy destructive loan code (loans.service.ts)
- Removed `editLoanDetails()` (deleted all payments, allocations and schedule, then replayed). Zero callers: the `PATCH :id/edit-details` route already used `safeRestructureLoan`.
- Removed the old `rescheduleLoan(id, startDateStr, user)` service method (hard-deleted schedule rows). Zero callers: the `:id/reschedule` route uses `safeRestructureLoan`.
- **Real bug fixed in `backdateLoan`:** its guard `notes != 'Historical import'` is NULL for a payment with no notes, so a real payment with empty notes was not counted and would then be deleted by the "clear existing payments" step. Now `notes IS DISTINCT FROM 'Historical import'`.
- Still present by design: `backdateLoan` deletes only payments marked 'Historical import' after refusing when any real payment exists; `persistSchedule` deletes schedule rows only for new loans. Recommend replacing both with versioned, non-destructive equivalents in Phase 1.

## G6 — tenant isolation
Finding: `TenantMiddleware` and `TenantSubscriber` are never registered, and registering the middleware would do nothing because it runs before the JWT guard sets `req.user`. Isolation therefore depends on every service filtering by tenant. A scan found real gaps, now fixed:
- **Bikes:** `findOne`, `update`, `hardDelete`, `setMaintenance` looked up by id only, so an admin of tenant A could read, edit, delete or put into maintenance a bike of tenant B. All now scoped by the caller's tenant; `create-bike-loan` passes the tenant too.
- **Alerts (schedules):** list, summary, mark-read, resolve and **mark-all-read** had no tenant filter (mark-all-read marked every tenant's alerts read). All now scoped through the alert's loan tenant; single-alert actions return 404 outside scope.
Not yet reviewed (open): `users` change-password route, other services not listed by the scan heuristic (it only caught handlers with no tenant reference). A full per-endpoint cross-tenant test suite is required in Phase 6.

## Tests that must be run (not run here)
1. As tenant A admin: GET/PATCH/DELETE `/bikes/:id` of a tenant B bike -> 404.
2. Tenant A mark-all-read leaves tenant B alerts unread; summary counts only own tenant.
3. `PATCH /loans/:id/edit-details` and `/reschedule` still work (they never used the removed methods).
4. Backdate a loan that has a real payment with NULL notes -> refused.
5. Superadmin (no tenant) still sees all bikes/alerts.

## G12 (reversal vs superseded schedule) and G15
Not changed. G12 needs the Loan 50 data and a design decision; G15 (builds/migration/tests) is blocked on a machine with packages and a database.
