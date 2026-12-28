/**
 * Backup runs and their expiry. A full backup is one run: its master job plus one
 * child job per mailbox; a mailbox or system backup is a run of one job. The keep
 * rules (retention-tiers.ts) decide per run. When a run goes, its archives go
 * except the ones that must stay (newest archive of a mailbox, a
 * failed delete), and the job rows stay as EXPIRED for the backup calendar.
 */
import { prisma } from '@coremail/storage';
import { createLogger, getRedisClient } from '@coremail/core';
import { isSnapshotKey } from '../store/object-codec.js';
import { deleteObject, objectOnStore, objectSize, storeMovedAt, storePlace } from '../upload/s3.js';
import { isExternalKey, onCurrentTarget } from '../upload/copy-target.js';
import { COPY_VALUES, newestArchivePerMailbox } from './schedule-input.js';
import { NO_BACKUP_SCOPES, RUNNING_STATUSES } from './job-progress.js';
import { LOCK_KEYS, withLock, type LockRedis } from './locks.js';
import { evaluateRetention, type RetentionPolicy, type RetentionRun, type RetentionVerdict } from './retention-tiers.js';

const log = createLogger('backup:expiry');

/** Rows of expired and failed backups are kept this long (backup calendar). */
export const JOB_ROW_DAYS = 400;
const INDEX_JOB_DAYS = 7;
/**
 * In `keepReasons` of a job row: objects of the backup should be gone, but the storage did not delete them.
 * Set on the master job by every expiry pass, or on the job whose archive is gone
 * already. The overview warns while there is one.
 */
export const DELETE_FAILED = 'delete-failed' as const;
/** Keep reason of a run whose archives lie on a storage this server no longer uses. */
export const ELSEWHERE = 'elsewhere' as const;

/** The archive lies on a former storage: nothing here can read or delete it. No failure of a delete — nothing was tried. */
export class ArchiveElsewhereError extends Error {
  readonly code = 'BACKUP_ELSEWHERE';
  constructor(readonly key: string) {
    super(`Die Sicherung liegt auf einem früheren Speicher und kann von hier nicht gelöscht werden: ${key}`);
    this.name = 'ArchiveElsewhereError';
  }
}

/**
 * True when what the job stored lies on a storage this server no longer uses: an external storage that was removed
 * or replaced (told by its keys, also those of a failed copy), or the backup storage before it was changed (a
 * backup from before the change whose archive is not on the new one). Without a change nothing is looked up.
 */
export async function jobElsewhere(
  j: { downloadUrl: string | null; progressMeta?: unknown; createdAt: Date },
  onStore: (key: string) => Promise<boolean | null> = async (key) => await objectSize(key) !== null,
): Promise<boolean> {
  const external = jobObjectKeys(j).find(isExternalKey); // all keys of a job name the same storage
  if (external) return !(await onCurrentTarget(external));
  const moved = await storePlace() === 'moved' ? storeMovedAt() : null;
  if (!moved || !j.downloadUrl || j.createdAt >= moved) return false;
  // nothing of it is here: a companion that was copied over is still deleted the usual way
  for (const key of jobObjectKeys(j)) if (await onStore(key) !== false) return false;
  return true;
}

/** The storage has not said yet whether the existing backups lie on it: nothing is deleted on a guess. */
export class StorePlaceUnknownError extends Error {
  readonly code = 'BACKUP_STORE_UNKNOWN';
  constructor() {
    super('Der Backup-Speicher hat noch nicht geantwortet, ob die vorhandenen Sicherungen dort liegen — bis dahin wird nichts gelöscht');
    this.name = 'StorePlaceUnknownError';
  }
}

const JOB_SELECT = {
  id: true, userId: true, scope: true, status: true, createdAt: true, downloadUrl: true, sizeBytes: true,
  errorClass: true, progressMeta: true, parentJobId: true, scheduleId: true, pinnedAt: true, keepReasons: true, expiresAt: true, durationMs: true,
} as const;

export interface JobRow {
  id: string; userId: string | null; scope: string; status: string; createdAt: Date; downloadUrl: string | null;
  sizeBytes: bigint | null; errorClass: string | null; progressMeta: unknown; parentJobId: string | null; scheduleId: string | null;
  pinnedAt: Date | null; keepReasons: string[]; expiresAt: Date | null; durationMs?: number | null;
}

