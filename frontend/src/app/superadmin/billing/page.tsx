'use client';

import { useEffect, useState, useCallback } from 'react';
import { superadminApi } from '@/lib/api/superadmin';
import Link from 'next/link';

type Dash = {
  totalSubscribed: number;
  active: number;
  paymentsExpected: number;
  paymentsCollected: number;
  outstandingBalances: number;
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

function fmt(n: number, currency = 'UGX') {
  return `${currency} ${Number(n || 0).toLocaleString()}`;
}

export default function BillingDashboardPage() {
  const [dash, setDash] = useState<Dash | null>(null);
  const [rows, setRows] = useState<SubRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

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
      if (d.success === false) throw new Error(d.message || 'Dashboard failed');
      setDash((d.data ?? d) as Dash);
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
        { label: 'Subscribed orgs', value: dash.totalSubscribed },
        { label: 'Active', value: dash.active },
        { label: 'Expected (cycle)', value: fmt(dash.paymentsExpected) },
        { label: 'Collected (month)', value: fmt(dash.paymentsCollected) },
        { label: 'Outstanding', value: fmt(dash.outstandingBalances) },
        { label: 'Due today', value: dash.paymentsDueToday },
        { label: 'Overdue', value: dash.overdueAccounts },
        { label: 'Suspended', value: dash.suspendedOrganisations },
        { label: 'Due in 7 days', value: dash.approachingExpiry },
      ]
    : [];

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-bold text-white">Billing & Subscriptions</h1>
          <p className="text-sm text-bv-meta mt-1">
            Organisation subscription billing, payments, and access enforcement
          </p>
        </div>
        <Link
          href="/superadmin/billing/configure"
          className="px-4 py-2 rounded-lg bg-[var(--bv-action,#0D5C4A)] text-white text-sm font-semibold hover:opacity-90"
        >
          Configure subscription
        </Link>
      </div>

      {error && (
        <div className="rounded-lg border border-red-800 bg-red-950/40 text-red-200 px-4 py-3 text-sm">
          {error}
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
        {cards.map((c) => (
          <div
            key={c.label}
            className="rounded-xl border border-gray-800 bg-[var(--bv-sidebar,#101820)] p-4"
          >
            <div className="text-xs text-bv-meta uppercase tracking-wide">{c.label}</div>
            <div className="text-lg font-bold text-white mt-1">{loading ? '…' : c.value}</div>
          </div>
        ))}
      </div>

      <div className="flex gap-3 flex-wrap items-center">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search organisation…"
          className="bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white w-64"
        />
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="bg-black/40 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white"
        >
          <option value="">All statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="PAYMENT_DUE">Payment due</option>
          <option value="OVERDUE">Overdue</option>
          <option value="SUSPENDED">Suspended</option>
          <option value="DRAFT">Draft</option>
        </select>
        <button
          onClick={load}
          className="px-3 py-2 text-sm rounded-lg border border-gray-700 text-bv-meta hover:text-white"
        >
          Refresh
        </button>
      </div>

      <div className="overflow-x-auto rounded-xl border border-gray-800">
        <table className="w-full text-sm">
          <thead className="bg-black/40 text-bv-meta text-left">
            <tr>
              <th className="px-3 py-3 font-medium">Organisation</th>
              <th className="px-3 py-3 font-medium">Amount</th>
              <th className="px-3 py-3 font-medium">Frequency</th>
              <th className="px-3 py-3 font-medium">Last payment</th>
              <th className="px-3 py-3 font-medium">Next due</th>
              <th className="px-3 py-3 font-medium">Outstanding</th>
              <th className="px-3 py-3 font-medium">Countdown</th>
              <th className="px-3 py-3 font-medium">Status</th>
              <th className="px-3 py-3 font-medium">Access</th>
              <th className="px-3 py-3 font-medium"></th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={10} className="px-3 py-8 text-center text-bv-meta">
                  Loading…
                </td>
              </tr>
            )}
            {!loading && rows.length === 0 && (
              <tr>
                <td colSpan={10} className="px-3 py-8 text-center text-bv-meta">
                  No subscriptions configured yet.
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-gray-800 hover:bg-white/5">
                <td className="px-3 py-3 text-white font-medium">
                  {r.organisation_name}
                </td>
                <td className="px-3 py-3 text-white">
                  {fmt(r.amount, r.currency)}
                </td>
                <td className="px-3 py-3 text-bv-meta">{r.frequency}</td>
                <td className="px-3 py-3 text-bv-meta">
                  {r.last_payment_date ?? '—'}
                </td>
                <td className="px-3 py-3 text-bv-meta">
                  {r.next_due_at
                    ? new Date(r.next_due_at).toLocaleDateString()
                    : '—'}
                </td>
                <td className="px-3 py-3 text-white">
                  {fmt(
                    r.outstandingBalance ?? r.outstanding_balance ?? 0,
                    r.currency,
                  )}
                </td>
                <td className="px-3 py-3">
                  <span
                    className={
                      r.countdownLabel === 'Overdue'
                        ? 'text-red-400 font-semibold'
                        : 'text-[var(--bv-accent,#16836A)]'
                    }
                  >
                    {r.countdownLabel}
                  </span>
                </td>
                <td className="px-3 py-3">
                  <StatusPill status={r.status} />
                </td>
                <td className="px-3 py-3">
                  {r.tenant_is_active ? (
                    <span className="text-emerald-400">Active</span>
                  ) : (
                    <span className="text-red-400">Blocked</span>
                  )}
                </td>
                <td className="px-3 py-3">
                  <Link
                    href={`/superadmin/billing/tenant/${r.tenant_id}`}
                    className="text-[var(--bv-accent,#16836A)] hover:underline text-xs font-semibold"
                  >
                    Open
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  const colors: Record<string, string> = {
    ACTIVE: 'bg-emerald-900/50 text-emerald-300',
    PAYMENT_DUE: 'bg-amber-900/50 text-amber-300',
    OVERDUE: 'bg-orange-900/50 text-orange-300',
    SUSPENDED: 'bg-red-900/50 text-red-300',
    DRAFT: 'bg-gray-800 text-gray-300',
    CANCELLED: 'bg-gray-800 text-gray-400',
  };
  return (
    <span
      className={`inline-block px-2 py-0.5 rounded text-xs font-semibold ${
        colors[status] || 'bg-gray-800 text-gray-300'
      }`}
    >
      {status}
    </span>
  );
}
