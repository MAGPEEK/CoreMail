/**
 * Collector of the deduplicated backup store (docs/plans/backup-incremental.md section D) — the
 * only code that deletes objects many backups may share. An object goes only when all of this holds:
 *  - every index in the bucket was read completely and none lists it,
 *  - an earlier pass, at least the waiting time ago, already found it unlisted, and so did every pass since,
 *  - it was last stored before that pass (so it is itself older than the waiting time), also right before the delete,
 *  - the pass is the only user of the store (store/lease.ts) and stays below the brake,
 *  - no Object Lock protects it.
 * Anything unclear ends the pass without deleting. Results are `BackupStoreRun` rows (kind "gc")
 * and one audit row per pass. On a bucket with Object Lock an object goes with all its versions, and versions
 * replaced longer than the waiting time ago go too, once their own lock is over.
 *
 * No delete may arrive after a backup was let in, because that backup may have stored the object again.
 * So a delete without an answer ends the pass, whose lock is then left to expire (Lease.abandon) and whose
 * row blocks for the same time (store/runs.ts), should Redis have lost the lock.
 */
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { readIndexRows } from '../catalogue/index-file.js';
import { restoreTempDir } from '../restore/job.js';
import { RUNNING_STATUSES } from '../scheduler/job-progress.js';
import { BackupObjectLockedError } from '../upload/object-lock.js';
import { objectState } from './verify.js';
import { storeMovedAt, storePlace } from '../upload/s3.js';
import { LockLostError } from '../scheduler/locks.js';
import { OBJECTS_PREFIX, objectNamer, ownObjects, PENDING_KEY, REPAIR_KEY } from './object-codec.js';
import { DeleteUnansweredError, readWorkList, writeWorkList, type BackupStore } from './io.js';
import { claimOne, claimStore, LEASE_TTL_MS, type Lease } from './lease.js';
import { collectorActive, liveStoreRuns } from './runs.js';
import { openSnapshot } from './snapshot-read.js';

const log = createLogger('backup:store-gc');

const DAY_MS = 86_400_000;
const CONFIRM_MS = DAY_MS;
/** Deletes between two questions to Redis whether the store is still ours. */
const DELETE_BATCH = 20;
/** Keys whose replaced versions are looked at together: the current copy of each is read into memory. */
const VERSION_BATCH = 4;
/** Waits between the attempts to record a result: a row left RUNNING keeps everybody away until it counts as dead. */
const RECORD_RETRY_MS = [1_000, 5_000, 30_000, 120_000];

/** Backups wait 4 hours for a pass (store/lease.ts), so it stops looking at replaced versions after this time; the next one goes on. */
const VERSION_SWEEP_MS = 60 * 60_000;

export interface GcLimits { graceMs: number; maxDeletePercent: number; versionSweepMs?: number }

export function gcLimits(env: Record<string, string | undefined> = process.env): GcLimits {
  const int = (name: string, min: number, max: number, fallback: number): number => {
    const n = Number(env[name] || NaN);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  };
  return { graceMs: int('BACKUP_GC_GRACE_DAYS', 1, 365, 7) * DAY_MS, maxDeletePercent: int('BACKUP_GC_MAX_DELETE_PERCENT', 1, 100, 20) };
}

export interface StoredObject { key: string; size: number; modified?: Date }

/**
 * Pure: which unlisted objects wait (`pending`, key → first seen unlisted) and which may go now.
 * The wait starts again when the first sighting is unreadable or in the future, or when the object
 * was stored again after it — so what is due is itself older than the waiting time. An object of unknown
 * age never goes.
 */
export function planSweep(
  objects: readonly StoredObject[], referenced: ReadonlySet<string>, before: Record<string, unknown>, now: number, graceMs: number,
): { pending: Record<string, number>; candidates: StoredObject[]; due: StoredObject[] } {
  const pending: Record<string, number> = {};
  const candidates: StoredObject[] = [];
  const due: StoredObject[] = [];
  for (const o of objects) {
    if (referenced.has(o.key)) continue;
    const modified = o.modified?.getTime() ?? NaN;
    const seen = before[o.key];
    const since = typeof seen === 'number' && seen <= now && modified <= seen ? seen : now;
    pending[o.key] = since;
    candidates.push(o);
    if (now - since >= graceMs) due.push(o);
  }
  return { pending, candidates, due };
}

