'use client';
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Loader2, Plus, RefreshCw } from 'lucide-react';
import { api, askText, errMsg, fmtUGX } from '@/features/finops/api';

interface RecoveryCase { id: number; status: string; loanId: number; clientId: number; bikeId: number | null }
interface Settlement {
  id: number; principalOutstanding?: number | string; accruedInterest?: number | string; frozenTotal?: number | string;
  offsetApplied?: number | string; writeOffAmount?: number | string;
}
interface Detail { case?: RecoveryCase; settlements?: Settlement[] }

const btn = 'px-2 py-1 text-xs font-bold rounded-lg disabled:opacity-50';

export default function RecoveryPage() {
  const [rows, setRows] = useState<RecoveryCase[]>([]);
  const [loading, setLoading] = useState(true);
  const [loanId, setLoanId] = useState('');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try { setRows(await api<RecoveryCase[]>('/recovery')); }
    catch (e) { toast.error(errMsg(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const openDetail = async (id: number) => {
    try { setDetail(await api<Detail>(`/recovery/${id}`)); } catch (e) { toast.error(errMsg(e)); }
  };

  const act = async (id: number, path: string, body: Record<string, unknown>, msg: string) => {
    setSaving(true);
    try {
      await api(`/recovery/${id}/${path}`, { method: 'POST', body });
      toast.success(msg);
      await load();
      if (detail?.case?.id === id) await openDetail(id);
    } catch (e) { toast.error(errMsg(e)); }
    finally { setSaving(false); }
  };

  const openCase = async () => {
    if (!loanId) return;
    setSaving(true);
    try {
      await api('/recovery', { method: 'POST', body: { loanId: Number(loanId) } });
      toast.success('Recovery case opened; a different admin must authorise it');
      setLoanId('');
      await load();
    } catch (e) { toast.error(errMsg(e)); }
    finally { setSaving(false); }
  };

  const authorise = (c: RecoveryCase) => {
    const notes = askText('Authorisation notes', 5); if (notes) act(c.id, 'authorise', { notes }, 'Authorised');
  };
  const inspect = (c: RecoveryCase) => {
    const conditionNotes = askText('Condition of the motorcycle', 5); if (!conditionNotes) return;
    const ev = window.prompt('Estimated value in UGX (optional)');
    act(c.id, 'inspect', { conditionNotes, estimatedValue: ev ? Number(ev) : undefined }, 'Inspected');
  };
  const close = (c: RecoveryCase) => {
    const reason = askText('Reason for closing the case', 10); if (reason) act(c.id, 'close', { reason }, 'Closed');
  };
  const cancel = (c: RecoveryCase) => {
    const reason = askText('Reason for cancelling the case', 10); if (reason) act(c.id, 'cancel', { reason }, 'Cancelled');
  };
  const release = (c: RecoveryCase) => {
    const reason = askText('Reason for returning the bike to stock', 10);
    if (reason && window.confirm('Return this motorcycle to AVAILABLE stock?')) act(c.id, 'release-to-stock', { reason }, 'Released to stock');
  };

  return (
    <div className="min-h-screen bg-bv-hover p-4 sm:p-6">
      <div className="max-w-5xl mx-auto">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-xl font-bold text-bv-text">Motorcycle Recovery</h1>
            <p className="text-sm text-bv-muted">No automatic write-off or valuation offset — settlement is report only</p>
          </div>
          <button aria-label="Refresh" onClick={load} className="p-2 rounded-xl bg-bv-surface border border-bv-border">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="bg-bv-surface rounded-2xl border border-bv-border p-4 mb-6 flex flex-wrap gap-2 items-end">
          <div>
            <label htmlFor="rec-loan" className="text-xs text-bv-meta">Loan ID</label>
            <input id="rec-loan" type="number" value={loanId} onChange={(e) => setLoanId(e.target.value)}
              className="block w-32 rounded-xl border border-bv-border px-3 py-2 text-sm" />
          </div>
          <button disabled={saving || !loanId} onClick={openCase}
            className="flex items-center gap-2 px-4 py-2 rounded-xl bg-bv-accent text-white text-sm font-bold disabled:opacity-50">
            <Plus className="w-4 h-4" /> Open case
          </button>
        </div>

        {loading ? (
          <div className="flex justify-center py-12"><Loader2 className="w-6 h-6 animate-spin text-bv-accent" /></div>
        ) : (
          <div className="grid gap-3">
            {rows.map((c) => (
              <div key={c.id} className="bg-bv-surface rounded-2xl border border-bv-border p-4">
                <div className="flex flex-wrap justify-between gap-2">
                  <div>
                    <span className="font-bold">Case #{c.id}</span>
                    <span className="ml-2 text-xs font-bold px-2 py-0.5 rounded-lg bg-bv-hover">{c.status}</span>
                    <p className="text-sm text-bv-muted mt-1">Loan {c.loanId} · Client {c.clientId} · Bike {c.bikeId ?? '—'}</p>
                  </div>
                  <div className="flex flex-wrap gap-1 items-start">
                    <button onClick={() => openDetail(c.id)} className={`${btn} border border-bv-border`}>Detail</button>
                    {c.status === 'OPEN' && <button disabled={saving} onClick={() => authorise(c)} className={`${btn} bg-bv-warning-bg`}>Authorise</button>}
                    {c.status === 'AUTHORISED' && <button disabled={saving} onClick={() => act(c.id, 'custody', {}, 'Bike in custody')} className={`${btn} bg-bv-hover`}>Record custody</button>}
                    {['IN_CUSTODY', 'INSPECTED'].includes(c.status) && <button disabled={saving} onClick={() => inspect(c)} className={`${btn} bg-bv-hover`}>Inspect</button>}
                    {c.status === 'INSPECTED' && <button disabled={saving} onClick={() => act(c.id, 'settlement', {}, 'Settlement prepared')} className={`${btn} bg-bv-accent text-white`}>Prepare settlement</button>}
                    {c.status === 'SETTLEMENT_PREPARED' && <button disabled={saving} onClick={() => close(c)} className={`${btn} border border-red-200 text-bv-danger`}>Close</button>}
                    {['OPEN', 'AUTHORISED'].includes(c.status) && <button disabled={saving} onClick={() => cancel(c)} className={`${btn} border border-red-200 text-bv-danger`}>Cancel</button>}
                    {c.status === 'CLOSED' && c.bikeId !== null && <button disabled={saving} onClick={() => release(c)} className={`${btn} bg-bv-hover`}>Release to stock</button>}
                  </div>
                </div>
              </div>
            ))}
            {rows.length === 0 && <p className="text-center text-bv-muted py-8 text-sm">No recovery cases</p>}
          </div>
        )}

        {detail && (
          <div className="mt-6 bg-bv-surface rounded-2xl border border-bv-border p-5">
            <div className="flex justify-between mb-3">
              <h2 className="font-bold">Case #{detail.case?.id} detail</h2>
              <button onClick={() => setDetail(null)} className="text-sm text-bv-muted">Close</button>
            </div>
            <p className="text-sm text-bv-muted mb-3">Status {detail.case?.status}</p>
            {detail.settlements && detail.settlements.length > 0 && (
              <div className="text-sm space-y-1">
                <p className="font-bold">Settlement (report only — no write-off)</p>
                {detail.settlements.map((s) => (
                  <div key={s.id} className="bg-bv-hover rounded-xl p-3 font-mono text-xs">
                    Principal {fmtUGX(s.principalOutstanding)} · Accrued interest {fmtUGX(s.accruedInterest)} ·
                    Frozen total {fmtUGX(s.frozenTotal)} · Offset {fmtUGX(s.offsetApplied)} · Write-off {fmtUGX(s.writeOffAmount)}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