export interface BackupRun {
  id: string;
  createdAt: Date;
  /** null = the master job was deleted, only (some of) its mailbox archives are left. */
  master: JobRow | null;
  /** Every job of the run, the master included. */
  jobs: JobRow[];
}

const SCHEDULE_SINCE_KEY = 'backup:retention:enforced-since';
const MANUAL_SINCE_KEY = 'backup:retention:manual-enforced-since';

export interface SinceRedis {
  set(k: string, v: string, nx?: 'NX'): Promise<unknown>;
  get(k: string): Promise<string | null>;
}
const defaultRedis = (): SinceRedis & LockRedis => getRedisClient() as unknown as SinceRedis & LockRedis;

/**
 * Since when retention is enforced (Redis): for schedules the first time it ran on
 * this installation, for manual backups (`scheduleId` null) the moment their
 * retention was switched on. Older backups never expire. If the key is lost it is
 * set again to "now" — that only ever keeps more backups. `record: false` (views)
 * only reads it.
 */
export async function retentionEnforcedSince(scheduleId: string | null, now: Date, record = true, redis: SinceRedis = defaultRedis()): Promise<Date> {
  const key = scheduleId === null ? MANUAL_SINCE_KEY : SCHEDULE_SINCE_KEY;
  if (record) await redis.set(key, now.toISOString(), 'NX');
  const raw = await redis.get(key);
  const since = raw ? new Date(raw) : now;
  return Number.isNaN(since.getTime()) ? now : since;
}

/** Saves the retention of manual backups; switching it on (again) spares every backup made before. */
export async function setManualRetention(days: number | null, userId: string, now: Date = new Date(), redis: SinceRedis = defaultRedis()): Promise<void> {
  const old = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { manualRetentionDays: true } });
  // before the setting is saved: a failure here must not leave the retention on with an old date
  if (days !== null && old?.manualRetentionDays == null) await redis.set(MANUAL_SINCE_KEY, now.toISOString());
  const data = { manualRetentionDays: days, updatedBy: userId };
  await prisma.backupSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', ...data }, update: data });
}

export function metaOf(job: { progressMeta?: unknown }): Record<string, unknown> {
  return job.progressMeta && typeof job.progressMeta === 'object' && !Array.isArray(job.progressMeta)
    ? job.progressMeta as Record<string, unknown> : {};
}

export type RunResult = 'running' | 'ok' | 'partial' | 'failed' | 'skipped';
/** Result of a run that did something and has ended. */
export type EndResult = Exclude<RunResult, 'running' | 'skipped'>;

/** Result of a run; an expired run was a good one (a failed run stays FAILED). */
export function runResult(job: Pick<JobRow, 'status' | 'errorClass' | 'progressMeta'>): RunResult {
  if ((RUNNING_STATUSES as readonly string[]).includes(job.status)) return 'running';
  if (job.status === 'SKIPPED') return 'skipped';
  if (job.status !== 'COMPLETED' && job.status !== 'EXPIRED') return 'failed';
  return job.errorClass === 'PARTIAL' || ['failed', 'addressBookFailed', 'notesFailed', 'tasksFailed'].some((k) => Number(metaOf(job)[k] ?? 0) > 0) ? 'partial' : 'ok';
}

/**
 * Every stored object of a job: the archive plus companions (9.3: system backup manifest). For an
 * incremental backup its index and pim archive — the shared objects belong to no job.
 */
export function jobObjectKeys(job: { downloadUrl: string | null; progressMeta?: unknown }): string[] {
  const keys = job.downloadUrl ? [job.downloadUrl] : [];
  const extra = metaOf(job)['extraKeys'];
  if (Array.isArray(extra)) {
    for (const k of extra) if (typeof k === 'string' && k && !keys.includes(k)) keys.push(k);
  }
  return keys;
}

