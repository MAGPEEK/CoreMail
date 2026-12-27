/**
 * The `BackupStoreRun` rows that say RUNNING. They are the second barrier next to the locks in Redis
 * (store/lease.ts): Redis may lose its data, so a backup also asks here whether the collector deletes.
 */
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { LEASE_TTL_MS, lockHeld, type LockKind } from './lease.js';

const log = createLogger('backup:store-runs');

/** A row without its lock and without a sign of life for this long belongs to a process that is gone. */
export const DEAD_MS = 2 * LEASE_TTL_MS;

/** `errorMsg` of a running import an admin asked to stop: it ends after the current archive, and does not go on by itself. */
export const STOP_REQUESTED = 'stop-requested';

interface RunProgress { beatAt?: string; fencedUntil?: string; current?: unknown }

const lockOf = (r: { kind: string; dryRun: boolean }): LockKind => (r.kind === 'gc' || r.kind === 'import' ? (r.dryRun ? `${r.kind}-dry` : r.kind) : 'check');

/** Rows of runs that are alive. Those of dead ones are closed: they would keep the collector and the backups away for good. `idle` = an import between two archives. */
export async function liveStoreRuns(): Promise<Array<{ id: string; kind: string; dryRun: boolean; idle: boolean }>> {
  const live = [];
  for (const r of await prisma.backupStoreRun.findMany({ where: { status: 'RUNNING' }, select: { id: true, kind: true, dryRun: true, startedAt: true, progress: true, errorMsg: true } })) {
    const beat = Date.parse((r.progress as RunProgress | null)?.beatAt ?? '') || r.startedAt.getTime();
    if (Date.now() - beat <= DEAD_MS || await lockHeld(lockOf(r))) {
      live.push({ id: r.id, kind: r.kind, dryRun: r.dryRun, idle: r.kind === 'import' && !(r.progress as RunProgress | null)?.current });
      continue;
    }
    log.warn({ runId: r.id, kind: r.kind }, 'Store run without a lock and a sign of life marked as failed');
    await prisma.backupStoreRun.updateMany({
      where: { id: r.id, status: 'RUNNING' },
      data: { status: r.errorMsg === STOP_REQUESTED ? 'ABORTED' : 'FAILED', finishedAt: new Date(), errorMsg: 'Der Dienst wurde währenddessen beendet' },
    });
  }
  return live;
}

/** May a delete of the collector still be carried out? True during a real pass, and for a while after one with an unanswered delete. */
export async function collectorActive(): Promise<boolean> {
  if ((await liveStoreRuns()).some((r) => r.kind === 'gc' && !r.dryRun)) return true;
  const last = await prisma.backupStoreRun.findFirst({ where: { kind: 'gc', dryRun: false }, orderBy: { startedAt: 'desc' }, select: { progress: true } });
  return Date.parse((last?.progress as RunProgress | null)?.fencedUntil ?? '') > Date.now();
}
