'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api/client';

export default function ClientBillingPage() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      try {
        const res: any = await api.get('/billing/me');
        if (res.success === false) throw new Error(res.message || 'Failed');
        setData(res.data ?? res);
      } catch (e: any) {
        setError(e?.message || 'Unable to load billing information');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  if (loading) {
    return <div className="p-6 text-gray-500">Loading billing…</div>;
  }

  if (error) {
    return (
      <div className="p-6">
        <div className="rounded-lg border border-red-200 bg-red-50 text-red-700 px-4 py-3 text-sm">
          {error}
        </div>
      </div>
    );
  }

  if (!data?.subscription) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold mb-2">Billing</h1>
        <p className="text-gray-600">No subscription is configured for your organisation yet.</p>
      </div>
    );
  }

  const s = data.subscription;

  return (
    <div className="p-6 space-y-6 max-w-4xl">
      <div>
        <h1 className="text-xl font-bold">Organisation billing</h1>
        <p className="text-sm text-gray-500 mt-1">
          View your subscription status, amounts due, and payment history.
        </p>
      </div>

      {s.status === 'SUSPENDED' && (
        <div className="rounded-lg border border-red-300 bg-red-50 text-red-800 px-4 py-3 text-sm">
          Your organisation access is suspended due to outstanding subscription fees.
          Please arrange payment with the platform administrator to restore access.
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
        <Card label="Amount" value={`${s.currency} ${Number(s.amount).toLocaleString()}`} />
        <Card label="Frequency" value={s.frequency} />
        <Card label="Status" value={s.status} />
        <Card
          label="Outstanding"
          value={`${s.currency} ${Number(s.outstandingBalance).toLocaleString()}`}
        />
        <Card label="Next due" value={s.nextDueAt ? new Date(s.nextDueAt).toLocaleDateString() : '—'} />
        <Card label="Countdown" value={s.countdownLabel || '—'} />
        <Card label="Paid through" value={s.paidThroughDate || '—'} />
      </div>

      <section>
        <h2 className="font-semibold mb-2">Invoices</h2>
        <div className="overflow-x-auto border rounded-lg">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-gray-500">
              <tr>
                <th className="px-3 py-2">Invoice</th>
                <th className="px-3 py-2">Due</th>
                <th className="px-3 py-2">Amount</th>
                <th className="px-3 py-2">Paid</th>
                <th className="px-3 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {(data.invoices || []).map((i: any, idx: number) => (
                <tr key={idx} className="border-t">
                  <td className="px-3 py-2">{i.invoiceNumber}</td>
                  <td className="px-3 py-2">{i.dueDate}</td>
                  <td className="px-3 py-2">{Number(i.amountDue).toLocaleString()}</td>
                  <td className="px-3 py-2">{Number(i.amountPaid).toLocaleString()}</td>
                  <td className="px-3 py-2">{i.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="font-semibold mb-2">Payment history</h2>
        <div className="overflow-x-auto border rounded-lg">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-gray-500">
              <tr>
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Amount</th>
                <th className="px-3 py-2">Method</th>
                <th className="px-3 py-2">Reference</th>
              </tr>
            </thead>
            <tbody>
              {(data.payments || []).map((p: any, idx: number) => (
                <tr key={idx} className="border-t">
                  <td className="px-3 py-2">{p.paymentDate}</td>
                  <td className="px-3 py-2">{Number(p.amount).toLocaleString()}</td>
                  <td className="px-3 py-2">{p.method}</td>
                  <td className="px-3 py-2">{p.transactionRef || '—'}</td>
                </tr>
              ))}
              {(data.payments || []).length === 0 && (
                <tr>
                  <td colSpan={4} className="px-3 py-4 text-center text-gray-400">
                    No payments recorded yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function Card({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-white p-3 shadow-sm">
      <div className="text-xs text-gray-500 uppercase">{label}</div>
      <div className="font-semibold mt-1">{value}</div>
    </div>
  );
}
