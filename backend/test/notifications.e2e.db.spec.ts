/**
 * Boots the real application and drives it over HTTP against a DISPOSABLE PostgreSQL database.
 * Runs only with NOTICE_E2E_DB set. It drops the public schema.
 */
import 'reflect-metadata';

const url = process.env.NOTICE_E2E_DB;
process.env.DATABASE_URL = url ?? '';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'e2e-only-secret';

import { execSync } from 'child_process';
import * as path from 'path';
import * as bcrypt from 'bcrypt';
import { NestFactory } from '@nestjs/core';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AllExceptionFilter } from '../src/common/filters/all-exception.filter';
import { ReminderService } from '../src/modules/subscription-billing/reminder.service';
import { BillingAccessService } from '../src/modules/subscription-billing/billing-access.service';
import { NoticeOutboxService } from '../src/modules/notifications/notice-outbox.service';
import { dueDeadlineInstant, toDateOnlyString } from '../src/modules/subscription-billing/billing-date.util';

const HOUR = 3_600_000;
const PASSWORD = 'Passw0rd!';

(url ? describe : describe.skip)('notifications end to end (real app, real PostgreSQL)', () => {
  let app: INestApplication;
  let db: DataSource;
  let base: string;
  let reminders: ReminderService;
  let access: BillingAccessService;
  let outbox: NoticeOutboxService;
  let superToken: string;
  let seq = 0;

  const q = (sql: string, p?: any[]) => db.query(sql, p);

  async function api(method: string, route: string, token?: string, body?: unknown) {
    const res = await fetch(`${base}/api${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json: any = await res.json().catch(() => null);
    return { status: res.status, body: json };
  }
  const login = (username: string) => api('POST', '/auth/login', undefined, { username, password: PASSWORD });
  const tokenOf = async (username: string) => {
    const r = await login(username);
    expect(r.status).toBe(201);
    return r.body.access_token as string;
  };
  const notices = async (token: string) => {
    const r = await api('GET', '/notifications/persistent', token);
    expect(r.status).toBe(200);
    return r.body as any[];
  };
  const ofType = (list: any[], type: string) => list.filter((n) => n.type === type);

  async function addUser(tenantId: number, username: string, role: string, active = true) {
    let [r] = await q(`SELECT id FROM roles WHERE tenant_id=$1 AND name=$2`, [tenantId, role]);
    if (!r) [r] = await q(`INSERT INTO roles (name,tenant_id,created_at,updated_at) VALUES ($2,$1,now(),now()) RETURNING id`, [tenantId, role]);
    const [branch] = await q(`SELECT id FROM branches WHERE tenant_id=$1 LIMIT 1`, [tenantId]);
    await q(
      `INSERT INTO users (username,email,password_hash,full_name,role_id,tenant_id,branch_id,is_active,must_change_password,created_at,updated_at)
       VALUES ($1,$2,$3,$1,$4,$5,$6,$7,false,now(),now())`,
      [username, `${username}@example.test`, await bcrypt.hash(PASSWORD, 4), r.id, tenantId, branch?.id ?? null, active],
    );
  }

  /**
   * A fresh organisation with a subscription due in `dueInDays`, configured through the real Super Admin API.
   * The organisation itself is inserted directly: POST /superadmin/tenants fails on a database built only from
   * the migrations (loan_products column mismatches, pre-existing and unrelated to notifications).
   */
  async function organisation(dueInDays: number, extra: Record<string, unknown> = {}) {
    const n = ++seq;
    const [t] = await q(
      `INSERT INTO tenants (name,slug,is_active,created_at,updated_at) VALUES ($1,$2,true,now(),now()) RETURNING id`,
      [`Test Org ${n}`, `test-org-${n}`],
    );
    const tenantId: number = t.id;
    await q(`INSERT INTO branches (tenant_id,name,location,is_active,created_at,updated_at) VALUES ($1,'Main','',true,now(),now())`, [tenantId]);
    await addUser(tenantId, `admin${n}`, 'admin');
    // Same grant migration 038 gives administrators
    await q(
      `INSERT INTO role_permissions (role_id,permission_code,tenant_id)
       SELECT id,'notification.view',tenant_id FROM roles WHERE tenant_id=$1 AND name='admin'`,
      [tenantId],
    );
    await addUser(tenantId, `manager${n}`, 'manager');
    await addUser(tenantId, `cashier${n}`, 'cashier');
    const due = toDateOnlyString(new Date(Date.now() + dueInDays * 24 * HOUR));
    const sub = await api('POST', '/superadmin/billing/subscriptions', superToken, {
      tenantId, amount: 100000, frequency: 'MONTHLY', startDate: toDateOnlyString(new Date()),
      firstDueDate: due, recurringDueDay: Number(due.slice(8)), ...extra,
    });
    expect(sub.status).toBe(201);
    const subId: number = sub.body.subscription.id;
    return {
      n, tenantId, subId, due, deadline: dueDeadlineInstant(due), invoiceId: sub.body.invoice.id as number,
      admin: `admin${n}`, manager: `manager${n}`, cashier: `cashier${n}`,
    };
  }
  type Org = Awaited<ReturnType<typeof organisation>>;
  const pay = async (o: Org, amount: number) => {
    const r = await api('POST', '/superadmin/billing/payments', superToken, {
      tenantId: o.tenantId, subscriptionId: o.subId, amount, paymentDate: toDateOnlyString(new Date()), method: 'CASH',
    });
    expect(r.status).toBe(201);
    return r.body;
  };
  const noticeRows = (tenantId: number, type: string) =>
    q(`SELECT * FROM notifications WHERE tenant_id=$1 AND type=$2 ORDER BY id`, [tenantId, type]);
  const failInserts = async () => {
    await q(`CREATE OR REPLACE FUNCTION e2e_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$ LANGUAGE plpgsql`);
    await q(`CREATE TRIGGER e2e_fail BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION e2e_fail()`);
  };
  const healInserts = () => q(`DROP TRIGGER IF EXISTS e2e_fail ON notifications`);

  beforeAll(async () => {
    // The chain cannot run on an empty database: 1670000000000 references tenants before it exists (pre-existing).
    execSync(
      `psql "${url}" -v ON_ERROR_STOP=1 -qc "DROP SCHEMA public CASCADE; CREATE SCHEMA public;
       CREATE TABLE migrations(id serial primary key, timestamp bigint not null, name varchar not null);
       INSERT INTO migrations(timestamp,name) VALUES (1670000000000,'AddExpenseAndReconciliationTables1670000000000');"`,
      { stdio: 'pipe' },
    );
    execSync('npm run migration:run', { cwd: path.join(__dirname, '..'), stdio: 'pipe', env: process.env });
    jest.spyOn(ThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    app = await NestFactory.create(AppModule, { logger: process.env.E2E_LOG ? ['error', 'warn'] : false });
    app.useGlobalFilters(new AllExceptionFilter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    db = app.get(DataSource);
    reminders = app.get(ReminderService, { strict: false });
    access = app.get(BillingAccessService, { strict: false });
    outbox = app.get(NoticeOutboxService, { strict: false });

    await addUser(0, 'root', 'superadmin');
    superToken = await tokenOf('root');
  }, 180_000);

  afterAll(async () => {
    await app?.close();
  });

  describe('reminders, overdue, restriction, payment, reversal, restoration', () => {
    let o: Org;
    let admin: string;
    let paymentId: number;
    let restrictionToken: string;

    beforeAll(async () => {
      o = await organisation(10);
      admin = await tokenOf(o.admin);
    });

    it('schedules the 48-hour and 24-hour reminders at exactly those instants', async () => {
      const rows = await q(`SELECT reminder_type t, scheduled_for s FROM subscription_reminders WHERE invoice_id=$1`, [o.invoiceId]);
      const at = (t: string) => rows.find((r: any) => r.t === t).s.getTime();
      expect(o.deadline.getTime() - at('H-48')).toBe(48 * HOUR);
      expect(o.deadline.getTime() - at('H-24')).toBe(24 * HOUR);
    });

    it('48-hour reminder: one notice to the administrator, none to other roles, stale reminders skipped', async () => {
      await reminders.processDueReminders(100, new Date(o.deadline.getTime() - 48 * HOUR + 60_000));
      await reminders.processDueReminders(100, new Date(o.deadline.getTime() - 48 * HOUR + 120_000));
      const list = await notices(admin);
      expect(ofType(list, 'BILLING_REMINDER').map((n) => n.title)).toEqual(['Subscription payment due in 48 hours']);
      expect(await notices(await tokenOf(o.manager))).toEqual([]);
      expect(await notices(await tokenOf(o.cashier))).toEqual([]);
      const skipped = await q(`SELECT reminder_type FROM subscription_reminders WHERE invoice_id=$1 AND status='SKIPPED'`, [o.invoiceId]);
      expect(skipped.map((r: any) => r.reminder_type)).toEqual(expect.arrayContaining(['D-7', 'D-3']));
    });

    it('24-hour reminder', async () => {
      await reminders.processDueReminders(100, new Date(o.deadline.getTime() - 24 * HOUR + 60_000));
      const titles = ofType(await notices(admin), 'BILLING_REMINDER').map((n) => n.title);
      expect(titles).toContain('Subscription payment due in 24 hours');
      expect(titles).toHaveLength(2);
    });

    it('closing a notice keeps the record, and refreshing or re-running jobs does not bring it back', async () => {
      const [first] = ofType(await notices(admin), 'BILLING_REMINDER').filter((n) => n.title.includes('48'));
      expect((await api('PATCH', `/notifications/${first.id}/dismiss`, admin)).status).toBe(200);
      await q(`UPDATE subscription_reminders SET status='PENDING' WHERE invoice_id=$1 AND reminder_type='H-48'`, [o.invoiceId]);
      await reminders.processDueReminders(100, new Date(o.deadline.getTime() - 48 * HOUR + 60_000));
      expect((await notices(await tokenOf(o.admin))).map((n) => n.id)).not.toContain(first.id);
      const [row] = await q(`SELECT dismissed_at FROM notifications WHERE id=$1`, [first.id]);
      expect(row.dismissed_at).not.toBeNull();
      const history = await api('GET', '/notifications', admin);
      expect(history.body.map((n: any) => n.id)).toContain(first.id);
    });

    it('overdue invoice and account restriction: one notice each however often the job runs', async () => {
      const after = new Date(o.deadline.getTime() + 60_000);
      // The job compares with its own clock argument, so simulate the deadline having passed
      await access.processOverdueAndSuspend(after);
      await access.processOverdueAndSuspend(after);
      expect(await noticeRows(o.tenantId, 'BILLING_OVERDUE')).toHaveLength(1);
      expect(await noticeRows(o.tenantId, 'BILLING_SUSPENDED')).toHaveLength(1);
      const [t] = await q(`SELECT is_active FROM tenants WHERE id=$1`, [o.tenantId]);
      expect(t.is_active).toBe(false);
    });

    it('refuses every role at sign-in with the real reason, and ends existing sessions the same way', async () => {
      for (const user of [o.admin, o.manager, o.cashier]) {
        const r = await login(user);
        expect(r.status).toBe(401);
        expect(r.body.message).toContain('payment is overdue');
        restrictionToken = r.body.restriction;
      }
      const existing = await api('GET', '/notifications/persistent', admin);
      expect(existing.status).toBe(401);
      expect(existing.body.restriction).toBeTruthy();
    });

    it('the restriction token answers with the current reason on every call and cannot sign in', async () => {
      for (let i = 0; i < 2; i++) {
        const r = await api('POST', '/auth/restriction-status', undefined, { token: restrictionToken });
        expect(r.body).toMatchObject({ valid: true, restricted: true, code: 'BILLING_OVERDUE' });
      }
      expect((await api('GET', '/auth/me', restrictionToken)).status).toBe(401);
      const forged = await api('POST', '/auth/restriction-status', undefined, { token: restrictionToken + 'x' });
      expect(forged.body).toEqual({ valid: false, restricted: false });
    });

    it('a wrong password reveals nothing about the restriction', async () => {
      const r = await api('POST', '/auth/login', undefined, { username: o.admin, password: 'wrong-password' });
      expect(r.body.message).toBe('Invalid credentials');
      expect(r.body.restriction).toBeUndefined();
    });

    it('part payment: confirmed, but the restriction stays', async () => {
      const r = await pay(o, 40000);
      expect(r.reactivated).toBe(false);
      expect((await login(o.admin)).status).toBe(401);
      expect(await noticeRows(o.tenantId, 'BILLING_PAYMENT_RECEIVED')).toHaveLength(1);
      expect((await noticeRows(o.tenantId, 'BILLING_OVERDUE'))[0].resolved_at).toBeNull();
    });

    it('full payment restores access; resolved notices stay on screen, labelled, until closed', async () => {
      const r = await pay(o, 60000);
      expect(r.reactivated).toBe(true);
      paymentId = r.payment.id;
      const status = await api('POST', '/auth/restriction-status', undefined, { token: restrictionToken });
      expect(status.body).toEqual({ valid: true, restricted: false });

      admin = await tokenOf(o.admin);
      const list = await notices(admin);
      expect(ofType(list, 'BILLING_PAYMENT_RECEIVED')).toHaveLength(2);
      expect(ofType(list, 'BILLING_REACTIVATED')).toHaveLength(1);
      expect(ofType(list, 'BILLING_SUSPENDED')[0].resolution).toBe('Access restored');
      expect(ofType(list, 'BILLING_OVERDUE')[0].resolution).toBe('Paid');
      expect(ofType(list, 'BILLING_REMINDER')[0].resolution).toBe('Paid');
      // the reminder closed earlier stays closed, with its record
      expect(ofType(list, 'BILLING_REMINDER')).toHaveLength(1);
      expect(await noticeRows(o.tenantId, 'BILLING_REMINDER')).toHaveLength(2);
    });

    it('payment reversal: announced, the confirmation is marked reversed, and overdue is raised afresh', async () => {
      const r = await api('POST', `/superadmin/billing/payments/${paymentId}/reverse`, superToken, { reason: 'internal: bounced' });
      expect(r.status).toBe(201);
      const list = await notices(admin);
      const [reversed] = ofType(list, 'BILLING_PAYMENT_REVERSED');
      expect(reversed.body).not.toContain('internal');
      const confirmation = ofType(list, 'BILLING_PAYMENT_RECEIVED').find((n) => n.entityId === paymentId);
      expect(confirmation.resolution).toBe('Payment reversed');
      expect(confirmation.dismissedAt).toBeNull();

      await access.processOverdueAndSuspend(new Date(o.deadline.getTime() + 60_000));
      expect(await noticeRows(o.tenantId, 'BILLING_OVERDUE')).toHaveLength(2);
      expect(await noticeRows(o.tenantId, 'BILLING_SUSPENDED')).toHaveLength(2);
    });
  });

  describe('notices on the sign-in screen while restricted', () => {
    it('shows only the caller’s own billing notices, lets them be closed, and clears on restoration', async () => {
      const o = await organisation(10);
      await api('POST', `/superadmin/billing/subscriptions/${o.subId}/suspend`, superToken, {
        reason: 'internal note', customerReason: 'Please call our office about your contract.',
      });
      const refused = await login(o.admin);
      expect(refused.body.message).toBe('ORGANISATION_SUSPENDED: Please call our office about your contract.');
      const token = refused.body.restriction;
      const status = async (t = token) => (await api('POST', '/auth/restriction-status', undefined, { token: t })).body;
      const [notice] = (await status()).notices;
      expect(notice.body).toContain('call our office');

      // a cashier of the same organisation gets the reason but not the administrator's notices
      const cashier = (await login(o.cashier)).body.restriction;
      expect((await status(cashier)).notices).toEqual([]);
      await api('POST', '/auth/restriction-dismiss', undefined, { token: cashier, noticeId: notice.id });
      expect((await status()).notices).toHaveLength(1);

      expect((await api('POST', '/auth/restriction-dismiss', undefined, { token, noticeId: notice.id })).status).toBe(201);
      expect((await status()).notices).toEqual([]);
      expect((await status()).restricted).toBe(true);

      await api('PATCH', `/superadmin/tenants/${o.tenantId}/deactivate`, superToken);
      expect((await status()).message).toContain('deactivated your organisation');
      await api('PATCH', `/superadmin/tenants/${o.tenantId}/activate`, superToken);
      expect(await status()).toEqual({ valid: true, restricted: false });
    });
  });

  describe('restriction reason and restoration by other routes', () => {
    it('reports a Super Admin deactivation as such, and a payment does not undo it', async () => {
      const o = await organisation(10);
      await access.processOverdueAndSuspend(new Date(o.deadline.getTime() + 60_000));
      await api('PATCH', `/superadmin/tenants/${o.tenantId}/deactivate`, superToken);
      expect((await login(o.admin)).body.message).toContain('deactivated your organisation');
      await pay(o, 100000);
      const r = await login(o.admin);
      expect(r.status).toBe(401);
      expect(r.body.message).toContain('deactivated your organisation');

      await api('PATCH', `/superadmin/tenants/${o.tenantId}/activate`, superToken);
      const list = await notices(await tokenOf(o.admin));
      expect(ofType(list, 'BILLING_REACTIVATED')).toHaveLength(1);
    });

    it('does not claim non-payment for a manual suspension; manual reactivation restores', async () => {
      const o = await organisation(10);
      await api('POST', `/superadmin/billing/subscriptions/${o.subId}/suspend`, superToken, { reason: 'internal note' });
      const r = await login(o.admin);
      expect(r.body.message).toContain('suspended your organisation');
      expect(r.body.message).not.toMatch(/overdue|internal note/);
      await api('POST', `/superadmin/billing/subscriptions/${o.subId}/reactivate`, superToken, { reason: 'ok' });
      const list = await notices(await tokenOf(o.admin));
      expect(ofType(list, 'BILLING_REACTIVATED')).toHaveLength(1);
      expect(ofType(list, 'BILLING_SUSPENDED')[0].resolution).toBe('Access restored');
    });
  });

  describe('retries and recovery', () => {
    afterEach(healInserts);

    it('a failed reminder is recorded as failed, then delivered once on retry', async () => {
      const o = await organisation(10);
      const now = new Date(o.deadline.getTime() - 24 * HOUR + 60_000);
      await failInserts();
      const first = await reminders.processDueReminders(100, now);
      expect(first.failed).toBeGreaterThan(0);
      const state = () => q(`SELECT status, attempts FROM subscription_reminders WHERE invoice_id=$1 AND reminder_type='H-24'`, [o.invoiceId]);
      expect((await state())[0].status).toBe('FAILED');
      await healInserts();
      await reminders.processDueReminders(100, now);
      await reminders.processDueReminders(100, now);
      expect((await state())[0]).toMatchObject({ status: 'SENT', attempts: 2 });
      expect(await noticeRows(o.tenantId, 'BILLING_REMINDER')).toHaveLength(1);
    });

    it('recovers a reminder left QUEUED by a crashed worker without duplicating its notice', async () => {
      const o = await organisation(10);
      const now = new Date(o.deadline.getTime() - 24 * HOUR + 60_000);
      await reminders.processDueReminders(100, now);
      await q(`UPDATE subscription_reminders SET status='QUEUED', updated_at=now()-interval '1 hour' WHERE invoice_id=$1 AND reminder_type='H-24'`, [o.invoiceId]);
      await reminders.processDueReminders(100, now);
      const [row] = await q(`SELECT status FROM subscription_reminders WHERE invoice_id=$1 AND reminder_type='H-24'`, [o.invoiceId]);
      expect(row.status).toBe('SENT');
      expect(await noticeRows(o.tenantId, 'BILLING_REMINDER')).toHaveLength(1);
    });

    it('does not send countdown reminders after the deadline has passed', async () => {
      const o = await organisation(10);
      await reminders.processDueReminders(100, new Date(o.deadline.getTime() + 24 * HOUR));
      expect(await noticeRows(o.tenantId, 'BILLING_REMINDER')).toHaveLength(0);
    });

    it('money is recorded even if the notice fails; the outbox delivers it once later', async () => {
      const o = await organisation(10);
      await failInserts();
      await pay(o, 100000);
      const [pending] = await q(`SELECT attempts, last_error, processed_at FROM notice_outbox WHERE tenant_id=$1`, [o.tenantId]);
      expect(pending).toMatchObject({ processed_at: null, attempts: 1 });
      expect(pending.last_error).toContain('injected failure');
      await healInserts();
      await Promise.all([outbox.dispatch(), outbox.dispatch(), outbox.dispatch()]);
      expect(await noticeRows(o.tenantId, 'BILLING_PAYMENT_RECEIVED')).toHaveLength(1);
    });

    it('a restriction notice survives a delivery failure', async () => {
      const o = await organisation(10);
      await failInserts();
      await api('POST', `/superadmin/billing/subscriptions/${o.subId}/suspend`, superToken, { reason: 'x' });
      expect(await noticeRows(o.tenantId, 'BILLING_SUSPENDED')).toHaveLength(0);
      await healInserts();
      await outbox.dispatch();
      expect(await noticeRows(o.tenantId, 'BILLING_SUSPENDED')).toHaveLength(1);
    });

    it('concurrent overdue runs suspend and announce once', async () => {
      const o = await organisation(10);
      const after = new Date(o.deadline.getTime() + 60_000);
      await Promise.all([1, 2, 3].map(() => access.processOverdueAndSuspend(after)));
      expect(await noticeRows(o.tenantId, 'BILLING_SUSPENDED')).toHaveLength(1);
      expect(await noticeRows(o.tenantId, 'BILLING_OVERDUE')).toHaveLength(1);
    });
  });

  describe('announcements, targeting and tenant isolation', () => {
    let a: Org;
    let b: Org;
    let c: Org;
    const message = (over: Record<string, unknown> = {}) => ({
      title: 'Planned maintenance', body: 'Line one\nLine two', severity: 'info', roles: [] as string[],
      tenantIds: [a.tenantId, b.tenantId], requestKey: require('crypto').randomUUID(), ...over,
    });

    beforeAll(async () => {
      a = await organisation(10);
      b = await organisation(10);
      c = await organisation(10);
      await addUser(a.tenantId, `gone${a.n}`, 'cashier', false);
    });

    it('is closed to everyone but the Super Admin', async () => {
      const admin = await tokenOf(a.admin);
      for (const [method, route] of [['GET', ''], ['GET', '/recipients'], ['GET', '/1'], ['POST', '']]) {
        const r = await api(method, `/superadmin/announcements${route}`, admin, method === 'POST' ? message() : undefined);
        expect(r.status).toBe(403);
      }
      expect((await api('GET', '/superadmin/announcements')).status).toBe(401);
    });

    it('reaches active users of the selected organisations only, once, including roles without notification.view', async () => {
      const body = message();
      const first = await api('POST', '/superadmin/announcements', superToken, body);
      const again = await api('POST', '/superadmin/announcements', superToken, body);
      expect(first.body).toMatchObject({ recipients: 6, alreadyPublished: false });
      expect(again.body).toMatchObject({ id: first.body.id, recipients: 6, alreadyPublished: true });
      for (const user of [a.admin, a.cashier, b.manager]) {
        expect(ofType(await notices(await tokenOf(user)), 'ANNOUNCEMENT')).toHaveLength(1);
      }
      expect(ofType(await notices(await tokenOf(c.admin)), 'ANNOUNCEMENT')).toHaveLength(0);
      const rows = await q(
        `SELECT n.tenant_id nt, u.tenant_id ut, u.is_active FROM notifications n JOIN users u ON u.id=n.user_id WHERE n.event_key=$1`,
        [`announce:${first.body.id}`],
      );
      expect(rows.every((r: any) => r.nt === r.ut && r.is_active)).toBe(true);
    });

    it('can target chosen roles', async () => {
      const r = await api('POST', '/superadmin/announcements', superToken, message({ title: 'Cashiers only', roles: ['cashier'], tenantIds: [c.tenantId] }));
      expect(r.body.recipients).toBe(1);
      expect((await notices(await tokenOf(c.admin))).some((n) => n.title === 'Cashiers only')).toBe(false);
      expect((await notices(await tokenOf(c.cashier))).some((n) => n.title === 'Cashiers only')).toBe(true);
    });

    it('rejects bad input', async () => {
      for (const bad of [{ tenantIds: [] }, { tenantIds: [999999] }, { tenantIds: [0] }, { roles: ['superadmin'] }, { title: 'x' }, { requestKey: 'no' }]) {
        expect((await api('POST', '/superadmin/announcements', superToken, message(bad))).status).toBe(400);
      }
    });

    it('nobody can see, close or mark another person’s notice, in this organisation or another', async () => {
      const admin = await tokenOf(a.admin);
      const [mine] = ofType(await notices(admin), 'ANNOUNCEMENT');
      for (const other of [a.manager, b.admin, c.admin]) {
        const t = await tokenOf(other);
        await api('PATCH', `/notifications/${mine.id}/dismiss`, t);
        await api('PATCH', `/notifications/${mine.id}/seen`, t);
        expect((await notices(t)).map((n) => n.id)).not.toContain(mine.id);
      }
      const [row] = await q(`SELECT dismissed_at, seen_at FROM notifications WHERE id=$1`, [mine.id]);
      expect(row).toEqual({ dismissed_at: null, seen_at: null });
    });

    it('impersonation cannot mark notices as seen or close them', async () => {
      const [u] = await q(`SELECT id FROM users WHERE username=$1`, [a.admin]);
      const imp = await api('POST', '/superadmin/impersonate', superToken, { userId: u.id, tenantId: a.tenantId });
      const token = imp.body.access_token ?? imp.body.token;
      const [mine] = ofType(await notices(token), 'ANNOUNCEMENT');
      expect((await api('PATCH', `/notifications/${mine.id}/dismiss`, token)).status).toBe(403);
      await api('PATCH', `/notifications/${mine.id}/seen`, token);
      const [row] = await q(`SELECT seen_at FROM notifications WHERE id=$1`, [mine.id]);
      expect(row.seen_at).toBeNull();
    });

    it('tracks delivered, seen and closed per recipient', async () => {
      const admin = await tokenOf(a.admin);
      const [mine] = ofType(await notices(admin), 'ANNOUNCEMENT');
      const id = Number(mine.entityId);
      await api('PATCH', `/notifications/${mine.id}/seen`, admin);
      await api('PATCH', `/notifications/${mine.id}/dismiss`, admin);
      const list = await api('GET', '/superadmin/announcements', superToken);
      expect(list.body.find((x: any) => x.id === id)).toMatchObject({ delivered: 6, seen: 1, dismissed: 1, organisations: 2 });
      const detail = await api('GET', `/superadmin/announcements/${id}`, superToken);
      const row = detail.body.recipients.find((x: any) => x.username === a.admin);
      expect(row.seenAt && row.dismissedAt && row.deliveredAt).toBeTruthy();
    });
  });
});