/** Run of a job. The fallbacks matter when the backfill failed: a mailbox archive on its own would lose the keep rules of its run. */
function runIdOf(j: Pick<JobRow, 'id' | 'parentJobId' | 'progressMeta' | 'downloadUrl'>): string {
  const meta = metaOf(j)['parentJobId'];
  return j.parentJobId ?? (typeof meta === 'string' ? meta : /^full-backup\/[^/]+\/([^/]+)\//.exec(j.downloadUrl ?? '')?.[1]) ?? j.id;
}

/**
 * Fills `parentJobId` of jobs written before the column existed: from
 * progressMeta (9.3+), else from the run id in the archive key (9.2). Runs at
 * every service start; only touches rows that still lack it.
 */
export async function backfillParentJobIds(): Promise<number> {
  return prisma.$executeRaw`
    UPDATE "backup_jobs" SET "parentJobId" = p."parent"
    FROM (
      SELECT "id", COALESCE("progressMeta"->>'parentJobId', substring("downloadUrl" from '^full-backup/[^/]+/([^/]+)/')) AS "parent"
      FROM "backup_jobs" WHERE "parentJobId" IS NULL AND "scope" = 'user'
    ) p
    WHERE "backup_jobs"."id" = p."id" AND p."parent" IS NOT NULL`;
}

/** Runs of a schedule (null = manual backups) that may still hold archives, running ones left out, plus the newest archive of every mailbox. */
export const loadRuns = (scheduleId: string | null): Promise<LoadedRuns> => loadRunsWhere({ scheduleId });

interface LoadedRuns { runs: BackupRun[]; keep: Set<string> }

/** What no rule may delete; `jobs` newest first. */
function protectedArchives(jobs: readonly JobRow[]): Set<string> {
  // The newest completed archive of every mailbox is always kept, over ALL completed jobs.
  const keep = newestArchivePerMailbox(jobs.filter((j) => j.status === 'COMPLETED'));
  // and the newest one with every message, when a newer one is incomplete
  for (const id of newestArchivePerMailbox(jobs.filter((j) => j.status === 'COMPLETED' && j.downloadUrl && runResult(j) === 'ok'))) keep.add(id);
  return keep;
}

async function loadRunsWhere(where: object): Promise<LoadedRuns> {
  const jobs = await prisma.backupJob.findMany({
    // an EXPIRED system backup can still own its object manifest (dump deleted by hand)
    where: { ...where, scope: { notIn: NO_BACKUP_SCOPES }, OR: [{ status: { not: 'EXPIRED' } }, { scope: 'system' }] },
    orderBy: { createdAt: 'desc' },
    select: JOB_SELECT,
  }) as JobRow[];
  const keep = protectedArchives(jobs);
  const byRun = new Map<string, JobRow[]>();
  for (const j of jobs) {
    const id = runIdOf(j);
    const list = byRun.get(id);
    if (list) list.push(j); else byRun.set(id, [j]);
  }
  const runs: BackupRun[] = [];
  for (const [id, list] of byRun) {
    const master = list.find((j) => j.id === id) ?? null;
    if (master && (RUNNING_STATUSES as readonly string[]).includes(master.status)) continue;
    runs.push({ id, master, jobs: list, createdAt: master?.createdAt ?? list[list.length - 1]!.createdAt });
  }
  return { runs, keep };
}

const holdsArchive = (r: BackupRun): boolean => r.jobs.some((j) => j.downloadUrl);

function retentionRun(r: BackupRun, keep: Set<string>): RetentionRun {
  // Only full backups have child jobs, so a run without its master job is what is left of one. Whether
  // it was complete is no longer known: it never takes the place of a run known to be complete.
  // A single mailbox archive whose run is unknown (key without run id) takes no place at all.
  const wholeRun = r.master
    ? r.master.status === 'COMPLETED' && !(r.master.scope === 'user' && r.master.downloadUrl?.startsWith('full-backup/'))
    : r.jobs.some((j) => j.status === 'COMPLETED' && j.downloadUrl);
  return {
    id: r.id,
    createdAt: r.createdAt,
    group: `${r.master?.scope ?? 'full'}:${r.master?.userId ?? ''}`,
    counts: wholeRun && holdsArchive(r),
    complete: r.master !== null && runResult(r.master) === 'ok',
    pinned: r.jobs.some((j) => j.pinnedAt),
    newest: r.jobs.some((j) => keep.has(j.id)),
  };
}

export function verdictsOf(
  loaded: { runs: BackupRun[]; keep: Set<string> }, policy: RetentionPolicy | null, now: Date, since: Date,
): Map<string, RetentionVerdict> {
  return evaluateRetention(loaded.runs.map((r) => retentionRun(r, loaded.keep)), policy, now, since);
}

/** The archives (and other jobs with objects) of a due run that would be deleted. */
export function expiringJobs(run: BackupRun, keep: Set<string>): JobRow[] {
  return run.jobs.filter((j) => !keep.has(j.id) && jobObjectKeys(j).length > 0);
}

/** What a deletion frees. Of an incremental backup only its index and pim archive go, never the objects it wrote. */
const bytesOf = (jobs: readonly JobRow[]): number => jobs.reduce((n, j) => n + Number(metaOf(j)['snapshotBytes'] ?? j.sizeBytes ?? 0n), 0);

type DeletableJob = Pick<JobRow, 'id' | 'status' | 'downloadUrl' | 'progressMeta' | 'createdAt'>;

/** The job row after its objects are gone (all but `left`): a failed run stays FAILED (backup calendar). */
export async function markExpired(j: DeletableJob, now: Date, left: string[] = []): Promise<void> {
  const { extraKeys: _gone, ...meta } = metaOf(j);
  await prisma.backupJob.update({
    where: { id: j.id },
    data: {
      ...(j.status === 'COMPLETED' ? { status: 'EXPIRED' as const } : {}),
      downloadUrl: null, progressMeta: { ...meta, ...(left.length ? { extraKeys: left } : {}) } as never, keepReasons: left.length ? [DELETE_FAILED] : [], expiresAt: now,
    },
  }).catch((err: unknown) => log.warn({ err, jobId: j.id }, 'Expired backup job could not be marked — retried on the next pass'));
}

/**
 * Deletes every object of a job; throws the first error. While the archive itself cannot be deleted nothing
 * changes. When only a companion fails, the row stops naming the archive — a named index that is gone would
 * keep the collector from running — and keeps the rest, which dailyExpiry() tries again.
 */
export async function deleteJobObjects(j: DeletableJob, now: Date = new Date(), del: (key: string) => Promise<void> = deleteObject): Promise<void> {
  const keys = jobObjectKeys(j);
  // deleting it here would delete nothing: the job keeps naming its archive, whoever asks
  if (keys.some((k) => !isExternalKey(k)) && await storePlace() === 'unknown') throw new StorePlaceUnknownError();
  if (await jobElsewhere(j)) throw new ArchiveElsewhereError(keys[0] ?? j.id);
  const left: string[] = [];
  let failed: unknown;
  for (const key of keys) {
    try {
      await del(key);
    } catch (err) {
      if (key === j.downloadUrl) throw err;
      left.push(key);
      failed ??= err;
    }
  }
  if (!left.length) return;
  await markExpired(j, now, left);
  throw failed;
}

/** What expiry could not delete, for the notice to the admins. */
class ExpiryProblems {
  private n = 0;
  private first: unknown;
  add(err: unknown): boolean {
    if (err instanceof ArchiveElsewhereError) return false;
    if (!this.n++) this.first = err;
    return true;
  }
  async report(to: ExpiryDeps['onProblem']): Promise<void> {
    if (this.n) await to?.(`${this.n} Sicherung(en) nicht gelöscht: ${this.first instanceof Error ? this.first.message : String(this.first)}`);
  }
}

async function auditExpiry(schedule: { id: string | null; name: string | null }, run: BackupRun, gone: JobRow[]): Promise<void> {
  const row = {
    actorEmail: 'System', action: 'backup.expire', targetType: 'backup_job', targetId: run.id,
    ...(schedule.name ? { targetName: schedule.name } : {}),
    changes: { scheduleId: run.jobs[0]!.scheduleId, runDate: run.createdAt.toISOString(), archives: gone.length, bytes: bytesOf(gone) },
    success: true,
  };
  try {
    await prisma.auditLog.create({ data: row });
  } catch (err) {
    log.error({ err, runId: run.id }, 'Audit row for an expired backup not written');
  }
}

interface ExpiryDeps { since?: Date; deleteObject?: (key: string) => Promise<void>; redis?: SinceRedis & LockRedis; onProblem?: (summary: string) => unknown }

/**
 * One expiry pass over the runs of a schedule (`id: null` = manual backups);
 * returns the number of archives removed. One pass per schedule at a time (0 when
 * another one is running). Only backups created after retention was first enforced
 * are touched, a pin is read again before every archive, and the verdicts of the
 * kept runs are stored on their master jobs. Best effort. `load` may name the runs
 * to work on (`mayExpire`) when others only count for the rules.
 */
export async function expireRuns(
  schedule: { id: string | null; name: string | null }, policy: RetentionPolicy, now: Date = new Date(),
  deps: ExpiryDeps = {}, load: () => Promise<LoadedRuns & { mayExpire?: BackupRun[] }> = () => loadRuns(schedule.id),
): Promise<number> {
  const out = await withLock(deps.redis ?? defaultRedis(), LOCK_KEYS.expiry(schedule.id ?? 'manual'), () => expireRunsLocked(schedule, policy, now, deps, load));
  if (!out.ran) log.info({ scheduleId: schedule.id }, 'Backup expiry skipped: another pass is running');
  return out.ran ? out.value : 0;
}

async function expireRunsLocked(
  schedule: { id: string | null; name: string | null }, policy: RetentionPolicy, now: Date, deps: ExpiryDeps, load: () => Promise<LoadedRuns & { mayExpire?: BackupRun[] }>,
): Promise<number> {
  const since = deps.since ?? await retentionEnforcedSince(schedule.id, now, true, deps.redis);
  const del = deps.deleteObject ?? deleteObject;
  const loaded = await load();
  const verdicts = verdictsOf(loaded, policy, now, since);
  let removed = 0;
  const problems = new ExpiryProblems();

  for (const run of loaded.mayExpire ?? loaded.runs) {
    let { keepReasons, expiresAt } = verdicts.get(run.id)!;
    const gone: JobRow[] = [];
    let refused = false;
    if (verdicts.get(run.id)!.due) {
      for (const j of expiringJobs(run, loaded.keep)) {
        const pinned = await prisma.backupJob.findFirst({
          where: { pinnedAt: { not: null }, id: { in: run.jobs.map((r) => r.id) } }, select: { id: true },
        });
        if (pinned) {
          keepReasons = ['pinned', ...keepReasons];
          expiresAt = null;
          break;
        }
        let archiveGone = false;
        try {
          await deleteJobObjects(j, now, async (key) => { await del(key); if (key === j.downloadUrl) archiveGone = true; });
        } catch (err) {
          if (archiveGone) gone.push(j); // a companion is left, dailyExpiry() goes on with it
          if (problems.add(err)) refused = true;
          log.warn({ err, jobId: j.id }, 'Expired backup object could not be deleted — kept');
          if (err instanceof ArchiveElsewhereError && !keepReasons.includes(ELSEWHERE)) {
            // not ours to expire: it stays, marked, until it was copied over or an admin discards the entry
            keepReasons = [...keepReasons, ELSEWHERE];
            expiresAt = null;
          }
          continue;
        }
        await markExpired(j, now);
        gone.push(j);
      }
      if (gone.length) await auditExpiry(schedule, run, gone);
      removed += gone.length;
      const m = run.master;
      if (m && !run.jobs.some((j) => j.downloadUrl && !gone.includes(j))) {
        // nothing left of the run; the newest completed job of a schedule stays as it is
        if (m.status === 'COMPLETED' && !gone.includes(m) && !loaded.keep.has(m.id)) await markExpired(m, now);
        continue;
      }
    }
    const m = run.master;
    const reasons = refused ? [...keepReasons, DELETE_FAILED] : keepReasons;
    if (!m || (m.keepReasons.join() === reasons.join() && m.expiresAt?.getTime() === expiresAt?.getTime())) continue;
    await prisma.backupJob.update({ where: { id: m.id }, data: { keepReasons: reasons, expiresAt } })
      .catch((err: unknown) => log.warn({ err, jobId: m.id }, 'Retention state of a backup not stored'));
  }
  if (removed > 0) log.info({ scheduleId: schedule.id, removed }, 'Expired backups removed');
  await problems.report(deps.onProblem);
  return removed;
}

/**
 * Monthly ZIP copies whose schedule was deleted. All copies count for "only the newest one", so an old one goes once
 * a newer copy exists, and stays while it is the newest. Copies of existing schedules are left to their own pass.
 */
function expireCopiesWithoutSchedule(now: Date, deps: ExpiryDeps): Promise<number> {
  return expireRuns({ id: 'deleted-copies', name: null }, COPY_VALUES, now, deps, async () => {
    const loaded = await loadRunsWhere({ progressMeta: { path: ['secondCopy'], equals: true } });
    const existing = new Set((await prisma.backupSchedule.findMany({ select: { id: true } })).map((s) => s.id));
    return { ...loaded, mayExpire: loaded.runs.filter((r) => r.jobs.every((j) => j.scheduleId !== null && !existing.has(j.scheduleId))) };
  });
}

/**
 * Once a day: the monthly ZIP copies (the storage may have refused to delete an older one when the newest was written,
 * and the next run is a month away), manual backups older than BackupSettings.manualRetentionDays (null =
 * kept until deleted), what is left of backups that could not be deleted completely,
 * job rows without an archive after JOB_ROW_DAYS and the rows of index jobs after INDEX_JOB_DAYS.
 */
export async function dailyExpiry(now: Date = new Date(), deps: ExpiryDeps = {}): Promise<number> {
  const settings = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { manualRetentionDays: true } });
  const days = settings?.manualRetentionDays;
  let removed = days ? await expireRuns({ id: null, name: null }, { retentionDays: days }, now, deps) : 0;
  for (const s of await prisma.backupSchedule.findMany({ where: { secondCopy: true } })) removed += await expireRuns({ id: s.id, name: s.name }, s, now, deps);
  removed += await expireCopiesWithoutSchedule(now, deps);
  const cutoff = new Date(now.getTime() - JOB_ROW_DAYS * 86_400_000);
  const rows = await prisma.backupJob.findMany({
    where: {
      scope: { notIn: NO_BACKUP_SCOPES }, downloadUrl: null, pinnedAt: null,
      OR: [
        { status: 'EXPIRED', createdAt: { lt: cutoff } }, { status: 'FAILED', scheduleId: { not: null }, createdAt: { lt: cutoff } }, { status: 'SKIPPED', createdAt: { lt: cutoff } },
        { status: { in: ['EXPIRED', 'FAILED'] }, keepReasons: { has: DELETE_FAILED } },
        { status: { in: ['EXPIRED', 'FAILED'] }, keepReasons: { has: 'locked' } }, // written before 12.0; the rest of such a backup still has to go
      ],
    },
    select: { id: true, status: true, createdAt: true, downloadUrl: true, progressMeta: true, parentJobId: true },
  });
  const problems = new ExpiryProblems();
  const old: string[] = [];
  for (const j of rows) {
    if (jobObjectKeys(j).length) {
      if (await isJobPinned(j)) continue;
      try {
        await deleteJobObjects(j, now, deps.deleteObject);
      } catch (err) {
        // the row stays: nothing else names what is left
        log.warn({ err, jobId: j.id }, 'Rest of an old backup could not be deleted — kept');
        problems.add(err);
        continue;
      }
      await markExpired(j, now);
    }
    if (j.createdAt < cutoff) old.push(j.id);
  }
  await prisma.backupJob.deleteMany({ where: { id: { in: old } } });
  await problems.report(deps.onProblem);
  await prisma.backupJob.deleteMany({ where: { scope: 'index', createdAt: { lt: new Date(now.getTime() - INDEX_JOB_DAYS * 86_400_000) } } });
  return removed;
}

