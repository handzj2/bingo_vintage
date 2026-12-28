/**
 * Runs only with BILLING_TEST_DB set to a DISPOSABLE database: it drops the schema.
 */
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { SnakeNamingStrategy } from 'typeorm-naming-strategies';
import { OrganisationSubscriptionBilling1700000000047 as M047 } from '../database/migrations/1700000000047-OrganisationSubscriptionBilling';
import { SubscriptionCreditLedger1700000000048 as M048 } from '../database/migrations/1700000000048-SubscriptionCreditLedger';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { NoticeOutboxService } from '../src/modules/notifications/notice-outbox.service';
import { NoticeTrackingAndOutbox1700000000051 as M051 } from '../database/migrations/1700000000051-NoticeTrackingAndOutbox';
import { PersistentNotices1700000000049 as M049 } from '../database/migrations/1700000000049-PersistentNotices';
import { SubscriptionService } from '../src/modules/subscription-billing/subscription.service';
import { SubscriptionPaymentService } from '../src/modules/subscription-billing/subscription-payment.service';

const url = process.env.BILLING_TEST_DB;
(url ? describe : describe.skip)('billing ledger on PostgreSQL', () => {
  let ds: DataSource;
  let notices: NotificationsService;
  let pay: SubscriptionPaymentService;
  let n = 0;
  const q = (sql: string, p?: any[]) => ds.query(sql, p);

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres', url, namingStrategy: new SnakeNamingStrategy(),
      entities: [__dirname + '/../src/**/*.entity.ts'],
    });
    await ds.initialize();
    await q('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await q('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    await ds.synchronize();
    for (const t of ['subscription_reminders', 'subscription_credit_movements', 'subscription_payment_allocations',
      'subscription_payments', 'subscription_invoices', 'organisation_subscriptions']) {
      await q(`DROP TABLE IF EXISTS ${t} CASCADE`);
    }
    const runner = ds.createQueryRunner();
    await new M047().up(runner);
    await new M048().up(runner);
    await new M049().up(runner); // the unique index on (user_id, event_key) that deduplication relies on
    await new M051().up(runner);
    await runner.release();
    const r = (name: string) => ds.getRepository(name);
    notices = new NotificationsService(r('Notification') as any);
    const subs = new SubscriptionService(r('OrganisationSubscription') as any, r('SubscriptionInvoice') as any,
      r('SubscriptionReminder') as any, r('AuditLog') as any, ds);
    pay = new SubscriptionPaymentService(r('OrganisationSubscription') as any, r('SubscriptionInvoice') as any,
      r('SubscriptionPayment') as any, r('SubscriptionPaymentAllocation') as any, r('AuditLog') as any,
      subs, { reactivateAfterSettlement: async () => undefined, processOverdueAndSuspend: async () => undefined } as any, ds,
      new NoticeOutboxService(notices, ds));
  }, 60000);
  afterAll(async () => ds?.destroy());

  async function account() {
    n += 1;
    const t = ds.getRepository('Tenant');
    const tenant: any = await t.save(t.create({ name: `T${n}`, slug: `t${n}`, subdomain: `t${n}`, code: `T${n}` } as any));
    const [s] = await q(`INSERT INTO organisation_subscriptions (tenant_id, amount, frequency, start_date,
      first_due_date, recurring_due_day, status) VALUES ($1,100,'MONTHLY','2026-01-01','2026-01-31',31,'ACTIVE') RETURNING id`, [tenant.id]);
    await q(`INSERT INTO subscription_invoices (subscription_id, tenant_id, invoice_number, period_start, period_end,
      due_date, amount_due, status) VALUES ($1,$2,$3,'2026-01-01','2026-01-31','2026-01-31',100,'ISSUED')`,
      [s.id, tenant.id, `X-${n}`]);
    return { sub: s.id as number, tenant: tenant.id as number };
  }
  const send = (a: { sub: number; tenant: number }, amount: number, key?: string) =>
    pay.recordPayment({ tenantId: a.tenant, subscriptionId: a.sub, amount, paymentDate: '2026-02-01',
      method: 'CASH', idempotencyKey: key }, 1);
  const state = async (sub: number) => ({
    credit: Number((await q('SELECT unapplied_credit c FROM organisation_subscriptions WHERE id=$1', [sub]))[0].c),
    ledger: Number((await q('SELECT COALESCE(SUM(amount),0) c FROM subscription_credit_movements WHERE subscription_id=$1', [sub]))[0].c),
    paid: (await q('SELECT amount_paid p FROM subscription_invoices WHERE subscription_id=$1 ORDER BY id', [sub])).map((x: any) => Number(x.p)),
    through: (await q('SELECT paid_through_date::text d FROM organisation_subscriptions WHERE id=$1', [sub]))[0].d,
  });

  it('reversal removes credit already spent on a later invoice', async () => {
    const a = await account();
    const first: any = await send(a, 250);
    await send(a, 10);
    expect(await state(a.sub)).toMatchObject({ credit: 60, ledger: 60, paid: [100, 100, 0] });
    await pay.reversePayment(first.payment.id, { reason: 'bounced' }, 1);
    expect(await state(a.sub)).toMatchObject({ credit: 0, ledger: 0, paid: [0, 10, 0], through: null });
    await expect(pay.reversePayment(first.payment.id, { reason: 'again' }, 1)).rejects.toThrow('already reversed');
  });

  it('concurrent payments do not lose money', async () => {
    const a = await account();
    await Promise.all([send(a, 60), send(a, 60)]);
    const s = await state(a.sub);
    expect(s.paid.reduce((x: number, y: number) => x + y, 0) + s.credit).toBe(120);
    expect(s.credit).toBe(s.ledger);
  });

  it('a double submit records one payment', async () => {
    const a = await account();
    await Promise.all([send(a, 100, 'same'), send(a, 100, 'same')]);
    expect((await q('SELECT COUNT(*)::int c FROM subscription_payments WHERE subscription_id=$1', [a.sub]))[0].c).toBe(1);
  });

  it('refuses to reverse an untraceable pre-ledger overpayment', async () => {
    const a = await account();
    const p: any = await send(a, 150);
    await q('DELETE FROM subscription_credit_movements WHERE subscription_id=$1', [a.sub]);
    await q('UPDATE organisation_subscriptions SET unapplied_credit=0 WHERE id=$1', [a.sub]);
    await expect(pay.reversePayment(p.payment.id, { reason: 'test' }, 1)).rejects.toThrow('manual adjustment');
  });

  it('rejects a foreign currency', async () => {
    const a = await account();
    await expect(pay.recordPayment({ tenantId: a.tenant, amount: 5, currency: 'USD',
      paymentDate: '2026-02-01', method: 'CASH' }, 1)).rejects.toThrow('currency must be');
  });

  it('a notice persists until closed, is private, and never returns for the same event', async () => {
    const send = () => notices.create({ tenantId: 900, userId: 7, type: 'X', title: 'T', body: 'B',
      persistent: true, eventKey: 'e:1' });
    const first = await send();
    await notices.dismiss(first.id, 901, 7); // another organisation
    await notices.dismiss(first.id, 900, 8); // another user
    expect(await notices.listPersistent(900, 7)).toHaveLength(1);
    await notices.dismiss(first.id, 900, 7);
    await send();
    expect(await notices.listPersistent(900, 7)).toHaveLength(0);
    const history = await notices.listForUser(900, 7);
    expect(history).toHaveLength(1);
    expect(history[0].isRead).toBe(false);
  });

  it('049 reverses and reapplies', async () => {
    const runner = ds.createQueryRunner();
    await new M049().down(runner);
    await new M049().up(runner);
    await runner.release();
  });

  it('048 adds opening balances, and will not drop live history', async () => {
    const runner = ds.createQueryRunner();
    await expect(new M048().down(runner)).rejects.toThrow('refusing');
    await q('DROP TABLE subscription_credit_movements');
    await q('UPDATE organisation_subscriptions SET unapplied_credit=25 WHERE id=(SELECT MIN(id) FROM organisation_subscriptions)');
    await new M048().up(runner);
    expect((await q(`SELECT COUNT(*)::int c FROM subscription_credit_movements WHERE movement_type='OPENING' AND amount=25`))[0].c).toBe(1);
    await new M048().down(runner);
    await runner.release();
  });
});
