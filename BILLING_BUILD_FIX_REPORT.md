# Bingo Vintage — Subscription Billing Build Fix Report

**Date:** 2026-12-28  
**Environment verified:** Node.js available; `npm ci` + `nest build` executed locally

## Root cause

Railway failed at:

```
src/modules/subscription-billing/subscription.service.ts:174:11
error TS2322: Type 'string' is not assignable to type 'SubscriptionStatus'.
```

**Actual cause:** `CreateSubscriptionDto.status` and `UpdateSubscriptionDto.status` were declared as TypeScript type `string` (only constrained at runtime by `@IsIn(...)`). Assigning `dto.status` to a variable typed as `SubscriptionStatus` therefore failed compile-time type checking.

This was a **DTO typing defect**, not a business-logic defect in subscription lifecycle, payments, or tenant suspension.

## Correction (no unsafe casts, no weakened validation)

1. **`create-subscription.dto.ts`**
   - Import authoritative `SubscriptionStatus` / `SubscriptionFrequency` from the entity.
   - Introduce `CreateSubscriptionStatus = Extract<SubscriptionStatus, 'DRAFT' | 'PENDING_ACTIVATION' | 'ACTIVE'>`.
   - Type `status?: CreateSubscriptionStatus` (still validated with `@IsIn`).

2. **`update-subscription.dto.ts`**
   - Introduce `UpdateSubscriptionStatus = Extract<SubscriptionStatus, 'DRAFT' | 'ACTIVE' | 'CANCELLED' | 'EXPIRED'>`.
   - Type `status?: UpdateSubscriptionStatus`.

3. **`subscription.service.ts`**
   - Create path: `const status: SubscriptionStatus = dto.status ?? 'ACTIVE';` — legal because DTO status is already a subset of `SubscriptionStatus`.
   - Update path: `sub.status = dto.status` when defined — same reason.
   - **No** `as SubscriptionStatus` on arbitrary strings.
   - **No** widening of status unions to unrestricted `string`.
   - **No** change to payment allocation, suspension, reactivation, or partial-payment rules.

## Modified files

| File | Change |
|------|--------|
| `backend/src/modules/subscription-billing/dto/create-subscription.dto.ts` | Proper status/frequency types from entity |
| `backend/src/modules/subscription-billing/dto/update-subscription.dto.ts` | Proper status/frequency types from entity |
| `backend/src/modules/subscription-billing/subscription.service.ts` | Status assignment uses typed DTO (no unsafe cast) |

## Build verification (actually executed)

```
$ npm ci --include=dev --ignore-scripts
added 710 packages

$ npm run build
> nest build
(exit code 0)

$ ls dist/src/main.js
dist/src/main.js   # EXISTS
```

**Result: backend compiles successfully.**

## Test results (actually executed)

```
$ npx jest src/modules/subscription-billing/billing-date.util.spec.ts
PASS  (9 tests)
  clamps day 31 in February (non-leap)
  clamps day 31 in February (leap)
  builds due date for month
  computes monthly next due
  computes quarterly next due
  handles month-end transition Jan 31 → Feb
  grace 0 ends at due end-of-day
  formatCountdown shows Overdue for past
  countdownSeconds negative when past

Test Suites: 1 passed
Tests:       9 passed
```

Broader suite: project jest config notes that jest/ts-jest are intentionally not in package.json (to avoid Railway lockfile mismatch). Full e2e not run (requires live PostgreSQL).

## Railway start command compatibility

Configured start: `npm run migration:run:prod && node dist/src/main`

Confirmed after build:
- `dist/src/main.js` is produced by `nest build` (matches `node dist/src/main`).
- `migration:run:prod` still points at `dist/data-source` (unchanged; also emitted under `dist/`).

## Behaviour preserved

- Subscription create/activate defaults to ACTIVE when status omitted.
- Create still cannot set OVERDUE/SUSPENDED/etc. via DTO (Extract subset).
- Update cannot set payment lifecycle states via admin terms endpoint (Extract subset).
- Suspension/reactivation still only via BillingAccessService (not DTO status).
- Partial payment still does not auto-reactivate suspended orgs.
- Payment reversals and allocations unchanged.

## Remaining deployment risks

1. First deploy must run migration `1700000000047` successfully against the target DB.
2. Existing tenants are not auto-subscribed (by design).
3. Full integration tests against a live DB were not run in this environment.
4. Do not point this package at production until independent review.

## Deliverable

`bingo_vintage_subscription_billing_complete.zip` — full corrected codebase.
