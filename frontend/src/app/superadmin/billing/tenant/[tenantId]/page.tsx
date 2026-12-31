'use client';

import { useEffect, useMemo, useState, useCallback } from 'react';
import { useParams } from 'next/navigation';
import { superadminApi } from '@/lib/api/superadmin';
import Link from 'next/link';

/** Platform subscription display only — not borrower currency. */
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

function invoiceStatusLabel(raw: string) {
  const s = (raw || '').toUpperCase();
  if (s === 'PAID') return 'Paid';
  if (s === 'PARTIALLY_PAID') return 'Partially Paid';
  if (s === 'OVERDUE') return 'Overdue';
  if (s === 'CANCELLED') return 'Cancelled';
  if (s === 'ISSUED' || s === 'DRAFT' || s === 'PENDING') return 'Pending';
  return raw || 'Pending';
}

function invoiceStatusClass(raw: string) {
  const label = invoiceStatusLabel(raw);
  if (label === 'Paid') return 'bg-[#16836A]/20 text-[#16836A]';
  if (label === 'Partially Paid') return 'bg-sky-950 text-sky-200';
  if (label === 'Overdue') return 'bg-red-950 text-red-300';
  if (label === 'Cancelled') return 'bg-gray-900 text-gray-400';
  return 'bg-amber-950 text-amber-200';
}

const AMOUNT_PRESETS: Record<string, number[]> = {
  USD: [50, 100, 150, 200, 250, 300, 500, 1000],
  UGX: [50000, 100000, 150000, 200000, 250000, 300000, 500000, 1000000],
};

