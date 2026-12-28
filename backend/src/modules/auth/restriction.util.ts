import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { EntityManager } from 'typeorm';

export type RestrictionCode = 'BILLING_OVERDUE' | 'SUBSCRIPTION_SUSPENDED' | 'DEACTIVATED';

export const RESTRICTION_TEXT: Record<RestrictionCode, string> = {
  BILLING_OVERDUE:
    'Bingo Vintage restricted your organisation because its subscription payment is overdue. Your administrator needs to settle the outstanding balance.',
  SUBSCRIPTION_SUSPENDED:
    'Bingo Vintage suspended your organisation’s subscription. Contact Bingo Vintage support.',
  DEACTIVATED: 'Bingo Vintage deactivated your organisation. Contact Bingo Vintage support.',
};

/** Reads the current reason from the database. Null means the organisation is not restricted. */
export async function restrictionFor(manager: EntityManager, tenantId: number): Promise<RestrictionCode | null> {
  const [t] = await manager.query(`SELECT is_active FROM tenants WHERE id = $1`, [tenantId]);
  if (!t || t.is_active !== false) return null;

  // A deliberate platform deactivation outranks billing: paying would not lift it.
  if (await isAdminDeactivated(manager, tenantId)) return 'DEACTIVATED';

  const [sub] = await manager.query(
    `SELECT id FROM organisation_subscriptions WHERE tenant_id = $1 AND status = 'SUSPENDED' LIMIT 1`,
    [tenantId],
  );
  if (!sub) return 'DEACTIVATED';
  const [how] = await manager.query(
    `SELECT "user" AS actor FROM audit
      WHERE action = 'SUBSCRIPTION_SUSPENDED' AND record_id = $1 ORDER BY id DESC LIMIT 1`,
    [sub.id],
  );
  return how && how.actor !== 'SYSTEM' ? 'SUBSCRIPTION_SUSPENDED' : 'BILLING_OVERDUE';
}

/** The wording shown to the customer: an explicit customer-facing reason wins, except for a deactivation. */
export async function restrictionMessage(manager: EntityManager, tenantId: number, code: RestrictionCode) {
  if (code === 'DEACTIVATED') return RESTRICTION_TEXT.DEACTIVATED;
  const [t] = await manager.query(`SELECT customer_restriction_reason AS reason FROM tenants WHERE id = $1`, [tenantId]);
  return (t?.reason as string) || RESTRICTION_TEXT[code];
}

/** True when the latest Super Admin activate/deactivate action for the organisation was a deactivation. */
export async function isAdminDeactivated(manager: EntityManager, tenantId: number): Promise<boolean> {
  const [last] = await manager.query(
    `SELECT action FROM audit
      WHERE table_name = 'tenants' AND record_id = $1
        AND action IN ('SUPERADMIN_ACTIVATE_TENANT', 'SUPERADMIN_DEACTIVATE_TENANT')
      ORDER BY id DESC LIMIT 1`,
    [tenantId],
  );
  return last?.action === 'SUPERADMIN_DEACTIVATE_TENANT';
}

/**
 * Issued only after a password or a live session has been verified. It lets that one user ask why their
 * organisation is restricted and read or close their own billing notices. It is signed with a different key
 * from sessions, so it can never be used to sign in.
 */
const key = (secret: string) => `${secret}:restriction`;

export const signRestrictionToken = (tenantId: number, userId: number, secret: string): string =>
  new JwtService().sign({ rtid: tenantId, ruid: userId }, { secret: key(secret), expiresIn: '7d' });

export function readRestrictionToken(token: string, secret: string): { tenantId: number; userId: number } | null {
  try {
    const p = new JwtService().verify(token, { secret: key(secret) });
    return Number.isInteger(p.rtid) && Number.isInteger(p.ruid) ? { tenantId: p.rtid, userId: p.ruid } : null;
  } catch {
    return null;
  }
}

export async function restrictedException(manager: EntityManager, tenantId: number, userId: number) {
  const code = (await restrictionFor(manager, tenantId)) ?? 'DEACTIVATED';
  return new UnauthorizedException({
    message: `ORGANISATION_SUSPENDED: ${await restrictionMessage(manager, tenantId, code)}`,
    restriction: signRestrictionToken(tenantId, userId, process.env.JWT_SECRET),
  });
}
