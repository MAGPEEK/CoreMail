/** GET /backup/admin/runs: backup runs with result, retention state, pin and lock. */
import { prisma } from '@coremail/storage';
import { jobElsewhere, jobObjectKeys, DELETE_FAILED, ELSEWHERE, loadRuns, metaOf, retentionEnforcedSince, runLocks, runResult, verdictsOf, type RunResult } from './backup-runs.js';
import { NO_BACKUP_SCOPES } from './job-progress.js';
import { objectOnStore } from '../upload/s3.js';
import type { KeepReason, RetentionPolicy, RetentionVerdict } from './retention-tiers.js';

const RUNS_PAGE = 50;
const FAILURES_MAX = 100;

export interface RunItem {
  id: string;
  scope: string;
  scheduleId: string | null;
  scheduleName: string | null;
  userId: string | null;
  userEmail: string | null;
  triggeredBy: string;
  result: RunResult;
  expired: boolean;
  createdAt: Date;
  completedAt: Date | null;
  durationMs: number | null;
  progress: number;
  errorMsg: string | null;
  mailboxes: { total: number; failed: number } | null;
  messageCount: number | null;
  archives: number;
  /** 'snapshot' = incremental: `sizeBytes` is what the run wrote, `logicalBytes` the size of all messages in it. */
  format: string;
  sizeBytes: number;
  logicalBytes: number | null;
  /** Messages and attachments of an incremental run that the store lost and no mailbox has any more (structure check). */
  damaged: number;
  failures: Array<{ userId: string | null; email: string | null; error: string | null }>;
  keepReasons: KeepReason[];
  expiresAt: Date | null;
  pin: { at: Date; by: string | null; note: string | null } | null;
  lock: { until: Date | null; mode: string } | null;
}

/** UTC range of `YYYY-MM-DD` (day) or `YYYY-MM` (month), or null when invalid. */
export function utcRange(value: string): { gte: Date; lt: Date } | null {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, m[3] ? Number(m[3]) : null];
  const gte = new Date(Date.UTC(y, mo, d ?? 1));
  if (gte.getUTCFullYear() !== y || gte.getUTCMonth() !== mo || gte.getUTCDate() !== (d ?? 1)) return null;
  return { gte, lt: d === null ? new Date(Date.UTC(y, mo + 1, 1)) : new Date(gte.getTime() + 86_400_000) };
}

/**
 * One page of runs, newest first. `day` limits it to the runs started that UTC day
 * and then also lists the restores of the day (backup calendar).
 * shortcut: archives whose master job was deleted are not listed, add them if admins miss them.
 */
