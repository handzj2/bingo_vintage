'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { api } from '@/lib/api/client';
import NoticeCard from '@/components/notices/NoticeCard';

const ROLES = [
  { key: 'admin', label: 'Admins' },
  { key: 'manager', label: 'Managers' },
  { key: 'cashier', label: 'Cashiers' },
  { key: 'loan_officer', label: 'Loan officers' },
] as const;

const SEVERITIES = [
  { key: 'info', label: 'Message' },
  { key: 'success', label: 'Confirmation' },
  { key: 'warning', label: 'Action needed' },
  { key: 'danger', label: 'Urgent' },
];

type Org = { id: number; name: string; isActive: boolean; total: number } & Record<string, any>;
type Row = { id: number; title: string; severity: string; roles: string[]; createdAt: string; organisations: number; delivered: number; seen: number; dismissed: number };
type Detail = { id: number; body: string; recipients: { organisation: string; username: string; role: string | null; deliveredAt: string; seenAt: string | null; dismissedAt: string | null }[] };

const field = 'w-full rounded-lg border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-white';
const card = 'rounded-xl border border-gray-800 p-4 sm:p-5';
const when = (v: string | null) =>
  v ? new Date(v).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '—';
const roleNames = (roles: string[]) =>
  roles.length ? roles.map((r) => ROLES.find((x) => x.key === r)?.label ?? r).join(', ') : 'Everyone';

