/**
 * Routes that list a stored backup and restore or download single messages; with `kind`
 * its contacts, notes or tasks (pim-items.ts), which are restored the same way.
 * They expose mailbox data: ORGANIZATION_MANAGEMENT and COMPLIANCE_MANAGEMENT only
 * (isMailboxDataRoute in http-utils.ts). Registered on the app with their full
 * paths: requireAdmin classifies by `req.path`.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { Express, Request, RequestHandler, Response } from 'express';
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { indexKeyOf } from '../catalogue/index-file.js';
import { openIndex, originalMailbox, type OpenIndex } from '../catalogue/open-index.js';
import { BackupDecryptError, BackupKeyConfigError } from '../crypto/backup-crypto.js';
import { isSafeArchiveKey } from '../http-utils.js';
import { metaOf } from '../scheduler/backup-runs.js';
import { LOCK_KEYS, withLock, type LockRedis } from '../scheduler/locks.js';
import { objectReader } from '../store/io.js';
import { backupStore, openBackupDownload, openPlainRange } from '../upload/s3.js';
import { emptyCounts, restoreItems, type RestoreCounts } from './engine.js';
import {
  archiveItems, attachmentDisposition, bytesOf, emlBaseName, listMessages, parseMessageQuery, parseSelection, parseSource, pickRows,
  rangedItems, RANGED_MAX, READ_AHEAD, zipMessages, zipReader, type Picked, type ReadMessage, type Selection,
} from './items.js';
import {
  assertRestoreQuota, assertTargetConfirmed, createRestoreJob, decryptErrorMessage, executeRestoreJob, resolveArchive, resolveTarget,
  restoreConfig, RestoreHttpError, restoreTempDir, RestoreTooLargeError, writeCapped, type ArchiveRef, type PreparedRestore,
} from './job.js';
import { listPimItems, openPim, parseKind, pickPimItems, PIM_KINDS, restorePimItems, type PimKind } from './pim-items.js';
import type { ZipFile } from './zip-reader.js';
import { archiveKeyInfo, restoreConfirmations, restoreFolderName } from './source.js';

const log = createLogger('backup:items');

/** Restore lock TTL (renewed while the restore runs). */
export const RESTORE_LOCK_TTL_MS = 10 * 60_000;
export const RESTORE_BUSY = 'Für dieses Postfach läuft bereits eine Wiederherstellung — bitte warten, bis sie beendet ist';

/** Answers the known errors of a restore; false = not one of them. */
export function sendRestoreError(res: Response, err: unknown): boolean {
  if (res.headersSent) return true;
  if (err instanceof RestoreHttpError) { res.status(err.status).json({ error: err.message, ...err.extra }); return true; }
  if (err instanceof RestoreTooLargeError) { res.status(413).json({ error: err.message }); return true; }
  if (err instanceof BackupDecryptError || err instanceof BackupKeyConfigError) {
    res.status(422).json({ error: decryptErrorMessage(err) });
    return true;
  }
  return false;
}

const bad = (error: string): RestoreHttpError => new RestoreHttpError(400, error);
const actorOf = (req: Request): string => (req as Request & { userId: string }).userId;
const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {});

interface Opened { archive: ArchiveRef; index: OpenIndex }

/** The archive a request names and its index, or the state of the job that builds the index. */
async function openRequested(req: Request, src: Record<string, unknown>): Promise<Opened | { archive: ArchiveRef; index: null; jobId: string; progress: number }> {
  const source = parseSource(src);
  if (!source.ok) throw bad(source.error);
  const archive = await resolveArchive(source.value, isSafeArchiveKey);
  const out = await openIndex(archive, actorOf(req));
  return out.state === 'ready' ? { archive, index: out.index } : { archive, index: null, jobId: out.jobId, progress: out.progress };
}