/** Pure: more deletes in one pass than the limit (or an admin's confirmed number) allow. */
export function brakes(due: number, total: number, maxDeletePercent: number, confirmed = 0): boolean {
  return due > Math.max(confirmed, (total * maxDeletePercent) / 100);
}

/** The pass ended without deleting (anything more); the message is for the admin. */
export class GcAbortError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'GcAbortError'; }
}

/** The pass was not started at all. */
export class GcRefusedError extends Error {
  constructor(readonly code: 'STORE_OBJECT_LOCK' | 'STORE_BUSY' | 'GC_CONFIRM_INVALID', message: string) { super(message); this.name = 'GcRefusedError'; }
}

export interface GcResult {
  objectsTotal: number;
  /** Objects named with a configured key: only these are judged, and the brake counts them. */
  ownObjects: number;
  bytesTotal: number;
  objectsReferenced: number;
  snapshots: number;
  /** Unlisted now. */
  candidates: number;
  candidateBytes: number;
  /** Candidates whose waiting time is over and that no Object Lock protects. */
  due: number;
  dueBytes: number;
  deleted: number;
  deletedBytes: number;
  /** Waiting time over, but protected by Object Lock: a later pass takes them. */
  locked: number;
  /** Replaced versions of objects and work lists deleted (bucket with Object Lock). */
  versions: number;
  versionBytes: number;
  /** Object the look at replaced versions got to when its time was over; null = it came to the end. */
  versionCursor: string | null;
  /** Stored again or gone since the listing: left alone. */
  changed: number;
  /** Delete failed; a later pass tries again. */
  failed: number;
  /** Those of them the store may still carry out. */
  unanswered: number;
  braked: boolean;
  /** Hash of everything the indexes list; a confirmation holds only while it is the same. */
  indexDigest: string | null;
}

export const emptyGcResult = (): GcResult => ({
  objectsTotal: 0, ownObjects: 0, bytesTotal: 0, objectsReferenced: 0, snapshots: 0, candidates: 0, candidateBytes: 0, due: 0, dueBytes: 0,
  deleted: 0, deletedBytes: 0, locked: 0, versions: 0, versionBytes: 0, versionCursor: null, changed: 0, failed: 0, unanswered: 0, braked: false, indexDigest: null,
});

