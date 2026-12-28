/**
 * Takes old ZIP backups over into the deduplicated store (docs/plans/backup-incremental.md section M):
 * a mailbox's ZIP archive becomes an incremental backup of the same date, then the ZIP is deleted.
 *
 * A ZIP can be the only copy of a mailbox, so per archive:
 *  1. every message is read and hashed first, against the manifest; one that cannot be read keeps the ZIP;
 *  2. contents the store lacks are stored, then the pim archive, the index last;
 *  3. everything is read back from the bucket and compared with the ZIP: the content of every message and
 *     task attachment, every other entry, and every row of the index;
 *  4. the job row changes to the incremental backup in one update that only succeeds while it still names the ZIP;
 *  5. only then the ZIP goes. Until it is gone the row names it (`extraKeys`), and the next run verifies the
 *     backup again before it tries to delete it.
 * What is left to do is read from the job rows, so a run can end anywhere and the next one goes on.
 */
import { createWriteStream } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { rowOfEntry } from '../catalogue/build-index.js';
import { indexKeyOf, readIndexRows, writeSnapshotIndex, type CatalogueRow } from '../catalogue/index-file.js';
import { BackupDecryptError, BackupKeyMissingError, HEADER_LENGTH, TAG_LENGTH } from '../crypto/backup-crypto.js';
import {
  ManifestBuilder, MANIFEST_HASH_NAME, MANIFEST_NAME, manifestHashLine, maxManifestBytes, parseManifest, parseManifestContactGroups, type ManifestLookup,
} from '../export/manifest.js';
import { isMailEntry } from '../restore/engine.js';
import { fileSha256, restoreConfig, restoreTempDir, RestoreTooLargeError, writeCapped } from '../restore/job.js';
import { archiveKeyInfo } from '../restore/source.js';
import { TASK_FILES_PREFIX } from '../restore/tasks.js';
import { openZip, openZipSource, ZipEntryTooLargeError, ZipFormatError, type ZipEntry, type ZipFile } from '../restore/zip-reader.js';
import { isJobPinned, jobObjectKeys, metaOf } from '../scheduler/backup-runs.js';
import { NO_BACKUP_SCOPES, RUNNING_STATUSES } from '../scheduler/job-progress.js';
import { LOCK_KEYS, withLock } from '../scheduler/locks.js';
import { deleteObject, isRefusal, objectSize, openBackupDownload, openPlainRange } from '../upload/s3.js';
import { seal, sha256Of, objectReader, type BackupStore } from './io.js';
import { backupRedis, claimOne, LEASE_TTL_MS, lockHeld } from './lease.js';
import { encodeObject, objectNamer, OBJECT_HEADER_LENGTH, OBJECTS_PREFIX } from './object-codec.js';
import { liveStoreRuns, STOP_REQUESTED as STOP } from './runs.js';
import { fetchPim, openSnapshot } from './snapshot-read.js';
import { holdStore, snapshotKeys, uploadConcurrency, type StoreHold } from './snapshot.js';

const log = createLogger('backup:import');

/** Why an archive stays a ZIP file (`locked`: the storage refuses to delete it). The admin panel has a text for each (src/lib/backupImport.ts there). */
export const IMPORT_SKIP_REASONS = [
  'mbox', 'schedule-zip', 'schedule-deleted', 'second-copy', 'case-reference', 'key-missing', 'too-large', 'expires-soon', 'locked', 'pinned',
  'shared-file', 'file-missing', 'damaged', 'changed', 'failed',
] as const;
export type ImportSkipReason = (typeof IMPORT_SKIP_REASONS)[number];
/** Reasons that can end by themselves: a later run looks at the archive again without being asked. */
const PENDING: readonly ImportSkipReason[] = ['locked', 'failed', 'changed'];

/** Archives that go by themselves within this time are not worth the work. */
const EXPIRES_SOON_MS = 7 * 86_400_000;
/** Archives listed one by one in the result; the counts are complete. */
const MAX_ITEMS = 500;
/** After this many archives in a row that failed for no reason of their own (storage or database down) the run ends. */
const MAX_FAILURES = 3;
const GIVE_WAY_POLL_MS = 5_000;
/** An expiry pass of the same schedule is waited for this many polls. */
const EXPIRY_POLLS = 60;

class SkipError extends Error {
  constructor(readonly reason: ImportSkipReason, readonly until: Date | null = null, options?: ErrorOptions) { super(reason, options); }
}

export interface ImportItem { jobId: string; email: string | null; createdAt: string; reason: ImportSkipReason; until?: string; detail?: string }

/** `progress` of the store run. */
export interface ImportProgress {
  /** Backups made later are not touched; with `schedules` this is what the admin agreed to, also for runs that go on by themselves. */
  asOf: string;
  /** Incremental schedules (null = manual backups) whose old archives are taken over. */
  schedules: Array<string | null>;
  done: number;
  total: number;
  /** Archives taken over (dry run: that would be). */
  imported: number;
  /** Size of these archives before. */
  bytesBefore: number;
  /** Space freed so far. A dry run gives a range when archives without content hashes are among them. */
  bytesFreed: number;
  bytesFreedMin?: number;
  skipped: Partial<Record<ImportSkipReason, number>>;
  items: ImportItem[];
  /** Archives a later run takes up by itself. */
  pending: number;
  /** Archives whose last try failed, oldest failure first: they come last, so that they cannot keep the others waiting. */
  failed: string[];
  /** Mailbox being worked on; null = between two archives. */
  current: string | null;
  beatAt?: string;
}

