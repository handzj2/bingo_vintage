'use client';

import { useEffect, useState, useCallback } from 'react';
import { useParams } from 'next/navigation';
import { superadminApi } from '@/lib/api/superadmin';
import Link from 'next/link';

export default function TenantBillingProfilePage() {
  const params = useParams();
  const tenantId = Number(params.tenantId);
  const [profile, setProfile] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [showPay, setShowPay] = useState(false);
  const [payForm, setPayForm] = useState({
    amount: '',
    paymentDate: new Date().toISOString().slice(0, 10),
    method: 'MOBILE_MONEY',
    transactionRef: '',
    notes: '',
  });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res: any = await superadminApi.getTenantBilling(tenantId);
      if (res.success === false) throw new Error(res.message || 'Failed');
      setProfile(res.data ?? res);
    } catch (e: any) {
      setError(e?.message || 'Failed to load profile');
    } finally {
      setLoading(false);
    }
  }, [tenantId]);

  useEffect(() => {
    if (tenantId) load();
  }, [tenantId, load]);

  async function recordPayment(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMsg('');
    try {
      const res: any = await superadminApi.recordSubPayment({
        tenantId,
        amount: Number(payForm.amount),
        paymentDate: payForm.paymentDate,
        method: payForm.method,
        transactionRef: payForm.transactionRef || undefined,
        notes: payForm.notes || undefined,
      });
      if (res.success === false) throw new Error(res.message || 'Failed');
      setMsg(
        `Payment recorded.${res.data?.renewed ? ' Subscription renewed.' : ''}${
          res.data?.reactivated ? ' Access restored.' : ''
        }`,
      );
      setShowPay(false);
      await load();
    } catch (err: any) {
      setError(err?.message || 'Payment failed');
    } finally {
      setSaving(false);
    }
  }

  async function suspend() {
    const reason = window.prompt('Reason for suspension?');
    if (!reason) return;
    const subId = profile?.subscription?.id;
    if (!subId) return;
    await superadminApi.suspendSubscription(subId, reason);
    setMsg('Organisation suspended.');
    await load();
  }

  async function reactivate() {
    const reason = window.prompt('Reason for reactivation?');
    if (!reason) return;
    const subId = profile?.subscription?.id;
    if (!subId) return;
    await superadminApi.reactivateSubscription(subId, reason);
    setMsg('Organisation reactivated. Users must sign in again.');
    await load();
  }

  if (loading) {
    return (
      <div className="p-6 text-bv-meta">Loading billing profile…</div>
    );
  }

  if (!profile?.subscription) {
    return (
      <div className="p-6 space-y-4">
        <Link href="/superadmin/billing" className="text-sm text-bv-meta hover:text-white">
          ← Billing
        </Link>
        <p className="text-white">No subscription configured for this organisation.</p>
        <Link
          href="/superadmin/billing/configure"
          className="inline-block px-4 py-2 rounded-lg bg-[var(--bv-action,#0D5C4A)] text-white text-sm"
        >
          Configure now
        </Link>
      </div>
    );
  }

  const s = profile.subscription;
  const org = profile.organisation;

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <Link href="/superadmin/billing" className="text-sm text-bv-meta hover:text-white">
            ← Billing
          </Link>
          <h1 className="text-xl font-bold text-white mt-2">
            {org?.name ?? `Tenant #${tenantId}`}
          </h1>
          <p className="text-sm text-bv-meta">
            Status: <strong className="text-white">{s.status}</strong>
            {' · '}
            Countdown: <strong className="text-[var(--bv-accent,#16836A)]">{s.countdownLabel}</strong>
          </p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <button
            onClick={() => setShowPay(true)}
            className="px-3 py-2 rounded-lg bg-[var(--bv-action,#0D5C4A)] text-white text-sm font-semibold"
          >
            Record payment
          </button>
          {s.status !== 'SUSPENDED' ? (
            <button
              onClick={suspend}
              className="px-3 py-2 rounded-lg border border-red-800 text-red-300 text-sm"
            >
              Suspend
            </button>
          ) : (
            <button
              onClick={reactivate}
              className="px-3 py-2 rounded-lg border border-emerald-800 text-emerald-300 text-sm"
            >
              Reactivate
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-800 bg-red-950/40 text-red-200 px-4 py-3 text-sm">
          {error}
        </div>
      )}
      {msg && (
        <div className="rounded-lg border border-emerald-800 bg-emerald-950/40 text-emerald-200 px-4 py-3 text-sm">
          {msg}
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Stat label="Amount" value={`${s.currency} ${Number(s.amount).toLocaleString()}`} />
        <Stat label="Frequency" value={s.frequency} />
        <Stat
          label="Outstanding"
          value={`${s.currency} ${Number(s.outstandingBalance).toLocaleString()}`}
        />
        <Stat label="Paid through" value={s.paidThroughDate ?? '—'} />
        <Stat
          label="Next due"
          value={s.nextDueAt ? new Date(s.nextDueAt).toLocaleString() : '—'}
        />
        <Stat label="Grace (days)" value={String(s.gracePeriodDays ?? 0)} />
        <Stat label="Agreement" value={s.agreementRef ?? '—'} />
        <Stat
          label="Credit"
          value={`${s.currency} ${Number(s.unappliedCredit || 0).toLocaleString()}`}
        />
      </div>

      {showPay && (
        <form
          onSubmit={recordPayment}
          className="rounded-xl border border-gray-800 bg-[var(--bv-sidebar,#101820)] p-5 space-y-3 max-w-md"
        >
          <h2 className="text-white font-semibold">Record payment</h2>
          <input
            required
            type="number"
            min="0.01"
            step="0.01"
            placeholder="Amount"
            value={payForm.amount}
            onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })}
            className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
          />
          <input
            type="date"
            required
            value={payForm.paymentDate}
            onChange={(e) => setPayForm({ ...payForm, paymentDate: e.target.value })}
            className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
          />
          <select
            value={payForm.method}
            onChange={(e) => setPayForm({ ...payForm, method: e.target.value })}
            className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
          >
            <option value="MOBILE_MONEY">Mobile Money</option>
            <option value="BANK_TRANSFER">Bank transfer</option>
            <option value="CASH">Cash</option>
            <option value="OTHER">Other</option>
          </select>
          <input
            placeholder="Transaction reference"
            value={payForm.transactionRef}
            onChange={(e) =>
              setPayForm({ ...payForm, transactionRef: e.target.value })
            }
            className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
          />
          <textarea
            placeholder="Notes"
            value={payForm.notes}
            onChange={(e) => setPayForm({ ...payForm, notes: e.target.value })}
            className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
            rows={2}
          />
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-lg bg-[var(--bv-action,#0D5C4A)] text-white text-sm font-semibold disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save payment'}
            </button>
            <button
              type="button"
              onClick={() => setShowPay(false)}
              className="px-4 py-2 rounded-lg border border-gray-700 text-bv-meta text-sm"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      <section>
        <h2 className="text-white font-semibold mb-2">Invoices</h2>
        <div className="overflow-x-auto rounded-xl border border-gray-800">
          <table className="w-full text-sm">
            <thead className="bg-black/40 text-bv-meta text-left">
              <tr>
                <th className="px-3 py-2">Number</th>
                <th className="px-3 py-2">Period</th>
                <th className="px-3 py-2">Due</th>
                <th className="px-3 py-2">Due amount</th>
                <th className="px-3 py-2">Paid</th>
                <th className="px-3 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {(profile.invoices || []).map((i: any) => (
                <tr key={i.id} className="border-t border-gray-800">
                  <td className="px-3 py-2 text-white">{i.invoiceNumber}</td>
                  <td className="px-3 py-2 text-bv-meta">
                    {i.periodStart} → {i.periodEnd}
                  </td>
                  <td className="px-3 py-2 text-bv-meta">{i.dueDate}</td>
                  <td className="px-3 py-2 text-white">
                    {Number(i.amountDue).toLocaleString()}
                  </td>
                  <td className="px-3 py-2 text-white">
                    {Number(i.amountPaid).toLocaleString()}
                  </td>
                  <td className="px-3 py-2 text-bv-meta">{i.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="text-white font-semibold mb-2">Payments</h2>
        <div className="overflow-x-auto rounded-xl border border-gray-800">
          <table className="w-full text-sm">
            <thead className="bg-black/40 text-bv-meta text-left">
              <tr>
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Amount</th>
                <th className="px-3 py-2">Method</th>
                <th className="px-3 py-2">Reference</th>
                <th className="px-3 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {(profile.payments || []).map((p: any) => (
                <tr key={p.id} className="border-t border-gray-800">
                  <td className="px-3 py-2 text-bv-meta">
                    {p.payment_date || p.paymentDate}
                  </td>
                  <td className="px-3 py-2 text-white">
                    {Number(p.amount).toLocaleString()}
                  </td>
                  <td className="px-3 py-2 text-bv-meta">{p.method}</td>
                  <td className="px-3 py-2 text-bv-meta">
                    {p.transaction_ref || p.transactionRef || '—'}
                  </td>
                  <td className="px-3 py-2 text-bv-meta">{p.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-gray-800 bg-[var(--bv-sidebar,#101820)] p-3">
      <div className="text-xs text-bv-meta uppercase">{label}</div>
      <div className="text-white font-semibold mt-1 text-sm">{value}</div>
    </div>
  );
}
