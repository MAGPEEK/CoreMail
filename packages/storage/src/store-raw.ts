/**
 * Files raw RFC 5322 octets as a message in a folder (9.4, first used by the
 * MAPI server for drafts and Sent copies; the same steps the ActiveSync and
 * JMAP senders perform):
 *
 *  1. the raw original is stored first (content-addressed), so no reader ever
 *     sees the row without its raw object;
 *  2. the row is created through the message store (UID + modSeq), its columns
 *     parsed from the octets (Bcc can be given separately — it is not in the header);
 *     The folder counters commit in the same transaction (10.9.3);
 *  3. every MIME attachment becomes an attachment row with its own object —
 *     best-effort once the row is committed: a failure is logged, the message
 *     stays stored (the raw object holds every part).
 *
 * The realtime announcement (mailbox:changes) goes out once all of it is
 * written (deferMailboxChanges). Also the writer of the Shared Mailbox Sent
 * copy (shared-sent-copy.ts storeRawInSentFolder).
 */
import type { Message } from '@prisma/client';
import { createLogger } from '@coremail/core';
import { prisma } from './prisma/index.js';
import { parseRawMessage, type ParsedMessage } from './mime/index.js';
import { storeRawMessage } from './raw-message-default.js';
import { truncateBodyColumn } from './raw-message.js';
import { createMessage, type MessageStoreTx } from './message-store.js';
import { deferMailboxChanges } from './realtime/change-scope.js';
import { attachmentKey, uploadBuffer } from './minio/index.js';

const log = createLogger('storage:store-raw');

export interface StoreRawOptions {
  mailboxId: string;
  folderId: string;
  raw: Buffer;
  flags: string[];
  /** Bcc recipients for the row (drafts and Sent copies; never part of the header). */
  bccAddrs?: string[];
  /** Arrival time of the row (JMAP Email/import receivedAt); default now. */
  createdAt?: Date;
  /**
   * Thread of the new row, resolved inside the creating transaction (JMAP, RFC 8621 §3):
   * null makes the row its own thread root. Without it threadId stays null (derived later).
   */
  resolveThread?: (tx: MessageStoreTx, parsed: ParsedMessage) => Promise<string | null>;
}

export function storeRawInFolder(opts: StoreRawOptions): Promise<Message> {
  return deferMailboxChanges(() => store(opts));
}

async function store(opts: StoreRawOptions): Promise<Message> {
  const parsed = await parseRawMessage(opts.raw);
  const { storagePath } = await storeRawMessage(opts.raw);
  const unread = !opts.flags.includes('\\Seen');
  const msg = await prisma.$transaction(async (tx) => {
    const thread = opts.resolveThread ? await opts.resolveThread(tx, parsed) : undefined;
    const created = await createMessage(tx, opts.mailboxId, opts.folderId, {
      flags: opts.flags,
      subject: parsed.subject,
      fromAddr: parsed.fromAddr,
      fromName: parsed.fromName,
      toAddrs: parsed.toAddrs,
      ccAddrs: parsed.ccAddrs,
      bccAddrs: opts.bccAddrs ?? parsed.bccAddrs,
      replyTo: parsed.replyTo,
      messageId: parsed.messageId,
      inReplyTo: parsed.inReplyTo,
      ...(parsed.importance ? { importance: parsed.importance } : {}),
      ...(parsed.sensitivity ? { sensitivity: parsed.sensitivity } : {}),
      date: parsed.date,
      bodyText: truncateBodyColumn(parsed.bodyText),
      bodyHtml: truncateBodyColumn(parsed.bodyHtml),
      rawSize: opts.raw.length,
      storagePath,
      ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
      ...(thread ? { threadId: thread } : {}),
    });
    await tx.folder.update({
      where: { id: opts.folderId },
      data: { totalCount: { increment: 1 }, ...(unread ? { unreadCount: { increment: 1 } } : {}), changeKey: created.modSeq.toString() },
    });
    // own thread root: set in the same transaction, the row is never seen without it
    if (thread === null) return tx.message.update({ where: { id: created.id }, data: { threadId: created.id } });
    return created;
  });
  for (const [index, att] of parsed.attachments.entries()) {
    try {
      const key = attachmentKey(msg.id, `${index}-${att.sha256.slice(0, 16)}`);
      await uploadBuffer(key, att.buffer, att.mimeType);
      await prisma.attachment.create({
        data: {
          messageId: msg.id, contentId: att.contentId, filename: att.filename, mimeType: att.mimeType,
          size: att.size, sha256: att.sha256, storagePath: key, inline: att.inline,
        },
      });
    } catch (err) {
      log.error({ err, messageId: msg.id, attachmentIndex: index }, 'Attachment store failed after the message was committed — message kept');
    }
  }
  return msg;
}