const JOB_SELECT = {
  id: true, userId: true, format: true, status: true, createdAt: true, downloadUrl: true, sizeBytes: true, sha256: true, caseReference: true,
  progressMeta: true, parentJobId: true, scheduleId: true, expiresAt: true, errorClass: true, errorMsg: true,
} as const;
type Job = {
  id: string; userId: string | null; format: string; status: string; createdAt: Date; downloadUrl: string | null; sizeBytes: bigint | null; sha256: string | null;
  caseReference: string | null; progressMeta: unknown; parentJobId: string | null; scheduleId: string | null; expiresAt: Date | null;
  errorClass: string | null; errorMsg: string | null;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const emailOf = (j: Job): string | null => str(metaOf(j)['email']) ?? archiveKeyInfo(j.downloadUrl ?? '').ownerEmailGuess;

/** The ZIP a taken over backup still names because it could not be deleted yet. */
export function leftoverZip(j: { format: string; downloadUrl: string | null; progressMeta?: unknown }): string | null {
  if (j.format !== 'snapshot' || !metaOf(j)['importedArchiveSha256']) return null;
  return jobObjectKeys(j).find((k) => k !== j.downloadUrl && archiveKeyInfo(k).format === 'zip') ?? null;
}

interface Scope { asOf: Date; schedules: Array<string | null> }

/** Old archives within the scope, newest first, those that `failed` last; and taken over ones whose ZIP is still there. */
async function candidates(scope: Scope, failed: readonly string[]): Promise<Job[]> {
  const jobs = await prisma.backupJob.findMany({
    where: { scope: 'user', status: 'COMPLETED', downloadUrl: { not: null }, format: { in: ['zip', 'mbox', 'snapshot'] }, createdAt: { lt: scope.asOf } },
    orderBy: { createdAt: 'desc' }, select: JOB_SELECT,
  }) as Job[];
  return jobs.filter((j) => (j.format === 'snapshot' ? leftoverZip(j) !== null : true)).sort((a, b) => failed.indexOf(a.id) - failed.indexOf(b.id));
}

/** Refuses archives that stay files; everything that needs no look into the archive. Returns the stored size. */
async function assertEligible(j: Job, scope: Scope, now: Date): Promise<number> {
  const key = j.downloadUrl!;
  if (j.format !== 'zip' || archiveKeyInfo(key).format !== 'zip') throw new SkipError('mbox');
  const master = j.parentJobId ? await prisma.backupJob.findUnique({ where: { id: j.parentJobId }, select: { expiresAt: true, progressMeta: true } }) : null;
  if (metaOf(j)['secondCopy'] || (master && metaOf(master)['secondCopy'])) throw new SkipError('second-copy');
  if (j.scheduleId !== null) {
    const s = await prisma.backupSchedule.findUnique({ where: { id: j.scheduleId }, select: { format: true, secondCopy: true } });
    if (!s) throw new SkipError('schedule-deleted');
    if (s.secondCopy) throw new SkipError('second-copy');
    if (s.format !== 'snapshot') throw new SkipError('schedule-zip');
  }
  if (!scope.schedules.includes(j.scheduleId)) throw new SkipError('schedule-zip'); // switched after the admin started the import
  if (j.caseReference) throw new SkipError('case-reference');
  const expiresAt = (master ?? j).expiresAt;
  if (expiresAt && expiresAt.getTime() < now.getTime() + EXPIRES_SOON_MS) throw new SkipError('expires-soon', expiresAt);
  await assertDeletableZip(j, key);
  const size = await objectSize(key);
  if (size === null) throw new SkipError('file-missing');
  if (size > restoreConfig().maxArchiveBytes) throw new SkipError('too-large');
  return size;
}

/** A restore, or the building of its index, reads this archive right now. */
async function isRead(zipKey: string): Promise<boolean> {
  const running = await prisma.backupJob.findMany({ where: { status: { in: [...RUNNING_STATUSES] }, scope: { in: NO_BACKUP_SCOPES } }, select: { progressMeta: true } });
  return running.some((r) => (metaOf(r)['source'] as { key?: unknown } | undefined)?.key === zipKey);
}

/** Pin, a restore that reads it, and other backups that name the same file (keys before 9.2 were not unique). Asked again right before the ZIP goes. */
async function assertDeletableZip(j: Job, zipKey: string): Promise<void> {
  if (await isRead(zipKey)) throw new SkipError('changed', null, { cause: new Error('a restore reads this archive') });
  if (await isJobPinned(j)) throw new SkipError('pinned');
  const keys = [zipKey, snapshotKeys(zipKey).index];
  if (await prisma.backupJob.findFirst({ where: { downloadUrl: { in: keys }, id: { not: j.id } }, select: { id: true } })) throw new SkipError('shared-file');
}

const storageGone = (err: unknown): boolean => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
};
const damaged = (why: string): SkipError => new SkipError('damaged', null, { cause: new Error(why) });

/** Why this archive stays; anything that is not about the archive itself is 'failed' and tried again. */
function asSkip(err: unknown): SkipError {
  if (err instanceof SkipError) return err;
  const reason: ImportSkipReason = err instanceof BackupKeyMissingError ? 'key-missing'
    : err instanceof BackupDecryptError || err instanceof ZipFormatError || err instanceof ZipEntryTooLargeError ? 'damaged'
      : err instanceof RestoreTooLargeError ? 'too-large'
        : storageGone(err) ? 'file-missing' : 'failed';
  return new SkipError(reason, null, { cause: err });
}

// ── reading the archive ──────────────────────────────────────────────────────

/** Everything the incremental backup must hold in the end, computed from the ZIP. */
interface Content {
  archiveSha256: string;
  created: Date;
  rows: CatalogueRow[];
  /** SHA-256 → an entry with this content (messages and task attachments). */
  contents: Map<string, ZipEntry>;
  /** Task attachments by content hash. */
  files: string[];
  /** Every other entry (contacts, calendars, notes, tasks): name → SHA-256. */
  pim: Map<string, string>;
  groups: ReturnType<typeof parseManifestContactGroups>;
}

interface Manifest { created: Date | null; caseReference: string | null; lookup: Map<string, ManifestLookup>; files: Map<string, string>; groups: Content['groups'] }

