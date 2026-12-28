/**
 * Changing an admin role and its management scope (docs/rbac.md). Shared by
 * PUT /admin/organisation/role-assignments/:id (+ /scope) and PUT /admin/mailboxes/:id.
 */
import type { Request } from 'express';
import { prisma } from '@coremail/storage';
import { audit, auditContext } from './audit.js';

type Db = Pick<typeof prisma, 'user' | 'adminScope' | '$queryRaw'>;

export const LAST_ORG_ADMIN = {
  error: 'This is the last active Organization Management account — assign the role to another account first.',
  code: 'LAST_ORG_ADMIN',
} as const;

/**
 * Lock-out guard: true when the change would leave no active ORGANIZATION_MANAGEMENT
 * account (demoting, deactivating or deleting the last one). Only that role can
 * assign roles, so the organisation could not be administered any more.
 * Safe against a parallel change only with the row of lockAccount() and its transaction.
 */
export async function removesLastOrgAdmin(
  user: { id: string; role: string; active: boolean },
  change: { role?: string | undefined; active?: boolean | undefined; deleted?: boolean },
  db: Pick<Db, 'user'> = prisma,
): Promise<boolean> {
  if (user.role !== 'ORGANIZATION_MANAGEMENT' || !user.active) return false;
  const losesRole = change.deleted === true
    || (change.role !== undefined && change.role !== 'ORGANIZATION_MANAGEMENT')
    || change.active === false;
  if (!losesRole) return false;
  const others = await db.user.count({
    where: { role: 'ORGANIZATION_MANAGEMENT', active: true, id: { not: user.id } },
  });
  return others === 0;
}

export interface LockedAccount {
  id: string; email: string; role: string; active: boolean;
  /** Domains of the account's AdminScope rows, by name. */
  domains: Array<{ id: string; name: string }>;
}

/**
 * Locks the account and every ORGANIZATION_MANAGEMENT account until the caller's
 * transaction ends, then reads the account. Two admins who demote each other run
 * one after the other, so the second sees the result of the first. Ordered by id:
 * no deadlock. Null = unknown account.
 */
export async function lockAccount(tx: Db, id: string): Promise<LockedAccount | null> {
  await tx.$queryRaw`SELECT "id" FROM "users" WHERE "role" = 'ORGANIZATION_MANAGEMENT' OR "id" = ${id} ORDER BY "id" FOR NO KEY UPDATE`;
  const user = await tx.user.findUnique({ where: { id }, select: { id: true, email: true, role: true, active: true } });
  if (!user) return null;
  const rows = await tx.adminScope.findMany({ where: { userId: id }, select: { domain: { select: { id: true, name: true } } } });
  return { ...user, domains: rows.map((r) => r.domain).sort((a, b) => a.name.localeCompare(b.name)) };
}

/**
 * Runs a change that disables or deletes the account; null = refused, it is the last
 * full-access admin. Only such an account needs the lock. A deletion cascades over the
 * whole mailbox, hence the long timeout.
 */
export async function unlessLastOrgAdmin<T>(
  user: { id: string; role: string },
  change: { active?: boolean | undefined; deleted?: boolean },
  apply: (db: Pick<typeof prisma, 'user'>) => Promise<T>,
): Promise<T | null> {
  if (user.role !== 'ORGANIZATION_MANAGEMENT') return apply(prisma);
  return prisma.$transaction(async (tx) => {
    const locked = await lockAccount(tx, user.id);
    if (locked && await removesLastOrgAdmin(locked, change, tx)) return null;
    return apply(tx);
  }, { timeout: 120_000 });
}

/** Audit entries of a role / scope change; nothing for what stayed the same. */
export function auditRoleAndScope(
  req: Request, before: LockedAccount, after: { role: string; domains: ReadonlyArray<{ name: string }> },
): void {
  const actor = req.apiUser!;
  const entry = {
    actorId: actor.userId, actorEmail: actor.email, targetType: 'user', targetId: before.id, targetName: before.email, ...auditContext(req),
  };
  if (after.role !== before.role) {
    audit({ ...entry, action: 'user.role.change', changes: { before: { role: before.role }, after: { role: after.role } } });
  }
  const names = (list: ReadonlyArray<{ name: string }>) => list.map((d) => d.name).sort();
  const [was, is] = [names(before.domains), names(after.domains)];
  // an account that just lost its admin role: "no domains" would read as organisation-wide
  const revoked = after.role === 'USER' && before.role !== 'USER';
  if (!revoked && was.join() !== is.join()) {
    audit({ ...entry, action: 'user.role.scope', changes: { role: after.role, before: { domains: was }, after: { domains: is } } });
  }
}