/** Object keys one index lists; throws unless it was read completely. */
async function listedBy(indexKey: string, store: BackupStore): Promise<string[]> {
  const dir = await restoreTempDir();
  try {
    const { path, header } = await openSnapshot(indexKey, store, dir);
    const key = store.keyring.keys.find((k) => k.id.toString('hex') === header.keyId);
    if (!key) throw new Error('backup key of the index is not configured');
    const nameOf = objectNamer(key);
    const keys = header.files.map(nameOf);
    let messages = 0;
    for await (const row of readIndexRows(path)) { keys.push(nameOf(row.sha256)); messages++; }
    if (messages !== header.totals.messages) throw new Error(`the index lists ${messages} of ${header.totals.messages} messages`);
    return keys;
  } catch (err) {
    throw new GcAbortError(`Index nicht lesbar: ${indexKey}`, { cause: err });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface Replaced { key: string; versions: Array<{ id: string; size: number }> }

export interface GcAccess {
  /**
   * Deletes one object unless it changed since it was listed (false). `mayDelete` is called right before
   * the delete is sent and throws when it must not be. BackupObjectLockedError for a locked object,
   * DeleteUnansweredError when the outcome is unknown; any other error = not deleted.
   */
  remove(o: StoredObject, mayDelete: () => void): Promise<boolean>;
  /** Is the object (or one version of it) locked now? Always false on a bucket without Object Lock. */
  locked(key: string, versionId?: string): Promise<boolean>;
  /**
   * Versions of the store's keys a newer one replaced before the time `before`; none on a bucket without
   * Object Lock. The work lists first, then the objects in key order, those after the key `after` only.
   */
  superseded(before: number, after: string | null): AsyncIterable<Replaced>;
  /** Deletes one of those versions (asked `locked` before; the storage refuses a locked one itself); errors like `remove`. */
  removeVersion(key: string, id: string, mayDelete: () => void): Promise<void>;
  /** Why nothing may be deleted at all; null = it may. */
  refusal(): Promise<string | null>;
}

/**
 * One pass. `lease` = the exclusive hold on the store; null = dry run: nothing is written or
 * deleted. `r` is filled step by step, so its numbers are right for a pass that broke off too.
 */
export async function collect(
  store: BackupStore, access: GcAccess, lease: Pick<Lease, 'assertHeld' | 'assertRecent'> | null, r: GcResult,
  opts: GcLimits & { confirmed?: Confirmed; now?: number },
): Promise<void> {
  const now = opts.now ?? Date.now();
  if (lease) { // first of all: a pass that breaks off hands the place on
    const last = await prisma.backupStoreRun.findFirst({ where: { kind: 'gc', dryRun: false, status: { not: 'RUNNING' } }, orderBy: { startedAt: 'desc' }, select: { progress: true } });
    r.versionCursor = (last?.progress as Partial<GcResult> | null | undefined)?.versionCursor ?? null;
  }
  // every backup the database knows must be in the listing: a shorter one is not the whole bucket
  const jobs = await prisma.backupJob.findMany({
    where: { format: 'snapshot', scope: 'user', status: 'COMPLETED', downloadUrl: { not: null } }, select: { downloadUrl: true, createdAt: true },
  });

  // the objects first: an index written after this listing can only name objects that are in it or newer
  // shortcut: all names in memory (about 200 MB per million objects), one name prefix at a time if stores grow past that
  const isOwn = ownObjects(store.keyring);
  const objects: StoredObject[] = [];
  for await (const o of store.io.list(OBJECTS_PREFIX)) {
    r.objectsTotal++;
    r.bytesTotal += o.size;
    if (isOwn(o.key)) objects.push(o); // foreign names and keys are not ours to judge
  }
  r.ownObjects = objects.length;

  const indexes = new Set(await store.io.indexKeys());
  // backups from before the storage was changed lie on the previous one unless they were copied over: they name nothing
  // here. Only a change that is confirmed and stored counts: while it is not known, every missing index stops the pass.
  const moved = await storePlace() === 'moved' ? storeMovedAt() : null;
  const absent = jobs.find((j) => !indexes.has(j.downloadUrl!) && !(moved && j.createdAt < moved));
  if (absent) throw new GcAbortError(`Der Index einer Sicherung fehlt im Backup-Speicher: ${absent.downloadUrl}`);
  const referenced = new Set<string>();
  const digest = createHash('sha256');
  for (const indexKey of [...indexes].sort()) {
    digest.update(`${indexKey}\n`);
    for (const key of await listedBy(indexKey, store)) { referenced.add(key); digest.update(`${key}\n`); }
    r.snapshots++;
    if (lease && r.snapshots % 100 === 0) await lease.assertHeld();
  }
  r.objectsReferenced = referenced.size;
  r.indexDigest = digest.digest('hex');
  if (opts.confirmed && opts.confirmed.indexDigest !== r.indexDigest) {
    throw new GcAbortError('Seit dem bestätigten Durchgang haben sich die Sicherungen geändert — bitte einen neuen Probelauf ansehen und bestätigen');
  }

  const plan = planSweep(objects, referenced, await readWorkList(store, PENDING_KEY) ?? {}, now, opts.graceMs);
  // what is still locked is not tried, and must not hold up the pass at the brake for as long as it is locked
  // shortcut: one request per locked object and pass; keep the lock dates in the list of pending objects if that gets slow
  const due: StoredObject[] = [];
  for (let i = 0; i < plan.due.length; i += DELETE_BATCH) {
    if (lease && i % (DELETE_BATCH * 10) === 0) await lease.assertHeld();
    await Promise.all(plan.due.slice(i, i + DELETE_BATCH).map(async (o) => {
      // a lock that cannot be read is no reason to call it locked: `remove` reads it again and reports the failure
      if (await access.locked(o.key).catch(() => false)) r.locked++; else due.push(o);
    }));
  }
  const sizeOf = (list: readonly StoredObject[]): number => list.reduce((n, o) => n + o.size, 0);
  Object.assign(r, { candidates: plan.candidates.length, candidateBytes: sizeOf(plan.candidates), due: due.length, dueBytes: sizeOf(due) });
  r.braked = brakes(r.due, r.ownObjects, opts.maxDeletePercent, opts.confirmed?.due);
  if (!lease) return;

  await lease.assertHeld();
  // before the first delete: backups store a listed object again instead of relying on it (snapshot.ts).
  // Names of deleted objects drop out in the next pass
  await writeWorkList(store, PENDING_KEY, plan.pending);
  if (r.braked) {
    throw new GcAbortError(`Der Durchgang würde ${r.due} von ${r.ownObjects} Objekten löschen — mehr als die erlaubten ${opts.maxDeletePercent} %. Es wurde nichts gelöscht; bitte prüfen und bestätigen`);
  }
  const refusal = await access.refusal(); // may have changed meanwhile
  if (refusal) throw new GcAbortError(refusal);
  const added = due.length ? (await store.io.indexKeys()).find((k) => !indexes.has(k)) : undefined;
  if (added) throw new GcAbortError(`Während des Durchgangs ist eine Sicherung dazugekommen: ${added}`);

  const mayDelete = (): void => lease.assertRecent();
  const deleteBatch = async <T extends { key: string }>(batch: readonly T[], one: (o: T) => Promise<void>): Promise<void> => {
    await lease.assertHeld();
    let lost: LockLostError | null = null;
    // every delete of the batch is answered (or given up) before the pass goes on or ends
    await Promise.all(batch.map(async (o) => {
      try {
        await one(o);
      } catch (err) {
        if (err instanceof BackupObjectLockedError) { r.locked++; return; }
        if (err instanceof LockLostError) { lost = err; return; }
        r.failed++;
        if (err instanceof DeleteUnansweredError) r.unanswered++;
        log.warn({ err, key: o.key }, 'Collector: object not deleted');
      }
    }));
    if (lost) throw lost;
    if (r.unanswered) throw new GcAbortError(`Der Backup-Speicher hat ${r.unanswered} Löschauftrag/-aufträge nicht beantwortet. Neue inkrementelle Sicherungen warten bis zu ${LEASE_TTL_MS / 60_000} Minuten`);
  };
  for (let i = 0; i < due.length; i += DELETE_BATCH) {
    await deleteBatch(due.slice(i, i + DELETE_BATCH), async (o) => {
      if (!(await access.remove(o, mayDelete))) { r.changed++; return; }
      r.deleted++;
      r.deletedBytes += o.size;
    });
  }

  const removeReplaced = async ({ key, versions }: Replaced): Promise<void> => {
    const isList = key === PENDING_KEY || key === REPAIR_KEY;
    if (!isList && !isOwn(key)) return;
    const free: Replaced['versions'] = [];
    for (const v of versions) if (!(await access.locked(key, v.id))) free.push(v);
    // an older version may be the only good copy: it goes only when the current one was read and is intact
    if (!free.length || (!isList && await objectState(store, key) !== 'ok')) return;
    for (const v of free) {
      await access.removeVersion(key, v.id, mayDelete);
      r.versions++;
      r.versionBytes += v.size;
    }
  };
  const sweepEnds = Date.now() + (opts.versionSweepMs ?? VERSION_SWEEP_MS);
  let batch: Replaced[] = [];
  const flush = async (): Promise<void> => {
    await deleteBatch(batch, removeReplaced);
    const last = batch.at(-1)!.key;
    if (last.startsWith(OBJECTS_PREFIX)) r.versionCursor = last;
    batch = [];
  };
  for await (const k of access.superseded(now - opts.graceMs, r.versionCursor)) {
    batch.push(k);
    if (batch.length < VERSION_BATCH) continue;
    await flush();
    if (Date.now() >= sweepEnds) return;
  }
  if (batch.length) await flush();
  r.versionCursor = null;
}

/** What an admin confirmed: at most this many deletes, for exactly these indexes. */
export interface Confirmed { due: number; indexDigest: string }

/**
 * The numbers an admin confirms with the id of a pass (dry run or stopped by the brake). Later dry runs
 * do not matter; a later real pass or incremental backup makes the numbers void.
 */
async function confirmedNumbers(runId: string): Promise<Confirmed> {
  const run = await prisma.backupStoreRun.findUnique({ where: { id: runId } });
  const p = run?.progress as Partial<GcResult> | null | undefined;
  if (run?.kind === 'gc' && run.finishedAt && Date.now() - run.finishedAt.getTime() < CONFIRM_MS
    && ((run.dryRun && run.status === 'COMPLETED') || p?.braked === true) && typeof p?.due === 'number' && typeof p.indexDigest === 'string') {
    const newest = await prisma.backupStoreRun.findFirst({ where: { kind: 'gc', dryRun: false }, orderBy: { startedAt: 'desc' }, select: { id: true, startedAt: true } });
    const backup = await prisma.backupJob.findFirst({ where: { format: 'snapshot', status: 'COMPLETED', completedAt: { gte: run.startedAt } }, select: { id: true } });
    if (!backup && (!newest || newest.id === runId || newest.startedAt < run.startedAt)) return { due: p.due, indexDigest: p.indexDigest };
  }
  throw new GcRefusedError('GC_CONFIRM_INVALID', 'Bestätigt werden kann nur ein Probelauf oder angehaltener Durchgang, höchstens 24 Stunden lang und nur, solange danach keine inkrementelle Sicherung und kein weiterer Durchgang gelaufen ist');
}

/** A job or check whose row says it uses the store — should its lease be gone, its row is still there. */
async function storeInUse(): Promise<boolean> {
  const running = { in: [...RUNNING_STATUSES] };
  return !!(await prisma.backupJob.findFirst({ where: { status: running, OR: [{ format: 'snapshot' }, { scope: 'restore' }] }, select: { id: true } }))
    || (await liveStoreRuns()).some((r) => !r.dryRun && !r.idle) || await collectorActive();
}

export interface GcOptions {
  triggeredBy: string;
  /** The admin behind a pass by hand (audit row). */
  actorId?: string;
  dryRun: boolean;
  /** Id of the pass whose numbers the admin confirmed. */
  confirm?: string;
  onProblem?: (summary: string) => unknown;
  limits?: GcLimits;
}

/**
 * Starts a pass in the background. GcRefusedError when it cannot start: unclear Object Lock, another user of
 * the store, or an id that confirms nothing.
 */
export async function startGc(store: BackupStore, access: GcAccess, o: GcOptions): Promise<{ runId: string; done: Promise<GcResult> }> {
  const refusal = await access.refusal();
  if (refusal) throw new GcRefusedError('STORE_OBJECT_LOCK', `${refusal} — der Speicher der inkrementellen Sicherungen wird nicht aufgeräumt`);
  const confirmed = o.confirm === undefined ? undefined : await confirmedNumbers(o.confirm);
  const busy = new GcRefusedError('STORE_BUSY', 'Der Sicherungsspeicher wird gerade benutzt (Sicherung, Prüfung, Wiederherstellung oder ein anderer Durchgang) — bitte später erneut versuchen');
  await liveStoreRuns(); // closes dead rows; once the lock is ours, a dead pass would look alive
  const lease = o.dryRun ? await claimOne('gc-dry') : await claimStore();
  if (!lease) throw busy;
  let runId: string;
  const startedAt = new Date();
  try {
    if (!o.dryRun && await storeInUse()) throw busy;
    runId = (await prisma.backupStoreRun.create({ data: { kind: 'gc', status: 'RUNNING', dryRun: o.dryRun, triggeredBy: o.triggeredBy, startedAt, progress: { beatAt: startedAt.toISOString() } }, select: { id: true } })).id;
  } catch (err) {
    await lease.release();
    throw err;
  }

  const done = (async () => {
    const r = emptyGcResult();
    let problem: string | null = null;
    let fence = {};
    const beat = setInterval(() => {
      prisma.backupStoreRun.updateMany({ where: { id: runId, status: 'RUNNING' }, data: { progress: { beatAt: new Date().toISOString() } } }).catch(() => undefined);
    }, LEASE_TTL_MS / 3);
    beat.unref();
    try {
      await collect(store, access, o.dryRun ? null : lease, r, { ...(o.limits ?? gcLimits()), ...(confirmed === undefined ? {} : { confirmed }) });
      if (r.failed) problem = `${r.failed} Objekt(e) konnten nicht gelöscht werden — der nächste Durchgang versucht es erneut`;
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
      log.error({ err, runId }, 'Collector pass ended early');
    } finally {
      clearInterval(beat);
      if (r.unanswered) {
        lease.abandon();
        fence = { fencedUntil: new Date(Date.now() + LEASE_TTL_MS).toISOString() };
      } else {
        await lease.release();
      }
    }
    const { objectsTotal, bytesTotal, objectsReferenced, deleted, deletedBytes, ...progress } = r;
    const data = {
      status: problem ? 'FAILED' as const : 'COMPLETED' as const, finishedAt: new Date(), errorMsg: problem, objectsTotal, bytesTotal: BigInt(bytesTotal), objectsReferenced,
      objectsDeleted: deleted, bytesDeleted: BigInt(deletedBytes), progress: { ...progress, ...fence },
    };
    for (let i = 0; ; i++) {
      try { await prisma.backupStoreRun.update({ where: { id: runId }, data }); break; } catch (err) {
        log.error({ err, runId, attempt: i + 1 }, 'Result of a collector pass not recorded');
        if (i >= RECORD_RETRY_MS.length) break; // counts as dead after a while (store/runs.ts)
        await new Promise((res) => setTimeout(res, RECORD_RETRY_MS[i]));
      }
    }
    await auditPass(runId, o, r, problem).catch((err: unknown) => log.error({ err, runId }, 'Collector pass not audited'));
    log.info({ runId, dryRun: o.dryRun, ...r, problem }, 'Collector pass finished');
    if (problem && !o.dryRun) await o.onProblem?.(problem);
    return r;
  })();
  return { runId, done };
}

async function auditPass(runId: string, o: GcOptions, r: GcResult, problem: string | null): Promise<void> {
  const actor = o.actorId ? await prisma.user.findUnique({ where: { id: o.actorId }, select: { email: true } }).catch(() => null) : null;
  const row = {
    ...(o.actorId ? { actorId: o.actorId } : {}), actorEmail: actor?.email ?? 'System', action: 'backup.store.gc', targetType: 'backup', targetId: runId,
    changes: {
      dryRun: o.dryRun, ...(o.confirm ? { confirmed: o.confirm } : {}), objects: r.objectsTotal, candidates: r.candidates, due: r.due,
      deleted: r.deleted, bytes: r.deletedBytes, locked: r.locked, ...(r.versions ? { versions: r.versions, versionBytes: r.versionBytes } : {}), changed: r.changed, failed: r.failed, ...(r.unanswered ? { unanswered: r.unanswered } : {}), ...(problem ? { aborted: problem } : {}),
    },
    success: !problem, ...(problem ? { errorMsg: problem } : {}),
  };
  await prisma.auditLog.create({ data: row });
}