/** The manifest of an archive, null = the archive has none (before 9.3). One that is damaged or incomplete is an error, never ignored. */
async function readManifest(zip: ZipFile): Promise<Manifest | null> {
  const entry = zip.entries.find((e) => e.name === MANIFEST_NAME);
  if (!entry) return null;
  const json = (await zip.read(entry, maxManifestBytes(zip.entries.length))).toString('utf8');
  const hash = zip.entries.find((e) => e.name === MANIFEST_HASH_NAME);
  if (hash && (await zip.read(hash, 1024)).toString('utf8') !== manifestHashLine(json)) throw damaged('the manifest does not match its hash');
  const lookup = parseManifest(json);
  if (!lookup) throw damaged('the manifest is not readable');
  const m = JSON.parse(json) as { createdAt?: unknown; caseReference?: unknown; messages: unknown[]; files?: Array<{ path?: unknown; sha256?: unknown } | null> };
  if (lookup.size !== m.messages.length) throw damaged('the manifest has lines that are not readable');
  const files = new Map((Array.isArray(m.files) ? m.files : []).map((f) => [String(f?.path), String(f?.sha256)]));
  const names = new Set(zip.entries.map((e) => e.name));
  for (const path of [...lookup.keys(), ...files.keys()]) if (!names.has(path)) throw damaged(`${path} is missing in the archive`);
  const created = new Date(String(m.createdAt));
  return { created: Number.isNaN(created.getTime()) ? null : created, caseReference: str(m.caseReference), lookup, files, groups: parseManifestContactGroups(json) };
}

const isPlainEntry = (e: ZipEntry): boolean => !e.name.endsWith('/') && e.name !== MANIFEST_NAME && e.name !== MANIFEST_HASH_NAME;

async function inBatches<T>(list: readonly T[], fn: (item: T) => Promise<unknown>): Promise<void> {
  const n = uploadConcurrency();
  for (let i = 0; i < list.length; i += n) await Promise.all(list.slice(i, i + n).map(fn));
}

/** Opens the archive for one pass over it (the reader's limit against ZIP bombs counts what was read). */
async function withZip<T>(path: string, fn: (zip: ZipFile) => Promise<T>): Promise<T> {
  const zip = await openZip(path);
  try { return await fn(zip); } finally { await zip.close(); }
}

/** Reads every entry once. SkipError `damaged` for anything a restore of the ZIP could not give back either. */
async function readContent(path: string, j: Job, archiveSha256: string): Promise<Content> {
  const max = restoreConfig().maxMessageBytes;
  return withZip(path, async (zip) => {
    const manifest = await readManifest(zip);
    if (manifest?.caseReference) throw new SkipError('case-reference');
    const entries = zip.entries.filter(isPlainEntry);
    if (new Set(entries.map((e) => e.name)).size !== entries.length) throw damaged('two entries have the same name');
    const c: Content = { archiveSha256, created: manifest?.created ?? j.createdAt, rows: [], contents: new Map(), files: [], pim: new Map(), groups: manifest?.groups ?? new Map() };
    const rows = new Map<string, CatalogueRow>();
    await inBatches(entries, async (e) => {
      const mail = isMailEntry(e.name);
      const bytes = await zip.read(e, mail ? max : e.uncompressedSize);
      const sha256 = sha256Of(bytes);
      const line = manifest?.lookup.get(e.name);
      const expected = mail ? line?.sha256 : manifest?.files.get(e.name);
      if (expected && expected !== sha256) throw damaged(`${e.name} does not match the manifest`);
      if (mail) {
        rows.set(e.name, await rowOfEntry(e.name, bytes, sha256, line));
        c.contents.set(sha256, e);
      } else if (e.name.startsWith(TASK_FILES_PREFIX)) {
        if (e.name !== `${TASK_FILES_PREFIX}${sha256}`) throw damaged(`${e.name} does not match its name`);
        c.files.push(sha256);
        c.contents.set(sha256, e);
      } else {
        c.pim.set(e.name, sha256);
      }
    });
    c.rows = entries.flatMap((e) => rows.get(e.name) ?? []); // order of the archive
    return c;
  });
}

// ── writing and reading back ─────────────────────────────────────────────────

interface Owner { mailboxId: string | null; userId: string | null; email: string | null }

async function ownerOf(j: Job, zipKey: string): Promise<Owner> {
  const box = j.userId ? await prisma.mailbox.findFirst({ where: { userId: j.userId }, select: { id: true, user: { select: { email: true } } } }) : null;
  return {
    mailboxId: str(metaOf(j)['mailboxId']) ?? archiveKeyInfo(zipKey).mailboxId ?? box?.id ?? null,
    userId: j.userId, email: emailOf(j) ?? box?.user?.email ?? null,
  };
}

interface Written { newObjects: number; newBytes: number; ownBytes: number; indexSha256: string }

