# Bingo Vintage — Organisation Subscription Billing  
## Delivery Report (Stage G)

**Date:** 2026-12-28  
**Scope:** Automated client billing, subscriptions, reminders, payment recording, renewal, and overdue access suspension.

---

### Repository baseline
- Starting archive: `bingo_vintage3.zip`
- Existing stack preserved: NestJS + TypeORM + PostgreSQL, Next.js 14 App Router, Super Admin, Module Control commercial status, Audit, Notifications, Kampala timezone helpers, JWT auth.

### Existing functionality reused
- `SuperAdminGuard`, Super Admin layout/nav, audit log entity
- `ModuleControlService` / `TenantModuleEntitlement.commercialStatus` (`SUSPENDED` / `ACTIVE`)
- `tenants.is_active` activation/deactivation path
- `NotificationsService.notifyAdmins`
- `ColumnNumericTransformer`, `kampala-time` utilities
- `@nestjs/schedule` + advisory locking pattern for multi-instance safety
- JWT strategy / login validation extended (not replaced)

### New backend files
| Path | Purpose |
|------|---------|
| `backend/src/modules/subscription-billing/entities/*.ts` | Subscription, invoice, payment, allocation, reminder entities |
| `backend/src/modules/subscription-billing/billing-date.util.ts` | Kampala due dates, grace, countdown, month clamping |
| `backend/src/modules/subscription-billing/subscription.service.ts` | Configure, list, dashboard, invoice issue, outstanding |
| `backend/src/modules/subscription-billing/subscription-payment.service.ts` | Record/allocate/reverse payments, renewal, credit |
| `backend/src/modules/subscription-billing/billing-access.service.ts` | Auto/manual suspend & reactivate; JWT eligibility helper |
| `backend/src/modules/subscription-billing/reminder.service.ts` | Idempotent reminder claim & dispatch |
| `backend/src/modules/subscription-billing/jobs/billing-scheduler.job.ts` | Cron: overdue/suspend (30m), reminders (hourly) |
| `backend/src/modules/subscription-billing/subscription-billing.controller.ts` | Super Admin + client `/billing/me` APIs |
| `backend/src/modules/subscription-billing/subscription-billing.module.ts` | Module wiring |
| `backend/src/modules/subscription-billing/dto/*.ts` | Validation DTOs |
| `backend/src/modules/subscription-billing/billing-date.util.spec.ts` | Unit tests for date logic |
| `backend/database/migrations/1700000000047-OrganisationSubscriptionBilling.ts` | Schema migration |

### Modified backend files
| Path | Change |
|------|--------|
| `backend/src/app.module.ts` | Registered `SubscriptionBillingModule` |
| `backend/src/modules/auth/strategies/jwt.strategy.ts` | Loads `tenants.is_active`; blocks operational tokens when organisation suspended |
| `backend/src/modules/auth/auth.service.ts` | Login rejects suspended organisations (non-superadmin) |

### New frontend files
| Path | Purpose |
|------|---------|
| `frontend/src/app/superadmin/billing/page.tsx` | Dashboard + subscription table + countdown |
| `frontend/src/app/superadmin/billing/configure/page.tsx` | Configure subscription terms |
| `frontend/src/app/superadmin/billing/tenant/[tenantId]/page.tsx` | Full profile, record payment, suspend/reactivate |
| `frontend/src/app/dashboard/billing/page.tsx` | Client read-only billing view |

### Modified frontend files
| Path | Change |
|------|--------|
| `frontend/src/app/superadmin/layout.tsx` | Nav item **Billing** |
| `frontend/src/lib/api/superadmin.ts` | Billing API methods |

### API endpoints
**Super Admin** (`JwtAuthGuard` + `SuperAdminGuard`):
- `GET /superadmin/billing/dashboard`
- `GET /superadmin/billing/subscriptions`
- `GET /superadmin/billing/subscriptions/tenant/:tenantId`
- `GET /superadmin/billing/subscriptions/:id`
- `POST /superadmin/billing/subscriptions`
- `PATCH /superadmin/billing/subscriptions/:id`
- `POST /superadmin/billing/payments`
- `POST /superadmin/billing/payments/:id/reverse`
- `POST /superadmin/billing/subscriptions/:id/suspend`
- `POST /superadmin/billing/subscriptions/:id/reactivate`

**Client** (`JwtAuthGuard`, tenant-scoped):
- `GET /billing/me`

### Scheduled jobs
- Every 30 minutes: mark overdue invoices, suspend past-grace unpaid orgs (advisory lock).
- Hourly: claim & send due reminders (idempotent; failures do not touch billing state).

### Billing lifecycle behaviour
1. Super Admin configures terms → first invoice issued + reminders scheduled.
2. Countdown computed live from `next_due_at` (not stored as countdown).
3. Reminders fire at configured offsets (default 7/3/1/0 days).
4. Payment recording: validates duplicate transaction refs, allocates FIFO (or to specific invoice), supports partials and overpayment credit.
5. Full settlement → paid-through updated, next invoice generated once (idempotent), status ACTIVE.
6. Past grace with outstanding → auto suspend: `subscription.status=SUSPENDED`, `tenants.is_active=false`, module commercial status `SUSPENDED`, audit + notify.
7. JWT + login reject operational access while suspended; sessions not restored on reactivate — fresh login required.
8. Qualifying payment after suspend → reactivate through existing access paths.

### Permissions & security
- All mutating billing endpoints Super Admin only.
- Client view is read-only and tenant-scoped.
- Audit trail on configure, pay, reverse, suspend, reactivate.
- No destructive rewrite of historical payment rows; reversals are explicit.

### Tests
| Area | Status |
|------|--------|
| Date util unit tests (`billing-date.util.spec.ts`) | **Implemented** (run with project test runner) |
| Backend build | **Not runtime-verified** in this environment (no full `node_modules` / DB) |
| Frontend build | **Not runtime-verified** |
| Integration / E2E lifecycle | **Not runtime-verified** — requires migrated DB + running API |
| Loan flows regression | Unchanged by design; not executed here |

### Known limitations
- Email channel for reminders is not wired (in-app via existing Notifications; SMS module exists but not auto-invoked for billing in this pass).
- Settlement arrangements / authorised extensions UI is API-ready via manual suspend/reactivate + notes; dedicated “settlement arrangement” entity not added.
- Export/report download endpoints not implemented in this pass.
- Client nav entry for Billing depends on existing dashboard navigation patterns (page is available at `/dashboard/billing`).
- Partial payment never auto-reactivates a suspended org (by design).

### Environment / deployment
1. **Do not** run against production without review.
2. Apply migration:  
   `npm run migration:run` (backend) or `migration:run:prod` after build.
3. No new required secrets; uses existing `JWT_SECRET`, `DATABASE_URL`.
4. Ensure `@nestjs/schedule` remains enabled (already in AppModule).
5. After deploy, configure subscriptions for tenants via Super Admin → Billing; existing tenants are **not** auto-assigned amounts/due dates.

### Distinction summary
| Item | State |
|------|--------|
| Implemented | Yes — entities, migration, services, jobs, APIs, Super Admin + client UI, access integration |
| Built successfully | Not verified in this sandbox |
| Unit tested | Date utilities written |
| Integration tested | Not executed |
| Runtime verified | Not executed |
| Remaining manual steps | Run migrations on target DB; smoke-test lifecycle; optionally add Billing link in client dashboard nav if not auto-discovered |

---

**Goal achieved in code:** Administrator configures payment terms once; the system manages the billing calendar, reminders, payment records, renewal, and overdue access enforcement automatically, integrated with existing tenant and module access control.