export interface RetentionPreview {
  runs: Array<RetentionVerdict & { id: string; createdAt: Date; archives: number; sizeBytes: number; expiringArchives: number; expiringBytes: number }>;
  /**
   * true: judged as the pass after the next run will do it — older by then, and with that run
   * (a copy of the newest complete one) in the keep rules. false (no complete run yet, or the
   * next time is unknown): the stored runs as of now.
   */
  includesNextRun: boolean;
  /** Start of that next run; null without it. `?nextRunAt=` of another preview judges other rules at the same moment. */
  nextRunAt: Date | null;
  /** Runs that no rule keeps and that would lose at least one archive. */
  expiring: { runs: number; archives: number; bytes: number };
  /** Size of the newest completed run (storage estimate: every kept run is a full copy); null for an incremental one, where that is not so. */
  lastRunBytes: number | null;
  /**
   * Incremental schedules: what the store holds and what the runs of this schedule added per day
   * (the first stored run is left out, it stored everything). null = not measured yet.
   */
  growth: { storeBytes: number | null; dailyBytes: number | null } | null;
}

/** Taken over from a ZIP: its size says nothing about what a day adds. */
export const isImported = (j: { progressMeta?: unknown }): boolean => !!metaOf(j)['importedAt'];

/** Pure: bytes written per day by the runs after the oldest one; `runs` newest first. */
export function dailyGrowth(runs: ReadonlyArray<{ createdAt: Date; sizeBytes: number }>): number | null {
  const [newest, oldest] = [runs[0], runs.at(-1)];
  const days = newest && oldest ? (newest.createdAt.getTime() - oldest.createdAt.getTime()) / 86_400_000 : 0;
  return days >= 1 ? Math.round(runs.slice(0, -1).reduce((n, r) => n + r.sizeBytes, 0) / days) : null;
}

