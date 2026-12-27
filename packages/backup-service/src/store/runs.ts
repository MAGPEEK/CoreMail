/**
 * The `BackupStoreRun` rows that say RUNNING. They are the second barrier next to the locks in Redis
 * (store/lease.ts): Redis may lose its data, so a backup also asks here whether the collector deletes.
 */
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { LEASE_TTL_MS, lockHeld } from './lease.js';

const log = createLogger('backup:store-runs');

/** A row without its lock and without a sign of life for this long belongs to a process that is gone. */
export const DEAD_MS = 2 * LEASE_TTL_MS;

interface RunProgress { beatAt?: string; fencedUntil?: string }

/** Rows of runs that are alive. Those of dead ones are closed: they would keep the collector and the backups away for good. */
export async function liveStoreRuns(): Promise<Array<{ id: string; kind: string; dryRun: boolean }>> {
  const live = [];
  for (const r of await prisma.backupStoreRun.findMany({ where: { status: 'RUNNING' }, select: { id: true, kind: true, dryRun: true, startedAt: true, progress: true } })) {
    const beat = Date.parse((r.progress as RunProgress | null)?.beatAt ?? '') || r.startedAt.getTime();
    if (Date.now() - beat <= DEAD_MS || await lockHeld(r.kind !== 'gc' ? 'check' : r.dryRun ? 'gc-dry' : 'gc')) { live.push(r); continue; }
    log.warn({ runId: r.id, kind: r.kind }, 'Store run without a lock and a sign of life marked as failed');
    await prisma.backupStoreRun.updateMany({
      where: { id: r.id, status: 'RUNNING' }, data: { status: 'FAILED', finishedAt: new Date(), errorMsg: 'Der Dienst wurde währenddessen beendet' },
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
