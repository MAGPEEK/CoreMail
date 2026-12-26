/**
 * Opens the index of a stored backup: unpacked once into the temp directory and
 * served from there. An archive without a usable index (older than the index, or
 * the index does not belong to it) is read once by a job that writes it.
 */
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';

import {
  fileSha256, restoreConfig, restoreErrorMessage, restoreRootDate, restoreTempDir, RestoreHttpError, RestoreTooLargeError, writeCapped, type ArchiveRef,
} from '../restore/job.js';

import { JobHeartbeat } from '../scheduler/job-progress.js';
import { MAX_INDEX_BYTES, unpackIndex } from '../store/snapshot-read.js';
import { backupKeyring, deleteObject, objectSize, openBackupDownload, streamObject } from '../upload/s3.js';
import { rowsFromArchive, uploadIndex } from './build-index.js';
import { indexKeyOf, readIndexHeader, writeIndexFile, type IndexHeader, type SnapshotHeader } from './index-file.js';

const log = createLogger('backup:index');

export interface OpenIndex { header: IndexHeader | SnapshotHeader; path: string }
export type IndexState =
  | { state: 'ready'; index: OpenIndex }
  | { state: 'preparing'; jobId: string; progress: number };

// ── cache of unpacked indexes ────────────────────────────────────────────────

export const INDEX_IDLE_MS = 15 * 60_000;
export const cacheLimits = { totalBytes: MAX_INDEX_BYTES };

interface Cached extends OpenIndex { dir: string; bytes: number; usedAt: number; timer: NodeJS.Timeout }
const cache = new Map<string, Cached>();
const loading = new Map<string, Promise<OpenIndex | null>>();

async function dropCached(key: string): Promise<void> {
  const c = cache.get(key);
  if (!c) return;
  cache.delete(key);
  clearTimeout(c.timer);
  await rm(c.dir, { recursive: true, force: true }).catch((err: unknown) => log.warn({ err }, 'Unpacked index not removed'));
}

/** Archive keys with an unpacked index (tests). */
export const cachedKeys = (): string[] => [...cache.keys()];

async function remember(key: string, c: Omit<Cached, 'usedAt' | 'timer'>): Promise<void> {
  await dropCached(key);
  const timer = setTimeout(() => { void dropCached(key); }, INDEX_IDLE_MS);
  timer.unref();
  cache.set(key, { ...c, usedAt: Date.now(), timer });
  // least recently used first; the one just opened always stays
  for (const [k] of [...cache].filter(([k]) => k !== key).sort((a, b) => a[1].usedAt - b[1].usedAt)) {
    if ([...cache.values()].reduce((n, x) => n + x.bytes, 0) <= cacheLimits.totalBytes) break;
    await dropCached(k);
  }
}