/** Stores the contents the store lacks (`again` = these in any case), the pim archive and, last, the index. */
async function writeBackup(
  path: string, dir: string, c: Content, keys: { index: string; pim: string }, zipKey: string, owner: Owner, skipped: number,
  store: BackupStore, hold: StoreHold, again: ReadonlySet<string>,
): Promise<Written> {
  const { io, keyring } = store;
  const nameOf = objectNamer(keyring.current);
  const w: Written = { newObjects: 0, newBytes: 0, ownBytes: 0, indexSha256: '' };
  const pimPath = join(dir, 'pim-new.zip');
  await withZip(path, async (zip) => {
    await inBatches([...c.contents], async ([sha256, entry]) => {
      const key = nameOf(sha256);
      const renew = again.has(sha256) || hold.renew.get(key) === false;
      if (!renew && ((await io.head(key)) ?? 0) > HEADER_LENGTH) return;
      const raw = await zip.read(entry, entry.uncompressedSize);
      if (sha256Of(raw) !== sha256) throw new Error('the unpacked archive changed on disk');
      const sealed = await seal(await encodeObject(raw), keyring.current);
      await io.put(key, sealed);
      if (hold.renew.has(key)) hold.renew.set(key, true);
      w.newObjects++;
      w.newBytes += sealed.length;
    });
    if (!c.pim.size) return;
    const archive = archiver('zip', { zlib: { level: 6 } });
    const sent = pipeline(archive, createWriteStream(pimPath, { mode: 0o600 }));
    sent.catch(() => undefined); // awaited below; an error while entries are read must not count as unhandled
    try {
      const manifest = new ManifestBuilder(owner.userId ?? '', c.created);
      for (const e of zip.entries.filter((x) => c.pim.has(x.name))) {
        const bytes = await zip.read(e, e.uncompressedSize);
        archive.append(bytes, { name: e.name });
        manifest.addFile(e.name, bytes);
      }
      for (const [name, members] of c.groups) manifest.addContactGroup(name, members);
      const json = JSON.stringify(manifest.build());
      archive.append(json, { name: MANIFEST_NAME });
      archive.append(manifestHashLine(json), { name: MANIFEST_HASH_NAME });
      await archive.finalize();
    } catch (err) {
      archive.destroy(err as Error);
      throw err;
    }
    await sent;
  });
  let pim: { sha256: string; size: number } | null = null;
  if (c.pim.size) {
    const plain = await readFile(pimPath);
    pim = { sha256: sha256Of(plain), size: plain.length };
    const sealed = await seal(plain, keyring.current);
    await hold.lease.assertHeld(); // another import may have committed this backup: its index has the hash of its own pim archive
    await io.put(keys.pim, sealed);
    w.ownBytes += sealed.length;
  }
  const indexPath = join(dir, 'index-new.gz');
  await writeSnapshotIndex(indexPath, {
    archiveKey: keys.index, created: c.created.toISOString(), mailboxId: owner.mailboxId, userId: owner.userId, owner: owner.email, skipped,
    keyId: keyring.current.id.toString('hex'), pim, files: c.files,
    totals: { messages: c.rows.length, logicalBytes: c.rows.reduce((n, r) => n + r.size, 0), newObjects: w.newObjects, newBytes: w.newBytes },
    caseReference: null, warnings: [], importedFrom: { key: zipKey, sha256: c.archiveSha256 },
  }, [], c.rows);
  const index = await readFile(indexPath);
  w.indexSha256 = sha256Of(index);
  const sealed = await seal(index, keyring.current);
  await hold.lease.assertHeld(); // the collector may have been here: an index must not name what it removed
  await io.put(keys.index, sealed);
  w.ownBytes += sealed.length;
  return w;
}

const rowKey = (r: { path: string; sha256: string; size: number; flags: string[] | null }, folder: string, internalDate: string | null): string =>
  JSON.stringify([r.path, r.sha256, r.size, folder, r.flags, internalDate]);

/**
 * Reads the stored backup completely and compares it with the ZIP. Returns the contents that are missing or
 * damaged in the store (the ZIP can still replace them); any other difference is thrown.
 */
async function readBack(c: Content, indexKey: string, store: BackupStore, dir: string): Promise<Set<string>> {
  // its own error: what is wrong here says nothing about the ZIP
  return compareStored(c, indexKey, store, dir).catch((err: unknown) => { throw new Error(`not readable after the import: ${err instanceof Error ? err.message : String(err)}`, { cause: err }); });
}

async function compareStored(c: Content, indexKey: string, store: BackupStore, dir: string): Promise<Set<string>> {
  const { path, header } = await openSnapshot(indexKey, store, dir);
  const expected = new Set(c.rows.map((r) => rowKey(r, r.folder, r.internalDate?.toISOString() ?? null)));
  let rows = 0;
  for await (const r of readIndexRows(path)) {
    rows++;
    if (!expected.has(rowKey(r, header.folders[r.folder]?.name ?? '', r.internalDate))) throw new Error(`the stored index differs from the archive: ${r.path}`);
    expected.delete(rowKey(r, header.folders[r.folder]!.name, r.internalDate));
  }
  if (rows !== c.rows.length || expected.size) throw new Error('the stored index lacks messages of the archive');
  if (header.importedFrom?.sha256 !== c.archiveSha256 || [...header.files].sort().join() !== [...c.files].sort().join()) throw new Error('the stored index belongs to another archive');

  const pimPath = join(dir, 'pim-stored.zip');
  if (await fetchPim(header, store, pimPath)) {
    await withZip(pimPath, async (zip) => {
      const stored = zip.entries.filter(isPlainEntry);
      for (const e of stored) if (sha256Of(await zip.read(e, e.uncompressedSize)) !== c.pim.get(e.name)) throw new Error(`the stored entry ${e.name} differs from the archive`);
      const groups = (await readManifest(zip))?.groups ?? new Map();
      if (stored.length !== c.pim.size || JSON.stringify([...groups].sort()) !== JSON.stringify([...c.groups].sort())) throw new Error('the stored address book differs from the archive');
    });
  } else if (c.pim.size) {
    throw new Error('the stored backup lacks contacts, calendars, notes or tasks of the archive');
  }

  const read = objectReader(store.io, store.keyring, header.keyId, Number.MAX_SAFE_INTEGER);
  const bad = new Set<string>();
  let unreadable: unknown;
  await inBatches([...c.contents.keys()], async (sha256) => {
    await read(sha256).catch((err: unknown) => { bad.add(sha256); unreadable = err; });
  });
  if (bad.size) log.warn({ err: unreadable, indexKey, objects: bad.size }, 'Import: contents not readable in the backup store');
  return bad;
}

// ── one archive ──────────────────────────────────────────────────────────────

/** `kept` = the backup is taken over, but its ZIP could not go yet. */
export interface ArchiveResult { bytesBefore: number; bytesWritten: number; kept?: SkipError }

