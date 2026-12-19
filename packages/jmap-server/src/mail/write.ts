/**
 * Write paths: create a message from raw data (Email/set create, Email/import,
 * Email/copy), change flags/folder, delete — incl. folder counters,
 * mailbox UID/ModSeq. The message store announces every change (mailbox:changes →
 * webmail, IMAP IDLE, JMAP push).
 */
import {
  prisma, storeRawInFolder, moveMessages, modifyFlags, expunge, isMailboxWriteBlocked, OVER_QUOTA_MESSAGE,
} from '@coremail/storage';
import { setError, type SetError } from '../errors.js';
import type { AccountContext } from '../types.js';

export interface StoredMessage {
  id: string;
  folderId: string;
  threadId: string;
  size: number;
}

/** SetError overQuota when the mailbox is at its hard quota (fresh usage), else null. */
export async function writeQuotaError(mailboxId: string, incomingBytes = 0): Promise<SetError | null> {
  return (await isMailboxWriteBlocked(mailboxId, incomingBytes)) ? setError('overQuota', OVER_QUOTA_MESSAGE) : null;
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
  const quotaError = await writeQuotaError(account.mailboxId, raw.length);
  if (quotaError) throw quotaError;
  // 10.9.6: the shared writer (raw object first, row + folder counters in one
  // transaction, attachments best-effort). The writer sets the thread (RFC 8621 §3,
  // storage thread.ts) with the row: it is never visible without its threadId.
  const msg = await storeRawInFolder({
    mailboxId: account.mailboxId, folderId, raw, flags,
    ...(receivedAt ? { createdAt: receivedAt } : {}),
  });
  const threadId = msg.threadId ?? msg.id;
  return { id: msg.id, folderId, threadId, size: raw.length };
}

export interface FlagMove {
  /** New flags from the current ones, called with the flags re-read under the mailbox lock. */
  flags?: (current: string[]) => string[];
  folderId?: string;
}

export async function applyEmailChange(
  account: AccountContext,
  msg: { id: string; folderId: string; flags: string[] },
  change: FlagMove,
): Promise<void> {
  const newFolder = change.folderId ?? msg.folderId;
  const compute = change.flags;

  const mailboxId = account.mailboxId;
  await prisma.$transaction(async (tx) => {
    // Read-modify-write under the mailbox lock (modifyFlags): a concurrent IMAP STORE is not lost.
    let before = msg.flags;
    let after = msg.flags;
    if (compute) {
      await modifyFlags(tx, [msg.id], (current) => {
        before = current;
        after = compute(current);
        return after.length === current.length && after.every((f, i) => f === current[i]) ? null : after;
      }, { mailboxId });
    }
    const wasSeen = before.includes('\\Seen');
    const isSeen = after.includes('\\Seen');
    if (newFolder !== msg.folderId) {
      // Move: new UID in the target folder + new modSeq (RFC 6851 semantics for IMAP clients).
      // 10.15.1: re-checked in the UPDATE — a message IMAP moved/expunged since the read is not
      // moved again and the counters stay; the throw rolls back the flag change too
      const { mapping } = await moveMessages(tx, [msg.id], newFolder, {
        targetMailboxId: mailboxId, sourceMailboxId: mailboxId, where: { folderId: msg.folderId, deletedAt: null },
      });
      if (mapping.length === 0) throw setError('notFound');
      await tx.folder.update({
        where: { id: msg.folderId },
        data: { totalCount: { decrement: 1 }, ...(wasSeen ? {} : { unreadCount: { decrement: 1 } }) },
      });
      await tx.folder.update({
        where: { id: newFolder },
        data: { totalCount: { increment: 1 }, ...(isSeen ? {} : { unreadCount: { increment: 1 } }) },
      });
    } else if (wasSeen !== isSeen) {
      await tx.folder.update({
        where: { id: msg.folderId },
        data: { unreadCount: isSeen ? { decrement: 1 } : { increment: 1 } },
      });
    }
  });
}

export async function destroyEmail(account: AccountContext, msg: { id: string; folderId: string; flags: string[] }): Promise<void> {
  const mailboxId = account.mailboxId;
  await prisma.$transaction(async (tx) => {
    // Soft delete like IMAP EXPUNGE (30-day recovery window). The row stays as a
    // tombstone with a fresh modSeq, which lets Email/changes report it in
    // "destroyed" (RFC 8620 §5.2) instead of failing with cannotCalculateChanges.
    // 10.15.1: a row moved or expunged by IMAP since the read keeps its deletedAt (retention
    // window) and did not get this modSeq → notFound, the throw rolls the bump back
    const modSeq = (await expunge(tx, [msg.id], { mailboxId, where: { folderId: msg.folderId, deletedAt: null } })).get(mailboxId);
    if (!await tx.message.findFirst({ where: { id: msg.id, modSeq: modSeq ?? -1n }, select: { id: true } })) throw setError('notFound');
    await tx.folder.update({
      where: { id: msg.folderId },
      data: { totalCount: { decrement: 1 }, ...(msg.flags.includes('\\Seen') ? {} : { unreadCount: { decrement: 1 } }) },
    });
  });
}