export default function TenantBillingProfilePage() {
  const params = useParams();
  const tenantId = Number(params.tenantId);
  const [profile, setProfile] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [showPay, setShowPay] = useState(false);
  const [confirmPay, setConfirmPay] = useState(false);
  const [amountMode, setAmountMode] = useState<string>('100');
  const [customAmount, setCustomAmount] = useState('');
  const [payForm, setPayForm] = useState({
    paymentDate: new Date().toISOString().slice(0, 10),
    method: 'MOBILE_MONEY',
    transactionRef: '',
    notes: '',
    currency: 'USD',
  });
  const [saving, setSaving] = useState(false);

  const [paySearch, setPaySearch] = useState('');
  const [payStatusFilter, setPayStatusFilter] = useState('');
  const [reverseId, setReverseId] = useState<number | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [editPay, setEditPay] = useState<any>(null);
  const [editForm, setEditForm] = useState({
    transactionRef: '',
    receiptRef: '',
    notes: '',
    paymentDate: '',
    reason: '',
  });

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

  const resolvedAmount = useMemo(() => {
    if (amountMode === 'custom') return Number(customAmount);
    return Number(amountMode);
  }, [amountMode, customAmount]);

  const currency = String(profile?.subscription?.currency || payForm.currency || 'USD').toUpperCase();

  async function submitPayment() {
    setSaving(true);
    setError('');
    setMsg('');
    try {
      if (!resolvedAmount || resolvedAmount <= 0) {
        throw new Error('Enter a valid amount');
      }
      const idempotencyKey =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `sa-pay-${tenantId}-${Date.now()}`;
      const res: any = await superadminApi.recordSubPayment({
        tenantId,
        amount: resolvedAmount,
        currency,
        paymentDate: payForm.paymentDate,
        method: payForm.method,
        transactionRef: payForm.transactionRef || undefined,
        notes: payForm.notes || undefined,
        idempotencyKey,
      });
      if (res.success === false) throw new Error(res.message || 'Failed');
      setMsg(
        `Payment of ${fmtMoney(resolvedAmount, currency)} recorded.` +
          `${res.data?.renewed ? ' Subscription renewed.' : ''}` +
          `${res.data?.reactivated ? ' Access restored (billing).' : ''}`,
      );
      setShowPay(false);
      setConfirmPay(false);
      setCustomAmount('');
      setAmountMode('100');
      await load();
    } catch (err: any) {
      setError(err?.message || 'Payment failed');
      setConfirmPay(false);
    } finally {
      setSaving(false);
    }
  }

  async function suspend() {
    const reason = window.prompt('Internal reason for suspension (audit)?');
    if (!reason) return;
    const customerReason =
      window.prompt('Customer-facing restriction text (optional)?') || undefined;
    const subId = profile?.subscription?.id;
    if (!subId) return;
    try {
      await superadminApi.suspendSubscription(subId, reason);
      setMsg('Organisation suspended for billing.');
      await load();
    } catch (e: any) {
      setError(e?.message || 'Suspend failed');
    }
  }

  async function reactivate() {
    const reason = window.prompt('Reason for manual reactivation?');
    if (!reason) return;
    const subId = profile?.subscription?.id;
    if (!subId) return;
    try {
      await superadminApi.reactivateSubscription(subId, reason);
      setMsg('Reactivation requested. Admin deactivation is still respected by the server.');
      await load();
    } catch (e: any) {
      setError(e?.message || 'Reactivate failed');
    }
  }

  async function confirmReverse() {
    if (!reverseId || reverseReason.trim().length < 3) {
      setError('Reversal requires a reason (min 3 characters).');
      return;
    }
    setSaving(true);
    try {
      await superadminApi.reverseSubPayment(reverseId, reverseReason.trim());
      setMsg('Payment reversed. Audit trail retained.');
      setReverseId(null);
      setReverseReason('');
      await load();
    } catch (e: any) {
      setError(e?.message || 'Reverse failed');
    } finally {
      setSaving(false);
    }
  }

  async function saveEditMeta() {
    if (!editPay || editForm.reason.trim().length < 3) {
      setError('Correction requires a reason.');
      return;
    }
    setSaving(true);
    try {
      await superadminApi.updateSubPaymentMeta(editPay.id, {
        transactionRef: editForm.transactionRef || undefined,
        receiptRef: editForm.receiptRef || undefined,
        notes: editForm.notes || undefined,
        paymentDate: editForm.paymentDate || undefined,
        reason: editForm.reason.trim(),
      });
      setMsg('Payment details updated (amount unchanged). Audit recorded.');
      setEditPay(null);
      await load();
    } catch (e: any) {
      setError(e?.message || 'Update failed');
    } finally {
      setSaving(false);
    }
  }

  const payments = useMemo(() => {
    const list = profile?.payments || [];
    return list.filter((p: any) => {
      if (payStatusFilter && String(p.status).toUpperCase() !== payStatusFilter) return false;
      if (!paySearch.trim()) return true;
      const q = paySearch.toLowerCase();
      const blob = [
        p.transaction_ref,
        p.transactionRef,
        p.receipt_ref,
        p.receiptRef,
        p.notes,
        p.method,
        p.id,
        p.amount,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return blob.includes(q);
    });
  }, [profile, paySearch, payStatusFilter]);

  if (loading && !profile) {
    return <div className="p-6 text-bv-meta">Loading organisation billing…</div>;
  }

  const sub = profile?.subscription;

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Link href="/superadmin/billing" className="text-sm text-[#16836A] hover:underline">
            ← Billing dashboard
          </Link>
          <h1 className="text-xl font-semibold text-white mt-1">
            {profile?.organisation?.name || profile?.tenant?.name || `Tenant #${tenantId}`}
          </h1>
          <p className="text-sm text-bv-meta">
            Platform subscription billing (USD presentation). Loan and cashier ledgers are not modified here.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setShowPay(true)}
            className="rounded-lg bg-[#16836A] text-white text-sm px-3 py-2"
          >
            Record payment
          </button>
          <button
            type="button"
            onClick={suspend}
            className="rounded-lg border border-red-800 text-red-300 text-sm px-3 py-2"
          >
            Suspend
          </button>
          <button
            type="button"
            onClick={reactivate}
            className="rounded-lg border border-gray-600 text-white text-sm px-3 py-2"
          >
            Reactivate
          </button>
        </div>
      </div>

      {msg && (
        <div className="rounded-lg border border-[#16836A]/40 bg-[#16836A]/10 text-[#9FE0C8] text-sm px-3 py-2">
          {msg}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-800 bg-red-950/40 text-red-200 text-sm px-3 py-2">
          {error}
        </div>
      )}

      {sub && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Stat label="Plan amount" value={fmtMoney(sub.amount, sub.currency || 'USD')} />
          <Stat label="Outstanding" value={fmtMoney(sub.outstandingBalance ?? sub.outstanding_balance, sub.currency || 'USD')} />
          <Stat label="Status" value={sub.status} />
          <Stat label="Paid through" value={sub.paidThroughDate || sub.paid_through_date || '—'} />
          <Stat label="Next due" value={sub.nextDueAt || sub.next_due_at ? String(sub.nextDueAt || sub.next_due_at).slice(0, 16) : '—'} />
          <Stat label="Frequency" value={sub.frequency || '—'} />
          <Stat label="Grace (days)" value={String(sub.gracePeriodDays ?? sub.grace_period_days ?? '—')} />
          <Stat label="Agreement" value={sub.agreementRef || sub.agreement_ref || '—'} />
          <Stat label="Credit" value={fmtMoney(Number(sub.unappliedCredit ?? sub.unapplied_credit ?? 0), sub.currency || 'USD')} />
          <Stat label="Countdown" value={sub.countdownLabel || '—'} />
          <Stat label="Currency (stored)" value={sub.currency || 'USD'} />
        </div>
      )}

      {/* Invoices */}
      <section>
        <h2 className="text-white font-semibold mb-2">Invoices</h2>
        <div className="overflow-x-auto rounded-xl border border-gray-800">
          <table className="w-full text-sm">
            <thead className="bg-black/40 text-bv-meta text-left">
              <tr>
                <th className="px-3 py-2">Invoice</th>
                <th className="px-3 py-2">Period</th>
                <th className="px-3 py-2">Due</th>
                <th className="px-3 py-2">Due amount</th>
                <th className="px-3 py-2">Paid</th>
                <th className="px-3 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {(profile?.invoices || []).map((i: any) => (
                <tr key={i.id || i.invoiceNumber} className="border-t border-gray-800">
                  <td className="px-3 py-2 text-white">{i.invoiceNumber}</td>
                  <td className="px-3 py-2 text-bv-meta">
                    {i.periodStart} → {i.periodEnd}
                  </td>
                  <td className="px-3 py-2 text-bv-meta">{i.dueDate}</td>
                  <td className="px-3 py-2 text-white tabular-nums">
                    {fmtMoney(i.amountDue, currency)}
                  </td>
                  <td className="px-3 py-2 text-white tabular-nums">
                    {fmtMoney(i.amountPaid, currency)}
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${invoiceStatusClass(
                        i.status,
                      )}`}
                    >
                      {invoiceStatusLabel(i.status)}
                    </span>
                  </td>
                </tr>
              ))}
              {!(profile?.invoices || []).length && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-bv-meta">
                    No invoices yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Payments */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-white font-semibold">Payment history</h2>
          <div className="flex flex-wrap gap-2">
            <input
              value={paySearch}
              onChange={(e) => setPaySearch(e.target.value)}
              placeholder="Search ref, notes, amount…"
              className="rounded-lg border border-gray-700 bg-black/30 text-white text-sm px-3 py-1.5"
            />
            <select
              value={payStatusFilter}
              onChange={(e) => setPayStatusFilter(e.target.value)}
              className="rounded-lg border border-gray-700 bg-black/30 text-white text-sm px-3 py-1.5"
            >
              <option value="">All</option>
              <option value="COMPLETED">Completed</option>
              <option value="REVERSED">Reversed</option>
              <option value="DISPUTED">Disputed</option>
            </select>
          </div>
        </div>
        <div className="overflow-x-auto rounded-xl border border-gray-800">
          <table className="w-full text-sm">
            <thead className="bg-black/40 text-bv-meta text-left">
              <tr>
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Amount</th>
                <th className="px-3 py-2">Method</th>
                <th className="px-3 py-2">Reference</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Actions</th>
              </tr>
            </thead>
            <tbody>
              {payments.map((p: any) => (
                <tr key={p.id} className="border-t border-gray-800">
                  <td className="px-3 py-2 text-bv-meta">
                    {p.payment_date || p.paymentDate}
                  </td>
                  <td className="px-3 py-2 text-white tabular-nums">
                    {fmtMoney(p.amount, p.currency || currency)}
                  </td>
                  <td className="px-3 py-2 text-bv-meta">{p.method}</td>
                  <td className="px-3 py-2 text-bv-meta">
                    {p.transaction_ref || p.transactionRef || '—'}
                  </td>
                  <td className="px-3 py-2 text-bv-meta">{p.status}</td>
                  <td className="px-3 py-2 space-x-2">
                    {p.status === 'COMPLETED' && (
                      <>
                        <button
                          type="button"
                          className="text-[#16836A] text-xs hover:underline"
                          onClick={() => {
                            setEditPay(p);
                            setEditForm({
                              transactionRef: p.transaction_ref || p.transactionRef || '',
                              receiptRef: p.receipt_ref || p.receiptRef || '',
                              notes: p.notes || '',
                              paymentDate: String(p.payment_date || p.paymentDate || '').slice(0, 10),
                              reason: '',
                            });
                          }}
                        >
                          Edit details
                        </button>
                        <button
                          type="button"
                          className="text-red-300 text-xs hover:underline"
                          onClick={() => {
                            setReverseId(p.id);
                            setReverseReason('');
                          }}
                        >
                          Reverse
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
              {!payments.length && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-bv-meta">
                    No payments match the filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Record payment modal */}
      {showPay && (
        <Modal title="Record subscription payment" onClose={() => { setShowPay(false); setConfirmPay(false); }}>
          <div className="space-y-3 text-sm">
            <p className="text-bv-meta">
              Amount is recorded for <strong className="text-white">platform subscription</strong> in {currency}.
              This does not post to borrower loan accounts.
            </p>
            <label className="block">
              <span className="text-bv-meta text-xs">Amount</span>
              <select
                value={amountMode}
                onChange={(e) => setAmountMode(e.target.value)}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
              >
                {(AMOUNT_PRESETS[currency] || AMOUNT_PRESETS.USD).map((a) => (
                  <option key={a} value={String(a)}>
                    {fmtMoney(a, currency)}
                  </option>
                ))}
                <option value="custom">Custom amount…</option>
              </select>
            </label>
            {amountMode === 'custom' && (
              <label className="block">
                <span className="text-bv-meta text-xs">Custom amount</span>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={customAmount}
                  onChange={(e) => setCustomAmount(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
                />
              </label>
            )}
            <label className="block">
              <span className="text-bv-meta text-xs">Payment date</span>
              <input
                type="date"
                value={payForm.paymentDate}
                onChange={(e) => setPayForm({ ...payForm, paymentDate: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-bv-meta text-xs">Method</span>
              <select
                value={payForm.method}
                onChange={(e) => setPayForm({ ...payForm, method: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
              >
                <option value="MOBILE_MONEY">Mobile money</option>
                <option value="BANK_TRANSFER">Bank transfer</option>
                <option value="CASH">Cash</option>
                <option value="OTHER">Other</option>
              </select>
            </label>
            <label className="block">
              <span className="text-bv-meta text-xs">Transaction reference</span>
              <input
                value={payForm.transactionRef}
                onChange={(e) => setPayForm({ ...payForm, transactionRef: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-bv-meta text-xs">Notes</span>
              <textarea
                value={payForm.notes}
                onChange={(e) => setPayForm({ ...payForm, notes: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
                rows={2}
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                className="px-3 py-2 text-bv-meta"
                onClick={() => { setShowPay(false); setConfirmPay(false); }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                className="rounded-lg bg-[#16836A] text-white px-4 py-2"
                onClick={() => setConfirmPay(true)}
              >
                Continue
              </button>
            </div>
          </div>
        </Modal>
      )}

      {confirmPay && (
        <Modal title="Confirm payment" onClose={() => setConfirmPay(false)}>
          <p className="text-sm text-bv-meta mb-3">
            Record <strong className="text-white">{fmtMoney(resolvedAmount, currency)}</strong> for this
            organisation's platform subscription in <strong className="text-white">{currency}</strong> on <strong className="text-white">{payForm.paymentDate}</strong>?
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" className="px-3 py-2 text-bv-meta" onClick={() => setConfirmPay(false)}>
              Back
            </button>
            <button
              type="button"
              disabled={saving}
              className="rounded-lg bg-[#16836A] text-white px-4 py-2"
              onClick={submitPayment}
            >
              {saving ? 'Saving…' : 'Confirm & record'}
            </button>
          </div>
        </Modal>
      )}

      {reverseId != null && (
        <Modal title="Reverse payment" onClose={() => setReverseId(null)}>
          <p className="text-sm text-bv-meta mb-2">
            Reversal undoes allocations and is audited. Amount corrections that need a different total should
            reverse then re-record.
          </p>
          <label className="block text-sm">
            <span className="text-bv-meta text-xs">Reason (required)</span>
            <textarea
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
              rows={3}
            />
          </label>
          <div className="flex justify-end gap-2 mt-3">
            <button type="button" className="px-3 py-2 text-bv-meta" onClick={() => setReverseId(null)}>
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              className="rounded-lg bg-red-800 text-white px-4 py-2"
              onClick={confirmReverse}
            >
              {saving ? 'Working…' : 'Confirm reverse'}
            </button>
          </div>
        </Modal>
      )}

      {editPay && (
        <Modal title="Edit payment details" onClose={() => setEditPay(null)}>
          <p className="text-sm text-bv-meta mb-2">
            Metadata only — amount and allocations stay the same. Every change is written to audit.
          </p>
          <div className="space-y-2 text-sm">
            <label className="block">
              <span className="text-bv-meta text-xs">Payment date</span>
              <input
                type="date"
                value={editForm.paymentDate}
                onChange={(e) => setEditForm({ ...editForm, paymentDate: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-bv-meta text-xs">Transaction ref</span>
              <input
                value={editForm.transactionRef}
                onChange={(e) => setEditForm({ ...editForm, transactionRef: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-bv-meta text-xs">Receipt ref</span>
              <input
                value={editForm.receiptRef}
                onChange={(e) => setEditForm({ ...editForm, receiptRef: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-bv-meta text-xs">Notes</span>
              <textarea
                value={editForm.notes}
                onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
                rows={2}
              />
            </label>
            <label className="block">
              <span className="text-bv-meta text-xs">Reason for correction (required)</span>
              <input
                value={editForm.reason}
                onChange={(e) => setEditForm({ ...editForm, reason: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-700 bg-black/40 text-white px-3 py-2"
              />
            </label>
          </div>
          <div className="flex justify-end gap-2 mt-3">
            <button type="button" className="px-3 py-2 text-bv-meta" onClick={() => setEditPay(null)}>
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              className="rounded-lg bg-[#16836A] text-white px-4 py-2"
              onClick={saveEditMeta}
            >
              {saving ? 'Saving…' : 'Save correction'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-gray-800 bg-[var(--bv-sidebar,#101820)] p-3">
      <div className="text-xs text-bv-meta uppercase">{label}</div>
      <div className="text-white font-semibold mt-1 text-sm break-all">{value}</div>
    </div>
  );
}

function Modal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70">
      <div
        className="w-full max-w-md rounded-xl border border-gray-700 bg-[#101820] p-4 shadow-xl"
        role="dialog"
        aria-modal="true"
      >
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-white font-semibold">{title}</h3>
          <button type="button" onClick={onClose} className="text-bv-meta hover:text-white text-sm">
            Close
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
