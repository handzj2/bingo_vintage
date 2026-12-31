'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { superadminApi } from '@/lib/api/superadmin';
import Link from 'next/link';

export default function ConfigureSubscriptionPage() {
  const router = useRouter();
  const [tenants, setTenants] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    tenantId: '',
    amount: '',
    currency: 'UGX',
    frequency: 'MONTHLY',
    startDate: new Date().toISOString().slice(0, 10),
    firstDueDate: '',
    recurringDueDay: '12',
    gracePeriodDays: '0',
    agreementRef: '',
    notes: '',
  });

  useEffect(() => {
    superadminApi.listTenants().then((res: any) => {
      const data = res.data ?? res;
      setTenants(Array.isArray(data) ? data : []);
    });
  }, []);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const payload = {
        tenantId: Number(form.tenantId),
        amount: Number(form.amount),
        currency: form.currency,
        frequency: form.frequency,
        startDate: form.startDate,
        firstDueDate: form.firstDueDate || form.startDate,
        recurringDueDay: Number(form.recurringDueDay),
        gracePeriodDays: Number(form.gracePeriodDays),
        agreementRef: form.agreementRef || undefined,
        notes: form.notes || undefined,
        status: 'ACTIVE',
        reminderOffsets: [7, 3, 1, 0],
        paymentMethods: ['MOBILE_MONEY', 'BANK_TRANSFER', 'CASH'],
      };
      const res: any = await superadminApi.createSubscription(payload);
      if (res.success === false) throw new Error(res.message || 'Failed');
      router.push(`/superadmin/billing/tenant/${payload.tenantId}`);
    } catch (err: any) {
      setError(err?.message || 'Could not create subscription');
    } finally {
      setSaving(false);
    }
  }

  function set(field: string, value: string) {
    setForm((f) => ({ ...f, [field]: value }));
  }

  return (
    <div className="p-6 max-w-2xl space-y-6">
      <div>
        <Link href="/superadmin/billing" className="text-sm text-bv-meta hover:text-white">
          ← Billing
        </Link>
        <h1 className="text-xl font-bold text-white mt-2">Configure subscription</h1>
        <p className="text-sm text-bv-meta mt-1">
          Set commercial terms for this platform subscription. New subscriptions default to USD; existing records retain their stored currency.
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-red-800 bg-red-950/40 text-red-200 px-4 py-3 text-sm">
          {error}
        </div>
      )}

      <form
        onSubmit={onSubmit}
        className="space-y-4 rounded-xl border border-gray-800 bg-[var(--bv-sidebar,#101820)] p-5"
      >
        <label className="block space-y-1.5">
          <span className="text-xs text-bv-meta uppercase tracking-wide">Organisation</span>
          <select
            required
            value={form.tenantId}
            onChange={(e) => set('tenantId', e.target.value)}
            className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
          >
            <option value="">Select organisation…</option>
            {tenants.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>

        <div className="grid grid-cols-2 gap-4">
          <label className="block space-y-1.5">
            <span className="text-xs text-bv-meta uppercase tracking-wide">Amount</span>
            <input
              required
              type="number"
              min="1"
              step="0.01"
              value={form.amount}
              onChange={(e) => set('amount', e.target.value)}
              className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs text-bv-meta uppercase tracking-wide">Currency</span>
            <input
              value={form.currency}
              onChange={(e) => set('currency', e.target.value)}
              className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
            />
          </label>
        </div>

        <label className="block space-y-1.5">
          <span className="text-xs text-bv-meta uppercase tracking-wide">Frequency</span>
          <select
            value={form.frequency}
            onChange={(e) => set('frequency', e.target.value)}
            className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
          >
            <option value="MONTHLY">Monthly</option>
            <option value="QUARTERLY">Quarterly</option>
            <option value="SEMI_ANNUAL">Half-yearly</option>
            <option value="ANNUAL">Annual</option>
            <option value="CUSTOM">Custom</option>
          </select>
        </label>

        <div className="grid grid-cols-2 gap-4">
          <label className="block space-y-1.5">
            <span className="text-xs text-bv-meta uppercase tracking-wide">Start date</span>
            <input
              type="date"
              required
              value={form.startDate}
              onChange={(e) => set('startDate', e.target.value)}
              className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs text-bv-meta uppercase tracking-wide">First payment due</span>
            <input
              type="date"
              required
              value={form.firstDueDate}
              onChange={(e) => set('firstDueDate', e.target.value)}
              className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
            />
          </label>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <label className="block space-y-1.5">
            <span className="text-xs text-bv-meta uppercase tracking-wide">Recurring due day (1–31)</span>
            <input
              type="number"
              min="1"
              max="31"
              required
              value={form.recurringDueDay}
              onChange={(e) => set('recurringDueDay', e.target.value)}
              className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs text-bv-meta uppercase tracking-wide">Grace period (days)</span>
            <input
              type="number"
              min="0"
              value={form.gracePeriodDays}
              onChange={(e) => set('gracePeriodDays', e.target.value)}
              className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
            />
          </label>
        </div>

        <label className="block space-y-1.5">
          <span className="text-xs text-bv-meta uppercase tracking-wide">Agreement / reference</span>
          <input
            value={form.agreementRef}
            onChange={(e) => set('agreementRef', e.target.value)}
            className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
          />
        </label>

        <label className="block space-y-1.5">
          <span className="text-xs text-bv-meta uppercase tracking-wide">Notes</span>
          <textarea
            value={form.notes}
            onChange={(e) => set('notes', e.target.value)}
            rows={3}
            className="w-full bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
          />
        </label>

        <button
          type="submit"
          disabled={saving}
          className="w-full py-2.5 rounded-lg bg-[var(--bv-action,#0D5C4A)] text-white font-semibold disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save subscription terms'}
        </button>
      </form>
    </div>
  );
}