/** What a schedule backs up; runs of something else have keep rules of their own. */
export interface RunKind { scope: string; targetUserId?: string | null }

/**
 * `loaded` as it will be after a successful run at `at` with the mailboxes of the newest complete one of the same
 * kind, and when that run will have ended; null without a complete run.
 */
function withNextRun(loaded: LoadedRuns, at: Date, kind?: RunKind): (LoadedRuns & { ended: Date }) | null {
  const complete = loaded.runs.filter((r) => r.master && r.master.status === 'COMPLETED' && holdsArchive(r) && runResult(r.master) === 'ok')
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  if (!complete.length) return null;
  const like = complete.find((r) => !kind || (r.master!.scope === kind.scope && (kind.scope !== 'user' || r.master!.userId === kind.targetUserId)));
  // the schedule backs up something else by now: its next run takes no place among these
  if (!like) return { ...loaded, ended: at };
  const copy = (j: JobRow): JobRow => ({ ...j, id: `next:${j.id}`, createdAt: at, pinnedAt: null });
  const jobs = like.jobs.map(copy);
  const next: BackupRun = { id: `next:${like.id}`, createdAt: at, master: copy(like.master!), jobs };
  const stored = loaded.runs.flatMap((r) => r.jobs).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return { runs: [next, ...loaded.runs], keep: protectedArchives([...jobs, ...stored]), ended: new Date(at.getTime() + (like.master!.durationMs ?? 0)) };
}

