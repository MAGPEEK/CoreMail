/**
 * Structure check of the deduplicated backup store (level 1 of plan section E) and the
 * numbers of `GET /backup/admin/store`. Listing only, no object is downloaded: every index
 * of a kept snapshot is readable, and every object it lists exists with a size above the
 * frame header. Results are `BackupStoreRun` rows (kind "check").
 */
import { rm } from 'node:fs/promises';
import { prisma, rawContentKey } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { readIndexRows } from '../catalogue/index-file.js';
import { HEADER_LENGTH } from '../crypto/backup-crypto.js';
import { restoreTempDir } from '../restore/job.js';
import { OBJECTS_PREFIX, objectNamer, pimKeyOf, REPAIR_KEY } from './object-codec.js';
import { readWorkList, writeWorkList, type BackupStore } from './io.js';
import { claimOne, withStore } from './lease.js';
import { objectState } from './verify.js';
import { openSnapshot } from './snapshot-read.js';
import { storeMovedAt, storePlace } from '../upload/s3.js';

const log = createLogger('backup:store-check');

/** A check row still RUNNING after this time belongs to a process that is gone. */
const CHECK_STALE_MS = 6 * 60 * 60_000;

const SNAPSHOT_JOBS = { format: 'snapshot', scope: 'user', status: 'COMPLETED', downloadUrl: { not: null } } as const;
const runningCheck = () => ({ kind: { in: ['check', 'verify'] }, status: 'RUNNING' as const, startedAt: { gte: new Date(Date.now() - CHECK_STALE_MS) } }) satisfies Record<string, unknown>;

export interface StoreCheckResult {
  objectsTotal: number;
  bytesTotal: number;
  objectsReferenced: number;
  objectsMissing: number;
  objectsDamaged: number;
  snapshots: number;
  /** Indexes that could not be read (object gone, wrong key, damaged). */
  snapshotsUnreadable: number;
  /** Keys of the missing and damaged objects some index lists. */
  problems: string[];
  /** Per readable index: how many of its messages and attachments use such an object, by content hash. */
  affected: Map<string, Map<string, number>>;
}

/**
 * `indexKeys` = the index objects of every kept snapshot, read BEFORE this call: the
 * objects of a listed snapshot were all stored before the listing started. `isKept` is
 * asked for an index that cannot be read — it may have expired while the check ran.
 * `damaged` = objects whose content is known to be damaged (repair list).
 */
