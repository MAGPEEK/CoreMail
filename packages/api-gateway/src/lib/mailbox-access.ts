/**
 * Access checks for mailboxes other than the caller's own (Shared Mailboxes and
 * delegated user mailboxes). One implementation for every REST route that acts
 * on such a mailbox (folders/messages in routes/user.ts, recover deleted items,
 * quota):
 *
 *  - getReadableSharedMailbox  FULL_ACCESS or READ_ONLY on an ACTIVE shared mailbox
 *  - getWritableSharedMailbox  FULL_ACCESS on an ACTIVE shared mailbox
 *  - getFullAccessDelegatedMailbox  FULL_ACCESS delegation (MailboxDelegate) on the
 *    mailbox of an existing, ACTIVE user other than the caller
 *
 * 9.1: all three resolve through `listAccessibleMailboxes()` from @coremail/storage —
 * the same rule IMAP (Shared/ + Other Users/ namespaces), JMAP account resolution and
 * the web attachment download use. A delegation on a deactivated owner, on a mailbox
 * without a user, or on the caller's own mailbox grants nothing.
 *
 * Each returns null when the caller lacks the right (or the mailbox does not
 * exist) — callers answer 403/404 without telling the two apart.
 */
import {
  prisma, listAccessibleMailboxes, listVisibleForeignMailboxes, accessibleMailboxRef, folderAccessForUser, canReadFolder,
  type AccessibleMailbox, type FolderAccessDb, type MailboxAccessDb,
} from '@coremail/storage';
import { readableMailboxWhere } from './attachment-download.js';

export interface SharedMailboxAccess {
  mailboxId: string;
  shared: { id: string; email: string; displayName: string; active: boolean };
  permission: string;
}

async function accessible(userId: string): Promise<AccessibleMailbox[]> {
  return listAccessibleMailboxes(prisma as unknown as MailboxAccessDb, userId);
}

/** w3: mailbox-level grants plus the mailboxes reached through folder permissions (`folderScoped`). */
async function visible(userId: string): Promise<AccessibleMailbox[]> {
  return listVisibleForeignMailboxes(prisma as unknown as FolderAccessDb, userId);
}

/** Read access (FULL_ACCESS or READ_ONLY) to an active shared mailbox. */
export async function getReadableSharedMailbox(userId: string, sharedMailboxId: string): Promise<SharedMailboxAccess | null> {
  if (!sharedMailboxId) return null;
  const entry = (await accessible(userId)).find((a) => a.kind === 'shared' && a.sharedMailboxId === sharedMailboxId);
  if (!entry) return null;
  return {
    mailboxId: entry.mailboxId,
    shared: { id: sharedMailboxId, email: entry.email, displayName: entry.displayName, active: true },
    permission: entry.readOnly ? 'READ_ONLY' : 'FULL_ACCESS',
  };
}

/** FULL_ACCESS to an active shared mailbox (write operations). */
export async function getWritableSharedMailbox(userId: string, sharedMailboxId: string): Promise<{ mailboxId: string } | null> {
  if (!sharedMailboxId) return null;
  const entry = (await accessible(userId)).find((a) => a.kind === 'shared' && a.sharedMailboxId === sharedMailboxId && !a.readOnly);
  return entry ? { mailboxId: entry.mailboxId } : null;
}

/**
 * 9.3: one foreign mailbox by its webmail reference — `kind` 'shared' with the
 * SharedMailbox id, or 'delegated' with the Mailbox id (GET /mail/delegated-mailboxes
 * → mailboxId). Mailbox-level read access (FULL_ACCESS or READ_ONLY) or — w3 —
 * folder permissions (`folderScoped`); what the caller may do is decided per
 * folder (storage loadMailboxFolderAccess). null when the caller has no access.
 */
export async function getForeignMailbox(userId: string, kind: 'shared' | 'delegated', id: string): Promise<AccessibleMailbox | null> {
  if (!id) return null;
  return (await visible(userId)).find((a) =>
    a.kind === kind && (kind === 'shared' ? a.sharedMailboxId === id : a.mailboxId === id)) ?? null;
}

/** Every foreign mailbox with a folder the caller may see (9.3 webmail folder pane; w3 incl. folder permissions). */
export async function listForeignMailboxes(userId: string): Promise<AccessibleMailbox[]> {
  return visible(userId);
}

/** Webmail reference of a foreign mailbox: "shared:<sharedMailboxId>" | "delegated:<mailboxId>". */
export function foreignMailboxRef(a: AccessibleMailbox): string {
  return accessibleMailboxRef(a);
}

/**
 * FULL_ACCESS delegation on a user mailbox (`mailboxId` = Mailbox.id, as listed by
 * GET /mail/delegated-mailboxes). The owner must exist, be active and not be the caller.
 */
export async function getFullAccessDelegatedMailbox(userId: string, mailboxId: string): Promise<{ mailboxId: string } | null> {
  if (!mailboxId) return null;
  const entry = (await accessible(userId)).find((a) => a.kind === 'delegated' && a.mailboxId === mailboxId && !a.readOnly);
  return entry ? { mailboxId: entry.mailboxId } : null;
}

/**
 * w3: may the caller read the messages of this folder (own folder, mailbox-level
 * grant or folder permission)? The second chance of lookups whose Prisma filter
 * knows only the mailbox-level grants (`readableMailboxWhere`): attachment
 * download, reply/forward headers of a foreign message.
 */
export async function canReadFolderOf(userId: string, folderId: string): Promise<boolean> {
  const hit = await folderAccessForUser(prisma as unknown as FolderAccessDb, userId, folderId);
  return hit !== null && canReadFolder(hit.access);
}

/**
 * An attachment of a message the user may read: own, shared and delegated mailboxes,
 * or a folder permission (w3) on the message's folder. Null = not found or no right.
 * Used by the attachment download and the calendar .ics import.
 */
export async function findReadableAttachment(id: string, userId: string) {
  const select = { id: true, filename: true, mimeType: true, size: true, storagePath: true } as const;
  const viaMailbox = await prisma.attachment.findFirst({
    where: { id, message: { deletedAt: null, folder: { mailbox: readableMailboxWhere(userId) } } },
    select,
  });
  if (viaMailbox) return viaMailbox;
  const row = await prisma.attachment.findFirst({
    where: { id, message: { deletedAt: null } },
    select: { ...select, message: { select: { folderId: true } } },
  });
  if (!row || !(await canReadFolderOf(userId, row.message.folderId))) return null;
  const { message: _message, ...attachment } = row;
  return attachment;
}

/** 12.8: a message the user may read, by the same rule; for its certificate. */
export async function findReadableMessage(id: string, userId: string) {
  const include = { attachments: true } as const;
  const viaMailbox = await prisma.message.findFirst({ where: { id, deletedAt: null, folder: { mailbox: readableMailboxWhere(userId) } }, include });
  if (viaMailbox) return viaMailbox;
  const row = await prisma.message.findFirst({ where: { id, deletedAt: null }, include });
  return row && await canReadFolderOf(userId, row.folderId) ? row : null;
}