/** Dry run of the keep rules for a schedule; newest run first, nothing is written. `next`: when the schedule runs again. */
export async function previewExpiry(
  scheduleId: string, policy: RetentionPolicy, now: Date = new Date(),
  deps: { since?: Date; next?: Date | undefined; kind?: RunKind } = {},
): Promise<RetentionPreview> {
  const since = deps.since ?? await retentionEnforcedSince(scheduleId, now, false);
  const stored = await loadRuns(scheduleId);
  const after = deps.next ? withNextRun(stored, deps.next, deps.kind) : null;
  const loaded = after ?? stored;
  // the pass follows the run, which takes about as long as the last one: a run made at the same time of day is over the limit by then
  const at = after ? new Date(after.ended.getTime() + 60_000) : now;
  const runs = stored.runs.filter(holdsArchive).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const verdicts = verdictsOf(loaded, policy, at, since);
  const out: RetentionPreview['runs'] = [];
  // one unanswered look is enough: the storage does not answer now, the archives count as expiring
  let answers = true;
  const look = async (key: string): Promise<boolean | null> => {
    const on = answers ? await objectOnStore(key) : null;
    answers &&= on !== null;
    return on;
  };
  for (const r of runs) {
    const v = verdicts.get(r.id)!;
    const archives = r.jobs.filter((j) => j.downloadUrl);
    // an archive on a former storage stays, the pass cannot delete it
    const due = v.due ? expiringJobs(r, loaded.keep) : [];
    const going: JobRow[] = [];
    for (let i = 0; i < due.length; i += 20) {
      const part = due.slice(i, i + 20);
      const elsewhere = await Promise.all(part.map((j) => jobElsewhere(j, look).catch(() => false)));
      going.push(...part.filter((_, n) => !elsewhere[n]));
    }
    if (going.length < due.length) v.keepReasons = [...v.keepReasons, ELSEWHERE];
    out.push({
      id: r.id, createdAt: r.createdAt, ...v,
      archives: archives.length, sizeBytes: bytesOf(archives), expiringArchives: going.length, expiringBytes: bytesOf(going),
    });
  }
  const expiring = out.filter((r) => r.expiringArchives > 0);
  const last = runs.find((r) => r.master?.status === 'COMPLETED');
  const incremental = new Set(runs.filter((r) => r.jobs.some((j) => isSnapshotKey(j.downloadUrl ?? ''))).map((r) => r.id));
  const imported = new Set(runs.filter((r) => r.jobs.some(isImported)).map((r) => r.id));
  const counted = incremental.size
    ? await prisma.backupStoreRun.findFirst({ where: { kind: 'check', bytesTotal: { not: null } }, orderBy: { startedAt: 'desc' }, select: { bytesTotal: true } }) : null;
  return {
    runs: out,
    includesNextRun: after !== null,
    nextRunAt: after ? deps.next! : null,
    expiring: {
      runs: expiring.length,
      archives: expiring.reduce((n, r) => n + r.expiringArchives, 0),
      bytes: expiring.reduce((n, r) => n + r.expiringBytes, 0),
    },
    lastRunBytes: last && !last.jobs.some((j) => isSnapshotKey(j.downloadUrl ?? '')) ? bytesOf(last.jobs.filter((j) => j.downloadUrl)) : null,
    growth: incremental.size ? { storeBytes: counted ? Number(counted.bytesTotal) : null, dailyBytes: dailyGrowth(out.filter((r) => incremental.has(r.id) && !imported.has(r.id))) } : null,
  };
}

