/**
 * postmaster (RFC 5321 §4.5.1): mail to `<Postmaster>` or `postmaster@<local domain>`
 * without a mailbox of that name goes to an administrator. Shared by SMTP delivery
 * (smtp-server expand.ts) and the admin API (forward-to-self check). The database is
 * passed in, so this module has no runtime imports (the smtp-server test stub loads it).
 */
import type { PrismaClient } from '@prisma/client';

const BARE_POSTMASTER = 'postmaster';

/** Roles whose (oldest active) member receives mail for postmaster. */
const POSTMASTER_ROLES = ['ORGANIZATION_MANAGEMENT', 'SERVER_MANAGEMENT'] as const;

type PostmasterDb = Pick<PrismaClient, 'user' | 'sharedMailbox'>;

/** True for `<Postmaster>` and `postmaster@<domain>` (case-insensitive). */
export function isPostmasterAddress(address: string): boolean {
  const lower = address.toLowerCase();
  return lower === BARE_POSTMASTER || lower.startsWith(`${BARE_POSTMASTER}@`);
}

/**
 * Mailbox that receives postmaster mail when no user, shared mailbox or alias
 * with that address exists: the oldest active administrator. Null when the
 * address itself is a mailbox (it is then delivered as is) or no admin exists.
 */
export async function resolvePostmaster(db: PostmasterDb, address: string): Promise<string | null> {
  const email = address.toLowerCase();
  if (email !== BARE_POSTMASTER) {
    const [user, shared] = await Promise.all([
      db.user.findFirst({ where: { email, active: true }, select: { id: true } }),
      db.sharedMailbox.findFirst({ where: { email, active: true }, select: { id: true } }),
    ]);
    if (user || shared) return null;
  }
  const admin = await db.user.findFirst({
    where: { active: true, role: { in: [...POSTMASTER_ROLES] } },
    orderBy: { createdAt: 'asc' },
    select: { email: true },
  });
  return admin?.email.toLowerCase() ?? null;
}
