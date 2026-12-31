import { InvoiceStatus, SubscriptionInvoice } from './entities/subscription-invoice.entity';

const DAY_MS = 24 * 60 * 60 * 1000;
const toUtcDay = (value: string): number => {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  return Date.UTC(year, month - 1, day);
};
const fromUtcDay = (value: number): string => new Date(value).toISOString().slice(0, 10);

/** Returns the end date of the uninterrupted, fully-paid invoice coverage chain. */
export function contiguousPaidThrough(invoices: SubscriptionInvoice[]): string | null {
  const eligible = invoices
    .filter((invoice) => !(['VOID', 'REVERSED', 'DRAFT'] as InvoiceStatus[]).includes(invoice.status))
    .sort((a, b) => a.periodStart.localeCompare(b.periodStart) || a.periodEnd.localeCompare(b.periodEnd));

  let coveredThrough: number | null = null;
  for (const invoice of eligible) {
    const fullyPaid = invoice.status === 'PAID' ||
      centsEqual(invoice.amountPaid, invoice.amountDue);
    if (!fullyPaid) break;

    const start = toUtcDay(invoice.periodStart);
    const end = toUtcDay(invoice.periodEnd);
    if (coveredThrough === null) {
      coveredThrough = end;
      continue;
    }
    if (start > coveredThrough + DAY_MS) break;
    if (end > coveredThrough) coveredThrough = end;
  }
  return coveredThrough === null ? null : fromUtcDay(coveredThrough);
}

function centsEqual(paid: number | string, due: number | string): boolean {
  return Math.round(Number(paid) * 100) >= Math.round(Number(due) * 100);
}