export async function checkStore(
  store: BackupStore, indexKeys: readonly string[], isKept: (indexKey: string) => Promise<boolean> = async () => true,
  damaged: ReadonlySet<string> = new Set(),
): Promise<StoreCheckResult> {
  // shortcut: names and sizes in memory (about 200 MB per million objects), one key-id/prefix at a time if stores grow past that
  const sizes = new Map<string, number>();
  let bytesTotal = 0;
  for await (const o of store.io.list(OBJECTS_PREFIX)) {
    sizes.set(o.key, o.size);
    bytesTotal += o.size;
  }
  const referenced = new Set<string>();
  const problems = new Set<string>();
  const affected = new Map<string, Map<string, number>>();
  const r = { objectsMissing: 0, objectsDamaged: 0, snapshots: 0, snapshotsUnreadable: 0 };
  for (const indexKey of indexKeys) {
    const dir = await restoreTempDir();
    try {
      const { path, header } = await openSnapshot(indexKey, store, dir);
      const key = store.keyring.keys.find((k) => k.id.toString('hex') === header.keyId);
      if (!key) throw new Error('backup key of the snapshot is not configured');
      const nameOf = objectNamer(key);
      const lost = new Map<string, number>();
      const reference = (sha256: string): void => {
        const objectKey = nameOf(sha256);
        if (!referenced.has(objectKey)) {
          referenced.add(objectKey);
          const size = sizes.get(objectKey);
          if (size === undefined) r.objectsMissing++;
          else if (size <= HEADER_LENGTH || damaged.has(objectKey)) r.objectsDamaged++;
          if (size === undefined || size <= HEADER_LENGTH || damaged.has(objectKey)) problems.add(objectKey);
        }
        if (problems.has(objectKey)) lost.set(sha256, (lost.get(sha256) ?? 0) + 1);
      };
      for await (const row of readIndexRows(path)) reference(row.sha256);
      header.files.forEach(reference);
      if (header.pim && (await store.io.head(pimKeyOf(indexKey))) === null && await isKept(indexKey)) r.objectsMissing++;
      r.snapshots++;
      affected.set(indexKey, lost);
    } catch (err) {
      if (!(await isKept(indexKey))) continue;
      r.snapshots++;
      r.snapshotsUnreadable++;
      log.warn({ err, indexKey }, 'Store check: snapshot index unreadable');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return { objectsTotal: sizes.size, bytesTotal, objectsReferenced: referenced.size, ...r, problems: [...problems], affected };
}

/** Does any mailbox (or task) still have this content, so that its next backup stores it again? */
async function stillInUse(sha256: string): Promise<boolean> {
  return !!(await prisma.message.findFirst({ where: { storagePath: rawContentKey(sha256) }, select: { id: true } }))
    || !!(await prisma.taskAttachment.findFirst({ where: { sha256 }, select: { id: true } }));
}

/** `progressMeta.damaged` of every backup: messages and attachments that are lost in it for good. Taken back when they are there again. */
async function markDamaged(jobs: ReadonlyArray<{ id: string; downloadUrl: string | null; progressMeta: unknown }>, affected: StoreCheckResult['affected']): Promise<void> {
  const inUse = new Map<string, boolean>();
  for (const j of jobs) {
    const lost = affected.get(j.downloadUrl ?? '');
    if (!lost) continue;
    let n = 0;
    for (const [sha256, rows] of lost) {
      if (!inUse.has(sha256)) inUse.set(sha256, await stillInUse(sha256));
      if (!inUse.get(sha256)) n += rows;
    }
    const { damaged, ...meta } = (j.progressMeta ?? {}) as Record<string, unknown>;
    if ((damaged ?? 0) === n) continue;
    await prisma.backupJob.updateMany({ where: { id: j.id }, data: { progressMeta: { ...meta, ...(n ? { damaged: n } : {}) } as never } });
  }
}

/** The entries of the repair list, read again: repaired and vanished ones drop out. */
async function recheckRepairs(store: BackupStore): Promise<{ damaged: Set<string>; open: Record<string, unknown> }> {
  const damaged = new Set<string>();
  const open: Record<string, unknown> = {};
  for (const [key, since] of Object.entries(await readWorkList(store, REPAIR_KEY) ?? {})) {
    const state = await objectState(store, key);
    if (state === 'damaged') damaged.add(key);
    if (state === 'damaged' || state === 'unknown') open[key] = since;
  }
  return { damaged, open };
}

export function checkProblem(r: Pick<StoreCheckResult, 'objectsMissing' | 'objectsDamaged' | 'snapshotsUnreadable'>): string | null {
  const parts = [
    r.objectsMissing ? `${r.objectsMissing} Objekt(e) fehlen` : '',
    r.objectsDamaged ? `${r.objectsDamaged} Objekt(e) beschädigt` : '',
    r.snapshotsUnreadable ? `${r.snapshotsUnreadable} Sicherung(en) nicht lesbar` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

/**
 * Starts a structure check in the background. Returns null while another check (also of the data) runs.
 * `onProblem` is called with the summary when the check found something.
 */
export async function startStoreCheck(
  store: BackupStore, triggeredBy: string, onProblem?: (summary: string) => unknown,
): Promise<{ runId: string; done: Promise<void> } | null> {
  const claim = await claimOne('check');
  if (!claim) return null;
  const run = await prisma.backupStoreRun.create({ data: { kind: 'check', status: 'RUNNING', triggeredBy, startedAt: new Date() }, select: { id: true } })
    .catch(async (err: unknown) => { await claim.release(); throw err; });
  const done = withStore(async () => {
    const repairs = await recheckRepairs(store);
    const known = await prisma.backupJob.findMany({ where: SNAPSHOT_JOBS, select: { id: true, downloadUrl: true, progressMeta: true, createdAt: true } });
    // backups that stayed on the former storage are no damage of this one (their runs are marked in the list)
    const moved = await storePlace() === 'moved' ? storeMovedAt() : null;
    const here = moved ? new Set(await store.io.indexKeys()) : null;
    const jobs = known.filter((j) => !(moved && here && j.createdAt < moved && !here.has(j.downloadUrl!)));
    const isKept = async (key: string): Promise<boolean> => !!(await prisma.backupJob.findFirst({ where: { ...SNAPSHOT_JOBS, downloadUrl: key }, select: { id: true } }));
    const r = await checkStore(store, jobs.map((j) => j.downloadUrl!), isKept, repairs.damaged);
    const open = { ...Object.fromEntries(r.problems.map((k) => [k, Date.now()])), ...repairs.open };
    if (Object.keys(open).length || await store.io.head(REPAIR_KEY) !== null) await writeWorkList(store, REPAIR_KEY, open);
    await markDamaged(jobs, r.affected);
    const problem = checkProblem(r);
    await claim.release(); // before the row says finished: whoever waits for it can start the next one
    await prisma.backupStoreRun.update({
      where: { id: run.id },
      data: {
        status: problem ? 'FAILED' : 'COMPLETED', finishedAt: new Date(), objectsTotal: r.objectsTotal, bytesTotal: BigInt(r.bytesTotal),
        objectsReferenced: r.objectsReferenced, objectsMissing: r.objectsMissing, objectsDamaged: r.objectsDamaged, errorMsg: problem,
        progress: { snapshots: r.snapshots, snapshotsUnreadable: r.snapshotsUnreadable },
      },
    });
    if (problem) await onProblem?.(problem);
  }).catch(async (err: unknown) => {
    log.error({ err, runId: run.id }, 'Store check failed');
    await prisma.backupStoreRun.updateMany({
      where: { id: run.id, status: 'RUNNING' }, data: { status: 'FAILED', finishedAt: new Date(), errorMsg: err instanceof Error ? err.message : String(err) },
    }).catch(() => undefined);
  }).finally(() => claim.release());
  return { runId: run.id, done };
}

/** Numbers for `GET /store`: the store as the last finished check saw it, and the kept snapshots. */
export async function storeOverview() {
  const newest = (kind: string) => prisma.backupStoreRun.findFirst({ where: { kind, status: { not: 'RUNNING' } }, orderBy: { startedAt: 'desc' } });
  const [lastVerify, lastGc, lastCheck, counted, snapshots, running] = await Promise.all([
    newest('verify'), newest('gc'),
    newest('check'),
    // a check that broke off has counted nothing
    prisma.backupStoreRun.findFirst({ where: { kind: 'check', bytesTotal: { not: null } }, orderBy: { startedAt: 'desc' } }),
    prisma.backupJob.aggregate({ where: SNAPSHOT_JOBS, _count: true, _sum: { logicalBytes: true } }),
    prisma.backupStoreRun.findFirst({ where: runningCheck(), select: { id: true } }),
  ]);
  const logicalBytes = Number(snapshots._sum.logicalBytes ?? 0n);
  const bytes = Number(counted?.bytesTotal ?? 0n);
  return {
    snapshots: { count: snapshots._count, logicalBytes },
    // objects and bytes are counted by the check (listing a large store on every request would be too slow)
    store: counted ? { objects: counted.objectsTotal, bytes, asOf: counted.finishedAt } : null,
    /** Size of all snapshots' messages ÷ size of the store; null before the first check. */
    dedupFactor: bytes ? Math.round((logicalBytes / bytes) * 100) / 100 : null,
    lastCheck: lastCheck && {
      id: lastCheck.id, status: lastCheck.status, startedAt: lastCheck.startedAt, finishedAt: lastCheck.finishedAt,
      triggeredBy: lastCheck.triggeredBy, errorMsg: lastCheck.errorMsg, objectsReferenced: lastCheck.objectsReferenced,
      objectsMissing: lastCheck.objectsMissing, objectsDamaged: lastCheck.objectsDamaged,
      snapshotsUnreadable: (lastCheck.progress as { snapshotsUnreadable?: number } | null)?.snapshotsUnreadable ?? null,
    },
    /** Data check: `read` = objects whose content was read in that run, one part of the store per day. */
    lastVerify: lastVerify && {
      id: lastVerify.id, status: lastVerify.status, startedAt: lastVerify.startedAt, finishedAt: lastVerify.finishedAt, errorMsg: lastVerify.errorMsg,
      objectsDamaged: lastVerify.objectsDamaged, read: (lastVerify.progress as { read?: number } | null)?.read ?? null,
    },
    /** Newest pass of the collector, dry runs included. */
    lastGc: lastGc && {
      id: lastGc.id, status: lastGc.status, dryRun: lastGc.dryRun, startedAt: lastGc.startedAt, finishedAt: lastGc.finishedAt, triggeredBy: lastGc.triggeredBy,
      errorMsg: lastGc.errorMsg, objectsTotal: lastGc.objectsTotal, objectsDeleted: lastGc.objectsDeleted, bytesDeleted: Number(lastGc.bytesDeleted ?? 0n),
      ...(lastGc.progress as Record<string, unknown> | null),
    },
    checkRunning: !!running,
  };
}
