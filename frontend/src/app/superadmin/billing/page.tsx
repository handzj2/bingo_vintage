'use client';

import { useEffect, useState, useCallback } from 'react';
import { superadminApi } from '@/lib/api/superadmin';
import Link from 'next/link';

/** Platform subscription billing only — does not affect borrower UGX settings. */
function fmtMoney(n: number, currency = 'USD') {
  const code = (currency || 'USD').toUpperCase();
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: code,
      maximumFractionDigits: code === 'UGX' ? 0 : 2,
    }).format(Number(n || 0));
  } catch {
    return `${code} ${Number(n || 0).toLocaleString('en-US', {
      minimumFractionDigits: code === 'UGX' ? 0 : 2,
      maximumFractionDigits: code === 'UGX' ? 0 : 2,
    })}`;
  }
}

function formatCurrencyTotals(items?: Array<{ currency: string; total: number }>) {
  if (!items?.length) return '—';
  return items
    .filter((item) => Number.isFinite(Number(item.total)))
    .map((item) => fmtMoney(Number(item.total), item.currency))
    .join(' · ') || '—';
}

type Dash = {
  totalSubscribed: number;
  active: number;
  paymentsExpected: number;
  paymentsCollected: number;
  outstandingBalances: number;
  expectedByCurrency?: Array<{ currency: string; total: number }>;
  collectedByCurrency?: Array<{ currency: string; total: number }>;
  outstandingByCurrency?: Array<{ currency: string; total: number }>;
  paymentsDueToday: number;
  overdueAccounts: number;
  suspendedOrganisations: number;
  approachingExpiry: number;
};

type SubRow = {
  id: number;
  tenant_id: number;
  organisation_name: string;
  organisation_slug: string;
  amount: number;
  currency: string;
  frequency: string;
  last_payment_date: string | null;
  next_due_at: string | null;
  paid_through_date: string | null;
  outstanding_balance: number;
  outstandingBalance?: number;
  status: string;
  countdownLabel: string;
  tenant_is_active: boolean;
};