/** For the listings: 202 while the index is being built (null = answered). */
async function openToBrowse(req: Request, res: Response): Promise<Opened | null> {
  const o = await openRequested(req, req.query);
  if (o.index) return o;
  res.status(202).json({ status: 'preparing', jobId: o.jobId, progress: o.progress });
  return null;
}

/** For restore and download: 409 while the index is being built — nothing was started. */
async function openToRead(req: Request): Promise<Opened> {
  const o = await openRequested(req, bodyOf(req));
  if (o.index) return o;
  throw new RestoreHttpError(409, 'Die Sicherung wird noch zum Durchsuchen vorbereitet — bitte gleich noch einmal versuchen', { code: 'BACKUP_PREPARING', jobId: o.jobId, progress: o.progress });
}

/** Reads single messages of an opened backup: ranges of the ZIP archive, or objects of the deduplicated store. */
async function messageReader({ archive, index }: Opened, maxBytes: number, readAhead = 0): Promise<ReadMessage> {
  if (index.header.version === 1) return zipReader(await openPlainRange(archive.key, readAhead), maxBytes);
  const { io, keyring } = backupStore();
  const read = objectReader(io, keyring, index.header.keyId, maxBytes);
  return (row) => read(row.sha256);
}

const archiveInfo = (archive: ArchiveRef, index: OpenIndex) => ({ jobId: archive.jobId, key: archive.key, createdAt: index.header.created });

/** Backups that contain a mailbox (id of the mailbox or of its user), newest first. */
async function restorePoints(id: string): Promise<Record<string, unknown>> {
  const box = await prisma.mailbox.findFirst({
    where: { OR: [{ id }, { userId: id }] }, select: { id: true, userId: true, user: { select: { email: true } }, sharedBox: { select: { email: true } } },
  });
  // a deleted mailbox still has its backups: they are found by the id it (or its user) had
  const ofMailbox = { progressMeta: { path: ['mailboxId'], equals: id } };
  const userId = box ? box.userId
    : (await prisma.backupJob.findFirst({ where: { scope: 'user', userId: { not: null }, ...ofMailbox }, select: { userId: true } }))?.userId ?? id;
  const jobs = await prisma.backupJob.findMany({
    where: { scope: 'user', status: 'COMPLETED', downloadUrl: { not: null }, OR: [...(userId ? [{ userId }] : []), { userId: null }] },
    orderBy: { createdAt: 'desc' },
    select: { id: true, userId: true, downloadUrl: true, createdAt: true, sizeBytes: true, logicalBytes: true, messageCount: true, triggeredBy: true, scheduleId: true, pinnedAt: true, progressMeta: true },
  });
  const boxId = box?.id ?? id;
  return {
    mailbox: box ? { id: box.id, userId: box.userId, email: box.user?.email ?? box.sharedBox?.email ?? null } : null,
    items: jobs.filter((j) => j.userId !== null || metaOf(j)['mailboxId'] === boxId || archiveKeyInfo(j.downloadUrl!).mailboxId === boxId).map((j) => {
      const { format } = archiveKeyInfo(j.downloadUrl!);
      const extra = metaOf(j)['extraKeys'];
      return {
        jobId: j.id, createdAt: j.createdAt, sizeBytes: Number(j.sizeBytes ?? 0), logicalBytes: j.logicalBytes === null ? null : Number(j.logicalBytes),
        messageCount: j.messageCount, format, browsable: format === 'zip' || format === 'snapshot',
        indexed: format === 'snapshot' || (Array.isArray(extra) && extra.includes(indexKeyOf(j.downloadUrl!))),
        triggeredBy: j.triggeredBy, scheduleId: j.scheduleId, pinned: j.pinnedAt !== null,
      };
    }),
  };
}

const TARGETS = ['original', 'restore-folder', 'mailbox'] as const;

type Target = Awaited<ReturnType<typeof resolveTarget>>;

