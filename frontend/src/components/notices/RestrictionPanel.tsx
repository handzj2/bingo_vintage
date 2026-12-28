'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api/client';
import { clearRestrictionToken, getRestrictionToken, RESTRICTION_EVENT } from '@/lib/restriction';
import NoticeCard, { type Notice } from './NoticeCard';

type Status = { valid: boolean; restricted?: boolean; message?: string; notices?: Notice[] };

/**
 * Shown on the sign-in screen. The reason is re-read from the server on every load, so it survives
 * refreshes and failed attempts and disappears only when the server lifts the restriction.
 */
export default function RestrictionPanel({ fallback }: { fallback?: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [failed, setFailed] = useState<number | null>(null);

  const load = useCallback(async () => {
    const token = getRestrictionToken();
    if (!token) return setStatus(null);
    const res = await api.post<Status>('/auth/restriction-status', { token });
    setUnreachable(!res.success);
    if (!res.success || !res.data) return;
    if (!res.data.valid) clearRestrictionToken();
    setStatus(res.data.valid ? res.data : null);
  }, []);

  useEffect(() => {
    load();
    window.addEventListener(RESTRICTION_EVENT, load);
    window.addEventListener('focus', load);
    return () => {
      window.removeEventListener(RESTRICTION_EVENT, load);
      window.removeEventListener('focus', load);
    };
  }, [load, fallback]);

  const close = async (id: number) => {
    setFailed(null);
    const token = getRestrictionToken();
    const res = token ? await api.post('/auth/restriction-dismiss', { token, noticeId: id }) : null;
    if (res?.success) load();
    else setFailed(id);
  };

  const reason = status ? (status.restricted ? status.message : undefined) : fallback;
  const restored = status?.restricted === false;
  if (!reason && !restored) return null;

  return (
    <section aria-label="Account restriction" className="mb-4 space-y-3">
      <div role={restored ? 'status' : 'alert'} className="rounded-bv border p-4 text-sm"
        style={{ background: 'var(--bv-surface)', color: 'var(--bv-text)', borderColor: 'var(--bv-border-strong)', borderLeft: `6px solid var(${restored ? '--bv-success' : '--bv-danger'})` }}>
        <p className="font-bold">{restored ? 'Access restored' : 'Access restricted by Bingo Vintage'}</p>
        <p className="mt-1 break-words">{restored ? 'The restriction has been lifted. Please sign in.' : reason}</p>
        {unreachable && <p className="mt-2 text-xs">Could not refresh this from the server. Check your connection.</p>}
      </div>
      {status?.notices?.map((n) => (
        <NoticeCard key={n.id} notice={n} onClose={() => close(n.id)}
          error={failed === n.id ? 'Could not close this message. Try again.' : undefined} />
      ))}
    </section>
  );
}
