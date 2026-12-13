/**
 * Account resolution: which mailboxes does the authenticated user see?
 *  1. own mailbox                → accountId = userId
 *  2. Shared Mailboxes           → accountId = `shared-<id>` (FULL_ACCESS | READ_ONLY)
 *  3. delegated foreign mailboxes → accountId = userId of the owner (MailboxDelegate)
 * 2 and 3 are the storage access policy (listAccessibleMailboxes), the same as
 * REST, IMAP and MAPI; SEND_AS on a shared mailbox only adds maySend.
 */
import { prisma, listAccessibleMailboxes } from '@coremail/storage';
import type { AccountContext, JmapUser } from './types.js';

export const SHARED_PREFIX = 'shared-';

export async function resolveAccounts(user: JmapUser): Promise<Map<string, AccountContext>> {
  const accounts = new Map<string, AccountContext>();

  const [own, foreign, sendAs] = await Promise.all([
    prisma.mailbox.findFirst({ where: { userId: user.userId }, select: { id: true } }),
    listAccessibleMailboxes(prisma, user.userId),
    prisma.sharedMailboxPerm.findMany({ where: { userId: user.userId, permission: 'SEND_AS' }, select: { sharedMailboxId: true } }),
  ]);

  if (own) {
    accounts.set(user.userId, {
      accountId: user.userId,
      mailboxId: own.id,
      ownerUserId: user.userId,
      sharedMailboxId: null,
      name: user.displayName || user.email,
      email: user.email,
      readOnly: false,
      isPersonal: true,
      maySend: true,
    });
  }

  const sendAsBoxes = new Set(sendAs.map((p) => p.sharedMailboxId));
  for (const a of foreign) {
    const accountId = a.kind === 'shared' ? `${SHARED_PREFIX}${a.sharedMailboxId}` : a.ownerUserId!;
    if (accounts.has(accountId)) continue;
    accounts.set(accountId, {
      accountId,
      mailboxId: a.mailboxId,
      ownerUserId: a.ownerUserId,
      sharedMailboxId: a.sharedMailboxId,
      name: a.displayName,
      email: a.email,
      readOnly: a.readOnly,
      isPersonal: false,
      // MailboxDelegate grants mailbox access only, never send-as (same policy as SMTP
      // and ActiveSync: storage sender-identity.ts listAllowedSenderAddresses).
      maySend: a.kind === 'shared' && (!a.readOnly || sendAsBoxes.has(a.sharedMailboxId!)),
    });
  }

  return accounts;
}

/** accountId → all users that should be notified about this account. */
export async function usersForAccount(accountId: string): Promise<string[]> {
  if (accountId.startsWith(SHARED_PREFIX)) {
    const perms = await prisma.sharedMailboxPerm.findMany({
      where: { sharedMailboxId: accountId.slice(SHARED_PREFIX.length), permission: { in: ['FULL_ACCESS', 'READ_ONLY'] } },
      select: { userId: true },
    });
    return [...new Set(perms.map((p) => p.userId))];
  }
  const delegates = await prisma.mailboxDelegate.findMany({
    // only delegates that actually get an account (see resolveAccounts)
    where: { mailbox: { userId: accountId }, permission: { in: ['FULL_ACCESS', 'READ_ONLY'] } },
    select: { granteeId: true },
  });
  return [accountId, ...delegates.map((d) => d.granteeId)];
}