/** `kind` of a query or body; undefined = messages. */
function kindOf(src: Record<string, unknown>): PimKind | undefined {
  const kind = parseKind(src['kind']);
  if (kind === null) throw bad(`kind must be one of ${PIM_KINDS.join(', ')}`);
  return kind;
}

/** Contacts, notes and tasks belong to a person: a shared mailbox has none. */
function assertPersonal(kind: PimKind | undefined, target: Target): void {
  if (kind && !target.userId) {
    throw new RestoreHttpError(409, 'Ein freigegebenes Postfach hat keine eigenen Kontakte, Notizen und Aufgaben — bitte ein anderes Ziel wählen', { code: 'TARGET_NOT_PERSONAL' });
  }
}

/** Where the selection goes. There is no default: the admin decides every time. */
async function itemTarget(archive: ArchiveRef, index: OpenIndex, body: Record<string, unknown>, itemKind: PimKind | undefined): Promise<{ mode: 'original' | 'subfolder'; target: Target }> {
  const kind = body['target'] as (typeof TARGETS)[number];
  if (!TARGETS.includes(kind)) throw bad(`target must be one of ${TARGETS.join(', ')}`);
  if (itemKind && kind === 'restore-folder') throw bad('target restore-folder is only for messages');
  const id = body['mailboxId'];
  if (kind === 'mailbox') {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw bad('mailboxId required for target mailbox');
    const box = await prisma.mailbox.findFirst({ where: { OR: [{ id }, { userId: id }] }, select: { id: true, userId: true } });
    if (!box) throw new RestoreHttpError(404, 'Zielpostfach nicht gefunden');
    const target = await resolveTarget(box.userId, box.id);
    assertPersonal(itemKind, target);
    const own = await originalMailbox(archive, index.header.mailboxId);
    if (!own?.exact || own.mailboxId !== target.mailboxId) {
      await assertTargetConfirmed({
        userId: archive.ownerUserId, mailboxId: own?.exact ? own.mailboxId : index.header.mailboxId ?? archive.exactMailboxId,
        emailGuess: index.header.owner ?? archive.ownerEmailGuess,
      }, target, restoreConfirmations(body).confirmTarget);
    }
    // never mixed into the folders of another mailbox
    return { mode: 'subfolder', target };
  }
  if (id !== undefined) throw bad('mailboxId is only allowed for target mailbox');
  const box = await originalMailbox(archive, index.header.mailboxId);
  if (!box) {
    throw new RestoreHttpError(409, 'Das ursprüngliche Postfach gibt es nicht mehr — bitte ein anderes Postfach als Ziel wählen', { code: 'ORIGINAL_MAILBOX_GONE' });
  }
  const target = await resolveTarget(box.userId, box.mailboxId);
  assertPersonal(itemKind, target);
  if (!box.exact) await assertTargetConfirmed({ emailGuess: archive.ownerEmailGuess }, target, restoreConfirmations(body).confirmTarget);
  return { mode: kind === 'original' ? 'original' : 'subfolder', target };
}

/** Unreadable messages of the backup that a selection of a folder or everything may be missing. */
const skippedOf = (selection: Selection, index: OpenIndex): number => ('paths' in selection ? 0 : index.header.skipped);

type Run = (onProgress: (c: RestoreCounts) => Promise<void>) => Promise<RestoreCounts>;
/** What a restore job does: `download` = the archive it needs on disk first. */
interface Work { run: (prepared: PreparedRestore) => Run; download?: Readable }

