'use client';
import { useCallback, useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { api } from '@/lib/api/client';
import NoticeCard, { type Notice } from './NoticeCard';

/** Stays until the user presses Close. No timers. The server holds the state. */
export default function PersistentNotices() {
  const [items, setItems] = useState<Notice[]>([]);
  const [failed, setFailed] = useState<{ id: number; message: string } | null>(null);
  const pathname = usePathname();

  // Polling also picks up a restriction placed on an already-open session (see the api client).
  const load = useCallback(async () => {
    const res = await api.get<Notice[]>('/notifications/persistent');
    if (res.success && Array.isArray(res.data)) setItems(res.data);
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load, pathname]);

  const close = async (id: number) => {
    setFailed(null);
    const res = await api.patch(`/notifications/${id}/dismiss`);
    if (res.success) setItems((all) => all.filter((n) => n.id !== id));
    else setFailed({ id, message: res.status === 403 && res.message ? res.message : 'Could not close this message. Try again.' });
  };

  if (!items.length) return null;
  return (
    <section aria-label="Important messages" className="mb-4 space-y-3">
      {items.map((n) => (
        <NoticeCard key={n.id} notice={n} onClose={() => close(n.id)}
          onSeen={() => { api.patch(`/notifications/${n.id}/seen`); }}
          error={failed?.id === n.id ? failed.message : undefined} />
      ))}
    </section>
  );
}