const isNotFound = (err: unknown): boolean =>
  (err as { name?: string })?.name === 'NoSuchKey' || (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404;

/** The stored index of an archive (a snapshot is its own index), or null when there is none that can be used. */
async function loadIndex(archive: ArchiveRef): Promise<OpenIndex | null> {
  const hit = cache.get(archive.key);
  if (hit) {
    hit.usedAt = Date.now();
    hit.timer.refresh();
    return hit;
  }
  let raw: Readable;
  try {
    raw = (await streamObject(archive.format === 'snapshot' ? archive.key : indexKeyOf(archive.key))).stream;
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  const dir = await restoreTempDir();
  try {
    const path = join(dir, 'index.ndjson');
    await unpackIndex(raw, backupKeyring(), path);
    const header = await readIndexHeader(path);
    if (header.archiveKey !== archive.key || (header.version === 2) !== (archive.format === 'snapshot')
      || (header.version === 1 && archive.sha256 && header.archiveSha256 !== archive.sha256)) {
      log.warn({ key: archive.key }, 'Backup index belongs to another archive — not used');
      await rm(dir, { recursive: true, force: true });
      return null;
    }
    const index = { header, path };
    await remember(archive.key, { ...index, dir, bytes: (await stat(path)).size });
    return index;
  } catch (err) {
    raw.destroy();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    const code = (err as { code?: string })?.code ?? '';
    if (['BackupDecryptError', 'IndexFormatError'].includes((err as Error)?.name) || code.startsWith('Z_')) {
      log.warn({ err, key: archive.key }, 'Backup index unreadable — not used');
      return null;
    }
    throw err;
  }
}

// ── index job for archives without index ─────────────────────────────────────

/** After a failed job the error is shown this long, then opening the backup tries again. */
const FAILURE_SHOWN_MS = 5 * 60_000;

interface Building { jobId: Promise<string>; progress: number; error: string | null; done: Promise<void> }
// one job per archive; per process is enough: a second instance would only write the same index again
const building = new Map<string, Building>();

/** Resolves when the running index job of an archive has ended (tests). */
export const indexJobDone = async (key: string): Promise<void> => building.get(key)?.done;

/** Mailbox a backup was made of, while it exists. `exact: false` = guessed from the lossy address in the key. */
export async function originalMailbox(archive: ArchiveRef, indexMailboxId: string | null = null): Promise<{ mailboxId: string; userId: string | null; exact: boolean } | null> {
  const recorded = [indexMailboxId, archive.exactMailboxId].filter((id) => id !== null);
  for (const id of new Set(recorded)) {
    const m = await prisma.mailbox.findUnique({ where: { id }, select: { id: true, userId: true } });
    if (m) return { mailboxId: m.id, userId: m.userId, exact: true };
  }
  // the recorded mailbox is gone: one that has its address today is another mailbox
  if (recorded.length && archive.ownerEmailGuess) return null;
  if (archive.ownerMailboxId) return { mailboxId: archive.ownerMailboxId, userId: null, exact: !archive.ownerEmailGuess };
  if (!archive.ownerUserId) return null;
  const m = await prisma.mailbox.findFirst({ where: { userId: archive.ownerUserId }, select: { id: true } });
  return m && { mailboxId: m.id, userId: archive.ownerUserId, exact: !archive.ownerEmailGuess };
}

async function buildIndex(archive: ArchiveRef, stream: Readable, size: number, onProgress: (percent: number) => void): Promise<number> {
  const cfg = restoreConfig();
  const dir = await restoreTempDir();
  try {
    const zip = join(dir, 'archive.zip');
    await writeCapped(stream, zip, cfg.maxArchiveBytes, (n) => onProgress(Math.round((n / Math.max(size, 1)) * 50)));
    const archiveSha256 = await fileSha256(zip);
    // an index of other bytes than the job recorded would be refused on every open
    if (archive.sha256 && archive.sha256 !== archiveSha256) throw new Error('Das Archiv stimmt nicht mit der gespeicherten Prüfsumme der Sicherung überein');
    const { rows, skipped } = await rowsFromArchive(zip, cfg.maxMessageBytes, (i, n) => onProgress(50 + Math.round((i / n) * 45)));
    const box = await originalMailbox(archive);
    const owner = box?.exact && box.userId ? await prisma.user.findUnique({ where: { id: box.userId }, select: { email: true } }) : null;
    const file = join(dir, 'index.ndjson.gz');
    await writeIndexFile(file, {
      archiveKey: archive.key, archiveSha256, created: (await restoreRootDate(zip, 'zip', archive.date)).toISOString(),
      mailboxId: box?.exact ? box.mailboxId : archive.exactMailboxId, userId: box?.exact ? box.userId : archive.ownerUserId,
      owner: owner?.email ?? archive.ownerEmailGuess, skipped,
    }, rows);

    // recorded before the upload: whatever deletes the archive from now on deletes the index too
    const indexKey = indexKeyOf(archive.key);
    if (archive.jobId) {
      const job = await prisma.backupJob.findUnique({ where: { id: archive.jobId }, select: { progressMeta: true } });
      const meta = (job?.progressMeta ?? {}) as Record<string, unknown>;
      const extra = Array.isArray(meta['extraKeys']) ? meta['extraKeys'] as string[] : [];
      if (!extra.includes(indexKey)) {
        await prisma.backupJob.updateMany({
          where: { id: archive.jobId, downloadUrl: archive.key }, data: { progressMeta: { ...meta, extraKeys: [...extra, indexKey] } as never },
        });
      }
    }
    // no Object Lock: it holds nothing the locked archive does not, and must not outlive the archive's lock
    await uploadIndex(file, archive.key, {});
    if (await objectSize(archive.key) === null) await deleteObject(indexKey); // the archive went meanwhile
    return rows.length;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function startIndexJob(archive: ArchiveRef, size: number, actorId: string): Promise<IndexState> {
  const max = restoreConfig().maxArchiveBytes;
  if (size > max) throw new RestoreTooLargeError(max);
  // the header (format + key id) is checked before a job exists
  const { stream } = await openBackupDownload(archive.key);
  const running = building.get(archive.key);
  if (running && !running.error) { // another request was faster
    stream.destroy();
    return { state: 'preparing', jobId: await running.jobId, progress: running.progress };
  }
  const initial = { phase: 'index', source: { kind: 'index', key: archive.key, jobId: archive.jobId }, actorId };
  const jobId = prisma.backupJob.create({
    data: {
      userId: archive.ownerUserId, scope: 'index', format: 'zip', status: 'RUNNING', triggeredBy: 'MANUAL',
      startedAt: new Date(), sizeBytes: BigInt(size), progressMeta: initial as never,
    },
  }).then((j) => j.id);
  const b: Building = { jobId, progress: 0, error: null, done: Promise.resolve() };
  building.set(archive.key, b);
  let id: string;
  try {
    id = await jobId;
  } catch (err) {
    building.delete(archive.key);
    stream.destroy();
    throw err;
  }
  const startedAt = Date.now();
  const hb = new JobHeartbeat(async (meta, progress) => {
    await prisma.backupJob.update({ where: { id }, data: { progressMeta: meta as never, ...(progress !== undefined ? { progress } : {}) } });
  }, initial).start();
  const finish = (data: Record<string, unknown>, phase: string): Promise<unknown> => prisma.backupJob.update({
    where: { id }, data: { ...data, completedAt: new Date(), durationMs: Date.now() - startedAt, progressMeta: { ...hb.stop(), phase } as never },
  }).catch((err: unknown) => log.warn({ err, jobId: id }, 'Index job row not updated'));
  b.done = buildIndex(archive, stream, size, (percent) => { b.progress = percent; void hb.update({}, percent); }).then(async (messageCount) => {
    await finish({ status: 'COMPLETED', progress: 100, messageCount }, 'done');
    building.delete(archive.key);
  }, async (err: unknown) => {
    log.error({ err, jobId: id, key: archive.key }, 'Backup index could not be built');
    b.error = restoreErrorMessage(err);
    setTimeout(() => { if (building.get(archive.key) === b) building.delete(archive.key); }, FAILURE_SHOWN_MS).unref();
    await finish({ status: 'FAILED', errorMsg: b.error, errorClass: 'CORRUPT' }, 'failed');
  });
  return { state: 'preparing', jobId: id, progress: 0 };
}

/**
 * The index of a stored ZIP or incremental backup, or the state of the job that builds
 * it (ZIP only). 404 when the archive is gone, 409 for a backup that cannot be listed (MBOX),
 * 422 for an incremental backup whose index is damaged: nothing else describes it.
 */
export async function openIndex(archive: ArchiveRef, actorId: string): Promise<IndexState> {
  if (archive.format === 'mbox') {
    throw new RestoreHttpError(409, 'Diese Sicherung lässt sich nicht durchsuchen (MBOX) — sie kann nur ganz wiederhergestellt werden', { code: 'BACKUP_NOT_BROWSABLE' });
  }
  // asked every time: an unpacked index must not outlive a deleted backup
  const size = await objectSize(archive.key);
  if (size === null) {
    await dropCached(archive.key);
    throw new RestoreHttpError(404, 'Archiv nicht im Backup-Speicher gefunden', { code: 'ARCHIVE_NOT_FOUND' });
  }
  const b = building.get(archive.key);
  if (b?.error) throw new RestoreHttpError(422, `Die Sicherung konnte nicht zum Durchsuchen vorbereitet werden: ${b.error}`, { code: 'BACKUP_INDEX_FAILED' });
  if (b) return { state: 'preparing', jobId: await b.jobId, progress: b.progress };
  let load = loading.get(archive.key);
  if (!load) {
    load = loadIndex(archive).finally(() => loading.delete(archive.key));
    loading.set(archive.key, load);
  }
  const index = await load;
  if (index) return { state: 'ready', index };
  if (archive.format === 'snapshot') {
    throw new RestoreHttpError(422, 'Das Verzeichnis dieser inkrementellen Sicherung ist beschädigt oder gehört zu einem anderen Schlüssel', { code: 'BACKUP_INDEX_FAILED' });
  }
  return startIndexJob(archive, size, actorId);
}