async function restoreSelected(req: Request, res: Response, redis: LockRedis): Promise<void> {
  const body = bodyOf(req);
  const selection = parseSelection(body);
  if (!selection.ok) throw bad(selection.error);
  const kind = kindOf(body);
  if (kind && 'folder' in selection.value) throw bad('folder is only for messages');
  const opened = await openToRead(req);
  const { archive, index } = opened;
  const cfg = restoreConfig();
  const { mode: place, target } = await itemTarget(archive, index, body, kind);
  const mode = kind ? 'original' : place;
  const rootName = restoreFolderName(new Date(index.header.created));

  let count: number;
  let bytes: number;
  let skipped = 0;
  let zip: ZipFile | null = null;
  /** Checks the key of the backup, before a job exists. */
  let prepare: (signal: AbortSignal) => Promise<Work>;
  try {
    if (kind) {
      const pim = zip = await openPim(archive, index, kind);
      const picked = pickPimItems(pim, kind, selection.value);
      ({ count, bytes } = picked);
      // people who had access to a notebook or list get it back only where they had it
      const items = { only: picked.only, shares: body['target'] === 'original' };
      prepare = async (signal) => ({ run: () => () => restorePimItems(pim!, index, kind, items, target.userId!, cfg.maxMessageBytes, signal) });
    } else {
      const picked = await pickRows(index, selection.value, cfg.maxArchiveBytes);
      count = picked.length;
      bytes = bytesOf(picked);
      skipped = skippedOf(selection.value, index);
      prepare = async (signal) => {
        const ranged = archive.format === 'snapshot' || count <= RANGED_MAX ? await messageReader(opened, cfg.maxMessageBytes) : null;
        return {
          ...(ranged ? {} : { download: (await openBackupDownload(archive.key)).stream }),
          run: (prepared) => (onProgress) => {
            const counts = { ...emptyCounts(), ...(skipped ? { skipped } : {}) };
            const items = ranged ? rangedItems(ranged, picked) : archiveItems(prepared.path, picked, cfg, counts);
            return restoreItems(items, { mailboxId: target.mailboxId, mode, rootName, maxFolders: cfg.maxFolders }, counts, onProgress, signal);
          },
        };
      };
    }
    const { force } = restoreConfirmations(body);

    const out = await withLock(redis, LOCK_KEYS.restore(target.mailboxId), async (lockSignal) => {
      if (!kind) await assertRestoreQuota(target.mailboxId, bytes, force); // the quota counts messages only
      const { run, download } = await prepare(lockSignal);
      const dir = await restoreTempDir();
      const prepared: PreparedRestore = {
        path: join(dir, 'archive.zip'), dir, format: archive.format, sizeBytes: bytes, targetUserId: target.userId, mailboxId: target.mailboxId,
        mode, folderId: null, rootName, source: { kind: 'items', key: archive.key, jobId: archive.jobId, ownerUserId: archive.ownerUserId, count, ...(kind ? { itemKind: kind } : {}) },
      };
      let jobId: string;
      try {
        jobId = await createRestoreJob(prepared, actorOf(req));
      } catch (err) {
        download?.destroy();
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
      res.status(202).json({
        jobId, count, bytes, ...(kind ? { kind } : {}), target: body['target'], targetUserId: target.userId, targetMailboxId: target.mailboxId, targetEmail: target.email,
        targetFolder: mode === 'subfolder' ? rootName : null, skipped, archive: archiveInfo(archive, index),
      });
      await executeRestoreJob(jobId, prepared, cfg, download ? () => writeCapped(download, prepared.path, cfg.maxArchiveBytes) : undefined, lockSignal, run(prepared));
    }, { ttlMs: RESTORE_LOCK_TTL_MS, onRenewError: (err) => log.warn({ err }, 'Restore lock renewal failed') });
    if (!out.ran) throw new RestoreHttpError(409, RESTORE_BUSY, { code: 'RESTORE_BUSY' });
  } finally {
    await zip?.close(); // also when no job came of it
  }
}

async function downloadSelected(req: Request, res: Response): Promise<void> {
  // refused, not ignored: `all` would deliver every message instead
  if (bodyOf(req)['kind'] !== undefined) throw bad('only messages can be downloaded');
  const selection = parseSelection(bodyOf(req));
  if (!selection.ok) throw bad(selection.error);
  const { archive, index } = await openToRead(req);
  const cfg = restoreConfig();
  const picked = await pickRows(index, selection.value, cfg.maxArchiveBytes);
  // ranged reads for every size: the answer starts at once, no waiting for a whole archive
  const read = await messageReader({ archive, index }, cfg.maxMessageBytes, picked.length > 1 ? READ_AHEAD : 0);
  const head = picked[0] as Picked;
  let first: Buffer;
  try {
    first = await read(head.row); // checked before any header is sent
  } catch (err) {
    if (err instanceof BackupDecryptError) throw err;
    log.error({ err, key: archive.key }, 'Message of a backup not readable');
    throw new RestoreHttpError(422, 'Die Nachricht konnte nicht unverändert aus der Sicherung gelesen werden', { code: 'ITEM_UNREADABLE' });
  }
  // for the audit row of the api-gateway, which does not pass them on
  res.set({ 'X-Backup-Archive': encodeURIComponent(archive.key), 'X-Backup-Owner': encodeURIComponent(index.header.owner ?? ''), 'X-Backup-Items': String(picked.length) });
  res.set('X-Backup-Skipped', String(skippedOf(selection.value, index))); // passed on to the browser
  res.set('Cache-Control', 'no-store');
  if (picked.length === 1) {
    res.set({ 'Content-Type': 'message/rfc822', 'Content-Disposition': attachmentDisposition(`${emlBaseName(head.row)}.eml`), 'Content-Length': String(first.length) });
    res.end(first);
    return;
  }
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': attachmentDisposition(`${index.header.created.slice(0, 10)}-emails.zip`) });
  try {
    await zipMessages(read, picked, first, res);
  } catch (err) {
    log.warn({ err, key: archive.key }, 'Download of backup messages broken off');
    res.destroy();
  }
}

export function registerItemRoutes(app: Express, requireAdmin: RequestHandler, lockRedis: () => LockRedis): void {
  const handle = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => (req, res, next) => {
    fn(req, res).catch((err: unknown) => { if (!sendRestoreError(res, err)) next(err); });
  };

  app.get('/backup/admin/restore-points', requireAdmin, handle(async (req, res) => {
    const id = req.query['mailboxId'];
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw bad('mailboxId required');
    res.json(await restorePoints(id));
  }));

  app.get('/backup/admin/archives/browse/folders', requireAdmin, handle(async (req, res) => {
    const opened = await openToBrowse(req, res);
    if (!opened) return;
    const { archive, index } = opened;
    const h = index.header;
    const box = await originalMailbox(archive, h.mailboxId);
    res.json({
      status: 'ready', archive: archiveInfo(archive, index),
      owner: { email: h.owner, mailboxId: box?.mailboxId ?? null, exists: box !== null },
      restoreFolder: restoreFolderName(new Date(h.created)),
      messages: h.folders.reduce((n, f) => n + f.messages, 0),
      skipped: h.skipped,
      folders: h.folders.map((f, id) => ({ id, name: f.name, messages: f.messages })),
    });
  }));

  app.get('/backup/admin/archives/browse/messages', requireAdmin, handle(async (req, res) => {
    const q = parseMessageQuery(req.query);
    if (!q.ok) throw bad(q.error);
    const kind = kindOf(req.query);
    if (kind && [q.value.folder, q.value.from, q.value.to].some((v) => v !== null)) throw bad('folder, from and to are only for messages');
    const opened = await openToBrowse(req, res);
    if (!opened) return;
    const { archive, index } = opened;
    const page = kind ? { kind, ...await listPimItems(archive, index, kind, q.value) } : await listMessages(index, q.value);
    res.json({ status: 'ready', archive: { ...archiveInfo(archive, index), owner: index.header.owner }, ...page });
  }));

  app.post('/backup/admin/restore-items', requireAdmin, handle((req, res) => restoreSelected(req, res, lockRedis())));
  app.post('/backup/admin/archives/download-items', requireAdmin, handle(downloadSelected));
}
