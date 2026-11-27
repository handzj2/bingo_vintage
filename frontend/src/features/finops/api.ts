/** Small typed helpers shared by the Financial Operations, Reservations and Recovery screens. */
export const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000/api';

function authHeaders(json: boolean): Record<string, string> {
  const t = typeof window !== 'undefined' ? localStorage.getItem('access_token') : '';
  return { ...(json ? { 'Content-Type': 'application/json' } : {}), ...(t ? { Authorization: `Bearer ${t}` } : {}) };
}

/** The shape of a Nest error body. */
interface ErrorBody { message?: string | string[]; error?: string }

export class ApiError extends Error {}

/** Calls the API and returns parsed JSON; throws ApiError with the server's own message otherwise. */
export async function api<T>(path: string, init?: { method?: 'GET' | 'POST'; body?: unknown }): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: init?.method ?? 'GET',
    headers: authHeaders(init?.body !== undefined),
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const b = (data ?? {}) as ErrorBody;
    const msg = Array.isArray(b.message) ? b.message.join(', ') : b.message || b.error;
    throw new ApiError(msg || `Request failed (${res.status})`);
  }
  return data as T;
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong';
}

/** Asks for free text (a reason, a reference); null if cancelled or too short. */
export function askText(label: string, minLength: number): string | null {
  const v = window.prompt(`${label} (min ${minLength} characters)`);
  if (v === null) return null;
  const t = v.trim();
  if (t.length < minLength) { window.alert(`Please enter at least ${minLength} characters.`); return null; }
  return t;
}

export function newKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export const fmtUGX = (n: number | string | null | undefined): string => `UGX ${Number(n ?? 0).toLocaleString()}`;

export interface FinTxn {
  id: number; type: string; status: string; amount: number | string; reference: string; txnDate?: string;
  createdById: number | null; reversalOfId: number | null; reason?: string | null;
}
export interface Deposit {
  id: number; clientId: number; status: string; amountReceived: number | string; amountAllocated: number | string; amountRefunded: number | string;
}
export interface FieldCollection {
  id: number; officerId: number; amount: number | string; status: string; collectionType: string; reference: string | null; collectionDate: string; remittanceId: number | null;
}
export interface Remittance {
  id: number; officerId: number; totalAmount: number | string; actualAmount: number | string | null; variance: number | string | null; status: string;
}
