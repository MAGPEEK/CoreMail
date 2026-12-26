/**
 * Structure check of the deduplicated backup store (level 1 of plan section E) and the
 * numbers of `GET /backup/admin/store`. Listing only, no object is downloaded: every index
 * of a kept snapshot is readable, and every object it lists exists with a size above the
 * frame header. Results are `BackupStoreRun` rows (kind "check").
 */
import { rm } from 'node:fs/promises';
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { readIndexRows } from '../catalogue/index-file.js';
import { HEADER_LENGTH } from '../crypto/backup-crypto.js';
import { restoreTempDir } from '../restore/job.js';
import { OBJECTS_PREFIX, objectNamer, pimKeyOf } from './object-codec.js';
import type { BackupStore } from './io.js';
import { openSnapshot } from './snapshot-read.js';

const log = createLogger('backup:store-check');

/** A check row still RUNNING after this time belongs to a process that is gone. */
const CHECK_STALE_MS = 6 * 60 * 60_000;

const SNAPSHOT_JOBS = { format: 'snapshot', scope: 'user', status: 'COMPLETED', downloadUrl: { not: null } } as const;
const runningCheck = () => ({ kind: 'check', status: 'RUNNING', startedAt: { gte: new Date(Date.now() - CHECK_STALE_MS) } } as const);

export interface StoreCheckResult {
  objectsTotal: number;
  bytesTotal: number;
  objectsReferenced: number;
  objectsMissing: number;
  objectsDamaged: number;
  snapshots: number;
  /** Indexes that could not be read (object gone, wrong key, damaged). */
  snapshotsUnreadable: number;
}

/**
 * `indexKeys` = the index objects of every kept snapshot, read BEFORE this call: the
 * objects of a listed snapshot were all stored before the listing started. `isKept` is
 * asked for an index that cannot be read — it may have expired while the check ran.
 */
export async function checkStore(
  store: BackupStore, indexKeys: readonly string[], isKept: (indexKey: string) => Promise<boolean> = async () => true,
): Promise<StoreCheckResult> {
  // shortcut: names and sizes in memory (about 200 MB per million objects), one key-id/prefix at a time if stores grow past that
  const sizes = new Map<string, number>();
  let bytesTotal = 0;
  for await (const o of store.io.list(OBJECTS_PREFIX)) {
    sizes.set(o.key, o.size);
    bytesTotal += o.size;
  }
  const referenced = new Set<string>();
  const r = { objectsMissing: 0, objectsDamaged: 0, snapshots: 0, snapshotsUnreadable: 0 };
  for (const indexKey of indexKeys) {
    const dir = await restoreTempDir();
    try {
      const { path, header } = await openSnapshot(indexKey, store, dir);
      const key = store.keyring.keys.find((k) => k.id.toString('hex') === header.keyId);
      if (!key) throw new Error('backup key of the snapshot is not configured');
      const nameOf = objectNamer(key);
      const reference = (sha256: string): void => {
        const objectKey = nameOf(sha256);
        if (referenced.has(objectKey)) return;
        referenced.add(objectKey);
        const size = sizes.get(objectKey);
        if (size === undefined) r.objectsMissing++;
        else if (size <= HEADER_LENGTH) r.objectsDamaged++;
      };
      for await (const row of readIndexRows(path)) reference(row.sha256);
      header.files.forEach(reference);
      if (header.pim && (await store.io.head(pimKeyOf(indexKey))) === null && await isKept(indexKey)) r.objectsMissing++;
      r.snapshots++;
    } catch (err) {
      if (!(await isKept(indexKey))) continue;
      r.snapshots++;
      r.snapshotsUnreadable++;
      log.warn({ err, indexKey }, 'Store check: snapshot index unreadable');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return { objectsTotal: sizes.size, bytesTotal, objectsReferenced: referenced.size, ...r };
}

export function checkProblem(r: StoreCheckResult): string | null {
  const parts = [
    r.objectsMissing ? `${r.objectsMissing} Objekt(e) fehlen` : '',
    r.objectsDamaged ? `${r.objectsDamaged} Objekt(e) beschädigt` : '',
    r.snapshotsUnreadable ? `${r.snapshotsUnreadable} Sicherung(en) nicht lesbar` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

/** Service start: a check still RUNNING belongs to the previous process. */
export async function failOrphanedStoreRuns(): Promise<void> {
  await prisma.backupStoreRun.updateMany({
    where: { status: 'RUNNING' }, data: { status: 'FAILED', finishedAt: new Date(), errorMsg: 'Durch einen Neustart des Dienstes abgebrochen' },
  });
}

/**
 * Starts a structure check in the background. Returns null while another check runs.
 * `onProblem` is called with the summary when the check found something.
 */
export async function startStoreCheck(
  store: BackupStore, triggeredBy: string, onProblem?: (summary: string) => unknown,
): Promise<{ runId: string; done: Promise<void> } | null> {
  if (await prisma.backupStoreRun.findFirst({ where: runningCheck(), select: { id: true } })) return null;
  const run = await prisma.backupStoreRun.create({ data: { kind: 'check', status: 'RUNNING', triggeredBy, startedAt: new Date() }, select: { id: true } });
  const done = (async () => {
    const jobs = await prisma.backupJob.findMany({ where: SNAPSHOT_JOBS, select: { downloadUrl: true } });
    const isKept = async (key: string): Promise<boolean> => !!(await prisma.backupJob.findFirst({ where: { ...SNAPSHOT_JOBS, downloadUrl: key }, select: { id: true } }));
    const r = await checkStore(store, jobs.map((j) => j.downloadUrl!), isKept);
    const problem = checkProblem(r);
    await prisma.backupStoreRun.update({
      where: { id: run.id },
      data: {
        status: problem ? 'FAILED' : 'COMPLETED', finishedAt: new Date(), objectsTotal: r.objectsTotal, bytesTotal: BigInt(r.bytesTotal),
        objectsReferenced: r.objectsReferenced, objectsMissing: r.objectsMissing, objectsDamaged: r.objectsDamaged, errorMsg: problem,
        progress: { snapshots: r.snapshots, snapshotsUnreadable: r.snapshotsUnreadable },
      },
    });
    if (problem) await onProblem?.(problem);
  })().catch(async (err: unknown) => {
    log.error({ err, runId: run.id }, 'Store check failed');
    await prisma.backupStoreRun.updateMany({
      where: { id: run.id, status: 'RUNNING' }, data: { status: 'FAILED', finishedAt: new Date(), errorMsg: err instanceof Error ? err.message : String(err) },
    }).catch(() => undefined);
  });
  return { runId: run.id, done };
}

/** Numbers for `GET /store`: the store as the last finished check saw it, and the kept snapshots. */
export async function storeOverview(): Promise<Record<string, unknown>> {
  const [lastCheck, counted, snapshots, running] = await Promise.all([
    prisma.backupStoreRun.findFirst({ where: { kind: 'check', status: { not: 'RUNNING' } }, orderBy: { startedAt: 'desc' } }),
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
    checkRunning: !!running,
  };
}
