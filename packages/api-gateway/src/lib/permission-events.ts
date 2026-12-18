/**
 * 9.1: mailbox permission changes (Shared Mailbox permissions, the `active` flag
 * of a shared mailbox, delegations — w3: folder permissions) are published on
 * the auth invalidation bus as `permission-change` for every affected grantee,
 * plus the realtime user event `settings` / `mailboxes` (webmail folder pane).
 * The implementation lives in @coremail/storage permission-events.ts (shared
 * with the IMAP server's SETACL); see there. Never throws.
 */
import { prisma, publishMailboxPermissionChange, MAILBOX_GRANT_EVENT } from '@coremail/storage';
import { createLogger } from '@coremail/core';

const log = createLogger('api-gateway:permission-events');

export { MAILBOX_GRANT_EVENT };

/** Publishes `permission-change` and the grant realtime event for each distinct user id. */
export async function publishPermissionChange(userIds: Iterable<string>): Promise<void> {
  await publishMailboxPermissionChange(userIds);
}

/** Every user holding any permission on the shared mailbox. */
export async function sharedMailboxGrantees(sharedMailboxId: string): Promise<string[]> {
  try {
    const rows = await prisma.sharedMailboxPerm.findMany({ where: { sharedMailboxId }, select: { userId: true } });
    return [...new Set(rows.map((r) => r.userId))];
  } catch (err) {
    log.warn({ err, sharedMailboxId }, 'shared mailbox grantees not loaded');
    return [];
  }
}

/**
 * 10.12.1: every user with a delegation or a folder permission on the user's
 * own mailbox (the owner's id once for a Default grant, as
 * folderPermissionAudience). Load it BEFORE deleting the user: the rows go
 * with the cascade. Shared Mailbox permissions do not apply (no owner user).
 */
export async function ownerMailboxGrantees(ownerUserId: string): Promise<string[]> {
  try {
    const where = { mailbox: { userId: ownerUserId } };
    const [delegates, folders] = await Promise.all([
      prisma.mailboxDelegate.findMany({ where, select: { granteeId: true } }),
      prisma.folderPermission.findMany({ where, select: { granteeId: true } }),
    ]);
    return [...new Set([
      ...delegates.map((d) => d.granteeId),
      ...folders.map((f) => f.granteeId ?? ownerUserId), // null = Default (everyone)
    ])];
  } catch (err) {
    log.warn({ err, ownerUserId }, 'mailbox grantees not loaded');
    return [];
  }
}
