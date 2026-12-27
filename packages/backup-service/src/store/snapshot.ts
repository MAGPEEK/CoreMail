/**
 * Incremental backup of one mailbox into the deduplicated store (format "snapshot",
 * docs/plans/backup-incremental.md section C). A message whose content the store already
 * holds is only listed in the run's index; new content is hashed, packed, encrypted and
 * stored once. Nothing in `objects/` is ever deleted here. The index is written last: a
 * run that stops earlier leaves objects a later run reuses, but no snapshot. The caller holds
 * a lease of the store (store/lease.ts), which keeps the collector away until then.
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { prisma, loadRawMessage, type RawSourceMessage } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { HEADER_LENGTH } from '../crypto/backup-crypto.js';
import { exportZip } from '../export/zip.js';
import { folderMessages, indexHeadOf, internalDateOf, nothingReadable, skippedNote, uniqueFolderSegment } from '../export/mbox.js';
import { readIndexRows, writeSnapshotIndex, type CatalogueRow } from '../catalogue/index-file.js';
import { restoreTempDir } from '../restore/job.js';
import { encodeObject, objectNamer, PENDING_KEY, PIM_SUFFIX, REPAIR_KEY, SNAPSHOT_SUFFIX } from './object-codec.js';
import { objectReader, readWorkList, seal, sha256Of, type BackupStore } from './io.js';
import { shareStore, StoreBusyError, WAIT_MS, type Lease } from './lease.js';
import { collectorActive } from './runs.js';
import { lockCovers, type ObjectLock, type ObjectLockMode, type snapshotLocks } from '../upload/object-lock.js';
import { openSnapshot } from './snapshot-read.js';

const log = createLogger('backup:snapshot');

/** Object Lock is switched on, but the bucket cannot lock: no backup rather than an unprotected one. */
export class SnapshotRefusedError extends Error {
  constructor() {
    super('Die Objektsperre (Object Lock) ist eingeschaltet, aber der Backup-Bucket unterstützt sie nicht oder ist nicht erreichbar — die inkrementelle Sicherung wird nicht ausgeführt');
    this.name = 'SnapshotRefusedError';
  }
}

/** Index and pim key of a mailbox's part of a run, from the key its ZIP would have had (or has, when it is imported). */
export function snapshotKeys(zipKey: string): { index: string; pim: string } {
  const base = zipKey.replace(/\.zip(\.enc)?$/, '');
  return { index: `${base}${SNAPSHOT_SUFFIX}`, pim: `${base}${PIM_SUFFIX}` };
}

const RAW_KEY_RE = /^raw\/[0-9a-f]{2}\/([0-9a-f]{64})\.eml$/;

/** Messages read and uploaded at the same time (BACKUP_UPLOAD_CONCURRENCY, 1–64). */
export function uploadConcurrency(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env['BACKUP_UPLOAD_CONCURRENCY']);
  return Number.isInteger(n) && n >= 1 && n <= 64 ? n : 8;
}

export interface SnapshotTarget { mailboxId: string; userId: string | null; email: string }

export interface SnapshotResult {
  indexKey: string;
  /** null = the mailbox has nothing but mail (shared mailbox). */
  pimKey: string | null;
  messages: number;
  logicalBytes: number;
  newObjects: number;
  /** Bytes this run wrote (objects + pim archive + index). */
  bytesWritten: number;
  /** The part of them that goes away with the backup (pim archive + index); objects stay. */
  ownBytes: number;
  /** SHA-256 of the index file before encryption. */
  indexSha256: string;
  /** Messages that could not be read and are not in the backup. */
  skipped: number;
  warnings: string[];
}

/**
 * The hashes the newest completed snapshot of this mailbox lists, or an empty set. Only
 * saves existence checks: a hash that is not in the set is looked up in the store. Empty
 * unless the newest store check started after that snapshot was complete and found nothing
 * missing or damaged, so an object that got lost is noticed and stored again. With `lock` (what the
 * objects of the new backup need) also empty unless that snapshot already locked them as long and as
 * strictly: the first backup of a lock period then extends every object it lists.
 */