const PIN_NOTE_MAX = 200;

/** Body of PUT /jobs/:id/pin: `{ note?: string | null }`. */
export function parsePinNote(body: unknown): { ok: true; note: string | null } | { ok: false; error: string } {
  const v = (body && typeof body === 'object' ? body as Record<string, unknown> : {})['note'];
  if (v === undefined || v === null) return { ok: true, note: null };
  if (typeof v !== 'string' || v.trim().length > PIN_NOTE_MAX) return { ok: false, error: `note must be a string of at most ${PIN_NOTE_MAX} characters` };
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(v)) return { ok: false, error: 'note: control characters are not allowed' };
  return { ok: true, note: v.trim() || null };
}

/** Is the run this job belongs to pinned? Then neither its job rows nor its archives may be deleted by hand. */
export async function isJobPinned(job: Parameters<typeof runIdOf>[0]): Promise<boolean> {
  const runId = runIdOf(job);
  return (await prisma.backupJob.findFirst({
    where: { pinnedAt: { not: null }, OR: [{ id: job.id }, { id: runId }, { parentJobId: runId }] }, select: { id: true },
  })) !== null;
}

/** The same for a stored object: an archive or a companion of a pinned job (manifest of a database backup). */
export async function isArchivePinned(key: string): Promise<boolean> {
  const select = { id: true, parentJobId: true, progressMeta: true, downloadUrl: true } as const;
  for (const job of await prisma.backupJob.findMany({ where: { downloadUrl: key }, select })) if (await isJobPinned(job)) return true;
  return (await prisma.backupJob.findMany({ where: { pinnedAt: { not: null } }, select })).some((j) => jobObjectKeys(j).includes(key));
}