/** Takes one archive over, or goes on where an earlier run ended. An error = it stays as it is. The caller holds the store. */
async function importArchive(j: Job, scope: Scope, store: BackupStore, hold: StoreHold, now: Date, pollMs: number): Promise<ArchiveResult> {
  const leftover = leftoverZip(j);
  const zipKey = leftover ?? j.downloadUrl!;
  let size: number;
  if (leftover) {
    const left = await objectSize(zipKey);
    if (left === null) { await dropZip(j, zipKey); return { bytesBefore: 0, bytesWritten: 0 }; }
    await assertDeletableZip(j, zipKey);
    size = left;
  } else {
    size = await assertEligible(j, scope, now);
  }
  const bytesBefore = size + ((await objectSize(indexKeyOf(zipKey))) ?? 0);
  const keys = leftover ? { index: j.downloadUrl!, pim: snapshotKeys(zipKey).pim } : snapshotKeys(zipKey);
  const dir = await restoreTempDir();
  try {
    const path = join(dir, 'archive.zip');
    await writeCapped((await openBackupDownload(zipKey)).stream, path, restoreConfig().maxArchiveBytes);
    const archiveSha256 = await fileSha256(path);
    const recorded = leftover ? str(metaOf(j)['importedArchiveSha256']) : j.sha256;
    if (recorded && recorded !== archiveSha256) throw damaged('the archive does not match its recorded SHA-256');
    const content = await readContent(path, j, archiveSha256);
    const owner = await ownerOf(j, zipKey);
    // messages that could not be read when the ZIP was written: they are not in it, and its note about them stays
    const skipped = j.errorClass === 'PARTIAL' ? parseInt(j.errorMsg ?? '', 10) || 1 : 0;
    const write = (again: ReadonlySet<string>): Promise<Written> => writeBackup(path, dir, content, keys, zipKey, owner, skipped, store, hold, again);
    /** Written until it reads back completely: an old object that is damaged is replaced from the ZIP once. */
    const writeAndVerify = async (first: ReadonlySet<string>): Promise<Written> => {
      const w = await write(first);
      let bad = await readBack(content, keys.index, store, dir);
      if (bad.size) {
        const more = await write(bad);
        w.newObjects += more.newObjects;
        w.newBytes += more.newBytes;
        w.indexSha256 = more.indexSha256;
        bad = await readBack(content, keys.index, store, dir);
      }
      if (bad.size) throw new Error(`${bad.size} content(s) cannot be read back from the backup store`);
      return w;
    };

    if (leftover) {
      const bad = await readBack(content, keys.index, store, dir).catch((err: unknown) => {
        log.warn({ err, jobId: j.id }, 'Import: a taken over backup does not match its ZIP — written again');
        return null;
      });
      if (!bad || bad.size) await writeAndVerify(bad ?? new Set());
      await locked(j, pollMs, async () => { await assertDeletableZip(j, zipKey); await dropReplacedZip(j, zipKey, hold); });
      return { bytesBefore, bytesWritten: 0 };
    }

    // the row names the new keys before they exist: whatever deletes the backup in between deletes them too
    const plan = [...new Set([...jobObjectKeys(j).slice(1), keys.index, keys.pim])];
    const planned = await prisma.backupJob.updateMany({ where: { id: j.id, status: 'COMPLETED', downloadUrl: zipKey }, data: { progressMeta: { ...metaOf(j), extraKeys: plan } as never } });
    if (!planned.count) throw new SkipError('changed');
    let committing = false;
    let w: Written;
    try {
      w = await writeAndVerify(new Set());
      await locked(j, pollMs, async () => {
        await assertDeletableZip(j, zipKey);
        await hold.lease.assertHeld();
        committing = true;
        // an attempt that ended early may have left its planned keys in the row; a pim archive is named only when there is one
        const oldKeys = [...new Set([zipKey, indexKeyOf(zipKey), ...jobObjectKeys(j)])].filter((k) => k !== keys.index && k !== keys.pim);
        const meta = {
          ...metaOf(j), mailboxId: owner.mailboxId, snapshotBytes: w.ownBytes, newObjects: w.newObjects, importedAt: new Date().toISOString(),
          importedArchiveSha256: archiveSha256, importedArchiveBytes: size, extraKeys: [...(content.pim.size ? [keys.pim] : []), ...oldKeys],
        };
        const { count } = await prisma.backupJob.updateMany({
          where: { id: j.id, status: 'COMPLETED', downloadUrl: zipKey },
          data: {
            format: 'snapshot', downloadUrl: keys.index, sha256: w.indexSha256, sizeBytes: BigInt(w.newBytes + w.ownBytes),
            logicalBytes: BigInt(content.rows.reduce((n, r) => n + r.size, 0)), messageCount: content.rows.length, progressMeta: meta as never,
          },
        });
        if (!count) { committing = false; throw new SkipError('changed'); }
      });
    } catch (err) {
      // an update without an answer may have happened: then the row names the new backup, and nothing of it may go
      if (!committing) await undo(j, zipKey, keys, hold);
      throw err;
    }
    await finishMaster(j.parentJobId).catch((err: unknown) => log.warn({ err, jobId: j.parentJobId }, 'Import: run not marked as incremental'));
    const row = await prisma.backupJob.findUnique({ where: { id: j.id }, select: JOB_SELECT }) as Job;
    const result = { bytesBefore, bytesWritten: w.newBytes + w.ownBytes };
    try {
      await locked(j, pollMs, async () => { await assertDeletableZip(row, zipKey); await dropReplacedZip(row, zipKey, hold); });
      return result;
    } catch (err) {
      return { ...result, kept: asSkip(err) }; // the row still names the ZIP: the next run tries again
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Runs `fn` while no expiry pass works on the backups of this schedule. */
async function locked(j: Job, pollMs: number, fn: () => Promise<void>): Promise<void> {
  for (let i = 0; i < EXPIRY_POLLS; i++) {
    if ((await withLock(backupRedis(), LOCK_KEYS.expiry(j.scheduleId ?? 'manual'), fn)).ran) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error('an expiry pass is running');
}

/** `dropZip` only while the store is ours and the files of the new backup the row names are there. */
async function dropReplacedZip(j: Job, zipKey: string, hold: StoreHold): Promise<void> {
  const row = await prisma.backupJob.findUnique({ where: { id: j.id }, select: { format: true, downloadUrl: true, progressMeta: true } });
  if (row?.format !== 'snapshot' || !row.downloadUrl) throw new SkipError('changed');
  for (const key of [row.downloadUrl, ...jobObjectKeys(row).filter((k) => k.endsWith('.pim.zip.enc'))]) {
    if (!(await objectSize(key))) throw new Error(`${key} of the new backup is missing`);
  }
  await hold.lease.assertHeld();
  await dropZip(j, zipKey);
}

/** Deletes the ZIP and its index, then the row stops naming them. The row already is the verified incremental backup. */
async function dropZip(j: Job, zipKey: string): Promise<void> {
  const gone = [zipKey, indexKeyOf(zipKey)];
  for (const key of gone) {
    // no failure of the run: the other archives go on, and a later run asks again
    await deleteObject(key).catch((err: unknown) => { throw isRefusal(err) ? new SkipError('locked', null, { cause: err }) : err; });
  }
  const row = await prisma.backupJob.findUnique({ where: { id: j.id }, select: { progressMeta: true, downloadUrl: true } });
  if (!row) return;
  const extraKeys = jobObjectKeys(row).filter((k) => k !== row.downloadUrl && !gone.includes(k));
  await prisma.backupJob.updateMany({ where: { id: j.id, downloadUrl: row.downloadUrl }, data: { progressMeta: { ...metaOf(row), extraKeys } as never } });
}

/**
 * The archive stays a ZIP: index and pim archive of the attempt go. Stored contents stay for the collector.
 * Not without the lease: another import may have committed the same keys. The row names them, so nothing is forgotten.
 */
async function undo(j: Job, zipKey: string, keys: { index: string; pim: string }, hold: StoreHold): Promise<void> {
  try {
    await hold.lease.assertHeld();
    await deleteObject(keys.index); // first: a listed index must never lack its pim archive
    await hold.lease.assertHeld();
    await deleteObject(keys.pim);
    await hold.lease.assertHeld();
    await prisma.backupJob.updateMany({ where: { id: j.id, downloadUrl: zipKey }, data: { progressMeta: metaOf(j) as never } });
  } catch (err) {
    log.warn({ err, jobId: j.id }, 'Import: rest of an attempt not deleted — the backup still names it');
  }
}

/** A full backup whose mailboxes are all taken over is shown as an incremental run. */
async function finishMaster(id: string | null): Promise<void> {
  if (!id) return;
  const master = await prisma.backupJob.findUnique({ where: { id }, select: { progressMeta: true } });
  const parts = await prisma.backupJob.findMany({ where: { parentJobId: id, status: 'COMPLETED', downloadUrl: { not: null } }, select: { format: true, sizeBytes: true, logicalBytes: true } });
  if (!parts.length || parts.some((p) => p.format !== 'snapshot')) return;
  const sum = (pick: (p: (typeof parts)[number]) => bigint | null): bigint => parts.reduce((n, p) => n + (pick(p) ?? 0n), 0n);
  await prisma.backupJob.updateMany({ where: { id }, data: { format: 'snapshot', sizeBytes: sum((p) => p.sizeBytes), logicalBytes: sum((p) => p.logicalBytes), progressMeta: { ...(master ? metaOf(master) : {}), importedAt: new Date().toISOString() } as never } });
}

// ── dry run ──────────────────────────────────────────────────────────────────

interface Estimate { stored: Set<string> }
/** Packed size of one message in an index, for archives that have none yet. */
const INDEX_ROW_BYTES = 200;

/** What the import of this archive would free; reads its directory and manifest only. `unknown` = bytes that may already be in the store. */
async function estimate(j: Job, scope: Scope, store: BackupStore, seen: Estimate, now: Date): Promise<{ before: number; written: number; unknown: number }> {
  const zipKey = leftoverZip(j) ?? j.downloadUrl!;
  const own = j.format === 'snapshot';
  if (own) await assertDeletableZip(j, zipKey);
  const size = own ? (await objectSize(zipKey)) ?? 0 : await assertEligible(j, scope, now);
  const before = size + ((await objectSize(indexKeyOf(zipKey))) ?? 0);
  if (own) return { before, written: 0, unknown: 0 };
  const src = await openPlainRange(zipKey, 1024 * 1024);
  const zip = await openZipSource({ size: src.size, read: (o, n) => src.read(o, n), close: async () => undefined });
  const manifest = await readManifest(zip);
  if (manifest?.caseReference) throw new SkipError('case-reference');
  const nameOf = objectNamer(store.keyring.current);
  const overhead = OBJECT_HEADER_LENGTH + HEADER_LENGTH + TAG_LENGTH;
  let written = 0;
  let unknown = 0;
  for (const e of zip.entries.filter(isPlainEntry)) {
    const file = e.name.startsWith(TASK_FILES_PREFIX);
    const sha256 = file ? e.name.slice(TASK_FILES_PREFIX.length) : isMailEntry(e.name) ? manifest?.lookup.get(e.name)?.sha256 : null;
    if (sha256 === null) { written += e.compressedSize; continue; } // pim archive
    if (sha256 === undefined) { unknown += e.compressedSize + overhead; continue; }
    const key = nameOf(sha256);
    if (seen.stored.has(key)) continue;
    seen.stored.add(key);
    written += e.compressedSize + overhead;
  }
  // the index of the ZIP goes and a similar one comes
  return { before, written: written + (before - size || zip.entries.length * INDEX_ROW_BYTES), unknown };
}

// ── runs ─────────────────────────────────────────────────────────────────────

export interface ImportOptions {
  triggeredBy: string;
  /** The admin who started it (audit rows). */
  actorId?: string;
  dryRun: boolean;
  /** Set when a run goes on by itself: what the admin agreed to. */
  scope?: Scope;
  /** Called after a run that took archives over. */
  onImported?: () => Promise<unknown>;
  pollMs?: number;
}

async function audit(action: string, targetId: string, actorId: string | undefined, changes: Record<string, unknown>, error?: string): Promise<void> {
  try {
    const actor = actorId ? await prisma.user.findUnique({ where: { id: actorId }, select: { email: true } }).catch(() => null) : null;
    const row = {
      ...(actorId ? { actorId } : {}), actorEmail: actor?.email ?? 'System', action, targetType: 'backup', targetId, changes: changes as never,
      success: !error, ...(error ? { errorMsg: error } : {}),
    };
    await prisma.auditLog.create({ data: row });
  } catch (err) {
    log.error({ err, action, targetId }, 'Import not audited');
  }
}

async function stopRequested(runId: string): Promise<boolean> {
  const run = await prisma.backupStoreRun.findUnique({ where: { id: runId }, select: { status: true, errorMsg: true } });
  return run?.status !== 'RUNNING' || run.errorMsg === STOP;
}

/** Waits while a backup runs, a restore reads this archive or the daily collector wants the store; true = an admin asked to stop. */
async function giveWay(runId: string, j: Job, pollMs: number): Promise<boolean> {
  for (;;) {
    if (await stopRequested(runId)) return true;
    const busy = await prisma.backupJob.findFirst({ where: { status: { in: [...RUNNING_STATUSES] }, scope: { notIn: NO_BACKUP_SCOPES } }, select: { id: true } });
    if (!busy && !(await isRead(leftoverZip(j) ?? j.downloadUrl!)) && !(await lockHeld('gc-wanted'))) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function scopeNow(now: Date): Promise<Scope> {
  const switched = await prisma.backupSchedule.findMany({ where: { format: 'snapshot' }, select: { id: true } });
  return { asOf: now, schedules: [null, ...switched.map((s) => s.id)] };
}

/** Starts the import (or its dry run) in the background; null = one runs already. */
export async function startImport(store: BackupStore, o: ImportOptions): Promise<{ runId: string; done: Promise<ImportProgress> } | null> {
  const claim = await claimOne(o.dryRun ? 'import-dry' : 'import');
  if (!claim) return null;
  const startedAt = new Date();
  let runId: string;
  let p: ImportProgress;
  let scope: Scope;
  try {
    // the lock is ours: a row that still says RUNNING belongs to a process that is gone
    await prisma.backupStoreRun.updateMany({ where: { kind: 'import', dryRun: o.dryRun, status: 'RUNNING', errorMsg: STOP }, data: { status: 'ABORTED', finishedAt: startedAt } });
    await prisma.backupStoreRun.updateMany({ where: { kind: 'import', dryRun: o.dryRun, status: 'RUNNING' }, data: { status: 'FAILED', finishedAt: startedAt, errorMsg: 'Der Dienst wurde währenddessen beendet' } });
    scope = o.scope ?? await scopeNow(startedAt);
    const last = await prisma.backupStoreRun.findFirst({ where: { kind: 'import', dryRun: false }, orderBy: { startedAt: 'desc' }, select: { progress: true } });
    p = {
      asOf: scope.asOf.toISOString(), schedules: scope.schedules, done: 0, total: 0, imported: 0, bytesBefore: 0, bytesFreed: 0,
      skipped: {}, items: [], pending: 0, failed: (last?.progress as Partial<ImportProgress> | null | undefined)?.failed ?? [], current: null, beatAt: startedAt.toISOString(),
    };
    runId = (await prisma.backupStoreRun.create({ data: { kind: 'import', status: 'RUNNING', dryRun: o.dryRun, triggeredBy: o.triggeredBy, startedAt, progress: p as never }, select: { id: true } })).id;
  } catch (err) {
    await claim.release();
    throw err;
  }
  if (!o.dryRun) await audit('backup.import.start', runId, o.actorId, { triggeredBy: o.triggeredBy });
  const save = async (): Promise<void> => {
    p.beatAt = new Date().toISOString();
    await prisma.backupStoreRun.updateMany({ where: { id: runId, status: 'RUNNING' }, data: { progress: { ...p } as never } }).catch(() => undefined);
  };

  const pollMs = o.pollMs ?? GIVE_WAY_POLL_MS;
  /** Counts and lists an archive that stays, or a ZIP that stays next to its new backup (`left`). */
  const keep = (j: Job, email: string | null, skip: SkipError, left: boolean): string | undefined => {
    if (!left) p.skipped[skip.reason] = (p.skipped[skip.reason] ?? 0) + 1;
    if (left || PENDING.includes(skip.reason)) p.pending++;
    const detail = skip.cause instanceof Error ? skip.cause.message.slice(0, 300) : undefined;
    if (p.items.length < MAX_ITEMS) {
      p.items.push({ jobId: j.id, email, createdAt: j.createdAt.toISOString(), reason: skip.reason, ...(skip.until ? { until: skip.until.toISOString() } : {}), ...(detail ? { detail } : {}) });
    }
    return detail;
  };

  const work = async (): Promise<string | null> => {
    const list = await candidates(scope, p.failed);
    p.total = list.length;
    const seen: Estimate = { stored: new Set() };
    if (o.dryRun) for await (const obj of store.io.list(OBJECTS_PREFIX)) if (obj.size > HEADER_LENGTH) seen.stored.add(obj.key);
    let failures = 0;
    let unknownBytes = 0;
    let lastError = '';
    for (const j of list) {
      if (!o.dryRun && await giveWay(runId, j, pollMs)) return STOP;
      await claim.assertHeld();
      const email = emailOf(j);
      p.current = email ?? j.id;
      await save(); // the collector sees the archive in work before the store is touched
      let result: ArchiveResult | null = null;
      try {
        if (o.dryRun) {
          const e = await estimate(j, scope, store, seen, startedAt);
          p.bytesBefore += e.before;
          p.bytesFreed += e.before - e.written;
          unknownBytes += e.unknown;
        } else {
          const held = await holdStore(store, () => undefined);
          // both: the lease can be newer than a loss of the claim, and then another import works on the same archives
          const hold: StoreHold = { ...held, lease: { ...held.lease, assertHeld: async () => { await claim.assertHeld(); await held.lease.assertHeld(); } } };
          try { result = await importArchive(j, scope, store, hold, new Date(), pollMs); } finally { await held.lease.release(); }
          p.failed = p.failed.filter((id) => id !== j.id);
          p.bytesBefore += result.bytesBefore;
          p.bytesFreed += (result.kept ? 0 : result.bytesBefore) - result.bytesWritten;
          if (result.kept) keep(j, email, result.kept, true);
        }
        p.imported++;
        failures = 0;
      } catch (err) {
        const skip = asSkip(err);
        const detail = keep(j, email, skip, j.format === 'snapshot');
        if (skip.reason === 'failed' || skip.reason === 'damaged') {
          log.warn({ err: skip.cause, jobId: j.id, reason: skip.reason }, 'Old backup not taken over — its ZIP stays');
          if (!o.dryRun) await audit('backup.import.archive', j.id, o.actorId, { runId, mailbox: email, bytesBefore: Number(j.sizeBytes ?? 0n), bytesWritten: 0, result: skip.reason }, detail ?? skip.reason);
        }
        failures = skip.reason === 'failed' ? failures + 1 : 0;
        if (!o.dryRun) p.failed = [...p.failed.filter((id) => id !== j.id), ...(skip.reason === 'failed' ? [j.id] : [])];
        lastError = detail ?? '';
      }
      if (result) {
        await audit('backup.import.archive', j.id, o.actorId, {
          runId, mailbox: email, bytesBefore: result.bytesBefore, bytesWritten: result.bytesWritten, result: 'imported', ...(result.kept ? { zipKept: result.kept.reason } : {}),
        });
      }
      p.done++;
      p.current = null;
      if (o.dryRun) p.bytesFreedMin = Math.max(0, p.bytesFreed - unknownBytes);
      await save();
      if (failures >= MAX_FAILURES) return `${failures} Sicherungen nacheinander konnten nicht übernommen werden: ${lastError}`;
    }
    return await stopRequested(runId) ? STOP : null;
  };

  const beat = setInterval(() => { void save(); }, LEASE_TTL_MS / 3);
  beat.unref();
  const done = work().catch((err: unknown) => {
    log.error({ err, runId }, 'Import of old backups ended early');
    return err instanceof Error ? err.message : String(err);
  }).then(async (problem) => {
    clearInterval(beat);
    p.current = null;
    await claim.release(); // before the row says finished: whoever waits for it can start the next one
    const stopped = problem === STOP;
    await prisma.backupStoreRun.update({
      where: { id: runId },
      data: { status: stopped ? 'ABORTED' : problem ? 'FAILED' : 'COMPLETED', finishedAt: new Date(), errorMsg: stopped ? null : problem, progress: { ...p } as never },
    }).catch((err: unknown) => log.error({ err, runId }, 'Result of an import not recorded'));
    log.info({ runId, dryRun: o.dryRun, imported: p.imported, skipped: p.skipped, bytesFreed: p.bytesFreed, problem }, 'Import of old backups finished');
    if (!o.dryRun && p.imported) await o.onImported?.();
    return p;
  });
  return { runId, done };
}

/** Asks the running import to end after its current archive; false = none runs. */
export async function stopImport(actorId: string): Promise<boolean> {
  const run = await prisma.backupStoreRun.findFirst({ where: { kind: 'import', dryRun: false, status: 'RUNNING' }, orderBy: { startedAt: 'desc' }, select: { id: true } });
  if (!run) return false;
  const { count } = await prisma.backupStoreRun.updateMany({ where: { id: run.id, status: 'RUNNING' }, data: { errorMsg: STOP } });
  if (count) await audit('backup.import.stop', run.id, actorId, {});
  return count > 0;
}

/**
 * Goes on with an import that was interrupted or that left archives for later (ZIP files the storage did not delete, failed ones), within
 * what the admin agreed to. Never after an admin stopped it, and never on its own.
 */
export async function resumeImport(store: BackupStore, o: Pick<ImportOptions, 'onImported' | 'pollMs'> = {}): Promise<{ runId: string; done: Promise<ImportProgress> } | null> {
  await liveStoreRuns(); // closes the row of a dead one: what still says RUNNING is alive, also when Redis lost its lock
  const last = await prisma.backupStoreRun.findFirst({ where: { kind: 'import', dryRun: false }, orderBy: { startedAt: 'desc' }, select: { status: true, errorMsg: true, progress: true } });
  const p = last?.progress as Partial<ImportProgress> | null | undefined;
  if (!last || last.status === 'RUNNING' || last.status === 'ABORTED' || last.errorMsg === STOP || !p?.asOf || !Array.isArray(p.schedules)) return null;
  if (last.status === 'COMPLETED' && !p.pending) return null;
  return startImport(store, { ...o, triggeredBy: 'CRON', dryRun: false, scope: { asOf: new Date(p.asOf), schedules: p.schedules } });
}

/** An old backup is there that an import could take over; by its rows only, the dry run looks closer. What an import left behind is in its `pending`. */
async function hasImportable(): Promise<boolean> {
  const { schedules } = await scopeNow(new Date());
  const copies = (await prisma.backupSchedule.findMany({ where: { secondCopy: true }, select: { id: true } })).map((s) => s.id);
  return await prisma.backupJob.findFirst({
    where: {
      scope: 'user', status: 'COMPLETED', downloadUrl: { not: null }, format: 'zip', caseReference: null,
      OR: [{ scheduleId: null }, { scheduleId: { in: schedules.filter((id): id is string => id !== null && !copies.includes(id)) } }],
    },
    select: { id: true },
  }) !== null;
}

/** `GET /store/import`: the newest run, the newest dry run, and whether there is anything to take over. */
export async function importState() {
  const newest = async (dryRun: boolean) => {
    const r = await prisma.backupStoreRun.findFirst({ where: { kind: 'import', dryRun }, orderBy: { startedAt: 'desc' } });
    if (!r) return null;
    const { asOf: _a, schedules: _s, beatAt: _b, failed: _f, ...progress } = (r.progress ?? {}) as unknown as ImportProgress;
    const stopping = r.status === 'RUNNING' && r.errorMsg === STOP;
    return { id: r.id, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt, triggeredBy: r.triggeredBy, stopping, errorMsg: r.errorMsg === STOP ? null : r.errorMsg, ...progress };
  };
  const [run, dryRun, available] = await Promise.all([newest(false), newest(true), hasImportable()]);
  return { run, dryRun, available };
}