export default function BillingDashboardPage() {
  const [dash, setDash] = useState<Dash | null>(null);
  const [rows, setRows] = useState<SubRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [d, list] = await Promise.all([
        superadminApi.billingDashboard(),
        superadminApi.listSubscriptions({
          search: search || undefined,
          status: status || undefined,
        }),
      ]);
      if ((d as any).success === false) throw new Error((d as any).message || 'Dashboard failed');
      setDash(((d as any).data ?? d) as Dash);
      const listData = (list as any).data ?? list;
      setRows(Array.isArray(listData) ? listData : listData?.data ?? []);
    } catch (e: any) {
      setError(e?.message || 'Failed to load billing data');
    } finally {
      setLoading(false);
    }
  }, [search, status]);

  useEffect(() => {
    load();
  }, [load]);

  const cards = dash
    ? [
        { label: 'Subscribed organisations', value: String(dash.totalSubscribed), hint: 'With a platform subscription' },
        { label: 'Active subscriptions', value: String(dash.active), hint: 'Not suspended / cancelled' },
        { label: 'Expected (cycle)', value: formatCurrencyTotals(dash.expectedByCurrency), hint: 'Configured subscription amounts by currency' },
        { label: 'Collected (period)', value: formatCurrencyTotals(dash.collectedByCurrency), hint: 'Platform subscription receipts' },
        { label: 'Outstanding balances', value: formatCurrencyTotals(dash.outstandingByCurrency), hint: 'Open subscription invoices' },
        { label: 'Due today', value: String(dash.paymentsDueToday), hint: 'Invoices due this day' },
        { label: 'Overdue accounts', value: String(dash.overdueAccounts), hint: 'Past grace' },
        { label: 'Suspended organisations', value: String(dash.suspendedOrganisations), hint: 'Billing or access suspended' },
        { label: 'Approaching due', value: String(dash.approachingExpiry), hint: 'Within reminder window' },
      ]
    : [];

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-wide text-bv-meta">Super Admin</p>
          <h1 className="text-2xl font-semibold text-white">Platform subscription billing</h1>
          <p className="text-sm text-bv-meta mt-1">
            Organisation fees for Bingo Vintage. Amounts retain each subscription's configured currency —
            borrower loan books are unchanged.
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            href="/superadmin/billing/configure"
            className="rounded-lg bg-[#16836A] hover:bg-[#0D5C4A] text-white text-sm px-4 py-2"
          >
            Configure subscription
          </Link>
          <button
            type="button"
            onClick={() => { load(); setToast('Refreshed'); setTimeout(() => setToast(''), 2000); }}
            className="rounded-lg border border-gray-700 text-bv-meta text-sm px-4 py-2 hover:text-white"
          >
            Refresh
          </button>
        </div>
      </header>

      {toast && (
        <div className="rounded-lg border border-[#16836A]/40 bg-[#16836A]/10 text-[#16836A] text-sm px-3 py-2">
          {toast}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-800 bg-red-950/40 text-red-200 text-sm px-3 py-2">
          {error}
        </div>
      )}

      <section className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {loading && !dash
          ? Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="h-20 rounded-xl border border-gray-800 bg-black/20 animate-pulse" />
            ))
          : cards.map((c) => (
              <div
                key={c.label}
                className="rounded-xl border border-gray-800 bg-[var(--bv-sidebar,#101820)] p-3"
              >
                <div className="text-[11px] uppercase text-bv-meta tracking-wide">{c.label}</div>
                <div className="text-white text-lg font-semibold mt-1 tabular-nums">{c.value}</div>
                <div className="text-[11px] text-bv-meta mt-0.5">{c.hint}</div>
              </div>
            ))}
      </section>

      <section className="flex flex-wrap gap-2 items-center">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search organisation…"
          className="rounded-lg border border-gray-700 bg-black/30 text-white text-sm px-3 py-2 min-w-[200px]"
        />
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="rounded-lg border border-gray-700 bg-black/30 text-white text-sm px-3 py-2"
        >
          <option value="">All statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="PAYMENT_DUE">Payment due</option>
          <option value="OVERDUE">Overdue</option>
          <option value="SUSPENDED">Suspended</option>
          <option value="DRAFT">Draft</option>
          <option value="CANCELLED">Cancelled</option>
        </select>
        <button
          type="button"
          onClick={() => load()}
          className="rounded-lg border border-gray-600 text-sm text-white px-3 py-2"
        >
          Apply filters
        </button>
      </section>

      <section className="overflow-x-auto rounded-xl border border-gray-800">
        <table className="w-full text-sm">
          <thead className="bg-black/40 text-bv-meta text-left">
            <tr>
              <th className="px-3 py-2">Organisation</th>
              <th className="px-3 py-2">Plan</th>
              <th className="px-3 py-2">Outstanding</th>
              <th className="px-3 py-2">Next due</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Countdown</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const outstanding = Number(r.outstanding_balance ?? r.outstandingBalance ?? 0);
              return (
                <tr key={r.id} className="border-t border-gray-800 hover:bg-white/[0.02]">
                  <td className="px-3 py-2">
                    <div className="text-white font-medium">{r.organisation_name}</div>
                    <div className="text-xs text-bv-meta">{r.organisation_slug}</div>
                  </td>
                  <td className="px-3 py-2 text-white tabular-nums">
                    {fmtMoney(r.amount, r.currency || 'USD')}
                    <span className="text-bv-meta text-xs"> / {r.frequency}</span>
                  </td>
                  <td className="px-3 py-2 text-white tabular-nums">
                    {fmtMoney(outstanding, r.currency || 'USD')}
                  </td>
                  <td className="px-3 py-2 text-bv-meta">
                    {r.next_due_at ? String(r.next_due_at).slice(0, 10) : '—'}
                  </td>
                  <td className="px-3 py-2">
                    <StatusPill status={r.status} />
                  </td>
                  <td className="px-3 py-2 text-bv-meta">{r.countdownLabel || '—'}</td>
                  <td className="px-3 py-2 text-right">
                    <Link
                      href={`/superadmin/billing/tenant/${r.tenant_id}`}
                      className="text-[#16836A] hover:underline text-sm"
                    >
                      Manage
                    </Link>
                  </td>
                </tr>
              );
            })}
            {!loading && rows.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-bv-meta">
                  No subscriptions match these filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  const s = (status || '').toUpperCase();
  let cls = 'bg-gray-800 text-bv-meta';
  if (s === 'ACTIVE') cls = 'bg-[#16836A]/20 text-[#16836A]';
  if (s === 'OVERDUE' || s === 'SUSPENDED') cls = 'bg-red-950 text-red-300';
  if (s === 'PAYMENT_DUE') cls = 'bg-amber-950 text-amber-200';
  if (s === 'CANCELLED') cls = 'bg-gray-900 text-gray-400';
  return (
    <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${cls}`}>{status}</span>
  );
}
