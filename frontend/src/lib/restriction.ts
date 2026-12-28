// Restriction token handed back by the server when an organisation is restricted.
// It cannot sign anyone in; it only reads the reason and closes the holder's own billing notices.
const KEY = 'bv_restriction';
export const RESTRICTION_EVENT = 'bv-restriction';

export function getRestrictionToken(): string | null {
  try { return localStorage.getItem(KEY); } catch { return null; }
}

export function storeRestrictionToken(token: string) {
  try { localStorage.setItem(KEY, token); } catch { /* panel falls back to the login error */ }
  window.dispatchEvent(new Event(RESTRICTION_EVENT));
}

export function clearRestrictionToken() {
  try { localStorage.removeItem(KEY); } catch { /* nothing stored */ }
}