export async function listRuns(
  q: { scheduleId?: string; cursor?: string; day?: { gte: Date; lt: Date } }, now: Date = new Date(),
  deps: { since?: Date; retention?: Parameters<typeof runLocks>[1] } = {},
): Promise<{ items: RunItem[]; nextCursor: string | null }> {
  const page = await prisma.backupJob.findMany({
    where: {
      parentJobId: null,
      ...(q.day ? { createdAt: q.day, scope: { not: 'index' } } : { scope: { notIn: NO_BACKUP_SCOPES } }),
      ...(q.scheduleId ? { scheduleId: q.scheduleId } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    take: RUNS_PAGE + 1,
  });
  const rows = page.slice(0, RUNS_PAGE);
  const children = await prisma.backupJob.findMany({
    where: { parentJobId: { in: rows.map((r) => r.id) } },
    select: { parentJobId: true, userId: true, status: true, errorClass: true, downloadUrl: true, sizeBytes: true, logicalBytes: true, errorMsg: true, progressMeta: true },
  });

  const scheduleIds = [...new Set(rows.map((r) => r.scheduleId))];
  const schedules = new Map((await prisma.backupSchedule.findMany({ where: { id: { in: scheduleIds.filter((id) => id !== null) } } })).map((s) => [s.id, s]));
  const settings = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { manualRetentionDays: true } });

  const parts = rows.map((r) => [r, ...children.filter((c) => c.parentJobId === r.id)].filter((j) => j.downloadUrl));
  const locks = await runLocks(rows.map((r, i) => ({ id: r.id, key: r.scope === 'restore' ? null : parts[i]!.at(-1)?.downloadUrl ?? null })), deps.retention);
  // told by one job of the run that names something (also a failed copy); a look at the storage only after it was changed
  const elsewhere = await Promise.all(rows.map((r) => {
    const named = r.scope === 'restore' ? undefined : [r, ...children.filter((c) => c.parentJobId === r.id)].filter((j) => jobObjectKeys(j).length).at(-1);
    return named ? jobElsewhere({ ...named, createdAt: r.createdAt }, objectOnStore).catch(() => false) : false;
  }));
  const verdicts = new Map<string, RetentionVerdict>();
  for (const id of scheduleIds) {
    // backups of a deleted schedule have no rule any more: kept until deleted
    const policy: RetentionPolicy | null = id ? schedules.get(id) ?? null
      : settings?.manualRetentionDays ? { retentionDays: settings.manualRetentionDays } : null;
    const since = deps.since ?? await retentionEnforcedSince(id, now, false);
    for (const [run, v] of verdictsOf(await loadRuns(id), policy, now, since, locks)) verdicts.set(run, v);
  }

  // an incomplete mailbox (messages that could not be read) is listed with its reason too
  const failed = children.filter((c) => ['failed', 'partial'].includes(runResult(c)));
  const userIds = [...rows.flatMap((r) => [r.userId, r.pinnedBy]), ...failed.map((c) => c.userId)].filter((id) => id !== null);
  const emails = new Map((await prisma.user.findMany({ where: { id: { in: [...new Set(userIds)] } }, select: { id: true, email: true } })).map((u) => [u.id, u.email]));
  const emailOf = (id: string | null): string | null => (id ? emails.get(id) ?? null : null);

  const items = rows.map((r, i): RunItem => {
    const stored = parts[i]!;
    const result = runResult(r);
    const meta = metaOf(r);
    const v = stored.length ? verdicts.get(r.id) : undefined;
    return {
      id: r.id, scope: r.scope, scheduleId: r.scheduleId, scheduleName: schedules.get(r.scheduleId ?? '')?.name ?? null,
      userId: r.userId, userEmail: emailOf(r.userId), triggeredBy: r.triggeredBy,
      result, expired: r.status === 'EXPIRED',
      createdAt: r.createdAt, completedAt: r.completedAt, durationMs: r.durationMs, progress: r.progress, errorMsg: r.errorMsg,
      mailboxes: r.scope === 'full' ? { total: Number(meta['total'] ?? 0), failed: Number(meta['failed'] ?? 0) } : null,
      messageCount: r.messageCount,
      archives: stored.length, format: r.format, sizeBytes: stored.reduce((n, j) => n + Number(j.sizeBytes ?? 0n), 0),
      logicalBytes: r.format === 'snapshot' ? stored.reduce((n, j) => n + Number(j.logicalBytes ?? 0n), 0) : null,
      damaged: stored.reduce((n, j) => n + Number(metaOf(j)['damaged'] ?? 0), 0),
      failures: failed.filter((c) => c.parentJobId === r.id).slice(0, FAILURES_MAX).map((c) => {
        const email = metaOf(c)['email'];
        return { userId: c.userId, email: typeof email === 'string' ? email : emailOf(c.userId), error: c.errorMsg };
      }),
      // a delete the storage refused is recorded on the job, no rule knows it
      keepReasons: [...v?.keepReasons ?? [], ...(r.keepReasons.includes(DELETE_FAILED) ? [DELETE_FAILED] : []), ...(elsewhere[i] ? [ELSEWHERE] : [])],
      expiresAt: elsewhere[i] ? null : v?.expiresAt ?? null,
      pin: r.pinnedAt ? { at: r.pinnedAt, by: emailOf(r.pinnedBy), note: r.pinNote } : null,
      lock: locks.get(r.id) ?? null,
    };
  });
  return { items, nextCursor: page.length > RUNS_PAGE ? rows.at(-1)!.id : null };
}