/**
 * Pins (`pin`) or unpins (null) the run a job belongs to; a mailbox archive of a
 * full backup stands for its whole run. Returns the run id, or why not.
 */
export async function setRunPin(jobId: string, pin: { userId: string; note: string | null } | null): Promise<{ jobId: string } | 'not-found' | 'no-archive'> {
  const job = await prisma.backupJob.findUnique({ where: { id: jobId }, select: { id: true, scope: true, status: true, parentJobId: true } });
  if (!job || NO_BACKUP_SCOPES.includes(job.scope)) return 'not-found';
  const runId = job.parentJobId ?? job.id;
  if (!pin) {
    await prisma.backupJob.updateMany({ where: { OR: [{ id: runId }, { parentJobId: runId }] }, data: { pinnedAt: null, pinnedBy: null, pinNote: null } });
    return { jobId: runId };
  }
  if (job.status === 'EXPIRED') return 'no-archive';
  const data = { pinnedAt: new Date(), pinnedBy: pin.userId, pinNote: pin.note };
  // the master job may have been deleted: then the archive itself carries the pin
  const { count } = await prisma.backupJob.updateMany({ where: { id: runId }, data });
  if (!count) await prisma.backupJob.update({ where: { id: job.id }, data });
  return { jobId: runId };
}