export async function knownFromPrevious(t: SnapshotTarget, store: BackupStore, lock?: ObjectLock): Promise<Set<string>> {
  try {
    const check = await prisma.backupStoreRun.findFirst({
      where: { kind: 'check', objectsMissing: { not: null } }, orderBy: { startedAt: 'desc' }, select: { startedAt: true, objectsMissing: true, objectsDamaged: true },
    });
    if (!check || check.objectsMissing || check.objectsDamaged) return new Set();
    const prev = await prisma.backupJob.findFirst({
      where: { format: 'snapshot', scope: 'user', status: 'COMPLETED', downloadUrl: { not: null }, progressMeta: { path: ['mailboxId'], equals: t.mailboxId } },
      orderBy: { createdAt: 'desc' },
      select: { downloadUrl: true, completedAt: true, progressMeta: true },
    });
    // an imported backup keeps its old date, but its objects are in the store only since the import
    const importedAt = (prev?.progressMeta as { importedAt?: string } | null | undefined)?.importedAt;
    if (!prev?.downloadUrl || !prev.completedAt || check.startedAt < (importedAt ? new Date(importedAt) : prev.completedAt)) return new Set();
    const dir = await restoreTempDir();
    try {
      const { path, header } = await openSnapshot(prev.downloadUrl, store, dir);
      // after a key change nothing is in the new key's part of the store yet
      if (header.mailboxId !== t.mailboxId || header.keyId !== store.keyring.current.id.toString('hex')) return new Set();
      if (lock && !lockCovers(header.lock && { mode: header.lock.mode as ObjectLockMode, until: new Date(header.lock.until) }, lock)) return new Set();
      const known = new Set(header.files);
      for await (const row of readIndexRows(path)) known.add(row.sha256);
      return known;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (err) {
    log.warn({ err, mailboxId: t.mailboxId }, 'Previous snapshot unreadable — every message is checked against the store');
    return new Set();
  }
}

/**
 * Object keys a backup must store again although they exist: those the collector may delete next
 * (no backup lists them yet; a new copy starts their waiting time again) and damaged ones. The value
 * turns true when the run stored it.
 */
export async function objectsToRenew(store: BackupStore): Promise<Map<string, boolean>> {
  const lists = await Promise.all([PENDING_KEY, REPAIR_KEY].map((key) => readWorkList(store, key)));
  return new Map(lists.flatMap((l) => Object.keys(l ?? {}).map((key) => [key, false] as const)));
}

/** A run's hold on the store, for all its mailboxes, and the objects it must store again (read after the lease: the list no longer changes). */
export interface StoreHold { lease: Lease; renew: Map<string, boolean> }

const HOLD_POLL_MS = 2_000;

/** Waits for the collector: for its lock, and for its row in the database should Redis have lost the lock. */
export async function holdStore(store: BackupStore, onWait: () => unknown): Promise<StoreHold> {
  for (const until = Date.now() + WAIT_MS; ;) {
    const lease = await shareStore({ onWait });
    try {
      if (!(await collectorActive())) return { lease, renew: await objectsToRenew(store) };
    } catch (err) {
      await lease.release();
      throw err;
    }
    await lease.release();
    if (Date.now() >= until) throw new StoreBusyError();
    await onWait();
    await new Promise((r) => setTimeout(r, HOLD_POLL_MS));
  }
}

/** The message (or attachment) itself could not be read: it is left out. Anything else fails the backup of the mailbox. */
class SourceError extends Error {}

export async function runMailboxSnapshot(
  t: SnapshotTarget, keys: { index: string; pim: string }, store: BackupStore,
  opts: {
    known?: ReadonlySet<string>; caseReference?: string | null; concurrency?: number;
    /** Called before the first of the backup's own objects is stored; an error stops the backup. */
    beforeCommit?: () => Promise<void>;
    /** Object keys to store again even if present (objectsToRenew), shared by the mailboxes of a run. */
    renew?: Map<string, boolean>;
    /** Asked right before the index is stored: a backup that lost the store must not appear. */
    lease?: Pick<Lease, 'assertHeld'>;
    created?: Date;
    /** Object Lock of this backup, computed from the same `created` (snapshotLocks); null = none. */
    locks?: ReturnType<typeof snapshotLocks> | null;
  } = {},
): Promise<SnapshotResult> {
  const { io, keyring } = store;
  const created = opts.created ?? new Date();
  const locks = opts.locks ?? null;
  const nameOf = objectNamer(keyring.current);
  const known = opts.known ?? new Set<string>();
  const renew = opts.renew ?? new Map<string, boolean>();
  /** Can the backup rely on this object? With Object Lock only when it is locked long enough; a lock that cannot be extended fails the backup. */
  const present = async (key: string): Promise<boolean> => {
    if (renew.get(key) === false) return false;
    const size = locks ? await io.extendLock(key, locks.objects) : await io.head(key);
    if (size === 'store-again') { renew.set(key, false); return false; }
    return (size ?? 0) > HEADER_LENGTH;
  };
  // shortcut: a message larger than 1 GB is not read back from the store, raise with the mail size limit
  const readBack = objectReader(io, keyring, keyring.current.id.toString('hex'), 1024 ** 3);
  const inFlight = new Map<string, Promise<{ sha256: string; size: number | null }>>();
  const warnings: string[] = [];
  let newObjects = 0;
  let newBytes = 0;
  let mismatched = 0;

  const upload = async (key: string, raw: Buffer): Promise<void> => {
    const sealed = await seal(await encodeObject(raw), keyring.current);
    await io.put(key, sealed, { lock: locks?.objects, ifAbsent: !renew.has(key) });
    if (renew.has(key)) renew.set(key, true);
    newObjects++;
    newBytes += sealed.length;
  };

  /**
   * Makes sure the content named `sha256` is in the store; one upload per hash and run.
   * `content()` is only called when it is not. Content that has another hash than its
   * name says (a damaged or replaced mail object) is stored under its real hash, which is
   * returned — a backup must not lose it, nor put it under a wrong name.
   */
  const ensureObject = (sha256: string, content: () => Promise<Buffer>): Promise<{ sha256: string; size: number | null }> => {
    if (known.has(sha256) && !renew.has(nameOf(sha256))) return Promise.resolve({ sha256, size: null });
    let p = inFlight.get(sha256);
    if (!p) {
      p = (async () => {
        const key = nameOf(sha256);
        if (await present(key)) return { sha256, size: null };
        const raw = await content().catch(async (err: unknown) => {
          // gone from the mail store, but perhaps intact in an object that only has to be renewed
          const copy = renew.has(key) ? await readBack(sha256).catch(() => null) : null;
          if (!copy) throw new SourceError('source unreadable', { cause: err });
          return copy;
        });
        const real = sha256Of(raw);
        if (real !== sha256) {
          mismatched++;
          log.warn({ mailboxId: t.mailboxId, sha256, real }, 'Snapshot: stored message differs from its content key — backed up as it is');
          // not through inFlight: two objects with swapped content would wait for each other
          if (!(await present(nameOf(real)))) await upload(nameOf(real), raw);
          return { sha256: real, size: raw.length };
        }
        await upload(key, raw);
        return { sha256, size: raw.length };
      })();
      inFlight.set(sha256, p);
    }
    return p;
  };

  // shortcut: rows in memory like the ZIP export (about 1 KB per message), a spool file if mailboxes grow past ~1M messages
  const rows: CatalogueRow[] = [];
  let logicalBytes = 0;
  let skipped = 0;
  const concurrency = opts.concurrency ?? uploadConcurrency();

  type Row = Parameters<typeof indexHeadOf>[0];
  const backupOne = async (msg: Row, folder: string, segment: string): Promise<CatalogueRow | null> => {
    try {
      const load = (): Promise<Buffer> => loadRawMessage(msg as unknown as RawSourceMessage, { persist: false });
      const named = RAW_KEY_RE.exec(msg.storagePath ?? '')?.[1];
      let stored: { sha256: string; size: number | null };
      if (named) {
        stored = await ensureObject(named, load);
      } else {
        // legacy row without a content-addressed raw object: rebuilt, hashed, never persisted
        const raw = await load().catch((err: unknown) => { throw new SourceError('source unreadable', { cause: err }); });
        stored = { ...(await ensureObject(sha256Of(raw), async () => raw)), size: raw.length };
      }
      return {
        ...indexHeadOf(msg), path: `mail/${segment}/${msg.uid}.eml`, folder, flags: Array.isArray(msg.flags) ? msg.flags : [],
        internalDate: internalDateOf(msg), date: new Date(msg.date), size: stored.size ?? msg.rawSize, sha256: stored.sha256,
      };
    } catch (err) {
      if (!(err instanceof SourceError)) throw err;
      skipped++;
      log.error({ err, messageId: msg.id }, 'Snapshot: raw message unavailable — skipped');
      return null;
    }
  };

  const folders = await prisma.folder.findMany({ where: { mailboxId: t.mailboxId }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
  const segments = new Set<string>();
  for (const f of folders) {
    const segment = uniqueFolderSegment(segments, f.name);
    let batch: Row[] = [];
    const flush = async (): Promise<void> => {
      for (const row of await Promise.all(batch.map((m) => backupOne(m, f.name, segment)))) {
        if (!row) continue;
        rows.push(row);
        logicalBytes += row.size;
      }
      batch = [];
    };
    for await (const msg of folderMessages(f.id)) {
      batch.push(msg);
      if (batch.length >= concurrency) await flush();
    }
    await flush();
  }
  if (skipped && !rows.length) throw nothingReadable(skipped);
  await opts.beforeCommit?.();

  const dir = await restoreTempDir();
  try {
    // everything that is not mail: one small archive per run (task attachments go into the store)
    const files: string[] = [];
    let pim: { sha256: string; size: number } | null = null;
    let ownBytes = 0;
    if (t.userId) {
      const path = join(dir, 'pim.zip');
      await exportZip(t.userId, null, path, t.mailboxId, {
        caseReference: opts.caseReference ?? null,
        pimOnly: {
          async storeFile(sha256, bytes) {
            // the task names the attachment by this hash: other bytes could never be restored
            if (sha256Of(bytes) !== sha256) { warnings.push('Ein Aufgabenanhang ist beschädigt — nicht in dieser Sicherung'); return; }
            await ensureObject(sha256, async () => bytes);
            files.push(sha256);
          },
        },
      });
      const plain = await readFile(path);
      pim = { sha256: sha256Of(plain), size: plain.length };
      const sealed = await seal(plain, keyring.current);
      await io.put(keys.pim, sealed, { lock: locks?.run });
      ownBytes += sealed.length;
    }
    if (skipped) warnings.push(skippedNote(skipped));
    if (mismatched) warnings.push(`${mismatched} Nachricht(en) stimmen nicht mit ihrem Inhaltsschlüssel überein — so gesichert, wie sie gespeichert sind`);

    const path = join(dir, 'index.ndjson.gz');
    await writeSnapshotIndex(path, {
      archiveKey: keys.index, created: created.toISOString(), mailboxId: t.mailboxId, userId: t.userId, owner: t.email, skipped,
      keyId: keyring.current.id.toString('hex'), pim, files, totals: { messages: rows.length, logicalBytes, newObjects, newBytes },
      caseReference: opts.caseReference ?? null, warnings, ...(locks ? { lock: { mode: locks.objects.mode, until: locks.objects.until.toISOString() } } : {}),
    }, folders.map((f) => f.name), rows);
    const index = await readFile(path);
    const sealed = await seal(index, keyring.current);
    // the collector had its eye on these: an index must never name one that is not there
    const watched = [...new Set([...files, ...rows.map((r) => r.sha256)].map(nameOf))].filter((key) => renew.has(key));
    for (let i = 0; i < watched.length; i += concurrency) {
      await Promise.all(watched.slice(i, i + concurrency).map(async (key) => {
        if (((await io.head(key)) ?? 0) <= HEADER_LENGTH) throw new Error(`Ein Objekt der Sicherung ist aus dem Backup-Speicher verschwunden: ${key}`);
      }));
    }
    await opts.lease?.assertHeld();
    await io.put(keys.index, sealed, { lock: locks?.run }); // the commit of this snapshot
    ownBytes += sealed.length;
    return {
      indexKey: keys.index, pimKey: pim ? keys.pim : null, messages: rows.length, logicalBytes, newObjects,
      bytesWritten: newBytes + ownBytes, ownBytes, indexSha256: sha256Of(index), skipped, warnings,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
