/**
 * Write paths: create a message from raw data (Email/set create, Email/import,
 * Email/copy), change flags/folder, delete — incl. folder counters,
 * mailbox UID/ModSeq. The message store announces every change (mailbox:changes →
 * webmail, IMAP IDLE, JMAP push).
 */
import {
  prisma, storeRawInFolder, moveMessages, setFlags, expunge, isMailboxWriteBlocked, OVER_QUOTA_MESSAGE,
} from '@coremail/storage';
import { setError, type SetError } from '../errors.js';
import type { AccountContext } from '../types.js';
import { resolveThreadId } from './thread.js';

export interface StoredMessage {
  id: string;
  folderId: string;
  threadId: string;
  size: number;
}

/** SetError overQuota when the mailbox is at its hard quota (fresh usage), else null. */
export async function writeQuotaError(mailboxId: string): Promise<SetError | null> {
  // TODO(10.9.6 merge): pass the incoming size (raw.length) once isMailboxWriteBlocked takes incomingBytes
  return (await isMailboxWriteBlocked(mailboxId)) ? setError('overQuota', OVER_QUOTA_MESSAGE) : null;
}

export async function storeEmailFromRaw(
  account: AccountContext,
  folderId: string,
  raw: Buffer,
  flags: string[],
  receivedAt?: Date,
): Promise<StoredMessage> {
  // v8.1 hard quota (ProhibitSendReceiveQuota): Email/set create, Email/import and
  // Email/copy add content to the mailbox — SetError overQuota (RFC 8621 §4.6).
  const quotaError = await writeQuotaError(account.mailboxId);
  if (quotaError) throw quotaError;
  // 10.9.6: the shared writer (raw object first, row + folder counters in one
  // transaction, attachments best-effort). The thread (RFC 8621 §3) is assigned in
  // the creating transaction: the row is never visible without its threadId.
  const msg = await storeRawInFolder({
    mailboxId: account.mailboxId, folderId, raw, flags,
    ...(receivedAt ? { createdAt: receivedAt } : {}),
    resolveThread: (tx, parsed) => resolveThreadId(
      { id: '', messageId: parsed.messageId, inReplyTo: parsed.inReplyTo, references: parsed.references }, account.mailboxId, tx),
  });
  const threadId = msg.threadId ?? msg.id;
  return { id: msg.id, folderId, threadId, size: raw.length };
}

export interface FlagMove {
  flags?: string[];
  folderId?: string;
}

export async function applyEmailChange(
  account: AccountContext,
  msg: { id: string; folderId: string; flags: string[] },
  change: FlagMove,
): Promise<void> {
  const newFlags = change.flags ?? msg.flags;
  const newFolder = change.folderId ?? msg.folderId;
  const wasSeen = msg.flags.includes('\\Seen');
  const isSeen = newFlags.includes('\\Seen');

  const mailboxId = account.mailboxId;
  await prisma.$transaction(async (tx) => {
    if (newFolder !== msg.folderId) {
      // Move: new UID in the target folder + new modSeq (RFC 6851 semantics for IMAP clients).
      await moveMessages(tx, [msg.id], newFolder, {
        targetMailboxId: mailboxId, sourceMailboxId: mailboxId, data: { flags: newFlags },
      });
      await tx.folder.update({
        where: { id: msg.folderId },
        data: { totalCount: { decrement: 1 }, ...(wasSeen ? {} : { unreadCount: { decrement: 1 } }) },
      });
      await tx.folder.update({
        where: { id: newFolder },
        data: { totalCount: { increment: 1 }, ...(isSeen ? {} : { unreadCount: { increment: 1 } }) },
      });
    } else {
      await setFlags(tx, [{ id: msg.id, flags: newFlags }], { mailboxId });
      if (wasSeen !== isSeen) {
        await tx.folder.update({
          where: { id: msg.folderId },
          data: { unreadCount: isSeen ? { decrement: 1 } : { increment: 1 } },
        });
      }
    }
  });
}

export async function destroyEmail(account: AccountContext, msg: { id: string; folderId: string; flags: string[] }): Promise<void> {
  const mailboxId = account.mailboxId;
  await prisma.$transaction(async (tx) => {
    // Soft delete like IMAP EXPUNGE (30-day recovery window). The row stays as a
    // tombstone with a fresh modSeq, which lets Email/changes report it in
    // "destroyed" (RFC 8620 §5.2) instead of failing with cannotCalculateChanges.
    await expunge(tx, [msg.id], { mailboxId });
    await tx.folder.update({
      where: { id: msg.folderId },
      data: { totalCount: { decrement: 1 }, ...(msg.flags.includes('\\Seen') ? {} : { unreadCount: { decrement: 1 } }) },
    });
  });
}
