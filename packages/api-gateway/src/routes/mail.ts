import { Router, type Router as RouterType, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { isoDateTime } from '../lib/zod-compat.js';
import { Readable } from 'stream';
import multer from 'multer';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import { Queue } from 'bullmq';
import {
  prisma, parseRawMessage, uploadBuffer, outboundAttachKey,
  createMessageInThread, threadForNewMessage, moveMessages, modifyFlags, refreshFolderCounters, touchMessages, expunge, nextModSeq,
  loadRawMessage, storeRawMessage, truncateBodyColumn, getObjectStream, getObjectStore, downloadBuffer,
  checkSendQuota, reservedFolderPrefix, reservedFolderNameError, isRecoverableItemsName, RECOVERABLE_ITEMS_NAME_ERROR, RECOVERABLE_ITEMS_TARGET_ERROR, submissionLimitsForUser, consumeSendRate,
  importanceMailOption, normalizeImportance, type Importance,
  normalizeSensitivity, sensitivityHeaders, type Sensitivity,
  inlineDataImages, storeRawInFolder, stripHeaders, type SmimeOwner,
} from '@coremail/storage';
import { getOutboundJobOptions } from '@coremail/storage/queue-options';
import {
  createAttachmentDownloadHandler, contentDisposition,
  refuseBlockedRaw,
} from '../lib/attachment-download.js';
import { getRedisClient, createBullMqConnection, CHANNEL_MAIL_NEW, createLogger } from '@coremail/core';
import { protocolSubject, requireAuth } from '../middleware/auth.js';
import { announceFolderListChange, renewFolders, CRLF_STREAM_TRANSPORT, canonicalAddress, addressVariants, effectiveWebmailPolicy, MAILBOX_READ_PERMISSIONS } from '@coremail/storage';
import { sendMessageDetail, sendOpenedRaw, sendSmimePart } from '../lib/message-detail.js';
import { applySmimePlan, planSmimeSend, SMIME_MODES, type SmimeMode } from '../lib/smime-send.js';
import { BIG_BYTES, takeSlot } from '../lib/smime-open.js';
import { checkFolderParent, type FolderLookup } from '../lib/folder-tree.js';
import { withBodyLimit, checkRecipients, envelopeRecipients, deliveryReceiptDsn, maxRecipients, MAX_SEND_FILES } from '../lib/send-limits.js';
import { createUserRateLimiter, envInt } from '../lib/user-rate-limit.js';
import { resolveReplyHeaders, prismaReplyLookup, parseClientReferences } from '../lib/reply-headers.js';
import { canReadFolderOf, findReadableAttachment } from '../lib/mailbox-access.js';
import { rspamdControllerHeaders } from '../lib/rspamd-controller.js';
import { createImageProxyHandler } from '../lib/image-proxy.js';
import { enforceUploadPolicy } from '../lib/upload-policy.js';
import { deleteFolder, folderDeleteFailure, folderDeleteOptions, folderDeleteRefusal } from '../lib/folder-delete.js';
import { emptyFolder } from '../lib/empty-folder.js';
import { auditOwner } from '../lib/owner-audit.js';
import { markReadRequested } from '../lib/mark-read.js';
import { messageOrderBy } from '../lib/message-sort.js';
import { isHiddenThreadFolder, listConversations, loadThread, summaryOf, threadIdsInFolder } from '../lib/conversations.js';
import { ATTACHMENT_SELECT } from '../lib/shown-attachments.js';
import {
  parseSearchQuery, buildSearchConditions, resolveFolderScope, searchChips, hasCriteria,
  MAX_QUERY_LENGTH, type FolderRef,
} from '../lib/search-query.js';
import { EMPTY_SUGGESTIONS, loadSuggestions, normalizeSuggestQuery, type SuggestDb } from '../lib/search-suggest.js';
import { listedFolders } from '../lib/client-hidden-folders.js';
import { addOutboundJob, isWebmailFeatureEnabled, deleteOutboundAttachments, recordMailFlow, newTraceId } from '@coremail/storage';

export const replyLookup = prismaReplyLookup(
  prisma as unknown as Parameters<typeof prismaReplyLookup>[0],
  (p) => (p.storagePath ? loadRawMessage(p as unknown as Parameters<typeof loadRawMessage>[0], { persist: false }) : Promise.resolve(null)),
  canReadFolderOf, // w3: replies to a message in a folder shared through folder permissions
);

const log = createLogger('api:mail');
export const mailRouter: RouterType = Router();

// ── rspamd Bayes learning ─────────────────────────────────────────────────────
const RSPAMD_URL = process.env['RSPAMD_URL'] ?? 'http://rspamd:11334';

/** Sends a mail to rspamd /learnspam or /learnham (fire and forget). */
async function rspamdLearn(action: 'learnspam' | 'learnham', raw: Buffer): Promise<void> {
  await fetch(`${RSPAMD_URL}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', ...rspamdControllerHeaders() },
    body: raw,
    signal: AbortSignal.timeout(10_000),
  });
}

/**
 * For all given message IDs: load the raw content from MinIO (or reconstruct it)
 * and send it to rspamd learnspam/learnham. Errors are logged, not propagated.
 */
async function rspamdLearnBatch(ids: string[], action: 'learnspam' | 'learnham', userId: string): Promise<void> {
  for (const id of ids) {
    try {
      const msg = await prisma.message.findFirst({
        where: { id, folder: { mailbox: { userId } } },
        include: { attachments: true },
      });
      if (!msg) continue;

      // Original message (legacy rows: sanitized reconstruction, not persisted here).
      const raw = await loadRawMessage(msg, { persist: false });
      await rspamdLearn(action, raw);
      log.debug({ id, action }, 'rspamd learning successful');
    } catch (err) {
      log.warn({ err, id, action }, 'rspamd learning failed — skipped');
    }
  }
}
mailRouter.use(requireAuth);

// ── Multer (attachments) ──────────────────────────────────────────────────────
// 8.0.x: the WHOLE request (all files + fields) is limited to the configured
// max. message size, and at most MAX_SEND_FILES files (was 20 × 25 MB ≈ 500 MB
// buffered in memory per request).
const multipartUpload = withBodyLimit((limit) => multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: limit, files: MAX_SEND_FILES, fields: 50, fieldSize: limit, parts: MAX_SEND_FILES + 50 },
}).array('attachments', MAX_SEND_FILES));
// 9.4: then the per-attachment limit of the webmail policy (lib/upload-policy.ts)
export function sendUploadMiddleware(req: Request, res: Response, next: NextFunction): void {
  multipartUpload(req, res, (err?: unknown) => { if (err) next(err); else enforceUploadPolicy(req, res, next); });
}

// 8.0.x: per-user send rate limit (default 30 messages / 60 s, 0 disables)
export const sendRateLimiter = createUserRateLimiter({
  scope: 'mail-send',
  limit: envInt('MAIL_SEND_RATE_LIMIT', 30),
  windowSec: Math.max(1, envInt('MAIL_SEND_RATE_WINDOW_SEC', 60)),
});

// 10.2: per-user limit of the search suggestions (one request per pause while
// typing; default 120 / 60 s — below the global per-user API limit of 3000 / 15 min,
// lib/api-rate-limit.ts; 0 disables). Shared by the own and the foreign mailboxes.
export const suggestRateLimiter = createUserRateLimiter({
  scope: 'mail-suggest',
  limit: envInt('MAIL_SUGGEST_RATE_LIMIT', 120),
  windowSec: Math.max(1, envInt('MAIL_SUGGEST_RATE_WINDOW_SEC', 60)),
});

// ── BullMQ outbound queue (same as smtp-server) ───────────────────────────────
let _outboundQueue: Queue | null = null;
export function getOutboundQueue(): Queue {
  // Test seam (route tests install an in-memory queue)
  const seam = (globalThis as { __outboundQueue?: Queue }).__outboundQueue;
  if (seam) return seam;
  if (!_outboundQueue) {
    // BullMQ v5 requires maxRetriesPerRequest: null — createBullMqConnection() provides that.
    // getRedisClient() (shared, maxRetriesPerRequest: 3) crashes the process when BullMQ
    // runs internal blocking commands → unhandled rejection → NetworkError in the browser.
    // BullMQ v5: no ':' allowed in the queue name — smtp-server uses 'smtp-outbound'
    _outboundQueue = new Queue('smtp-outbound', {
      connection: createBullMqConnection(),
      // retry/retention per job from QueueSettings (getOutboundJobOptions)
    });
  }
  return _outboundQueue;
}

// ── Nodemailer: build raw MIME message ────────────────────────────────────────
// IMPORTANT: CRLF line ends — the SMTP protocol (RFC 5321) requires CRLF (\r\n);
// nodemailer's value for that is 'windows' ('crlf' is no valid value: it left LF).
// nodemailer's smtp-connection does NOT normalize Buffer content automatically
// (only string content). With 'unix' (LF-only) the receiving MTA cannot detect
// the header/body separator (\r\n\r\n) → raw MIME text in the body.
export async function buildRawMime(options: SendMailOptions): Promise<Buffer> {
  const transport = nodemailer.createTransport(CRLF_STREAM_TRANSPORT);
  const info = await transport.sendMail(options);
  const stream = info.message as Readable;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

// Helper: parse comma-separated addresses
function parseAddrs(val: unknown): string[] {
  if (!val) return [];
  return String(val).split(',').map((s) => s.trim()).filter(Boolean);
}

export const SYSTEM_FOLDER_NAMES = new Set(['INBOX', 'Drafts', 'Sent', 'Trash', 'Junk', 'Archive', 'Outbox']);

// GET /api/v1/mail/folders — list all folders
mailRouter.get('/folders', async (req: Request, res: Response) => {
  const mailbox = await prisma.mailbox.findFirst({ where: { userId: req.apiUser!.userId } });
  if (!mailbox) { res.json([]); return; }

  const folders = await prisma.folder.findMany({
    where: { mailboxId: mailbox.id },
    select: {
      id: true, name: true, displayName: true, parentId: true,
      totalCount: true, unreadCount: true,
      isFavorite: true, sortOrder: true, color: true, clientHidden: true,
      retentionTagId: true,
      retentionTag: { select: { id: true, name: true, retentionDays: true, action: true } },
    },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
  res.json(listedFolders(folders).map((f) => ({ ...f, isSystem: SYSTEM_FOLDER_NAMES.has(f.name) })));
});

// POST /api/v1/mail/folders — create user folder
const CreateFolderSchema = z.object({
  name: z.string().min(1).max(100).regex(/^[^/\\]+$/, 'Ungültiger Ordnername'),
  parentId: z.string().nullable().optional(),
  color: z.string().optional(),
});
/**
 * 9.1: a new folder name must not start with an IMAP namespace prefix
 * ("Shared/", "Other Users/", any case) — such a personal folder could never be
 * selected over IMAP. Renaming an existing one AWAY from the prefix stays possible.
 */
/** Quota and retention skip "Recoverable Items…": a user move/copy there answers 400 (also foreign-mailbox.ts). */
export function rejectRecoverableTarget(folderName: string, res: Response): boolean {
  if (!isRecoverableItemsName(folderName)) return false;
  res.status(400).json({ error: RECOVERABLE_ITEMS_TARGET_ERROR, code: 'RECOVERABLE_ITEMS_TARGET' });
  return true;
}

function rejectReservedFolderName(name: unknown, res: Response): boolean {
  if (typeof name !== 'string') return false;
  if (isRecoverableItemsName(name)) { res.status(400).json({ error: RECOVERABLE_ITEMS_NAME_ERROR, code: 'RESERVED_FOLDER_NAME' }); return true; }
  const prefix = reservedFolderPrefix(name);
  if (!prefix) return false;
  res.status(400).json({ error: reservedFolderNameError(prefix), code: 'RESERVED_FOLDER_NAME' });
  return true;
}

mailRouter.post('/folders', async (req: Request, res: Response) => {
  if (rejectReservedFolderName((req.body as { name?: unknown } | undefined)?.name, res)) return;
  const parsed = CreateFolderSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  const mailbox = await prisma.mailbox.findFirst({ where: { userId: req.apiUser!.userId } });
  if (!mailbox) { res.status(404).json({ error: 'Mailbox not found' }); return; }

  if (SYSTEM_FOLDER_NAMES.has(parsed.data.name)) {
    res.status(400).json({ error: 'Reservierter Systemordner-Name' }); return;
  }

  const exists = await prisma.folder.findFirst({
    where: { mailboxId: mailbox.id, name: parsed.data.name },
  });
  if (exists) { res.status(409).json({ error: 'Ordner existiert bereits' }); return; }

  if (parsed.data.parentId) {
    const parent = await prisma.folder.findFirst({
      where: { id: parsed.data.parentId, mailboxId: mailbox.id },
    });
    if (!parent) { res.status(404).json({ error: 'Übergeordneter Ordner nicht gefunden' }); return; }
  }

  const folder = await prisma.folder.create({
    data: {
      mailboxId: mailbox.id,
      name: parsed.data.name,
      displayName: parsed.data.name,
      ...(parsed.data.parentId ? { parentId: parsed.data.parentId } : {}),
      ...(parsed.data.color ? { color: parsed.data.color } : {}),
    },
  });
  announceFolderListChange(mailbox.id);
  res.json(folder);
});

// PATCH /api/v1/mail/folders/:id — rename / favorite / sort / color
const PatchFolderSchema = z.object({
  name: z.string().min(1).max(100).regex(/^[^/\\]+$/).optional(),
  isFavorite: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
  color: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(),
});
mailRouter.patch('/folders/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  if (rejectReservedFolderName((req.body as { name?: unknown } | undefined)?.name, res)) return;
  const parsed = PatchFolderSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  const folder = await prisma.folder.findFirst({
    where: { id, mailbox: { userId: req.apiUser!.userId } },
  });
  if (!folder) { res.status(404).json({ error: 'Folder not found' }); return; }

  if (parsed.data.name && SYSTEM_FOLDER_NAMES.has(folder.name)) {
    res.status(400).json({ error: 'Systemordner kann nicht umbenannt werden' }); return;
  }
  // 8.0.x: the new parent must be one of the caller's folders (same mailbox)
  // and must not create a cycle; system folders stay at the top level.
  if (parsed.data.parentId !== undefined && parsed.data.parentId !== folder.parentId) {
    if (SYSTEM_FOLDER_NAMES.has(folder.name)) {
      res.status(400).json({ error: 'Systemordner kann nicht verschoben werden' }); return;
    }
    if (parsed.data.parentId) {
      const check = await checkFolderParent(prisma as unknown as FolderLookup, id, parsed.data.parentId, folder.mailboxId);
      if (!check.ok) { res.status(check.status).json({ error: check.error }); return; }
    }
  }
  if (parsed.data.name && parsed.data.name !== folder.name) {
    const collision = await prisma.folder.findFirst({
      where: { mailboxId: folder.mailboxId, name: parsed.data.name, id: { not: id } },
    });
    if (collision) { res.status(409).json({ error: 'Name bereits vergeben' }); return; }
  }

  const updates: Record<string, unknown> = {};
  if (parsed.data.name !== undefined)       updates['name'] = parsed.data.name;
  if (parsed.data.name !== undefined)       updates['displayName'] = parsed.data.name;
  if (parsed.data.isFavorite !== undefined) updates['isFavorite'] = parsed.data.isFavorite;
  if (parsed.data.sortOrder !== undefined)  updates['sortOrder'] = parsed.data.sortOrder;
  if (parsed.data.color !== undefined)      updates['color'] = parsed.data.color;
  if (parsed.data.parentId !== undefined)   updates['parentId'] = parsed.data.parentId;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updated = await prisma.$transaction(async (tx) => {
    // 10.10.4: a new name may be one an IMAP client still caches for another folder
    if ('name' in updates || 'parentId' in updates) await renewFolders(tx, folder.mailboxId, [id]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return tx.folder.update({ where: { id }, data: updates as any });
  });
  announceFolderListChange(folder.mailboxId);
  res.json(updated);
});

// DELETE /api/v1/mail/folders/:id — delete a user folder. Without ?recursive=true its
// direct subfolders move up to its parent; with it the whole subtree is deleted. Live
// mail needs ?force=true (409 with { code, subfolders, count }).
mailRouter.delete('/folders/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };

  const folder = await prisma.folder.findFirst({
    where: { id, mailbox: { userId: req.apiUser!.userId } },
  });
  if (!folder) { res.status(404).json({ error: 'Folder not found' }); return; }
  if (SYSTEM_FOLDER_NAMES.has(folder.name)) {
    res.status(400).json({ error: 'Systemordner kann nicht gelöscht werden' }); return;
  }

  const opts = folderDeleteOptions(req.query);
  const refusal = await folderDeleteRefusal(folder, opts, SYSTEM_FOLDER_NAMES, 'reparent');
  if (refusal) { res.status(409).json(refusal); return; }

  // The messages of the deleted folder(s) go to Trash through the message store
  // before the folder rows are deleted (the Message→Folder cascade would remove
  // them without tombstone/modSeq).
  const done = await deleteFolder(folder, opts);
  if (!done.ok) { const f = folderDeleteFailure(done); res.status(f.status).json({ error: f.error }); return; }
  res.json({ ok: true, folders: done.folders, movedToTrash: done.moved, reparented: done.reparented });
});

// PATCH /api/v1/mail/folders/:id/retention-tag — assign / clear PERSONAL retention tag
// Body: { tagId: string | null }
const FolderRetentionTagSchema = z.object({ tagId: z.string().nullable() });
mailRouter.patch('/folders/:id/retention-tag', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const parsed = FolderRetentionTagSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  // Verify folder belongs to authenticated user's mailbox
  const folder = await prisma.folder.findFirst({
    where: { id, mailbox: { userId: req.apiUser!.userId } },
  });
  if (!folder) { res.status(404).json({ error: 'Folder not found' }); return; }

  // If tagId given, verify it's an assignable PERSONAL tag and enabled
  if (parsed.data.tagId) {
    const tag = await prisma.retentionTag.findFirst({
      where: { id: parsed.data.tagId, type: 'PERSONAL', enabled: true },
    });
    if (!tag) { res.status(404).json({ error: 'Retention tag not found or not assignable' }); return; }
  }

  const updated = await prisma.folder.update({
    where: { id },
    data: { retentionTagId: parsed.data.tagId },
    include: { retentionTag: { select: { id: true, name: true, retentionDays: true, action: true } } },
  });
  announceFolderListChange(folder.mailboxId);
  res.json({
    id: updated.id,
    retentionTagId: updated.retentionTagId,
    retentionTag: updated.retentionTag,
  });
});

// PATCH /api/v1/mail/messages/:id/retention-tag — assign / clear PERSONAL retention tag on a single message
// Body: { tagId: string | null }
mailRouter.patch('/messages/:id/retention-tag', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const parsed = FolderRetentionTagSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  // Verify message belongs to a folder in the user's mailbox
  const msg = await prisma.message.findFirst({
    where: { id, deletedAt: null, folder: { mailbox: { userId: req.apiUser!.userId } } },
  });
  if (!msg) { res.status(404).json({ error: 'Message not found' }); return; }

  if (parsed.data.tagId) {
    const tag = await prisma.retentionTag.findFirst({
      where: { id: parsed.data.tagId, type: 'PERSONAL', enabled: true },
    });
    if (!tag) { res.status(404).json({ error: 'Retention tag not found or not assignable' }); return; }
  }

  await prisma.$transaction((tx) => touchMessages(tx, [id], { retentionTagId: parsed.data.tagId }, { where: { deletedAt: null } }));
  const updated = await prisma.message.findUniqueOrThrow({
    where: { id },
    include: { retentionTag: { select: { id: true, name: true, retentionDays: true, action: true } } },
  });
  res.json({
    id: updated.id,
    retentionTagId: updated.retentionTagId,
    retentionTag: updated.retentionTag,
  });
});

// POST /api/v1/mail/folders/:id/empty — Trash/Junk: delete all messages (v8.1:
// expunge tombstones, recoverable for DELETED_ITEM_RETENTION_DAYS via
// /mail/recoverable); other folders: move to Trash
mailRouter.post('/folders/:id/empty', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };

  const folder = await prisma.folder.findFirst({
    where: { id, mailbox: { userId: req.apiUser!.userId } },
  });
  if (!folder) { res.status(404).json({ error: 'Folder not found' }); return; }

  if (folder.name === 'Trash' || folder.name === 'Junk') {
    const deleted = await emptyFolder(folder.mailboxId, id);
    auditOwner(req, 'mailbox.owner.delete-permanent', { source: 'empty-folder', folder: folder.name, count: deleted });
    res.json({ ok: true, deleted });
    return;
  }

  // Soft: move to Trash
  const trash = await prisma.folder.findFirst({ where: { mailboxId: folder.mailboxId, name: 'Trash' } });
  if (!trash) { res.status(500).json({ error: 'Papierkorb nicht gefunden' }); return; }
  res.json({ ok: true, moved: await emptyFolder(folder.mailboxId, id, trash) });
});

// POST /api/v1/mail/messages/bulk — bulk actions across multiple messages
const BulkActionSchema = z.object({
  ids: z.array(z.string()).min(1).max(500),
  action: z.enum(['read', 'unread', 'flag', 'unflag', 'pin', 'unpin', 'move', 'delete', 'archive', 'spam', 'notSpam']),
  folderId: z.string().optional(), // for move
});
mailRouter.post('/messages/bulk', async (req: Request, res: Response) => {
  const parsed = BulkActionSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
  const userId = req.apiUser!.userId;
  const trains = parsed.data.action === 'spam' || parsed.data.action === 'notSpam';
  const release = trains ? await claimSpamTraining(userId) : null;
  if (trains && !release) {
    res.status(429).json({ error: 'Spam training of your previous selection is still running — please try again in a moment', code: 'SPAM_TRAINING_RUNNING' });
    return;
  }
  let training: Promise<void> | undefined;
  try {
    training = (await bulkAction(req, res, parsed.data.ids, parsed.data.action, parsed.data.folderId))?.training;
  } finally {
    if (release) void (training ?? Promise.resolve()).finally(release);
  }
});

/** Minimal ioredis surface of the spam-training lock — tests install `globalThis.__spamTrainingRedis`. */
interface SpamTrainingRedis {
  set(key: string, value: string, px: 'PX', ttlMs: number, nx: 'NX'): Promise<'OK' | null>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}
/** A crashed training frees the user after this long. */
export const SPAM_TRAINING_TTL_MS = 10 * 60_000;
const RELEASE_IF_OWNER = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
const spamTrainingRedis = (): SpamTrainingRedis =>
  (globalThis as { __spamTrainingRedis?: SpamTrainingRedis }).__spamTrainingRedis ?? (getRedisClient() as unknown as SpamTrainingRedis);

/**
 * One spam training (rspamd learn of every message of the selection) per user
 * across gateway instances: Redis `spam-training:<userId>` (SET NX PX, owner
 * token, compare-and-delete when the training ends). Returns the release, or
 * null while another one runs. Redis unavailable: not limited (logged).
 */
async function claimSpamTraining(userId: string): Promise<(() => void) | null> {
  const key = `spam-training:${userId}`;
  const token = crypto.randomUUID();
  try {
    if (await spamTrainingRedis().set(key, token, 'PX', SPAM_TRAINING_TTL_MS, 'NX') !== 'OK') return null;
  } catch (err) {
    log.warn({ err }, 'Spam training lock: Redis unavailable — training not limited');
    return () => undefined;
  }
  return () => { void spamTrainingRedis().eval(RELEASE_IF_OWNER, 1, key, token).catch((err: unknown) => log.warn({ err }, 'Spam training lock not released (expires by TTL)')); };
}

type BulkAction = z.infer<typeof BulkActionSchema>['action'];

/**
 * modifyFlags compute step: add / remove one flag on the flags read under the mailbox
 * lock (concurrent changes to other flags stay); null = already as wanted, no write.
 */
export function toggleFlag(flags: string[], flag: string, on: boolean): string[] | null {
  if (flags.includes(flag) === on) return null;
  return on ? [...flags, flag] : flags.filter((f) => f !== flag);
}

/** The bulk actions on own messages (also the thread actions): answers `{ ok, affected }` or an error. */
async function bulkAction(
  req: Request, res: Response, ids: string[], action: BulkAction, targetFolderId: string | undefined,
): Promise<{ training: Promise<void> | undefined } | void> {
  const userId = req.apiUser!.userId;

  // Authorize: own messages only
  const messages = await prisma.message.findMany({
    where: { id: { in: ids }, deletedAt: null, folder: { mailbox: { userId } } },
    select: { id: true, folderId: true, flags: true },
  });
  if (!messages.length) { res.status(404).json({ error: 'Keine Nachrichten gefunden' }); return; }
  const ownedIds = messages.map((m) => m.id);

  const mailbox = await prisma.mailbox.findFirst({ where: { userId } });
  const mailboxId = mailbox!.id;
  const resolveSysFolder = async (name: string) =>
    prisma.folder.findFirst({ where: { mailboxId, name } });
  // Moves get new UIDs in the target folder + a new modSeq (message store).
  const moveTo = (targetId: string, ids: string[], data?: { spamScore?: number }) =>
    prisma.$transaction((tx) => moveMessages(tx, ids, targetId, {
      targetMailboxId: mailboxId, sourceMailboxId: mailboxId, where: { deletedAt: null }, ...(data ? { data } : {}),
    }));
  let training: Promise<void> | undefined;

  switch (action) {
    case 'read':
    case 'unread':
      await prisma.$transaction((tx) => modifyFlags(tx, ownedIds, (flags) => toggleFlag(flags, '\\Seen', action === 'read'), { mailboxId }));
      break;
    case 'flag':
    case 'unflag':
      await prisma.$transaction((tx) => modifyFlags(tx, ownedIds, (flags) => toggleFlag(flags, '\\Flagged', action === 'flag'), { mailboxId }));
      break;
    case 'pin':
    case 'unpin': {
      await prisma.$transaction((tx) => touchMessages(
        tx, ownedIds, { pinnedAt: action === 'pin' ? new Date() : null }, { mailboxId, where: { deletedAt: null } },
      ));
      break;
    }
    case 'move': {
      if (!targetFolderId) { res.status(400).json({ error: 'folderId erforderlich' }); return; }
      const target = await prisma.folder.findFirst({
        where: { id: targetFolderId, mailbox: { userId } },
      });
      if (!target) { res.status(404).json({ error: 'Zielordner nicht gefunden' }); return; }
      if (rejectRecoverableTarget(target.name, res)) return;
      await moveTo(target.id, ownedIds);
      break;
    }
    case 'archive': {
      const archive = await resolveSysFolder('Archive');
      if (!archive) { res.status(404).json({ error: 'Archiv-Ordner nicht gefunden' }); return; }
      await moveTo(archive.id, ownedIds);
      break;
    }
    case 'delete': {
      const trash = await resolveSysFolder('Trash');
      // Already in Trash? → delete (v8.1: expunge tombstone — recoverable via
      // /mail/recoverable for DELETED_ITEM_RETENTION_DAYS)
      const inTrash = messages.filter((m) => m.folderId === trash?.id).map((m) => m.id);
      const notInTrash = messages.filter((m) => m.folderId !== trash?.id).map((m) => m.id);
      if (inTrash.length) {
        await prisma.$transaction((tx) => expunge(tx, inTrash, { mailboxId, where: { deletedAt: null } }));
        auditOwner(req, 'mailbox.owner.delete-permanent', { source: 'bulk', folder: 'Trash', count: inTrash.length });
      }
      if (notInTrash.length && trash) {
        await moveTo(trash.id, notInTrash);
      }
      break;
    }
    case 'spam': {
      const junk = await resolveSysFolder('Junk');
      if (!junk) { res.status(404).json({ error: 'Junk-Ordner nicht gefunden' }); return; }
      await moveTo(junk.id, ownedIds);
      // Add sender to the USER-JUNK blocklist → storeInboundMessage routes
      // future mails from this sender to the Junk folder automatically.
      // Scope 'USER-JUNK' is NOT treated as an SMTP reject by the security-filter,
      // it is only checked when storing (no bounce for the sender).
      void (async () => {
        try {
          const msgs = await prisma.message.findMany({
            where: { id: { in: ownedIds } },
            select: { fromAddr: true },
          });
          // stored canonical (IDN domain as A-label); delivery looks the entry up in both spellings
          const senders = [...new Set(msgs.map((m) => canonicalAddress(m.fromAddr)))];
          for (const sender of senders) {
            // an entry stored before 9.4 may use the Unicode spelling — one entry per sender
            const exists = await prisma.blacklist.findFirst({
              where: { scope: 'USER-JUNK', scopeId: req.apiUser!.userId, pattern: { in: addressVariants(sender) } },
            });
            if (!exists) {
              await prisma.blacklist.create({
                data: {
                  scope: 'USER-JUNK',
                  scopeId: req.apiUser!.userId,
                  pattern: sender,
                  patternType: 'EXACT',
                  comment: `Manuell als Junk markiert am ${new Date().toISOString().slice(0, 10)}`,
                },
              });
            }
          }
        } catch (err) {
          log.warn({ err }, 'USER-JUNK blacklist entry failed — ignored');
        }
      })();
      // rspamd Bayes learning (fire and forget) — improves spam detection over time
      training = rspamdLearnBatch(ownedIds, 'learnspam', req.apiUser!.userId);
      break;
    }
    case 'notSpam': {
      const inbox = await resolveSysFolder('INBOX');
      if (!inbox) { res.status(404).json({ error: 'Posteingang nicht gefunden' }); return; }
      // Back to INBOX AND set spamScore to 0 (otherwise the reader banner
      // keeps showing "Diese Nachricht wurde als Spam erkannt" although it
      // was marked as ham)
      await moveTo(inbox.id, ownedIds, { spamScore: 0 });
      // Remove sender from the USER-JUNK blocklist (false positive)
      void (async () => {
        try {
          const msgs = await prisma.message.findMany({
            where: { id: { in: ownedIds } },
            select: { fromAddr: true },
          });
          const senders = [...new Set(msgs.flatMap((m) => addressVariants(m.fromAddr)))];
          await prisma.blacklist.deleteMany({
            where: { scope: 'USER-JUNK', scopeId: req.apiUser!.userId, pattern: { in: senders } },
          });
        } catch (err) {
          log.warn({ err }, 'USER-JUNK blacklist removal failed — ignored');
        }
      })();
      // rspamd Bayes learning: mark as ham
      training = rspamdLearnBatch(ownedIds, 'learnham', req.apiUser!.userId);
      break;
    }
  }

  res.json({ ok: true, affected: ownedIds.length });
  return { training };
}

// ── Conversation view: a whole thread (lib/conversations.ts) ─────────────────
/** Body of POST /threads/:threadId/actions (also foreign-mailbox.ts). */
export const ThreadActionSchema = z.object({
  folderId: z.string().min(1),
  action: z.enum(['read', 'unread', 'flag', 'unflag', 'move', 'delete']),
  targetFolderId: z.string().min(1).optional(),
});

// GET /api/v1/mail/threads/:threadId — every message of the thread outside Trash / Junk, oldest first
mailRouter.get('/threads/:threadId', async (req: Request, res: Response) => {
  const { threadId } = req.params as { threadId: string };
  const mailbox = await prisma.mailbox.findFirst({ where: { userId: req.apiUser!.userId }, select: { id: true } });
  const messages = mailbox ? await loadThread(mailbox.id, threadId, MESSAGE_SUMMARY_SELECT) : [];
  if (!messages.length) { res.status(404).json({ error: 'Thread not found' }); return; }
  res.json({ messages: messages.map(summaryOut) });
});

// POST /api/v1/mail/threads/:threadId/actions — the bulk action on the thread's messages in ONE folder
mailRouter.post('/threads/:threadId/actions', async (req: Request, res: Response) => {
  const { threadId } = req.params as { threadId: string };
  const parsed = ThreadActionSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
  const folder = await prisma.folder.findFirst({ where: { id: parsed.data.folderId, mailbox: { userId: req.apiUser!.userId } }, select: { id: true } });
  const ids = folder ? await threadIdsInFolder(folder.id, threadId) : [];
  if (!ids.length) { res.status(404).json({ error: 'Keine Nachrichten gefunden' }); return; }
  await bulkAction(req, res, ids, parsed.data.action, parsed.data.targetFolderId);
});

// POST /api/v1/mail/folders/:id/read-all — mark every unread message of the folder read
// (B17: not limited to the first page; written in chunks of 500, one transaction each)
mailRouter.post('/folders/:id/read-all', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const folder = await prisma.folder.findFirst({ where: { id, mailbox: { userId: req.apiUser!.userId } } });
  if (!folder) { res.status(404).json({ error: 'Folder not found' }); return; }
  const unread = await prisma.message.findMany({
    where: { folderId: id, deletedAt: null, NOT: { flags: { has: '\\Seen' } } },
    select: { id: true },
  });
  let affected = 0;
  for (let i = 0; i < unread.length; i += 500) {
    const ids = unread.slice(i, i + 500).map((m) => m.id);
    // flags re-read under the mailbox lock: a concurrent \Flagged / keyword change is kept
    affected += (await prisma.$transaction((tx) => modifyFlags(
      tx, ids, (flags) => (flags.includes('\\Seen') ? null : [...flags, '\\Seen']), { mailboxId: folder.mailboxId },
    ))).length;
  }
  await refreshFolderCounters([id]).catch(() => undefined);
  res.json({ ok: true, affected });
});

// POST /api/v1/mail/messages/:id/snooze — hide until date
const SnoozeSchema = z.object({ until: isoDateTime() });
mailRouter.post('/messages/:id/snooze', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const parsed = SnoozeSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  const msg = await prisma.message.findFirst({
    where: { id, deletedAt: null, folder: { mailbox: { userId: req.apiUser!.userId } } },
  });
  if (!msg) { res.status(404).json({ error: 'Message not found' }); return; }

  await prisma.$transaction((tx) => touchMessages(tx, [id], { snoozeUntil: new Date(parsed.data.until) }, { where: { deletedAt: null } }));
  res.json({ ok: true });
});

// DELETE /api/v1/mail/messages/:id/snooze — clear snooze
mailRouter.delete('/messages/:id/snooze', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const msg = await prisma.message.findFirst({
    where: { id, deletedAt: null, folder: { mailbox: { userId: req.apiUser!.userId } } },
  });
  if (!msg) { res.status(404).json({ error: 'Message not found' }); return; }
  await prisma.$transaction((tx) => touchMessages(tx, [id], { snoozeUntil: null }, { where: { deletedAt: null } }));
  res.json({ ok: true });
});

// GET /api/v1/mail/attachments/:id — attachment download (own, shared, delegated
// mailboxes; streamed from object storage; see lib/attachment-download.ts)
// 9.4: blocked / save-only types of the reader's webmail policy (also used for shared / delegated mailboxes)
export const attachmentPolicyDeps = {
  openStream: getObjectStream,
  policyFor: async (req: Request) => (await effectiveWebmailPolicy(protocolSubject(req.apiUser!))).content,
  warn: (msg: string, err: unknown) => log.warn({ err }, msg),
};
mailRouter.get('/attachments/:id', createAttachmentDownloadHandler({ findAttachment: findReadableAttachment, ...attachmentPolicyDeps }));

// GET /api/v1/mail/image-proxy?url=<http(s) URL> — external images for "show images"
// (8.0.x; SSRF-safe, image types only, per-user rate limit — lib/image-proxy.ts)
const imageProxyLimiter = createUserRateLimiter({
  scope: 'image-proxy',
  limit: envInt('IMAGE_PROXY_RATE_LIMIT', 120),
  windowSec: Math.max(1, envInt('IMAGE_PROXY_RATE_WINDOW_SEC', 60)),
});
// 9.4: refused while the reader's webmail policy blocks external images
const refuseBlockedImages = (req: Request, res: Response, next: NextFunction): void => {
  effectiveWebmailPolicy(protocolSubject(req.apiUser!)).then((p) => {
    if (p.content.externalImages !== 'block') { next(); return; }
    res.status(403).json({ error: 'Externe Bilder sind gesperrt', code: 'EXTERNAL_IMAGES_BLOCKED' });
  }, next);
};
mailRouter.get('/image-proxy', refuseBlockedImages, createImageProxyHandler({ allow: (userId) => imageProxyLimiter.hit(userId) }));

// GET /api/v1/mail/messages/:id/raw — RFC 822 raw EML / source view
mailRouter.get('/messages/:id/raw', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const msg = await prisma.message.findFirst({
    where: { id, deletedAt: null, folder: { mailbox: { userId: req.apiUser!.userId } } },
    include: { attachments: true },
  });
  if (!msg) { res.status(404).json({ error: 'Message not found' }); return; }

  if (req.query['opened'] === '1') { await sendOpenedRaw(req, res, msg, attachmentPolicyDeps); return; }

  // The original RFC 5322 octets (legacy rows: deterministic, sanitized reconstruction).
  try {
    const raw = await loadRawMessage(msg);
    if (await refuseBlockedRaw(req, res, raw, attachmentPolicyDeps)) return;
    res.setHeader('Content-Type', 'message/rfc822');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', contentDisposition('attachment', `${msg.subject || 'message'}.eml`));
    res.send(raw);
    return;
  } catch (err) {
    log.warn({ err, id }, 'Raw message not readable');
    res.status(503).json({ error: 'Message source temporarily unavailable' });
    return;
  }
});

/** Parses `?limit=&offset=` for list endpoints: limit 1..200 (default 50), offset ≥ 0. */
export function parsePaging(query: Request['query']): { limit: number; offset: number } {
  const rawLimit = parseInt(String(query['limit'] ?? '50'), 10);
  const rawOffset = parseInt(String(query['offset'] ?? '0'), 10);
  return {
    limit: Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50,
    offset: Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0,
  };
}

// Columns returned by the message list and the search endpoint (MessageSummary)
export const MESSAGE_SUMMARY_SELECT = {
  id: true, uid: true, subject: true, fromAddr: true, fromName: true, toAddrs: true,
  date: true, flags: true, rawSize: true, pinnedAt: true, snoozeUntil: true,
  spamScore: true, scheduledAt: true, scheduledStatus: true, folderId: true,
  // 9.4: follow-up flag (list icon, due date, "Gekennzeichnete Elemente")
  flagStatus: true, flagStartAt: true, flagDueAt: true, flagReminderAt: true, flagCompletedAt: true,
  // conversation view: null (not threaded yet) is answered as the row's own id (summaryOf)
  threadId: true,
  // not answered: the signature part of signed mail is not listed (lib/shown-attachments.ts)
  smimeMeta: true,
  attachments: { select: ATTACHMENT_SELECT },
  categories: { select: { category: { select: { id: true, name: true, color: true } } } },
} as const;

/** MessageSummary as answered: threadId never null, the categories relation flattened. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const summaryOut = (m: any) => ({ ...summaryOf(m), categories: m.categories?.map((c: any) => c.category) ?? [] });

// GET /api/v1/mail/folders/:folderId/messages?limit=&offset=[&view=conversations]
mailRouter.get('/folders/:folderId/messages', async (req: Request, res: Response) => {
  const { folderId } = req.params as { folderId: string };
  const { limit, offset } = parsePaging(req.query);

  
  const folder = await prisma.folder.findFirst({
    where: { id: folderId, mailbox: { userId: req.apiUser!.userId } },
  });
  if (!folder) { res.status(404).json({ error: 'Folder not found' }); return; }

  const now = new Date();
  // Snooze: only in the inbox, hide mails that are still "snoozing" into the future
  const snoozeFilter = folder.name === 'INBOX'
    ? { OR: [{ snoozeUntil: null }, { snoozeUntil: { lte: now } }] }
    : {};

  // conversation view: one row per thread (lib/conversations.ts)
  if (req.query['view'] === 'conversations') {
    const { conversations, total } = await listConversations({
      mailboxId: folder.mailboxId, folderId, snoozeFilter: folder.name === 'INBOX', query: req.query, limit, offset,
      select: MESSAGE_SUMMARY_SELECT, flat: isHiddenThreadFolder(folder),
    });
    res.json({ conversations: conversations.map((c) => ({ ...c, latest: summaryOut(c['latest']) })), total, limit, offset });
    return;
  }

  const [messages, total] = await Promise.all([
    prisma.message.findMany({
      where: { folderId, deletedAt: null, ...snoozeFilter },
      // 9.4: ?sort=&dir= (webmail sort setting); default date, newest first
      orderBy: messageOrderBy(req.query),
      take: limit,
      skip: offset,
      select: MESSAGE_SUMMARY_SELECT,
    }),
    prisma.message.count({ where: { folderId, deletedAt: null, ...snoozeFilter } }),
  ]);

  res.json({ messages: messages.map(summaryOut), total, limit, offset });
});

// GET /api/v1/mail/messages/:id — full message
mailRouter.get('/messages/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  
  const msg = await prisma.message.findFirst({
    where: { id, deletedAt: null, folder: { mailbox: { userId: req.apiUser!.userId } } },
    // contentId + inline: the reader resolves cid: images; no internal storage keys
    include: { attachments: { select: ATTACHMENT_SELECT } },
  });
  if (!msg) { res.status(404).json({ error: 'Message not found' }); return; }

  // Mark as read (9.4: not with ?markRead=false — the webmail decides itself)
  if (markReadRequested(req.query) && !msg.flags.includes('\\Seen')) {
    // 10.9.10: the folder counters are recounted after the commit (change scope)
    await prisma.$transaction((tx) => modifyFlags(tx, [id], (flags) => toggleFlag(flags, '\\Seen', true)));
  }

  await sendMessageDetail(req, res, msg);
});

// GET /api/v1/mail/messages/:id/smime-parts/:index — attachment of an opened encrypted or opaque signed message
mailRouter.get('/messages/:id/smime-parts/:index', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const msg = await prisma.message.findFirst({
    where: { id, deletedAt: null, folder: { mailbox: { userId: req.apiUser!.userId } } },
    include: { attachments: true },
  });
  if (!msg) { res.status(404).json({ error: 'Message not found' }); return; }
  await sendSmimePart(req, res, msg, attachmentPolicyDeps);
});

// PATCH /api/v1/mail/messages/:id — update flags / move
const PatchMessageSchema = z.object({
  flags: z.array(z.string()).optional(),
  folderId: z.string().optional(),
  read: z.boolean().optional(),
  flagged: z.boolean().optional(),
});

mailRouter.patch('/messages/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const parsed = PatchMessageSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  
  const msg = await prisma.message.findFirst({
    where: { id, deletedAt: null, folder: { mailbox: { userId: req.apiUser!.userId } } },
    include: { folder: { select: { mailboxId: true } } },
  });
  if (!msg) { res.status(404).json({ error: 'Message not found' }); return; }

  // Applied to the flags read under the mailbox lock (modifyFlags): read / flagged change
  // only their own flag, an explicit `flags` list replaces them all (as before).
  const { flags: explicitFlags, read, flagged } = parsed.data;
  const flagChange = explicitFlags !== undefined || read !== undefined || flagged !== undefined;
  const computeFlags = (flags: string[]): string[] | null => {
    let next = flags;
    if (explicitFlags) next = explicitFlags;
    else {
      if (read !== undefined) next = toggleFlag(next, '\\Seen', read) ?? next;
      if (flagged !== undefined) next = toggleFlag(next, '\\Flagged', flagged) ?? next;
    }
    return next.length === flags.length && next.every((f, i) => f === flags[i]) ? null : next;
  };

  let targetFolder: { id: string; mailboxId: string; name: string } | null = null;
  if (parsed.data.folderId) {
    targetFolder = await prisma.folder.findFirst({
      where: { id: parsed.data.folderId, mailbox: { userId: req.apiUser!.userId } },
      select: { id: true, mailboxId: true, name: true },
    });
    if (!targetFolder) { res.status(404).json({ error: 'Target folder not found' }); return; }
    if (targetFolder.id !== msg.folderId && rejectRecoverableTarget(targetFolder.name, res)) return;
  }

  // Flag change → new modSeq; move → new UID in the target folder + new modSeq.
  await prisma.$transaction(async (tx) => {
    if (flagChange) await modifyFlags(tx, [id], computeFlags, { mailboxId: msg.folder.mailboxId });
    if (targetFolder && targetFolder.id !== msg.folderId) {
      await moveMessages(tx, [id], targetFolder.id, { targetMailboxId: targetFolder.mailboxId, where: { deletedAt: null } });
    }
  });
  res.json({ ok: true });
});

// DELETE /api/v1/mail/messages/:id — soft delete
mailRouter.delete('/messages/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const hard = req.query['hard'] === 'true';

  
  const msg = await prisma.message.findFirst({
    where: { id, deletedAt: null, folder: { mailbox: { userId: req.apiUser!.userId } } },
  });
  if (!msg) { res.status(404).json({ error: 'Message not found' }); return; }

  const mailbox = await prisma.mailbox.findFirst({ where: { userId: req.apiUser!.userId } });
  const mailboxId = mailbox!.id;
  // a concurrent expunge since the lookup leaves the tombstone alone
  const live = { deletedAt: null };
  if (hard) {
    // v8.1: "permanent" delete keeps a tombstone (Recover deleted items)
    await prisma.$transaction((tx) => expunge(tx, [id], { mailboxId, where: live }));
    auditOwner(req, 'mailbox.owner.delete-permanent', { source: 'message', folderId: msg.folderId, count: 1 });
  } else {
    // Move to Trash (new UID + modSeq), or soft-delete when there is no Trash
    const trash = await prisma.folder.findFirst({ where: { mailboxId, name: 'Trash' } });
    if (trash) {
      await prisma.$transaction((tx) => moveMessages(tx, [id], trash.id, { targetMailboxId: mailboxId, sourceMailboxId: mailboxId, where: live }));
    } else {
      await prisma.$transaction((tx) => expunge(tx, [id], { mailboxId, where: live }));
    }
  }

  res.json({ ok: true });
});

// POST /api/v1/mail/send — compose and send (multipart/form-data with optional attachments)
mailRouter.post(
  '/send',
  // 8.0.x: per-user send rate (MAIL_SEND_RATE_LIMIT / MAIL_SEND_RATE_WINDOW_SEC)
  sendRateLimiter.middleware,
  // Multer middleware: processes multipart/form-data; no intervention for application/json
  // (JSON bodies are capped by express.json()). 8.0.x: the whole request is capped
  // at the configured max. message size (lib/send-limits.ts).
  (req: Request, res: Response, next: NextFunction) => {
    const ct = req.headers['content-type'] ?? '';
    if (ct.startsWith('application/json')) { next(); return; }
    sendUploadMiddleware(req, res, next);
  },
  async (req: Request, res: Response) => {
    // Read fields from JSON body OR multipart form
    let to: string[];
    let cc: string[];
    let bcc: string[];
    let subject: string;
    let bodyHtml: string;
    let bodyText: string;
    let inReplyTo: string | undefined;
    let referencesRaw: unknown;
    let scheduledAt: Date | null = null;
    let sendAsAddress: string | null = null;     // shared mailbox address as sender (SEND_AS)
    let sendOnBehalfOf: string | null = null;    // shared mailbox address as „on behalf of" (SEND_ON_BEHALF)
    let requestReceipt = false;                  // 9.4: Disposition-Notification-To
    let importance: Importance = 'normal';       // 9.4: Importance / X-Priority
    let sensitivity: Sensitivity = 'normal';     // 9.4: Sensitivity header
    let requestDeliveryReceipt = false;          // 9.4: success DSN (NOTIFY=SUCCESS,FAILURE)
    let smime: SmimeMode | undefined;            // 12.8: absent = the default
    let confirmPlain = false;                    // 12.8: quote of an encrypted mail in plain text
    let forwardOf: string | undefined;           // 12.8: the forwarded message

    const ct = req.headers['content-type'] ?? '';
    if (ct.startsWith('application/json')) {
      const schema = z.object({
        to: z.array(z.string()),
        cc: z.array(z.string()).optional(),
        bcc: z.array(z.string()).optional(),
        subject: z.string(),
        bodyHtml: z.string().optional(),
        bodyText: z.string().optional(),
        inReplyTo: z.string().optional(),
        references: z.union([z.array(z.string()), z.string()]).optional(),
        scheduledAt: isoDateTime().optional(),
        sendAs:        z.string().email().optional(),
        sendOnBehalfOf: z.string().email().optional(),
        requestReceipt: z.boolean().optional(),
        requestDeliveryReceipt: z.boolean().optional(),
        importance: z.enum(['high', 'normal', 'low']).optional(),
        sensitivity: z.enum(['normal', 'personal', 'private', 'confidential']).optional(),
        smime: z.enum(SMIME_MODES).optional(),
        confirmPlain: z.boolean().optional(),
        forwardOf: z.string().max(1000).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
      to       = parsed.data.to;
      cc       = parsed.data.cc ?? [];
      bcc      = parsed.data.bcc ?? [];
      subject  = parsed.data.subject;
      bodyHtml = parsed.data.bodyHtml ?? '';
      bodyText = parsed.data.bodyText ?? '';
      inReplyTo = parsed.data.inReplyTo;
      referencesRaw = parsed.data.references;
      if (parsed.data.scheduledAt)    scheduledAt    = new Date(parsed.data.scheduledAt);
      if (parsed.data.sendAs)         sendAsAddress  = parsed.data.sendAs.toLowerCase();
      if (parsed.data.sendOnBehalfOf) sendOnBehalfOf = parsed.data.sendOnBehalfOf.toLowerCase();
      requestReceipt = parsed.data.requestReceipt === true;
      requestDeliveryReceipt = parsed.data.requestDeliveryReceipt === true;
      importance = normalizeImportance(parsed.data.importance);
      sensitivity = normalizeSensitivity(parsed.data.sensitivity);
      smime = parsed.data.smime;
      confirmPlain = parsed.data.confirmPlain === true;
      forwardOf = parsed.data.forwardOf;
    } else {
      // multipart — fields arrive as strings (arrays as comma-separated list)
      to       = parseAddrs(req.body['to'] as unknown);
      cc       = parseAddrs(req.body['cc'] as unknown);
      bcc      = parseAddrs(req.body['bcc'] as unknown);
      subject  = String(req.body['subject'] ?? '');
      bodyHtml = String(req.body['bodyHtml'] ?? '');
      bodyText = String(req.body['bodyText'] ?? '');
      inReplyTo = req.body['inReplyTo'] ? String(req.body['inReplyTo']) : undefined;
      referencesRaw = req.body['references'] as unknown;
      if (req.body['scheduledAt']) {
        const d = new Date(String(req.body['scheduledAt']));
        if (!isNaN(d.getTime())) scheduledAt = d;
      }
      if (req.body['sendAs'])         sendAsAddress  = String(req.body['sendAs']).toLowerCase();
      if (req.body['sendOnBehalfOf']) sendOnBehalfOf = String(req.body['sendOnBehalfOf']).toLowerCase();
      requestReceipt = String(req.body['requestReceipt'] ?? '') === 'true';
      requestDeliveryReceipt = String(req.body['requestDeliveryReceipt'] ?? '') === 'true';
      importance = normalizeImportance(req.body['importance']);
      sensitivity = normalizeSensitivity(req.body['sensitivity']);
      if (req.body['smime']) {
        // an unknown choice must not become "unprotected"
        const mode = z.enum(SMIME_MODES).safeParse(req.body['smime']);
        if (!mode.success) { res.status(400).json({ error: 'Invalid request' }); return; }
        smime = mode.data;
      }
      confirmPlain = String(req.body['confirmPlain'] ?? '') === 'true';
      if (req.body['forwardOf']) forwardOf = String(req.body['forwardOf']);
    }

    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const out = await performSend(req.apiUser!.userId, {
      to, cc, bcc, subject, bodyHtml, bodyText, inReplyTo, referencesRaw, scheduledAt,
      sendAs: sendAsAddress, sendOnBehalfOf, requestReceipt, requestDeliveryReceipt, importance, sensitivity,
      smime, confirmPlain, forwardOf,
      attachments: files.map((f) => ({ filename: f.originalname, contentType: f.mimetype, size: f.size, buffer: f.buffer })),
      clientIp: req.ip,
    });
    writeSendResult(res, out);
  },
);

// ── Send core (POST /send and POST /drafts/:id/send) ─────────────────────────
// One implementation of every send check (recipients, references, schedule
// window, sender identity) and of the enqueue step, so a draft is sent exactly
// like a mail from /send. Routes add the transport concerns (rate limit, body
// size limit) as middleware.

export interface SendAttachment {
  filename: string;
  contentType: string;
  size: number;
  /** In-memory upload (POST /send) … */
  buffer?: Buffer | undefined;
  /** … or an existing object-store key (draft attachment). Copied to the outbound key, never moved. */
  storagePath?: string | undefined;
  /** 8.1: Content-ID without angle brackets (inline image referenced as cid: in the HTML). */
  cid?: string | undefined;
  /** 8.1: Content-Disposition inline. */
  inline?: boolean | undefined;
}

export interface EnqueuedSend {
  userId: string;
  jobId: string;
  queueJobId: string;
  /** Message-ID header of the sent mail. */
  messageId: string;
  /** Time the worker sends (scheduledAt or the end of the undo hold), null = now. */
  sendAt: Date | null;
  /** 12.8: the signed or encrypted message as it left (Bcc kept); null for ordinary mail. */
  finished: Buffer | null;
}

export interface SendRequest {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyHtml: string;
  bodyText: string;
  inReplyTo?: string | undefined;
  referencesRaw?: unknown;
  scheduledAt?: Date | null;
  /**
   * Undo-send hold in ms (drafts, 0–MAX_SEND_HOLD_MS): enqueued with a BullMQ
   * delay without the 30 s minimum of scheduledAt, so it can still be cancelled.
   */
  holdMs?: number;
  sendAs?: string | null;
  sendOnBehalfOf?: string | null;
  /** 9.4: ask for a read receipt (Disposition-Notification-To: the From address). */
  requestReceipt?: boolean;
  /** 9.4: Importance / X-Priority of the mail (normal: no header). */
  importance?: Importance;
  /** 9.4: Sensitivity header of the mail (normal: no header). */
  sensitivity?: Sensitivity;
  /**
   * 9.4: delivery receipt — a success DSN per recipient (NOTIFY=SUCCESS,FAILURE):
   * the worker reports local deliveries itself and passes the request on to a
   * next hop that supports DSN ("relayed" when it does not).
   */
  requestDeliveryReceipt?: boolean;
  /** 12.8: S/MIME (lib/smime-send.ts): the choice (absent = the default), the user's yes to a plain quote, the forwarded message. */
  smime?: SmimeMode | undefined;
  confirmPlain?: boolean;
  forwardOf?: string | undefined;
  attachments: SendAttachment[];
  /** Message-ID header to use (a draft keeps its own); default: a new one. */
  messageId?: string | null;
  /**
   * Replaces the default Sent copy. Awaited, and runs only after the outbound
   * job was enqueued (drafts: the draft itself becomes the Sent copy).
   */
  afterEnqueue?: (info: EnqueuedSend) => Promise<void>;
  /** 10.5: client IP (req.ip) for the send rate report (audit / attack event). */
  clientIp?: string | undefined;
}

export interface SendResult { status: number; body: Record<string, unknown> }

/**
 * 10.5: writes a send result; a refused send rate (429) carries Retry-After
 * (RFC 6585 §4) from `body.retryAfter`.
 */
export function writeSendResult(res: Response, out: SendResult): void {
  if (out.status === 429 && typeof out.body['retryAfter'] === 'number') res.setHeader('Retry-After', String(out.body['retryAfter']));
  res.status(out.status).json(out.body);
}

export const MAX_SEND_HOLD_MS = 30_000;

export type SenderResolution =
  | { ok: true; fromEmail: string; fromName: string; onBehalfHeader: string | null; owner: SmimeOwner }
  | { ok: false; status: 403; error: string };

/**
 * From/Sender of an outgoing mail (v3.18.9): own address, or a shared mailbox
 * with SEND_AS/FULL_ACCESS (sendAs) or SEND_ON_BEHALF (sendOnBehalfOf).
 */
export async function resolveSender(
  user: { id: string; email: string; displayName: string | null },
  sendAsAddress: string | null,
  sendOnBehalfOf: string | null,
): Promise<SenderResolution> {
  if (sendAsAddress) {
    const sharedPerm = await prisma.sharedMailboxPerm.findFirst({
      where: {
        userId: user.id,
        permission: { in: ['SEND_AS', 'FULL_ACCESS'] },
        sharedMailbox: { email: sendAsAddress, active: true },
      },
      include: { sharedMailbox: { select: { email: true, displayName: true } } },
    });
    if (!sharedPerm) return { ok: false, status: 403, error: `Keine SEND_AS-Berechtigung für ${sendAsAddress}` };
    return { ok: true, fromEmail: sharedPerm.sharedMailbox.email, fromName: sharedPerm.sharedMailbox.displayName, onBehalfHeader: null, owner: { kind: 'shared', id: sharedPerm.sharedMailboxId } };
  }
  if (sendOnBehalfOf) {
    const sharedPerm = await prisma.sharedMailboxPerm.findFirst({
      where: {
        userId: user.id,
        permission: 'SEND_ON_BEHALF',
        sharedMailbox: { email: sendOnBehalfOf, active: true },
      },
      include: { sharedMailbox: { select: { email: true, displayName: true } } },
    });
    if (!sharedPerm) return { ok: false, status: 403, error: `Keine SEND_ON_BEHALF-Berechtigung für ${sendOnBehalfOf}` };
    // For „on behalf of": From=Shared, Sender=User → RFC 5322 §3.6.2
    const own = (user.displayName ?? '').trim();
    return {
      ok: true,
      fromEmail: sharedPerm.sharedMailbox.email,
      fromName: sharedPerm.sharedMailbox.displayName,
      onBehalfHeader: `${own ? `"${own}" ` : ''}<${user.email}>`,
      owner: { kind: 'shared', id: sharedPerm.sharedMailboxId },
    };
  }
  return { ok: true, fromEmail: user.email, fromName: (user.displayName ?? '').trim(), onBehalfHeader: null, owner: { kind: 'user', id: user.id } };
}

/**
 * A webmail message as it is sent: the `message` of the outbound job (without
 * attachments; smtp-server outbound/queue.ts StructuredMessage).
 */
export interface OutgoingMessage {
  from: string;
  fromName: string;
  sender?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html: string;
  text: string;
  messageId: string;
  /** ISO date */
  date: string;
  inReplyTo?: string;
  references?: string;
  /** 9.4: Disposition-Notification-To (read receipt request) — the sender's address. */
  dispositionNotificationTo?: string;
  /** 9.4: importance chosen in compose (high / low; normal writes no header). */
  importance?: 'high' | 'low';
  /** 9.4: sensitivity chosen in compose (normal writes no header). */
  sensitivity?: Exclude<Sensitivity, 'normal'>;
}

/**
 * Pure (9.4): MIME options of the sender's own Sent copy — the From, Sender,
 * Date, Message-ID and reply fields exactly as the outbound worker builds them
 * from the job's message (smtp-server buildRawFromMessage), plus Bcc, which
 * only the sender's copy keeps. Mail sent as / on behalf of a Shared Mailbox
 * therefore shows the box (and the user as Sender) in the user's Sent folder.
 */
export function sentCopyMailOptions(msg: OutgoingMessage, attachments: SendMailOptions['attachments'] = []): SendMailOptions {
  return {
    messageId: msg.messageId,
    from:      msg.fromName ? { name: msg.fromName, address: msg.from } : msg.from,
    ...(msg.sender ? { sender: msg.sender } : {}),
    to:        msg.to,
    subject:   msg.subject,
    date:      new Date(msg.date),
    ...(msg.cc.length  ? { cc: msg.cc }   : {}),
    ...(msg.bcc.length ? { bcc: msg.bcc } : {}),
    ...(msg.html       ? { html: msg.html } : {}),
    ...(msg.text       ? { text: msg.text } : {}),
    ...(msg.inReplyTo  ? { inReplyTo: msg.inReplyTo, references: msg.references ?? msg.inReplyTo } : {}),
    ...importanceMailOption(normalizeImportance(msg.importance)),
    ...(msg.sensitivity ? { headers: sensitivityHeaders(normalizeSensitivity(msg.sensitivity)) } : {}),
    ...(attachments && attachments.length ? { attachments } : {}),
  };
}

const mimeAttachments = (files: SendAttachment[]) => Promise.all(files.map(async (f) => ({
  filename:    f.filename,
  content:     f.buffer ?? await downloadBuffer(f.storagePath ?? ''),
  contentType: f.contentType,
  ...(f.cid ? { cid: f.cid.replace(/^<|>$/g, '') } : {}),
  ...(f.inline ? { contentDisposition: 'inline' as const } : {}),
})));

/** 12.8: what the outbound worker builds from a job (buildRawFromMessage), here so that it can be signed; keeps Bcc. */
async function buildFinishedMime(msg: OutgoingMessage, files: SendAttachment[]): Promise<Buffer> {
  const inline = inlineDataImages(msg.html);
  const options = sentCopyMailOptions({ ...msg, html: inline.html }, [
    ...await mimeAttachments(files), ...inline.parts.map((p) => ({ ...p, contentDisposition: 'inline' as const })),
  ]);
  return buildRawMime({
    ...options,
    headers: {
      ...options.headers as Record<string, string> | undefined,
      ...(msg.dispositionNotificationTo ? { 'Disposition-Notification-To': msg.dispositionNotificationTo.toLowerCase() } : {}),
    },
  });
}

/** Pure (9.4): size estimate of an outgoing webmail message for the per-mailbox send limit. */
export function estimatedSendSize(bodyHtml: string, bodyText: string, files: ReadonlyArray<{ size: number }>): number {
  return Buffer.byteLength(bodyHtml ?? '') + Buffer.byteLength(bodyText ?? '') + files.reduce((n, f) => n + (f.size || 0), 0);
}

/** Validates and enqueues one outgoing mail (BullMQ `smtp-outbound`) + Sent copy. */
export async function performSend(userId: string, input: SendRequest): Promise<SendResult> {
    const { to, cc, bcc, subject, bodyHtml, bodyText, inReplyTo } = input;
    const scheduledAt = input.scheduledAt ?? null;
    const holdMs = input.holdMs ?? 0;
    const fail = (status: number, body: Record<string, unknown>): SendResult => ({ status, body });

    if (!to.length) return fail(400, { error: 'Kein Empfänger angegeben' });
    // Optional client References chain (validated <msg-id> list, max 50, no CR/LF)
    const clientRefs = parseClientReferences(input.referencesRaw);
    if (!clientRefs.ok) return fail(400, { error: clientRefs.error });
    // 8.0.x: recipient count + syntax (header injection, envelope abuse)
    // 9.4: the submission limits shared with JMAP, ActiveSync and MAPI (storage
    // submissionLimitsForUser: global size / SMTP recipient limit, a per-mailbox
    // MailFlowPolicy value replaces them); MAIL_SEND_MAX_RECIPIENTS stays the request's
    // upper bound and the body guard (global size) the transport's.
    const limits = await submissionLimitsForUser(userId);
    const rcptCheck = checkRecipients([to, cc, bcc], Math.min(limits.maxRecipients, maxRecipients()));
    if (!rcptCheck.ok) {
      return fail(400, { error: rcptCheck.error, ...(rcptCheck.invalid ? { invalid: rcptCheck.invalid } : {}) });
    }
    if (!Number.isFinite(holdMs) || holdMs < 0 || holdMs > MAX_SEND_HOLD_MS) {
      return fail(400, { error: `Sendeverzögerung muss zwischen 0 und ${MAX_SEND_HOLD_MS / 1000} Sekunden liegen` });
    }
    if (holdMs > 0 && scheduledAt) return fail(400, { error: 'Sendeverzögerung und geplanter Versand schließen sich aus' });

    // Schedule-send validation: time must be in the future (>30s),
    // not more than 1 year ahead (otherwise probably an error)
    const now = Date.now();
    if (scheduledAt) {
      const delayMs = scheduledAt.getTime() - now;
      if (delayMs < 30_000) {
        return fail(400, { error: 'Geplanter Versand muss mindestens 30 Sekunden in der Zukunft liegen' });
      }
      if (delayMs > 365 * 24 * 60 * 60 * 1000) {
        return fail(400, { error: 'Geplanter Versand darf nicht mehr als 1 Jahr in der Zukunft liegen' });
      }
    }

    // Load sender (incl. the domain's DKIM key)
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { domain: true },
    });
    if (!user) return fail(404, { error: 'Benutzer nicht gefunden' });

    // v8.1: ProhibitSendQuota (same check as SMTP submission, JMAP and EAS).
    // Inside performSend: covers /mail/send, send-from-draft and the undo-send hold.
    const sendQuota = await checkSendQuota(user.id);
    if (!sendQuota.allowed) {
      return fail(403, {
        error: sendQuota.message,
        code: 'MAILBOX_QUOTA_EXCEEDED',
        usedBytes: sendQuota.status.usedBytes,
        limitBytes: sendQuota.status.limits.prohibitSendBytes,
      });
    }

    // ── Shared-mailbox permission check (v3.18.9) ──────────────────────────
    const sender = await resolveSender(user, input.sendAs ?? null, input.sendOnBehalfOf ?? null);
    if (!sender.ok) return fail(sender.status, { error: sender.error });
    const effectiveFromEmail = sender.fromEmail;
    const onBehalfHeader     = sender.onBehalfHeader;

    // 8.0.x: In-Reply-To/References from the parent's Message-ID (never an internal id)
    // The client's References list (when sent) wins over the server-resolved chain.
    const reply = await resolveReplyHeaders(inReplyTo, user.id, replyLookup, clientRefs.refs);
    const replyRefs = reply.references ?? reply.inReplyTo;
    const replyHeaders = {
      ...(reply.inReplyTo ? { inReplyTo: reply.inReplyTo } : {}),
      ...(replyRefs ? { references: replyRefs } : {}),
    };

    const files       = input.attachments;
    if (estimatedSendSize(bodyHtml, bodyText, files) > limits.maxBytes) {
      return fail(413, { error: 'Die Nachricht überschreitet die Größenbeschränkung des Postfachs', maxBytes: limits.maxBytes });
    }
    // 9.4: the envelope carries bare addresses (a picked contact is "Name <a@b>";
    // as RCPT TO it was neither recognised as local nor a valid path)
    const smtpRecipients = envelopeRecipients([to, cc, bcc]);
    // 12.8: may the mail be protected as asked for? Before anything is counted or stored
    const planned = await planSmimeSend({
      requested: input.smime, confirmPlain: input.confirmPlain === true, userId: user.id, from: effectiveFromEmail, fromOwner: sender.owner,
      to: envelopeRecipients([to]), cc: envelopeRecipients([cc]), bcc: envelopeRecipients([bcc]), inReplyTo, forwardOf: input.forwardOf,
    });
    if (!planned.ok) return fail(planned.status, { ...planned.body });

    const jobId       = crypto.randomUUID();
    const msgId       = input.messageId || `<${crypto.randomUUID()}@${user.domain.name}>`;
    const sendDate    = new Date();
    const displayName = sender.fromName;
    // The message as sent: the worker builds the MIME from it, and the sender's
    // own Sent copy below is built from the same fields (sentCopyMailOptions).
    const outgoing: OutgoingMessage = {
      from:      effectiveFromEmail,
      fromName:  displayName,          // empty → nodemailer omits the quoted string
      ...(onBehalfHeader ? { sender: onBehalfHeader } : {}),  // RFC 5322 §3.6.2 „Sender:" header
      to,
      cc,
      bcc,                             // only in the SMTP envelope, not in the header
      subject,
      html:      bodyHtml,
      text:      bodyText,
      messageId: msgId,
      // For schedule-send: set the Date header to scheduledAt so that the
      // recipient sees the scheduled send time (not the creation time)
      date:      (scheduledAt ?? sendDate).toISOString(),
      ...replyHeaders,
      ...(input.requestReceipt ? { dispositionNotificationTo: effectiveFromEmail } : {}),
      ...(input.importance && input.importance !== 'normal' ? { importance: input.importance } : {}),
      ...(input.sensitivity && input.sensitivity !== 'normal' ? { sensitivity: input.sensitivity } : {}),
    };
    let finished: Buffer | null = null;
    if (planned.plan.mode !== 'none') {
      // a small one never waits for mail that is being opened
      const size = estimatedSendSize(bodyHtml, bodyText, files);
      const release = size > BIG_BYTES ? await takeSlot(`send:${user.id}`, size) : () => undefined;
      if (!release) return fail(429, { error: 'Der Server ist gerade ausgelastet. Bitte versuchen Sie es in Kürze erneut.', code: 'SMIME_BUSY', retryAfter: 5 });
      try {
        finished = applySmimePlan(await buildFinishedMime(outgoing, files), planned.plan, sendDate);
      } catch (err) {
        log.error({ code: (err as { code?: unknown }).code ?? (err as Error).name, userId: user.id }, 'S/MIME message not built — not sent');
        return fail(500, { error: 'Die Nachricht konnte nicht signiert oder verschlüsselt werden', code: 'SMIME_FAILED' });
      } finally {
        release();
      }
      if (finished.length > limits.maxBytes) {
        return fail(413, { error: 'Die Nachricht überschreitet die Größenbeschränkung des Postfachs', maxBytes: limits.maxBytes });
      }
    }

    // 10.5: hourly send rate of the user (messages + recipients, shared with SMTP,
    // ActiveSync, JMAP and MAPI; storage submission-rate.ts) — counted here, after
    // every other check, once per message (draft send and undo hold included).
    // The burst limiter in front of the routes (MAIL_SEND_RATE_LIMIT) counts requests.
    const rate = await consumeSendRate({
      userId: user.id, recipients: smtpRecipients.length, protocol: 'webmail',
      ...(input.clientIp ? { ipAddress: input.clientIp } : {}),
    });
    if (!rate.allowed) {
      return fail(429, {
        error: rate.reason === 'blocked'
          ? 'Der Versand ist für dieses Konto vorübergehend gesperrt'
          : `Sendelimit erreicht: höchstens ${rate.limit} ${rate.reason === 'messages' ? 'Nachrichten' : 'Empfänger'} pro Stunde`,
        code: 'SEND_RATE_LIMITED', reason: rate.reason, limit: rate.limit, retryAfter: rate.retryAfterSec,
      });
    }

    // ── Upload attachments to MinIO (no base64 blob in the Redis job) ────────
    // This keeps the BullMQ job small; the worker downloads the attachments
    // from MinIO when building the RFC 5322 message. The worker deletes these
    // keys after delivery, so stored (draft) attachments are copied, not referenced.
    const queueAttachments = await Promise.all(
      (finished ? [] : files).map(async (f, index) => {
        // v7.1: index-based key — the user's file name (kept in `filename`) never
        // becomes a storage path (filesystem driver), and equal names do not collide.
        const minioPath = outboundAttachKey(jobId, String(index));
        if (f.buffer) {
          await uploadBuffer(minioPath, f.buffer, f.contentType);
        } else if (f.storagePath) {
          await getObjectStore().putStream(minioPath, await getObjectStream(f.storagePath), { contentType: f.contentType, size: f.size });
        }
        return {
          filename:    f.filename,
          minioPath,
          contentType: f.contentType,
          size:        f.size,
          // 8.1: inline images (worker: cid + Content-Disposition inline)
          ...(f.cid ? { cid: f.cid.replace(/^<|>$/g, '') } : {}),
          ...(f.inline ? { inline: true } : {}),
        };
      })
    );

    // ── BullMQ job: structured message (v3.17.30+) ───────────────────────────
    // Except for signed and encrypted mail the worker builds the RFC 5322 buffer
    // itself. DKIM signing happens via the nodemailer transport option.
    // (smtpRecipients: the bare envelope addresses, computed above)

    // BullMQ job: with scheduledAt enqueue with `delay` — the worker starts
    // sending only at the scheduled time. delay is measured internally in ms.
    // An undo-send hold uses the same mechanism (cancellable while delayed).
    const queueJobId = `api-${jobId}`;
    const jobOptions: Awaited<ReturnType<typeof getOutboundJobOptions>> & { jobId: string; delay?: number } = { ...(await getOutboundJobOptions()), jobId: queueJobId };
    if (scheduledAt) {
      jobOptions.delay = scheduledAt.getTime() - now;
    } else if (holdMs > 0) {
      jobOptions.delay = holdMs;
    }
    const sendAt = scheduledAt ?? (holdMs > 0 ? new Date(now + holdMs) : null);
    const traceId = newTraceId(); // 10.13: correlation id of this message (MAIL_FLOW trace.id)
    try {
      await addOutboundJob(getOutboundQueue(), {
        messageId:    jobId,
        traceId,
        from:         effectiveFromEmail,
        to:           smtpRecipients,
        senderUserId: user.id,
        // 9.4: send as / on behalf of a Shared Mailbox → audit + its Sent copy in the worker
        ...(input.sendAs || input.sendOnBehalfOf ? { foreignSendSource: 'webmail' } : {}),
        ...(input.requestDeliveryReceipt ? { dsn: deliveryReceiptDsn(smtpRecipients) } : {}),
        // DKIM: the worker signs with the key of the From domain (smtp-server outbound/dkim.ts).
        // 12.8: signed or encrypted mail waits finished; the worker sees no key and changes nothing
        ...(finished
          ? { rawMessage: stripHeaders(finished, ['Bcc']).toString('base64') }
          : { message: { ...outgoing, attachments: queueAttachments } }),
      }, jobOptions);
    } catch (queueErr) {
      log.error({ err: queueErr }, 'Outbound queue add failed');
      return fail(500, { error: 'Nachricht konnte nicht in die Warteschlange eingereiht werden' });
    }

    // ── MAIL_FLOW — ACCEPTED log ──────────────────────────────────────────────
    void recordMailFlow({
      service:      'api-gateway',
      message:      `Sent: ${user.email} → ${smtpRecipients.join(', ')}`,
      userId:       user.id,
      direction:    'OUTBOUND',
      status:       'ACCEPTED',
      envelopeFrom: effectiveFromEmail,
      recipients:   smtpRecipients,
      headerFrom:   effectiveFromEmail,
      subject,
      messageId:    msgId,
      queueId:      jobId,
      protocol:     'web',
      traceId,
    });

    if (input.afterEnqueue) {
      try {
        await input.afterEnqueue({ userId: user.id, jobId, queueJobId, messageId: msgId, sendAt, finished });
      } catch (e) {
        // 8.1: the mail IS queued, but its state could not be recorded. Not a
        // 200 (the client must know), and `queued: true` tells it not to resend.
        log.error({ err: e, jobId }, 'Post-enqueue step failed — mail queued, state not saved');
        return fail(500, {
          error: 'Die Nachricht wurde gesendet, ihr Status konnte aber nicht gespeichert werden',
          code: 'SEND_STATE_UNSAVED', queued: true, jobId,
        });
      }
    } else {
    // ── Save copy to Sent Items ──────────────────────────────────────────────
    // The RFC 5322 buffer is built separately here (with in-memory attachments, not MinIO)
    // so the Sent copy is available immediately without waiting for the worker.
    void (async () => {
      try {
        const mailbox = await prisma.mailbox.findFirst({
          where: { userId: user.id },
          include: { folders: true },
        });
        const sentFolder = mailbox?.folders.find((f: { name: string }) => f.name === 'Sent');
        if (!sentFolder || !mailbox) return;
        if (finished) {
          await storeRawInFolder({
            mailboxId: mailbox.id, folderId: sentFolder.id, raw: finished, flags: ['\\Seen'],
            ...(scheduledAt ? { scheduled: { scheduledAt, scheduledStatus: 'PENDING', scheduledJobId: queueJobId } } : {}),
          });
          return;
        }

        // Raw buffer for the Sent copy with in-memory attachments
        const sentAttachments = await mimeAttachments(files);
        // 9.4: From / Sender / Date as sent (send as / on behalf of a Shared
        // Mailbox shows the box, not the user's own address), plus Bcc.
        const rawBuffer = await buildRawMime(sentCopyMailOptions(outgoing, sentAttachments));

        const parsed = await parseRawMessage(rawBuffer);

        // Raw-always storage (IMAP/POP3/JMAP serve these octets).
        const { storagePath } = await storeRawMessage(rawBuffer);

        // conversation view: the Sent copy joins the thread it answers (resolved before the transaction)
        const thread = await threadForNewMessage(mailbox.id, sentFolder.id, parsed);
        // UID + modSeq are allocated atomically by the message store.
        const sentCopy = await prisma.$transaction((tx) => createMessageInThread(tx, mailbox.id, sentFolder.id, {
            flags:     ['\\Seen'],
            subject:   parsed.subject,
            fromAddr:  parsed.fromAddr,
            fromName:  parsed.fromName,
            toAddrs:   parsed.toAddrs,
            ccAddrs:   parsed.ccAddrs,
            bccAddrs:  parsed.bccAddrs,
            replyTo:   parsed.replyTo,
            messageId: parsed.messageId,
            inReplyTo: parsed.inReplyTo,
            ...(parsed.importance ? { importance: parsed.importance } : {}),
            ...(parsed.sensitivity ? { sensitivity: parsed.sensitivity } : {}),
            date:      parsed.date,
            bodyText:  truncateBodyColumn(parsed.bodyText),
            bodyHtml:  truncateBodyColumn(parsed.bodyHtml),
            rawSize:   rawBuffer.length,
            storagePath,
            // Schedule-send metadata: enables banner + cancel button in the reader
            ...(scheduledAt ? {
              scheduledAt,
              scheduledStatus: 'PENDING',
              scheduledJobId:  queueJobId,
            } : {}),
        }, thread));
        await prisma.folder.update({
          where: { id: sentFolder.id },
          data: { changeKey: sentCopy.modSeq.toString() },
        });
      } catch (e) {
        log.warn({ err: e }, 'Could not store Sent copy');
      }
    })();
    }

    log.info(
      { userId: user.id, to, attachments: files.length, scheduled: !!scheduledAt, holdMs },
      scheduledAt ? 'Scheduled message enqueued' : 'Message enqueued',
    );
    return {
      status: 200,
      body: {
        ok: true,
        jobId,
        smime: planned.plan.mode,
        ...(scheduledAt ? { scheduledAt: scheduledAt.toISOString(), scheduled: true } : { scheduled: false }),
        ...(holdMs > 0 && sendAt ? { sendAt: sendAt.toISOString() } : {}),
      },
    };
}

// POST /api/v1/mail/messages/:id/cancel-scheduled — cancel scheduled send
mailRouter.post('/messages/:id/cancel-scheduled', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const msg = await prisma.message.findFirst({
    where: { id, folder: { mailbox: { userId: req.apiUser!.userId } } },
    select: { id: true, scheduledStatus: true, scheduledJobId: true, folderId: true, folder: { select: { mailboxId: true } } },
  });
  if (!msg) { res.status(404).json({ error: 'Nachricht nicht gefunden' }); return; }
  if (msg.scheduledStatus !== 'PENDING') {
    res.status(409).json({ error: `Nicht abbrechbar — Status: ${msg.scheduledStatus ?? '(nicht geplant)'}` });
    return;
  }

  // Like /drafts/:id/unsend: only a job that has not started can be withdrawn; remove()
  // refuses a job a worker holds (locked). No job (already processed, or unknown) is
  // too late as well — the mail may already be out, so it is never reported cancelled.
  const tooLate = 'Versand läuft bereits — nicht mehr abbrechbar';
  const job = msg.scheduledJobId ? await getOutboundQueue().getJob(msg.scheduledJobId) : undefined;
  const state = job ? await job.getState() : 'unknown';
  // a job that failed once waits as `delayed` for its retry and may have reached some recipients
  const started = !!job && (job.attemptsMade > 0 || (job.data.deliveredRcpts?.length ?? 0) > 0);
  if (!job || started || (state !== 'delayed' && state !== 'waiting' && state !== 'prioritized')) {
    res.status(409).json({ error: tooLate, state });
    return;
  }
  const data = job.data;
  try {
    await job.remove();
  } catch (err) {
    log.info({ err, id, jobId: msg.scheduledJobId }, 'Cancel scheduled send refused: job already active');
    res.status(409).json({ error: tooLate });
    return;
  }
  // the stored attachment copies would otherwise wait for the 400-day lifecycle rule
  await deleteOutboundAttachments(data).catch((e: unknown) => log.warn({ err: e, jobId: msg.scheduledJobId }, 'Attachment cleanup failed'));

  // Only a still PENDING row becomes CANCELLED (the worker's SENT/FAILED update may have won);
  // keep scheduledAt/scheduledJobId for the audit trail.
  const cancelled = await prisma.$transaction(async (tx) => {
    await touchMessages(tx, [id], { scheduledStatus: 'CANCELLED' }, { mailboxId: msg.folder.mailboxId, where: { scheduledStatus: 'PENDING' } });
    const now = await tx.message.findFirst({ where: { id }, select: { scheduledStatus: true } });
    return now?.scheduledStatus === 'CANCELLED';
  });
  if (!cancelled) { res.status(409).json({ error: tooLate }); return; }

  res.json({ ok: true, jobRemoved: true });
});

// GET /api/v1/mail/search?q=foo&categoryId=...&folderId=...&limit=&offset=
// folderId (optional) restricts the search to one of the user's own folders.
mailRouter.get('/search', async (req: Request, res: Response) => {
  const q = String(req.query['q'] ?? '').trim().slice(0, MAX_QUERY_LENGTH);
  const categoryId = req.query['categoryId'] ? String(req.query['categoryId']) : null;
  const folderId = req.query['folderId'] ? String(req.query['folderId']) : null;
  const { limit, offset } = parsePaging(req.query);
  // Operators (from:, is:unread, before:, in:, "phrase", -word …) — lib/search-query.ts
  const parsed = parseSearchQuery(q);
  const chips = searchChips(parsed);
  const empty = { messages: [], total: 0, limit, offset, chips };
  if (!hasCriteria(parsed) && !categoryId) { res.json(empty); return; }

  const mailbox = await prisma.mailbox.findFirst({ where: { userId: req.apiUser!.userId } });
  if (!mailbox) { res.json(empty); return; }

  const allFolders = await prisma.folder.findMany({
    where: { mailboxId: mailbox.id },
    select: { id: true, name: true, displayName: true },
  }) as FolderRef[];
  if (folderId && !allFolders.some((f) => f.id === folderId)) { res.status(404).json({ error: 'Folder not found' }); return; }
  // An explicit in:<folder> replaces the list's folder scope
  const folderIds = resolveFolderScope(parsed, folderId ? [folderId] : allFolders.map((f) => f.id), allFolders);
  if (folderIds.length === 0) { res.json(empty); return; }

  const where: Record<string, unknown> = {
    folderId: { in: folderIds },
    deletedAt: null,
  };
  const conditions = buildSearchConditions(parsed);
  if (conditions.length === 1) Object.assign(where, conditions[0]);
  else if (conditions.length > 1) where['AND'] = conditions;
  if (categoryId) {
    where['categories'] = { some: { categoryId, category: { userId: req.apiUser!.userId } } };
  }

  const [messages, total] = await Promise.all([
    prisma.message.findMany({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      where: where as any,
      orderBy: { date: 'desc' },
      take: limit,
      skip: offset,
      select: MESSAGE_SUMMARY_SELECT,
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    prisma.message.count({ where: where as any }),
  ]);

  res.json({ messages: messages.map(summaryOut), total, limit, offset, chips });
});

// GET /api/v1/mail/search/suggest?q= — 10.2: suggestions while typing (people +
// messages of the whole own mailbox, lib/search-suggest.ts). Same folder scope as
// /search (every folder), subject/sender only, bounded queries on the trigram index.
mailRouter.get('/search/suggest', suggestRateLimiter.middleware, async (req: Request, res: Response) => {
  const q = normalizeSuggestQuery(req.query['q']);
  if (!q) { res.json(EMPTY_SUGGESTIONS); return; }
  const userId = req.apiUser!.userId;
  const mailbox = await prisma.mailbox.findFirst({ where: { userId }, select: { id: true } });
  if (!mailbox) { res.json(EMPTY_SUGGESTIONS); return; }
  const folders = await prisma.folder.findMany({
    where: { mailboxId: mailbox.id },
    select: { id: true, name: true, displayName: true },
  }) as FolderRef[];
  // 9.4: own contacts only while the contacts module is on (as the compose autocomplete)
  const ownContacts = await isWebmailFeatureEnabled(protocolSubject(req.apiUser!), 'contacts');
  res.json(await loadSuggestions(prisma as unknown as SuggestDb, { q, folders, contactsOwnerId: ownContacts ? userId : null }));
});

// GET /api/v1/mail/delegated-mailboxes
// Every delegation of the current user. The folders (names + counts) are part of
// the mailbox content: listed only for a read delegation (FULL_ACCESS / READ_ONLY)
// of an active owner — SEND_AS / SEND_ON_BEHALF alone reveal no folders (w3 review).
mailRouter.get('/delegated-mailboxes', async (req: Request, res: Response) => {
  const userId = req.apiUser!.userId;
  const delegates = await prisma.mailboxDelegate.findMany({
    where: { granteeId: userId },
    include: {
      mailbox: {
        include: {
          user: { select: { id: true, email: true, displayName: true, active: true } },
          folders: { select: { id: true, name: true, displayName: true, totalCount: true, unreadCount: true } },
        },
      },
    },
    orderBy: { grantedAt: 'asc' },
  });
  res.json(delegates.map((d) => {
    const { active, ...owner } = d.mailbox.user ?? { active: false };
    const readable = active === true && (MAILBOX_READ_PERMISSIONS as readonly string[]).includes(String(d.permission));
    return {
      id: d.id,
      permission: d.permission,
      grantedAt: d.grantedAt,
      mailboxOwner: d.mailbox.user ? owner : null,
      mailboxId: d.mailbox.id,
      folders: readable ? d.mailbox.folders : [],
    };
  }));
});
