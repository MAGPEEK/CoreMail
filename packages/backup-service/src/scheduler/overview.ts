/** GET /backup/admin/overview: figures of the backup dashboard, cached for 60 seconds. */
import { statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { CronTime } from 'cron';
import { NO_BACKUP_SCOPES, RUNNING_STATUSES } from './job-progress.js';
import { prisma } from '@coremail/storage';
import { archiveKeyInfo } from '../restore/source.js';
import { isSnapshotKey } from '../store/object-codec.js';
import { storeOverview } from '../store/check.js';
import { backupKeyring, backupStoreReachable } from '../upload/s3.js';
import { backupHealth, type HealthInput, type HealthReason } from './backup-health.js';
import { DELETE_FAILED, metaOf, runResult, type EndResult, type RunResult } from './backup-runs.js';
import { activeCapacity, withBookedFree, archiveBytes, COPY_RUN, detectedRoom, effectiveBudget } from './storage-budget.js';
import { utcRange } from './run-list.js';

const DAY_MS = 86_400_000;
const FAILED_DAYS = 7;

export interface OverviewMailbox {
  mailboxId: string;
  /** null = shared mailbox. */
  userId: string | null;
  email: string;
  shared: boolean;
  /** Stored archives, their newest one and its size (of an incremental one: all messages in it). */
  backups: number;
  lastBackupAt: Date | null;
  lastBackupBytes: number | null;
  /** Error of a failed backup of the last 7 days that no newer good one followed. */
  lastError: string | null;
}

export interface Overview {
  health: { state: 'ok' | 'warning' | 'error'; reasons: HealthReason[]; lastFullBackupAt: Date | null };
  mailboxes: { total: number; protected: number; items: OverviewMailbox[] };
  /**
   * `bytes` = ZIP and other archives + the index and pim archives of the incremental backups + the
   * deduplicated store (before its first check: what the stored runs wrote to it). `store` = the deduplicated store as the newest structure check
   * counted it, how many times more the stored incremental backups hold, and its last care; null without one.
   * `copyBytes` = the stored monthly ZIP copies, `budgetBytes` = the storage available for backups, read from the storage
   * and limited by what an admin entered (null = not known).
   */
  storage: {
    bytes: number; runs: number; copyBytes: number; budgetBytes: number | null;
    store: {
      bytes: number | null; objects: number | null; dedupFactor: number | null; lastCheckAt: Date | null; checkFailed: boolean;
      lastGc: { at: Date; status: string; deletedBytes: number; braked: boolean } | null;
    } | null;
  };
  lastRun: { id: string; scope: string; at: Date; result: RunResult } | null;
  nextRunAt: Date | null;
  failedRuns: { days: number; failed: number; partial: number };
  calendar: { month: string; days: Array<{ date: string; result: 'ok' | 'partial' | 'failed'; runs: number; failed: number }> };
}

/** Next run and longest gap between two of the next ten runs; null for an unreadable expression. `timeZone` null = UTC. */
export function cronTimes(cron: string, timeZone: string | null = null): { next: Date; intervalMs: number } | null {
  try {
    const at = new CronTime(cron, timeZone ?? 'UTC').sendAt(10).map((d) => d.toMillis());
    return { next: new Date(at[0]!), intervalMs: Math.max(...at.slice(1).map((t, i) => t - at[i]!)) };
  } catch {
    return null;
  }
}

function keySource(): HealthInput['keySource'] {
  try { return backupKeyring().current.source === 'env' ? 'env' : 'derived'; } catch { return null; }
}

async function tempFree(): Promise<number | null> {
  return statfs(tmpdir()).then((s) => s.bavail * s.bsize, () => null);
}

type Archive = { userId: string | null; downloadUrl: string | null };

/** Key a job and a mailbox share; a shared mailbox's archive is known by its object key only (scheduler: fullBackupMailboxKey). */
function archiveOwner(j: Archive): string {
  if (j.userId) return j.userId;
  const info = archiveKeyInfo(j.downloadUrl ?? '');
  return info.mailboxId ?? (info.shared ? `shared:${info.ownerEmailGuess}` : '');
}

async function loadMailboxes(archives: ReadonlyArray<Archive & { createdAt: Date; sizeBytes: bigint | null; logicalBytes: bigint | null }>, now: Date): Promise<OverviewMailbox[]> {
  const boxes = await prisma.mailbox.findMany({
    select: { id: true, userId: true, user: { select: { email: true } }, sharedBox: { select: { email: true } } },
  });
  const failures = await prisma.backupJob.findMany({
    where: { scope: 'user', status: 'FAILED', createdAt: { gte: new Date(now.getTime() - FAILED_DAYS * DAY_MS) } },
    orderBy: { createdAt: 'desc' },
    select: { userId: true, createdAt: true, errorMsg: true, progressMeta: true },
  });
  const byOwner = new Map<string, { n: number; at: Date; bytes: number }>(); // archives come newest first
  for (const a of archives) {
    const k = archiveOwner(a);
    const e = byOwner.get(k);
    if (e) e.n++; else byOwner.set(k, { n: 1, at: a.createdAt, bytes: Number(a.logicalBytes ?? a.sizeBytes ?? 0n) });
  }
  return boxes.flatMap((m): OverviewMailbox[] => {
    const email = m.user?.email ?? m.sharedBox?.email;
    if (!email) return [];
    const stored = [m.userId, m.id, m.userId ? null : `shared:${email.replace(/[^A-Za-z0-9._+@-]/g, '_')}`]
      .flatMap((k) => (k && byOwner.get(k)) || []).sort((a, b) => b.at.getTime() - a.at.getTime());
    const failed = failures.find((f) => (m.userId ? f.userId === m.userId : metaOf(f)['mailboxId'] === m.id));
    const last = stored[0];
    return [{
      mailboxId: m.id, userId: m.userId, email, shared: !m.userId,
      backups: stored.reduce((n, s) => n + s.n, 0), lastBackupAt: last?.at ?? null, lastBackupBytes: last?.bytes ?? null,
      lastError: failed && (!last || failed.createdAt > last.at) ? failed.errorMsg ?? '' : null,
    }];
  }).sort((a, b) => a.email.localeCompare(b.email));
}

const RUN_WHERE = { parentJobId: null, scope: { notIn: NO_BACKUP_SCOPES } };
const RUN_SELECT = { id: true, scope: true, status: true, createdAt: true, errorClass: true, progressMeta: true, scheduleId: true } as const;

export async function buildOverview(
  month: string, now: Date = new Date(),
  probes: { store: () => Promise<boolean>; key: () => HealthInput['keySource']; tempFree: () => Promise<number | null> }
    = { store: backupStoreReachable, key: keySource, tempFree },
): Promise<Overview> {
  // a skipped run did nothing: neither a result nor a day of the calendar
  const finished = { status: { in: ['COMPLETED', 'EXPIRED', 'FAILED', 'ABORTED'] as Array<'COMPLETED' | 'EXPIRED' | 'FAILED' | 'ABORTED'> } };
  // the monthly copy says nothing about the nightly backups, also when its schedule is gone (NOT on a JSON path would leave out runs without the key)
  const copyRuns = (await prisma.backupJob.findMany({ where: COPY_RUN, select: { id: true } })).map((j) => j.id);
  const copySchedules = (await prisma.backupSchedule.findMany({ where: { secondCopy: true }, select: { id: true } })).map((s) => s.id);
  const [storeReachable, tempFreeBytes, capacity, schedules, archives, monthRuns, recentRuns, lastRun, lastFull, lastCopy, goodCopy, settings] = await Promise.all([
    probes.store(), probes.tempFree(), activeCapacity(),
    prisma.backupSchedule.findMany({ where: { enabled: true } }),
    prisma.backupJob.findMany({
      where: { scope: { notIn: NO_BACKUP_SCOPES }, downloadUrl: { not: null } }, orderBy: { createdAt: 'desc' },
      select: { id: true, parentJobId: true, scope: true, userId: true, downloadUrl: true, sizeBytes: true, logicalBytes: true, createdAt: true, progressMeta: true },
    }),
    prisma.backupJob.findMany({ where: { ...RUN_WHERE, ...finished, createdAt: utcRange(month)! }, select: RUN_SELECT }),
    prisma.backupJob.findMany({ where: { ...RUN_WHERE, ...finished, createdAt: { gte: new Date(now.getTime() - FAILED_DAYS * DAY_MS) } }, select: RUN_SELECT }),
    prisma.backupJob.findFirst({ where: { ...RUN_WHERE, ...finished }, orderBy: { createdAt: 'desc' }, select: RUN_SELECT }),
    prisma.backupJob.findFirst({
      where: { scope: 'full', status: { in: ['COMPLETED', 'EXPIRED'] }, id: { notIn: copyRuns } }, orderBy: { createdAt: 'desc' }, select: RUN_SELECT,
    }),
    prisma.backupJob.findFirst({ where: { ...COPY_RUN, scheduleId: { in: copySchedules }, status: { notIn: [...RUNNING_STATUSES] } }, orderBy: { createdAt: 'desc' }, select: RUN_SELECT }),
    prisma.backupJob.findFirst({ where: { ...COPY_RUN, status: 'COMPLETED' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { storageBudgetBytes: true } }),
  ]);
  const snapshots = archives.filter((a) => isSnapshotKey(a.downloadUrl ?? ''));
  // the store outlives the backups in it until the collector has been there
  const firstCare = await prisma.backupStoreRun.findFirst({ orderBy: { startedAt: 'asc' }, select: { startedAt: true } });
  const care = snapshots.length || firstCare ? await storeOverview() : null;
  const newestGc = (status: 'COMPLETED' | { not: 'RUNNING' }) => prisma.backupStoreRun.findFirst({ where: { kind: 'gc', dryRun: false, status }, orderBy: { startedAt: 'desc' } });
  const gc = care && await newestGc({ not: 'RUNNING' });
  const lastGcAt = care ? (await newestGc('COMPLETED'))?.startedAt ?? null : null;
  const measured = care?.store?.bytes;

  const gcBraked = (gc?.progress as { braked?: boolean } | null | undefined)?.braked === true;
  const mailboxArchives = archives.filter((a) => a.scope !== 'system');
  const items = await loadMailboxes(mailboxArchives, now);
  const secured = items.filter((m) => m.backups > 0).length;
  const times = schedules.map((s) => cronTimes(s.cron, s.timeZone));
  const lastResults = await Promise.all(schedules.map(async (s) => {
    const r = await prisma.backupJob.findFirst({ where: { ...RUN_WHERE, ...finished, scheduleId: s.id }, orderBy: { createdAt: 'desc' }, select: RUN_SELECT });
    return r ? runResult(r) as EndResult : null;
  }));
  const lastFullBackupAt = lastFull?.createdAt ?? null;
  const storedBytes = archives.reduce((n, a) => n + archiveBytes(a, measured !== undefined), measured ?? 0);

  const days = new Map<string, Overview['calendar']['days'][number]>();
  for (const r of monthRuns) {
    const date = r.createdAt.toISOString().slice(0, 10);
    const result = runResult(r) as EndResult;
    const d = days.get(date) ?? { date, result: 'ok', runs: 0, failed: 0 };
    d.runs++;
    if (result === 'failed') d.failed++;
    if (result === 'failed' || d.result === 'ok') d.result = result;
    days.set(date, d);
  }
  const recent = recentRuns.map(runResult);
  const next = times.flatMap((t) => (t ? [t.next.getTime()] : []));

  return {
    health: {
      ...backupHealth({
        now, storeReachable, keySource: probes.key(), lastFullBackupAt, tempFreeBytes,
        schedules: schedules.map((s, i) => ({ id: s.id, name: s.name, scope: s.scope, createdAt: s.createdAt, intervalMs: times[i]?.intervalMs ?? null, lastResult: lastResults[i] ?? null, secondCopy: s.secondCopy })),
        copySkipped: lastCopy?.status === 'SKIPPED' && schedules.some((s) => s.secondCopy)
          ? { missingBytes: Number(metaOf(lastCopy)['missingBytes'] ?? 0), lastCopyAt: goodCopy?.createdAt ?? null } : null,
        mailboxesWithoutBackup: items.length - secured,
        expiryFailed: await prisma.backupJob.findFirst({ where: { keepReasons: { has: DELETE_FAILED } }, select: { id: true } }) !== null,
        // for the temp space: an incremental backup never writes a whole mailbox to disk
        largestArchiveBytes: archives.filter((a) => !isSnapshotKey(a.downloadUrl ?? '')).reduce((n, a) => Math.max(n, Number(a.sizeBytes ?? 0n)), 0),
        store: care && snapshots.length ? {
          check: care.lastCheck && { at: care.lastCheck.startedAt, failed: care.lastCheck.status === 'FAILED' },
          verifyFailed: care.lastVerify?.status === 'FAILED', gcBraked, lastGcAt, since: firstCare?.startedAt ?? snapshots.at(-1)!.createdAt, // an imported backup is older than the store
        } : null,
      }),
      lastFullBackupAt,
    },
    mailboxes: { total: items.length, protected: secured, items },
    storage: {
      bytes: storedBytes, runs: new Set(archives.map((a) => a.parentJobId ?? a.id)).size,
      copyBytes: archives.filter((a) => metaOf(a)['secondCopy']).reduce((n, a) => n + Number(a.sizeBytes ?? 0n), 0),
      budgetBytes: effectiveBudget(detectedRoom(withBookedFree(capacity, storedBytes), storedBytes), settings?.storageBudgetBytes == null ? null : Number(settings.storageBudgetBytes)),
      store: care && {
        bytes: care.store?.bytes ?? null, objects: care.store?.objects ?? null, dedupFactor: care.dedupFactor,
        lastCheckAt: care.lastCheck?.startedAt ?? null, checkFailed: care.lastCheck?.status === 'FAILED',
        lastGc: gc && { at: gc.startedAt, status: gc.status, deletedBytes: Number(gc.bytesDeleted ?? 0n), braked: gcBraked },
      },
    },
    lastRun: lastRun ? { id: lastRun.id, scope: lastRun.scope, at: lastRun.createdAt, result: runResult(lastRun) } : null,
    nextRunAt: next.length ? new Date(Math.min(...next)) : null,
    failedRuns: { days: FAILED_DAYS, failed: recent.filter((r) => r === 'failed').length, partial: recent.filter((r) => r === 'partial').length },
    calendar: { month, days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)) },
  };
}

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<Overview> }>();

/** Drops the cached figures (after an admin changed something about backups). */
export function clearOverviewCache(): void {
  cache.clear();
}

export function cachedOverview(month: string, build: (month: string) => Promise<Overview> = buildOverview): Promise<Overview> {
  const now = Date.now();
  for (const [k, e] of cache) if (now - e.at >= CACHE_MS) cache.delete(k);
  const hit = cache.get(month);
  if (hit) return hit.value;
  const value = build(month);
  cache.set(month, { at: now, value });
  value.catch(() => cache.delete(month));
  return value;
}
