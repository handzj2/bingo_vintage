'use client';
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Loader2 } from 'lucide-react';
import { api, askText, errMsg, fmtUGX, newKey, Deposit, FieldCollection, FinTxn, Remittance } from './api';

const inputCls = 'w-full rounded-xl border border-bv-border px-3 py-2 text-sm';
const btnCls = 'px-4 py-2 rounded-xl bg-bv-accent text-white text-sm font-bold disabled:opacity-50';

/** Transfers between drawers and bank accounts. */
export function TransfersPanel({ onDone }: { onDone: () => void }) {
  const [f, setF] = useState({ amount: '', fromKind: 'drawer', from: '', toKind: 'drawer', to: '', reference: '', reason: '' });
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/financial-operations/transfers', {
        method: 'POST',
        body: {
          amount: Number(f.amount), reference: f.reference.trim(), reason: f.reason.trim(), idempotencyKey: newKey('tr'),
          ...(f.fromKind === 'drawer' ? { fromDrawerId: Number(f.from) } : { fromAccountId: Number(f.from) }),
          ...(f.toKind === 'drawer' ? { toDrawerId: Number(f.to) } : { toAccountId: Number(f.to) }),
        },
      });
      toast.success('Transfer requested; a second user must approve it');
      setF({ amount: '', fromKind: 'drawer', from: '', toKind: 'drawer', to: '', reference: '', reason: '' });
      onDone();
    } catch (err) { toast.error(errMsg(err)); } finally { setBusy(false); }
  };
  const side = (label: 'from' | 'to') => {
    const kind = label === 'from' ? f.fromKind : f.toKind;
    return (
      <div className="flex gap-2">
        <select value={kind} onChange={(e) => setF({ ...f, [label === 'from' ? 'fromKind' : 'toKind']: e.target.value })} className="rounded-xl border border-bv-border px-2 py-2 text-sm">
          <option value="drawer">Drawer</option><option value="account">Bank account</option>
        </select>
        <input required type="number" min="1" placeholder={`${label === 'from' ? 'Source' : 'Destination'} ${kind} ID`} value={label === 'from' ? f.from : f.to}
          onChange={(e) => setF({ ...f, [label]: e.target.value })} className={inputCls} />
      </div>
    );
  };
  return (
    <form onSubmit={submit} className="bg-bv-surface rounded-2xl border border-bv-border p-6 space-y-3 max-w-lg">
      <p className="text-xs text-bv-meta">A transfer moves money between your own drawers and bank accounts. It is not income or expense and changes nothing until another user approves it.</p>
      {side('from')}{side('to')}
      <input required type="number" min="1" placeholder="Amount (UGX)" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} className={inputCls} />
      <input required placeholder="Reference" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} className={inputCls} />
      <input required placeholder="Reason" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} className={inputCls} />
      <button disabled={busy} className={btnCls}>Request transfer</button>
    </form>
  );
}

