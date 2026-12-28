'use client';
import { useEffect, useRef } from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2, Info, OctagonAlert, X } from 'lucide-react';

const STYLE = {
  info: { colour: 'var(--bv-info)', Icon: Info, label: 'Message' },
  success: { colour: 'var(--bv-success)', Icon: CheckCircle2, label: 'Confirmation' },
  warning: { colour: 'var(--bv-warning)', Icon: AlertTriangle, label: 'Action needed' },
  danger: { colour: 'var(--bv-danger)', Icon: OctagonAlert, label: 'Urgent' },
} as const;

export type Notice = {
  id: number;
  title: string;
  body?: string | null;
  severity?: string | null;
  createdAt?: string;
  created_at?: string;
  resolvedAt?: string | null;
  resolved_at?: string | null;
  resolution?: string | null;
  seenAt?: string | null;
  seen_at?: string | null;
  linkPath?: string | null;
  link_path?: string | null;
};

type Props = {
  notice: Notice;
  onClose?: () => void;
  /** Called once, when the card is really on screen in a visible tab. */
  onSeen?: () => void;
  error?: string;
};

export default function NoticeCard({ notice: n, onClose, onSeen, error }: Props) {
  const ref = useRef<HTMLElement>(null);
  const seen = useRef(Boolean(n.seenAt ?? n.seen_at));
  const resolved = Boolean(n.resolvedAt ?? n.resolved_at);
  const style = STYLE[n.severity as keyof typeof STYLE] ?? STYLE.info;
  const colour = resolved ? 'var(--bv-success)' : style.colour;
  const Icon = resolved ? CheckCircle2 : style.Icon;
  const link = n.linkPath ?? n.link_path;
  const created = n.createdAt ?? n.created_at;

  useEffect(() => {
    const el = ref.current;
    if (!onSeen || seen.current || !el || typeof IntersectionObserver === 'undefined') return;
    let onScreen = false;
    const report = () => {
      if (seen.current || !onScreen || document.visibilityState !== 'visible') return;
      seen.current = true;
      onSeen();
    };
    const observer = new IntersectionObserver(
      ([e]) => {
        // half the card, or a readable slice of a card taller than the screen
        onScreen = e.intersectionRatio >= 0.5 || e.intersectionRect.height >= 120;
        report();
      },
      { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] },
    );
    observer.observe(el);
    document.addEventListener('visibilitychange', report);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', report);
    };
  }, [onSeen]);

  return (
    <article ref={ref} role={!resolved && n.severity === 'danger' ? 'alert' : 'status'}
      className="flex flex-col gap-2 rounded-bv border p-4 text-left sm:flex-row sm:gap-3"
      style={{ background: 'var(--bv-surface)', borderColor: 'var(--bv-border-strong)', borderLeft: `6px solid ${colour}`, color: 'var(--bv-text)' }}>
      <Icon className="hidden h-6 w-6 shrink-0 sm:block" style={{ color: colour }} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--bv-meta)' }}>
          {resolved ? `Resolved${n.resolution ? ` \u00b7 ${n.resolution}` : ''}` : style.label}
        </p>
        <h2 className="text-base font-bold break-words">{n.title}</h2>
        {n.body && <p className="mt-1 text-sm leading-6 whitespace-pre-line break-words">{n.body}</p>}
        {created && (
          <p className="mt-2 text-xs" style={{ color: 'var(--bv-meta)' }}>
            {new Date(created).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}
          </p>
        )}
        {link && <Link href={link} className="mt-2 inline-block text-sm font-bold underline">View details</Link>}
        {error && <p role="alert" className="mt-2 text-sm font-semibold">{error}</p>}
      </div>
      {onClose && (
        <button type="button" onClick={onClose} aria-label={`Close message: ${n.title}`}
          className="order-first flex h-11 shrink-0 items-center gap-1 self-end rounded-bv border px-3 text-sm font-semibold sm:order-none sm:self-start"
          style={{ borderColor: 'var(--bv-border-strong)' }}>
          <X className="h-4 w-4" aria-hidden /> Close
        </button>
      )}
    </article>
  );
}