export default function AnnouncementsPage() {
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [history, setHistory] = useState<Row[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [severity, setSeverity] = useState('info');
  const [tenantIds, setTenantIds] = useState<number[]>([]);
  const [roles, setRoles] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [published, setPublished] = useState(0);
  const [loadError, setLoadError] = useState('');

  // One key per distinct draft: retrying the same publish cannot send it twice.
  const requestKey = useMemo(
    () => crypto.randomUUID(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [title, body, severity, tenantIds, roles, published],
  );

  const load = useCallback(async () => {
    const [r, h] = await Promise.all([
      api.get<Org[]>('/superadmin/announcements/recipients'),
      api.get<Row[]>('/superadmin/announcements'),
    ]);
    if (r.success && r.data) setOrgs(r.data);
    if (h.success && h.data) setHistory(h.data);
    setLoadError(r.success && h.success ? '' : r.message || h.message || 'Could not load announcements');
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { setConfirming(false); }, [requestKey]);

  const count = (o: Org) => (roles.length ? roles.reduce((n, r) => n + Number(o[r] ?? 0), 0) : Number(o.total));
  const selected = orgs.filter((o) => tenantIds.includes(o.id));
  const audience = selected.reduce((n, o) => n + count(o), 0);
  const visible = orgs.filter((o) => o.name.toLowerCase().includes(search.trim().toLowerCase()));
  const ready = title.trim().length >= 3 && body.trim().length >= 3 && tenantIds.length > 0 && audience > 0;

  const publish = async () => {
    setSending(true);
    const res = await api.post<{ id: number; recipients: number; alreadyPublished: boolean }>(
      '/superadmin/announcements',
      { title: title.trim(), body: body.trim(), severity, tenantIds, roles, requestKey },
    );
    setSending(false);
    if (!res.success || !res.data) {
      const message = Array.isArray(res.message) ? res.message.join(', ') : res.message;
      return toast.error(message || 'Could not publish');
    }
    toast.success(res.data.alreadyPublished
      ? 'This announcement was already published'
      : `Published to ${res.data.recipients} user${res.data.recipients === 1 ? '' : 's'}`);
    setTitle(''); setBody(''); setTenantIds([]); setRoles([]); setSeverity('info');
    setPublished((n) => n + 1);
    load();
  };

  const open = async (id: number) => {
    if (detail?.id === id) return setDetail(null);
    const res = await api.get<Detail>(`/superadmin/announcements/${id}`);
    if (res.success && res.data) setDetail(res.data);
    else toast.error(res.message || 'Could not load recipients');
  };

  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 sm:p-6">
      <div>
        <h1 className="text-xl font-black">Announcements</h1>
        <p className="text-sm text-bv-meta">Messages stay on each recipient&apos;s screen until they close them.</p>
        {loadError && <p role="alert" className="mt-2 text-sm font-semibold text-red-400">{loadError}</p>}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <section className={`${card} space-y-4`}>
          <h2 className="font-bold">1. Compose</h2>
          <label className="block text-sm font-semibold">Title
            <input className={`${field} mt-1`} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="block text-sm font-semibold">Message
            <textarea className={`${field} mt-1 min-h-[140px]`} value={body} maxLength={4000} onChange={(e) => setBody(e.target.value)} />
          </label>
          <label className="block text-sm font-semibold">Type
            <select className={`${field} mt-1`} value={severity} onChange={(e) => setSeverity(e.target.value)}>
              {SEVERITIES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
            </select>
          </label>
        </section>

        <section className={`${card} space-y-3`}>
          <h2 className="font-bold">2. Recipients</h2>
          <input className={field} placeholder="Search organisations" aria-label="Search organisations" value={search} onChange={(e) => setSearch(e.target.value)} />
          <div className="flex gap-4 text-sm">
            <button type="button" className="py-1 underline" onClick={() => setTenantIds(tenantIds.concat(visible.map((o) => o.id).filter((id) => !tenantIds.includes(id))))}>Select all shown</button>
            <button type="button" className="py-1 underline" onClick={() => setTenantIds([])}>Clear</button>
          </div>
          <div className="max-h-52 overflow-y-auto rounded-lg border border-gray-800">
            {visible.map((o) => (
              <label key={o.id} className="flex min-h-[44px] cursor-pointer items-center gap-3 border-b border-gray-800 px-3 text-sm last:border-0">
                <input type="checkbox" className="h-4 w-4" checked={tenantIds.includes(o.id)} onChange={() => setTenantIds(toggle(tenantIds, o.id))} />
                <span className="min-w-0 flex-1 break-words">{o.name}{!o.isActive && <span className="text-bv-meta"> (restricted)</span>}</span>
                <span className="text-xs text-bv-meta">{count(o)} user{count(o) === 1 ? '' : 's'}</span>
              </label>
            ))}
            {!visible.length && <p className="p-3 text-sm text-bv-meta">No organisations found.</p>}
          </div>
          <fieldset>
            <legend className="text-sm font-semibold">Roles <span className="font-normal text-bv-meta">(none ticked = everyone)</span></legend>
            <div className="mt-1 grid grid-cols-2 gap-x-3">
              {ROLES.map((r) => (
                <label key={r.key} className="flex min-h-[40px] cursor-pointer items-center gap-2 text-sm">
                  <input type="checkbox" className="h-4 w-4" checked={roles.includes(r.key)} onChange={() => setRoles(toggle(roles, r.key))} />
                  {r.label}
                </label>
              ))}
            </div>
          </fieldset>
        </section>
      </div>

      <section className={`${card} space-y-3`}>
        <h2 className="font-bold">3. Preview and publish</h2>
        <NoticeCard notice={{ id: 0, title: title.trim() || 'Your title', body: body.trim() || 'Your message', severity }} />
        <p className="text-sm text-bv-meta">
          {selected.length} organisation{selected.length === 1 ? '' : 's'} · {roleNames(roles)} · {audience} active user{audience === 1 ? '' : 's'}
        </p>
        {confirming ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm font-semibold">Send to {audience} user{audience === 1 ? '' : 's'}? A published message cannot be recalled.</span>
            <button type="button" disabled={sending} onClick={publish} className="h-11 rounded-lg bg-[var(--bv-action,#0D5C4A)] px-4 text-sm font-bold disabled:opacity-50">
              {sending ? 'Publishing…' : 'Confirm publish'}
            </button>
            <button type="button" onClick={() => setConfirming(false)} className="h-11 rounded-lg border border-gray-700 px-4 text-sm">Cancel</button>
          </div>
        ) : (
          <button type="button" disabled={!ready} onClick={() => setConfirming(true)} className="h-11 rounded-lg bg-[var(--bv-action,#0D5C4A)] px-4 text-sm font-bold disabled:opacity-40">
            Publish
          </button>
        )}
      </section>

      <section className={card}>
        <div className="flex items-center justify-between">
          <h2 className="font-bold">Sent</h2>
          <button type="button" onClick={() => { setDetail(null); load(); }} className="py-1 text-sm underline">Refresh</button>
        </div>
        <p className="mb-3 text-xs text-bv-meta">Seen = shown on the recipient&apos;s screen. Closed = the recipient pressed Close.</p>
        {!history.length && <p className="text-sm text-bv-meta">Nothing sent yet.</p>}
        <ul className="space-y-2">
          {history.map((a) => (
            <li key={a.id} className="rounded-lg border border-gray-800">
              <button type="button" onClick={() => open(a.id)} aria-expanded={detail?.id === a.id} className="w-full p-3 text-left">
                <span className="block break-words font-semibold">{a.title}</span>
                <span className="block text-xs text-bv-meta">
                  {when(a.createdAt)} · {a.organisations} organisation{a.organisations === 1 ? '' : 's'} · {roleNames(a.roles)}
                </span>
                <span className="mt-1 block text-sm">Delivered {a.delivered} · Seen {a.seen} · Closed {a.dismissed}</span>
              </button>
              {detail?.id === a.id && (
                <div className="border-t border-gray-800 p-3">
                  <p className="mb-3 whitespace-pre-line break-words text-sm">{detail.body}</p>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[640px] text-left text-xs">
                      <thead className="text-bv-meta">
                        <tr>{['Organisation', 'User', 'Role', 'Delivered', 'Seen', 'Closed'].map((h) => <th key={h} className="py-1 pr-3 font-semibold">{h}</th>)}</tr>
                      </thead>
                      <tbody>
                        {detail.recipients.map((r) => (
                          <tr key={`${r.organisation}-${r.username}`} className="border-t border-gray-800">
                            <td className="py-1.5 pr-3">{r.organisation}</td>
                            <td className="pr-3">{r.username}</td>
                            <td className="pr-3">{r.role ?? '—'}</td>
                            <td className="pr-3">{when(r.deliveredAt)}</td>
                            <td className="pr-3">{when(r.seenAt)}</td>
                            <td>{when(r.dismissedAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