/** Field collections (officer-held cash) and remittances. */
export function FieldPanel({ userId, canConfirm, canManage }: { userId?: number; canConfirm: boolean; canManage: boolean }) {
  const [cols, setCols] = useState<FieldCollection[]>([]);
  const [rems, setRems] = useState<Remittance[]>([]);
  const [sel, setSel] = useState<number[]>([]);
  const [f, setF] = useState({ amount: '', reference: '', collectionType: 'OTHER_INCOME', notes: '' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [c, r] = await Promise.all([
        api<FieldCollection[]>('/financial-operations/field-collections'),
        api<Remittance[]>('/financial-operations/remittances'),
      ]);
      setCols(c); setRems(r);
    } catch (err) { toast.error(errMsg(err)); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast.success(ok); await load(); } catch (err) { toast.error(errMsg(err)); } finally { setBusy(false); }
  };
  const mine = cols.filter((c) => c.status === 'HELD' && c.officerId === userId);

  return (
    <div className="space-y-6">
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-900">
        Field collections are officer-held cash. They are not branch cash and not in any drawer until a cashier confirms the amount actually received.
      </div>
      {canManage && (
        <form onSubmit={(e) => { e.preventDefault(); run(() => api('/financial-operations/field-collections', { method: 'POST', body: { amount: Number(f.amount), reference: f.reference.trim(), collectionType: f.collectionType, notes: f.notes || undefined } }).then(() => setF({ amount: '', reference: '', collectionType: 'OTHER_INCOME', notes: '' })), 'Collection recorded'); }}
          className="bg-bv-surface rounded-2xl border border-bv-border p-5 space-y-3 max-w-lg">
          <h3 className="font-bold text-sm">Record a field collection</h3>
          <select value={f.collectionType} onChange={(e) => setF({ ...f, collectionType: e.target.value })} className={inputCls}>
            <option value="OTHER_INCOME">Other income</option><option value="FINE">Fine</option>
          </select>
          <input required type="number" min="1" placeholder="Amount (UGX)" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} className={inputCls} />
          <input required placeholder="Receipt / reference (unique)" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} className={inputCls} />
          <button disabled={busy} className={btnCls}>Record</button>
        </form>
      )}
      <div className="bg-bv-surface rounded-2xl border border-bv-border overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-bv-hover text-bv-meta text-xs uppercase"><tr>
            <th className="px-3 py-2" /><th className="px-3 py-2 text-left">Ref</th><th className="px-3 py-2 text-left">Type</th>
            <th className="px-3 py-2 text-right">Amount</th><th className="px-3 py-2 text-left">Status</th><th className="px-3 py-2 text-left">Date</th>
          </tr></thead>
          <tbody className="divide-y divide-bv-border">
            {cols.map((c) => (
              <tr key={c.id}>
                <td className="px-3 py-2">{c.status === 'HELD' && c.officerId === userId && (
                  <input type="checkbox" checked={sel.includes(c.id)} onChange={(e) => setSel(e.target.checked ? [...sel, c.id] : sel.filter((x) => x !== c.id))} />)}</td>
                <td className="px-3 py-2 font-mono text-xs">{c.reference}</td><td className="px-3 py-2">{c.collectionType}</td>
                <td className="px-3 py-2 text-right">{fmtUGX(c.amount)}</td><td className="px-3 py-2">{c.status}</td><td className="px-3 py-2">{c.collectionDate}</td>
              </tr>
            ))}
            {cols.length === 0 && <tr><td colSpan={6} className="p-6 text-center text-bv-muted">No field collections</td></tr>}
          </tbody>
        </table>
      </div>
      {canManage && mine.length > 0 && (
        <button disabled={busy || sel.length === 0} className={btnCls}
          onClick={() => run(() => api('/financial-operations/remittances', { method: 'POST', body: { collectionIds: sel } }).then(() => setSel([])), 'Remittance submitted to a cashier')}>
          Hand over selected ({sel.length}) to a cashier
        </button>
      )}
      <div className="bg-bv-surface rounded-2xl border border-bv-border overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-bv-hover text-bv-meta text-xs uppercase"><tr>
            <th className="px-3 py-2 text-left">#</th><th className="px-3 py-2 text-right">Declared</th><th className="px-3 py-2 text-right">Received</th>
            <th className="px-3 py-2 text-right">Shortage</th><th className="px-3 py-2 text-left">Status</th><th className="px-3 py-2 text-right">Action</th>
          </tr></thead>
          <tbody className="divide-y divide-bv-border">
            {rems.map((r) => (
              <tr key={r.id}>
                <td className="px-3 py-2">#{r.id}</td><td className="px-3 py-2 text-right">{fmtUGX(r.totalAmount)}</td>
                <td className="px-3 py-2 text-right">{r.actualAmount === null ? '—' : fmtUGX(r.actualAmount)}</td>
                <td className="px-3 py-2 text-right">{r.variance === null ? '—' : fmtUGX(r.variance)}</td><td className="px-3 py-2">{r.status}</td>
                <td className="px-3 py-2 text-right whitespace-nowrap">
                  {r.status === 'SUBMITTED' && canConfirm && r.officerId !== userId && (<>
                    <button disabled={busy} className="text-xs font-semibold text-green-700 mr-3" onClick={() => {
                      const drawer = askText('Cash drawer ID receiving the money', 1); if (!drawer) return;
                      const actual = window.prompt(`Amount actually received (declared ${r.totalAmount})`); if (!actual) return;
                      const declared = Number(r.totalAmount);
                      const explanation = Number(actual) < declared ? askText('Explain the shortage', 10) : null;
                      if (Number(actual) < declared && !explanation) return;
                      run(() => api(`/financial-operations/remittances/${r.id}/confirm`, { method: 'POST', body: { actualAmount: Number(actual), cashDrawerId: Number(drawer), explanation: explanation ?? undefined } }), 'Remittance confirmed');
                    }}>Confirm receipt</button>
                    <button disabled={busy} className="text-xs font-semibold text-red-600" onClick={() => {
                      const reason = askText('Reason for rejecting', 5); if (!reason) return;
                      run(() => api(`/financial-operations/remittances/${r.id}/reject`, { method: 'POST', body: { reason } }), 'Remittance rejected');
                    }}>Reject</button>
                  </>)}
                </td>
              </tr>
            ))}
            {rems.length === 0 && <tr><td colSpan={6} className="p-6 text-center text-bv-muted">No remittances</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface Position { from: string; to: string; components: Record<string, string>; finOpsCashMovement: string; unremittedFieldCollections: { total: string; count: number }; pendingApproval: number; formula: string }
interface Recon { ranAt: string; ok: boolean; checks: { name: string; ok: boolean; count: number; sample: unknown[] }[] }

/** Daily position, deposit liability and the reconciliation run. */
export function ReportsPanel({ canReconcile, canConfirmAccounts }: { canReconcile: boolean; canConfirmAccounts: boolean }) {
  const [pos, setPos] = useState<Position | null>(null);
  const [recon, setRecon] = useState<Recon | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => { setBusy(true); try { await fn(); } catch (err) { toast.error(errMsg(err)); } finally { setBusy(false); } };
  useEffect(() => { run(async () => setPos(await api<Position>('/financial-operations/reports/daily-position'))); }, []);

  return (
    <div className="space-y-6">
      {busy && <Loader2 className="w-5 h-5 animate-spin text-bv-accent" />}
      {pos && (
        <div className="bg-bv-surface rounded-2xl border border-bv-border p-5">
          <h3 className="font-bold text-sm mb-3">Position for {pos.from === pos.to ? pos.from : `${pos.from} to ${pos.to}`}</h3>
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
            {Object.entries(pos.components).map(([k, v]) => (<div key={k}><dt className="text-xs text-bv-meta">{k}</dt><dd className="font-semibold">{fmtUGX(v)}</dd></div>))}
          </dl>
          <p className="mt-3 text-sm font-bold">Financial-operations cash movement: {fmtUGX(pos.finOpsCashMovement)}</p>
          <p className="text-xs text-bv-meta mt-1">Unremitted field collections (not branch cash): {fmtUGX(pos.unremittedFieldCollections.total)} in {pos.unremittedFieldCollections.count}. Awaiting approval: {pos.pendingApproval}.</p>
          <p className="text-xs text-bv-meta mt-2">{pos.formula}</p>
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        {canReconcile && <button disabled={busy} className={btnCls} onClick={() => run(async () => setRecon(await api<Recon>('/financial-operations/reconciliation')))}>Run reconciliation</button>}
        {canConfirmAccounts && <button disabled={busy} className="px-4 py-2 rounded-xl border border-bv-border text-sm font-bold" onClick={() => {
          if (!window.confirm('Confirm the whole chart of accounts as the accountant? Money movements cannot post until accounts are confirmed.')) return;
          run(async () => { const r = await api<{ confirmed: number }>('/finance-core/accounts/confirm', { method: 'POST', body: {} }); toast.success(`${r.confirmed} account(s) confirmed`); });
        }}>Confirm chart of accounts</button>}
      </div>
      {recon && (
        <div className="bg-bv-surface rounded-2xl border border-bv-border p-5 space-y-2">
          <p className={`font-bold text-sm ${recon.ok ? 'text-green-700' : 'text-red-600'}`}>{recon.ok ? 'All checks passed' : 'Exceptions found'} · {recon.ranAt}</p>
          {recon.checks.map((c) => (
            <div key={c.name} className="text-sm"><span className={c.ok ? 'text-green-700' : 'text-red-600'}>{c.ok ? '✓' : `✗ ${c.count}`}</span> {c.name}
              {!c.ok && <pre className="text-xs bg-bv-hover rounded-lg p-2 mt-1 overflow-x-auto">{JSON.stringify(c.sample, null, 2)}</pre>}</div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Deposit refund / allocation actions for one deposit row. */
export function DepositActions({ d, canRefund, onDone }: { d: Deposit; canRefund: boolean; onDone: () => void }) {
  const available = Number(d.amountReceived) - Number(d.amountAllocated) - Number(d.amountRefunded);
  const [busy, setBusy] = useState(false);
  if (!canRefund || available <= 0 || d.status === 'REVERSED') return <span className="text-xs text-bv-meta">—</span>;
  const refund = async () => {
    const amount = window.prompt(`Refund amount (available ${available})`); if (!amount) return;
    const drawer = askText('Cash drawer ID paying the refund', 1); if (!drawer) return;
    const reason = askText('Reason for the refund', 10); if (!reason) return;
    const reference = askText('Payout reference', 3); if (!reference) return;
    setBusy(true);
    try {
      await api(`/financial-operations/deposits/${d.id}/refund`, { method: 'POST', body: { amount: Number(amount), cashDrawerId: Number(drawer), reason, reference, idempotencyKey: newKey('rf') } });
      toast.success('Refund requested; a second user must approve the payout'); onDone();
    } catch (err) { toast.error(errMsg(err)); } finally { setBusy(false); }
  };
  return <button disabled={busy} onClick={refund} className="text-xs font-semibold text-red-600">Request refund</button>;
}

/** Reverse a posted transaction (needs a second approver). */
export function ReverseButton({ t, onDone }: { t: FinTxn; onDone: () => void }) {
  if (t.status !== 'POSTED' || t.reversalOfId || t.type === 'REMITTANCE') return null;
  return (
    <button className="text-xs font-semibold text-bv-muted ml-3" onClick={async () => {
      const reason = askText('Reason for reversing this posted transaction', 10); if (!reason) return;
      try { await api(`/financial-operations/transactions/${t.id}/reverse`, { method: 'POST', body: { reason } }); toast.success('Reversal requested; a second user must approve'); onDone(); }
      catch (err) { toast.error(errMsg(err)); }
    }}>Reverse</button>
  );
}
