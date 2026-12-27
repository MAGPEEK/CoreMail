import { CronJob } from 'cron';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { prisma, notifyUserInbox, recalculateAllUsedBytes } from '@coremail/storage';
import { runRetentionPolicies, previewRetentionPolicy, type RetentionRunResult, type RetentionPreview } from '../retention/worker.js';
import { createLogger, getRedisClient } from '@coremail/core';
import { exportZip } from '../export/zip.js';
import { exportMbox, nothingReadable, skippedNote } from '../export/mbox.js';
import { deleteArchive, storeArchive } from '../catalogue/build-index.js';
import type { Catalogue } from '../catalogue/index-file.js';
import {
  scheduleSignature, fullBackupMailboxKey, failureNotice,
  type ScheduleData,
} from './schedule-input.js';
import { claimSlot, withLock, LOCK_KEYS, type LockRedis, type LockResult } from './locks.js';
import { runInBackground, classifyError, type JobOutcome } from './run-helpers.js';
import { runSystemBackup } from './system-backup.js';
import { currentHost, JobHeartbeat } from './job-progress.js';
import { dailyExpiry, expireRuns } from './backup-runs.js';
import { gbText, storageRoom } from './storage-budget.js';
import { externalKey } from '../upload/copy-target.js';
import { ENCRYPTED_SUFFIX } from '../crypto/backup-crypto.js';
import { resumeImport } from '../store/import.js';
import { claimOne } from '../store/lease.js';
import { startStoreCheck } from '../store/check.js';
import { GcRefusedError, startGc } from '../store/gc.js';
import { startStoreVerify } from '../store/verify.js';
import { holdStore, knownFromPrevious, runMailboxSnapshot, snapshotKeys, SnapshotRefusedError, type SnapshotTarget, type StoreHold } from '../store/snapshot.js';
import type { BackupStore } from '../store/io.js';
import { backupStore, bucketLockState, collectorAccess, ExternalStorageError, loadObjectLockSettings, openBackupDownload } from '../upload/s3.js';
import { ObjectLockUnverifiedError, snapshotLocks, type ObjectLockSettings } from '../upload/object-lock.js';

export { classifyError, type JobOutcome } from './run-helpers.js';
export { runSystemBackup } from './system-backup.js';
export { jobObjectKeys } from './backup-runs.js';

const log = createLogger('backup:scheduler');

function lockRedis(): LockRedis {
  return getRedisClient() as unknown as LockRedis;
}

/** Retention runs (cron or manual) never overlap cluster-wide. */
export function runRetentionLocked(r: LockRedis = lockRedis(), run: () => Promise<RetentionRunResult> = runRetentionPolicies): Promise<LockResult<RetentionRunResult>> {
  return withLock(r, LOCK_KEYS.retentionRun, run, { onRenewError: (err) => log.warn({ err }, 'Retention lock renewal failed') });
}

/**
 * 10.13 review: a retention preview while no other preview of the same policy
 * runs (a dry run scans every reached mailbox — repeated clicks must not stack).
 * `{ ran: false }` = one is already running (→ 409 PREVIEW_RUNNING).
 */
export function previewRetentionExclusive(
  policyId: string,
  r: LockRedis = lockRedis(),
  preview: (policyId: string, signal?: AbortSignal) => Promise<RetentionPreview | null> = previewRetentionPolicy,
): Promise<LockResult<RetentionPreview | null>> {
  return withLock(r, LOCK_KEYS.retentionPreview(policyId), (signal) => preview(policyId, signal), {
    ttlMs: 2 * 60_000, onRenewError: (err) => log.warn({ err, policyId }, 'Retention preview lock renewal failed'),
  });
}

/**
 * 10.9.6: starts a manual run and resolves as soon as it holds the lock (true) or
 * found another run in progress (false). The run continues in the background and
 * records its result in managedFolderRun (the admin panel's run list).
 */
export function startRetentionRun(
  r: LockRedis = lockRedis(),
  run: (signal?: AbortSignal) => Promise<RetentionRunResult> = runRetentionPolicies,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    runRetentionLocked(r, (signal?: AbortSignal) => { resolve(true); return run(signal); }).then((out) => {
      if (out.ran) log.info(out.value, 'Manual retention run complete');
      else resolve(false);
    }, (err: unknown) => {
      log.error({ err }, 'Manual retention run failed');
      reject(err); // no-op once started
    });
  });
}

/**
 * v7.1.0: one retention run per cron fire across all instances — the instance
 * that claims the fire slot runs it, and only if no run is still in progress.
 */
export async function retentionTick(
  r: LockRedis = lockRedis(),
  run: () => Promise<RetentionRunResult> = runRetentionPolicies,
): Promise<'ran' | 'slot-taken' | 'busy'> {
  if (!(await claimSlot(r, LOCK_KEYS.retentionSlot))) return 'slot-taken';
  const out = await runRetentionLocked(r, run);
  if (out.ran) {
    log.info(out.value, 'Retention policy run complete');
    // 10.13: a failed run alerts the admins like a failed scheduled backup
    if (out.value.errors.length > 0) await notifyRetentionFailure(out.value);
    // 10.9.7: stored mailbox sizes follow the purge (the admin list shows them; inactive users never refresh them)
    await recalculateAllUsedBytes().catch((err: unknown) => log.warn({ err }, 'Mailbox sizes not recalculated'));
  }
  return out.ran ? 'ran' : 'busy';
}

/**
 * v7.1.0: one backup per schedule fire across all instances, and never two
 * overlapping runs of the same schedule (the lock is held until the backup
 * job has finished, not just until it was queued).
 */
export async function scheduleTick(
  r: LockRedis,
  scheduleId: string,
  start: () => Promise<{ done: Promise<unknown> } | null>,
): Promise<'ran' | 'slot-taken' | 'busy'> {
  if (!(await claimSlot(r, LOCK_KEYS.scheduleSlot(scheduleId)))) return 'slot-taken';
  const out = await withLock(r, LOCK_KEYS.scheduleRun(scheduleId), async () => {
    const started = await start();
    await started?.done;
  }, { onRenewError: (err) => log.warn({ err, scheduleId }, 'Backup schedule lock renewal failed') });
  return out.ran ? 'ran' : 'busy';
}

// v3.18.26: Map cron string → running CronJob; updated on schedule CRUD
const activeJobs = new Map<string, CronJob>();
// v3.18.26: master CronJob for DB reload every minute (detects UI changes)
let scheduleReloader: CronJob | null = null;

/**
 * v3.18.26: the scheduler reads the DB table `BackupSchedule`. (The env
 * variables BACKUP_SCHEDULE / BACKUP_RETENTION_DAYS never started a backup by
 * themselves; since 9.3 they are the defaults of "Empfohlene Sicherung
 * einrichten" in the BCP.) The reloader checks every 60s whether schedules
 * changed and adjusts active CronJobs.
 */
export function startBackupScheduler() {
  const retentionSchedule = process.env['RETENTION_SCHEDULE'] ?? '0 3 * * *';
  log.info({ retentionSchedule }, 'Starting backup scheduler — loading from DB');

  // Initial load
  void reloadSchedules().then(() => warnWithoutSchedules());

  // Reloader: re-read the DB every 60s, synchronize schedules
  scheduleReloader = new CronJob('* * * * *', () => { void reloadSchedules(); }, null, true, 'UTC');

  // Retention policy stays env-driven (separate worker); v7.1.0: cluster-wide lock
  const retentionJob = new CronJob(
    retentionSchedule,
    async () => {
      try {
        const outcome = await retentionTick();
        if (outcome !== 'ran') log.info({ outcome }, 'Scheduled retention run skipped (handled by another instance or still running)');
      } catch (err) {
        log.error({ err }, 'Retention policy run failed');
        await notifyRetentionFailure({ runId: null, errors: [err instanceof Error ? err.message : String(err)] });
      }
    },
    null,
    true,
    'UTC'
  );

  // Manual backups with a retention, old job rows: once a day on one instance
  const expiryJob = new CronJob('30 4 * * *', async () => {
    try {
      if (!(await claimSlot(lockRedis(), LOCK_KEYS.dailyExpirySlot))) return;
      await dailyExpiry(new Date(), { onProblem: notifyExpiryProblem }).catch((err: unknown) => log.error({ err }, 'Daily backup expiry failed'));
      await dailyStoreCare();
    } catch (err) {
      log.error({ err }, 'Daily care of the backup store failed');
    }
  }, null, true, 'UTC');

  return { scheduleReloader, retentionJob, expiryJob };
}

const GC_RETRY_MS = 10 * 60_000;
const GC_RETRIES = 36; // 6 hours: a nightly backup still running at 04:30 must not keep the collector away for good

/**
 * After the daily expiry: collector, data check, structure check, then the import of old ZIP backups that is not
 * finished (archives whose lock has ended). Nothing before the first incremental backup.
 */
export async function dailyStoreCare(retryMs = GC_RETRY_MS): Promise<void> {
  if (!(await prisma.backupStoreRun.findFirst({ select: { id: true } }))) return;
  const store = backupStore();
  // an import in progress pauses between two archives while this is held
  const wanted = await claimOne('gc-wanted').catch(() => null);
  try { await collect(store, retryMs); } finally { await wanted?.release(); }
  const damaged = await (await startStoreVerify(store, 'CRON'))?.done ?? 0;
  const recent = await prisma.backupStoreRun.findFirst({ where: { kind: 'check', status: { not: 'RUNNING' }, startedAt: { gte: new Date(Date.now() - 20 * 3_600_000) } }, select: { id: true } });
  if (damaged || !recent) await (await startStoreCheck(store, 'CRON', notifyStoreCheckProblem))?.done;
  await resumeStoreImport();
}

/** Goes on with an interrupted import, or with what it left for later; the structure check follows it. */
export async function resumeStoreImport(): Promise<boolean> {
  const store = backupStore();
  return (await resumeImport(store, { onImported: () => startStoreCheck(store, 'AFTER_RUN', notifyStoreCheckProblem) })) !== null;
}

async function collect(store: BackupStore, retryMs: number): Promise<void> {
  for (let i = 0; i <= GC_RETRIES; i++) {
    try {
      await (await startGc(store, collectorAccess(), { triggeredBy: 'CRON', dryRun: false, onProblem: notifyGcProblem })).done;
      break;
    } catch (err) {
      const again = err instanceof GcRefusedError && err.code === 'STORE_BUSY' && i < GC_RETRIES;
      if (!again) { log.warn({ err }, 'Collector of the backup store did not run today'); break; }
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }
}

/** 9.3: a clear start-up warning when no automatic mailbox backup is configured. */
async function warnWithoutSchedules(): Promise<void> {
  try {
    const n = await prisma.backupSchedule.count({ where: { enabled: true, scope: 'full' } });
    if (n === 0) {
      log.warn('No automatic full backup is configured — BCP → Backup & Restore → Einstellungen → Zeitpläne → "Zeitplan erstellen"');
    }
  } catch { /* informational only */ }
}

/** Signature each registered CronJob was created with (9.1.x: scope/format/target changes re-register). */
const activeSignatures = new Map<string, string>();

type ScheduleRow = ScheduleData & { id: string };

/** Object Lock settings an incremental backup must apply, null = off. SnapshotRefusedError when they are on and the bucket cannot lock. */
export async function assertSnapshotPossible(): Promise<ObjectLockSettings | null> {
  const lock = await loadObjectLockSettings();
  if (!lock.enabled) return null;
  if (!(await bucketLockState()).available) throw new SnapshotRefusedError();
  return lock;
}

/**
 * One mailbox into the deduplicated store; `zipKey` = the key its ZIP archive would have. Returns the
 * columns and progressMeta of its job. `plan` stores the keys on that job before the first of them is
 * uploaded: if the process ends in between, deleting or expiring the job still removes them.
 */
async function snapshotMailbox(
  t: SnapshotTarget, zipKey: string, caseReference: string | null, store: BackupStore, hold: StoreHold, plan: (extraKeys: string[]) => Promise<unknown>,
) {
  const settings = await assertSnapshotPossible(); // per mailbox: Object Lock may be switched on during a full run
  // one moment for all dates: a run that crosses the end of a lock period must not rely on the shorter locks of the last one
  const created = new Date();
  const locks = settings && snapshotLocks(settings, created);
  const keys = snapshotKeys(zipKey);
  try {
    const r = await runMailboxSnapshot(t, keys, store, {
      created, locks, known: await knownFromPrevious(t, store, locks?.objects), caseReference, ...hold, beforeCommit: async () => { await plan([keys.index, keys.pim]); },
    });
    return {
      columns: {
        downloadUrl: r.indexKey, sizeBytes: BigInt(r.bytesWritten), logicalBytes: BigInt(r.logicalBytes), messageCount: r.messages, sha256: r.indexSha256,
        ...incomplete(r.skipped),
      },
      meta: {
        mailboxId: t.mailboxId, snapshotBytes: r.ownBytes, newObjects: r.newObjects,
        extraKeys: r.pimKey ? [r.pimKey] : [], ...(r.warnings.length ? { warnings: r.warnings } : {}),
      },
    };
  } catch (err) {
    // the index first: its upload may have been stored in spite of the error, and a listed backup needs its pim
    // archive. Stored objects stay for the next run
    await deleteArchive(keys.index).catch((e: unknown) => log.warn({ err: e, key: keys.index }, 'Objects of a failed incremental backup not deleted — its job still names them'));
    throw err;
  }
}

/** An archive of the monthly copy that does not read back; `left` = its objects that could not be deleted. */
class CopyNotReadableError extends Error {
  constructor(cause: unknown, readonly left: string[]) {
    super(`Die Kopie ließ sich nach dem Schreiben nicht fehlerfrei zurücklesen — die vorige bleibt (${cause instanceof Error ? cause.message : String(cause)})`, { cause });
  }
}

/** Reads an archive back from the storage, decrypted, and compares it with the hash taken while it was written. */
async function assertReadBack(stored: { key: string; sha256: string; extraKeys: string[] }, onProgress: () => unknown): Promise<void> {
  try {
    const hash = createHash('sha256');
    for await (const chunk of (await openBackupDownload(stored.key)).stream) { hash.update(chunk as Buffer); void onProgress(); }
    if (hash.digest('hex') !== stored.sha256) throw new Error('SHA-256 stimmt nicht überein');
  } catch (err) {
    const keys = [stored.key, ...stored.extraKeys];
    // the failed job names what could not be deleted (Object Lock), so that expiry tries again
    throw new CopyNotReadableError(err, await deleteArchive(stored.key).then(() => [], () => keys));
  }
}

/** Columns of a mailbox job whose backup lacks messages that could not be read. */
const incomplete = (skipped: number) => (skipped ? { errorClass: 'PARTIAL', errorMsg: skippedNote(skipped) } : {});

/** The archive an upload left behind whose lock could not be read back: its failed job names it, so that expiry deletes it. */
const unverifiedKeys = (err: unknown): string[] | undefined => (err instanceof ObjectLockUnverifiedError ? [err.key] : undefined);

/** An export without one readable message is no backup: its file goes, the job fails. */
async function assertReadable(messages: number, skipped: number, outPath: string): Promise<void> {
  if (messages || !skipped) return;
  await rm(outPath, { force: true });
  throw nothingReadable(skipped);
}

/** The structure check follows every incremental backup (listing only). */
async function checkStoreAfterRun(store: BackupStore): Promise<void> {
  await startStoreCheck(store, 'AFTER_RUN', notifyStoreCheckProblem)
    .catch((err: unknown) => log.warn({ err }, 'Store check could not be started'));
}

/** Starts the backup of a schedule (scope full / user / system); null for an invalid row. */
export async function startScheduleBackup(schedule: ScheduleRow, triggeredBy: 'CRON' | 'MANUAL'): Promise<{ jobId: string; done: Promise<JobOutcome> } | null> {
  if (schedule.scope === 'full') return runFullBackup({ triggeredBy, scheduleId: schedule.id, format: schedule.format === 'snapshot' ? 'snapshot' : 'zip', secondCopy: schedule.secondCopy === true });
  if (schedule.scope === 'system') return runSystemBackup({ triggeredBy, scheduleId: schedule.id });
  if (schedule.scope === 'user' && schedule.targetUserId) {
    return runSingleMailboxBackup({
      userId: schedule.targetUserId,
      format: schedule.format === 'mbox' || schedule.format === 'snapshot' ? schedule.format : 'zip',
      triggeredBy,
      scheduleId: schedule.id,
    });
  }
  return null;
}

/** lastStatus of a schedule for a finished run: COMPLETED, PARTIAL (some mailboxes failed), FAILED or SKIPPED. */
export function scheduleStatusOf(o: Pick<JobOutcome, 'status' | 'failed'>): 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'SKIPPED' {
  if (o.status !== 'COMPLETED') return o.status;
  return o.failed > 0 ? 'PARTIAL' : 'COMPLETED';
}

/**
 * After a schedule run finished: record lastRunAt / lastStatus / lastJobId (9.3:
 * the status of the FINISHED job — it used to be set to COMPLETED as soon as
 * the job was queued), expire old backups of the schedule and notify the
 * admins when a scheduled (cron) run failed.
 */
export async function finishScheduleRun(schedule: ScheduleRow, outcome: JobOutcome, triggeredBy: 'CRON' | 'MANUAL'): Promise<void> {
  const status = scheduleStatusOf(outcome);
  await prisma.backupSchedule.update({
    where: { id: schedule.id },
    data: { lastRunAt: new Date(), lastStatus: status, lastJobId: outcome.jobId },
  }).catch((err: unknown) => log.warn({ err, scheduleId: schedule.id }, 'Schedule status update failed'));
  if (status !== 'FAILED' && status !== 'SKIPPED') {
    try {
      const cur = await prisma.backupSchedule.findUnique({
        where: { id: schedule.id },
        select: { name: true, retentionDays: true, keepLast: true, keepDaily: true, keepWeekly: true, keepMonthly: true, keepYearly: true },
      });
      if (cur) await expireRuns({ id: schedule.id, name: cur.name }, cur, new Date(), { onProblem: notifyExpiryProblem });
    } catch (err) {
      log.warn({ err, scheduleId: schedule.id }, 'Backup retention cleanup failed');
    }
  }
  if (status !== 'COMPLETED' && triggeredBy === 'CRON') await notifyBackupFailure(schedule, outcome);
}

const NOTIFY_THROTTLE_SEC = 6 * 3600;

/**
 * 9.3: failure notice into the INBOX of every active ORGANIZATION_MANAGEMENT /
 * SERVER_MANAGEMENT admin (internal notification, no SMTP), at most once per
 * schedule every 6 hours.
 */
export async function notifyBackupFailure(schedule: Pick<ScheduleRow, 'id' | 'name' | 'scope'>, outcome: JobOutcome): Promise<number> {
  const n = await notifyAdmins(`backup:notify:${schedule.id}`, ['ORGANIZATION_MANAGEMENT', 'SERVER_MANAGEMENT'], 'CoreMail Backup',
    (host) => failureNotice(schedule, outcome, host));
  if (n > 0) log.warn({ scheduleId: schedule.id, admins: n, status: outcome.status }, 'Backup failure notice sent to admins');
  return n;
}

/**
 * 10.13: a failed retention run (any error: a mailbox, an audit row, a lost lock)
 * → notice to the ORGANIZATION_MANAGEMENT / COMPLIANCE_MANAGEMENT admins, at
 * most once every 6 hours (same channel as backup failures).
 */
export async function notifyRetentionFailure(run: { runId: string | null; errors: string[]; dryRun?: boolean }): Promise<number> {
  const n = await notifyAdmins('retention:notify', ['ORGANIZATION_MANAGEMENT', 'COMPLIANCE_MANAGEMENT'], 'CoreMail Aufbewahrung',
    (host) => retentionFailureNotice(run, host));
  if (n > 0) log.warn({ runId: run.runId, admins: n }, 'Retention failure notice sent to admins');
  return n;
}

/** Pure: subject + text of a retention failure notice. */
export function retentionFailureNotice(run: { runId: string | null; errors: string[]; dryRun?: boolean }, hostname: string): { subject: string; bodyText: string } {
  const lines = [
    `Der Aufbewahrungslauf${run.dryRun ? ' (Probelauf)' : ''} auf ${hostname} ist mit Fehlern beendet worden.`,
    '',
    ...run.errors.slice(0, 10).map((e) => `Fehler: ${e.slice(0, 300)}`),
    ...(run.errors.length > 10 ? [`… und ${run.errors.length - 10} weitere`] : []),
    ...(run.runId ? [`Lauf: ${run.runId}`] : []),
    '',
    'Details: BCP → Compliance → Aufbewahrung → Läufe.',
  ];
  return { subject: 'Aufbewahrungslauf fehlgeschlagen', bodyText: lines.join('\n') };
}

/** Pure: subject + text of the notice about a pass of the collector. */
export function gcNotice(summary: string, host: string): { subject: string; bodyText: string } {
  return {
    subject: 'Backup-Speicher: Aufräumen nicht abgeschlossen',
    bodyText: [
      `Das Aufräumen des Sicherungsspeichers auf ${host} wurde nicht abgeschlossen: ${summary}.`,
      '',
      'Das Aufräumen löscht nur Daten, die keine Sicherung mehr verwendet. Nennt die Meldung einen fehlenden oder nicht lesbaren Index, lässt sich diese Sicherung nicht wiederherstellen, solange er fehlt.',
      'Details: BCP → Backup & Restore → Übersicht.',
    ].join('\n'),
  };
}

/** A pass of the collector stopped early or could not delete everything → notice to the admins. */
export function notifyGcProblem(summary: string): Promise<number> {
  return notifyAdmins('backup:notify:store-gc', ['ORGANIZATION_MANAGEMENT', 'SERVER_MANAGEMENT'], 'CoreMail Backup', (host) => gcNotice(summary, host));
}

/** Expired backups the storage did not delete → notice to the admins: without it a missing right would only show as a bucket that keeps growing. */
export function notifyExpiryProblem(summary: string): Promise<number> {
  return notifyAdmins('backup:notify:expiry', ['ORGANIZATION_MANAGEMENT', 'SERVER_MANAGEMENT'], 'CoreMail Backup', (host) => ({
    subject: 'Backup: abgelaufene Sicherungen nicht gelöscht',
    bodyText: [
      `Auf ${host} konnten abgelaufene Sicherungen nicht aus dem Backup-Speicher gelöscht werden: ${summary}.`,
      '',
      'Sie bleiben gespeichert und belegen Platz; der nächste Durchgang versucht es erneut. Hat der Backup-Bucket eine Objektsperre (Object Lock), braucht das Zugangskonto die Rechte, Objektversionen aufzulisten, zu lesen und zu löschen sowie Aufbewahrungsfristen und rechtliche Sperren (Legal Hold) zu lesen.',
      'Details: BCP → Backup & Restore → Übersicht.',
    ].join('\n'),
  }));
}

/** The structure check of the deduplicated store found missing or damaged objects → notice to the admins. */
export function notifyStoreCheckProblem(summary: string): Promise<number> {
  return notifyAdmins('backup:notify:store-check', ['ORGANIZATION_MANAGEMENT', 'SERVER_MANAGEMENT'], 'CoreMail Backup', (host) => ({
    subject: 'Backup-Speicher: Prüfung hat Fehler gefunden',
    bodyText: [
      `Die Prüfung des Sicherungsspeichers auf ${host} hat Fehler gefunden: ${summary}.`,
      '',
      'Alles Übrige lässt sich weiter wiederherstellen. Bitte den Backup-Speicher prüfen und eine neue inkrementelle Sicherung starten — sie lädt fehlende Nachrichten erneut hoch, solange sie noch im Postfach liegen. Eine Sicherung mit nicht lesbarem Index kann sie nicht reparieren.',
    ].join('\n'),
  }));
}

/** Internal notice into the INBOX of up to 20 active admins of the given roles, throttled per key. */
async function notifyAdmins(
  throttleKey: string, roles: string[], fromName: string,
  notice: (host: string) => { subject: string; bodyText: string },
): Promise<number> {
  try {
    const redis = getRedisClient() as unknown as { set(k: string, v: string, ex: 'EX', s: number, nx: 'NX'): Promise<string | null> };
    if ((await redis.set(throttleKey, '1', 'EX', NOTIFY_THROTTLE_SEC, 'NX')) !== 'OK') return 0;
    const admins = await prisma.user.findMany({
      where: { active: true, role: { in: roles as never } },
      select: { id: true },
      take: 20,
    });
    const settings = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { publicHostname: true } }).catch(() => null);
    const host = settings?.publicHostname ?? 'CoreMail';
    const n = notice(host);
    for (const a of admins) {
      await notifyUserInbox({
        recipientUserId: a.id,
        fromName,
        fromAddr: `postmaster@${host}`,
        subject: n.subject,
        bodyText: n.bodyText,
      });
    }
    return admins.length;
  } catch (err) {
    log.error({ err, throttleKey }, 'Admin failure notice could not be sent');
    return 0;
  }
}

/**
 * v3.18.26: synchronize active cron jobs with DB content.
 */
async function reloadSchedules(): Promise<void> {
  try {
    const dbSchedules = await prisma.backupSchedule.findMany({ where: { enabled: true } });
    const dbIds = new Set(dbSchedules.map((s) => s.id));

    // Removed or disabled schedules: stop + remove
    for (const [id, job] of activeJobs) {
      if (!dbIds.has(id)) {
        job.stop();
        activeJobs.delete(id);
        activeSignatures.delete(id);
        log.info({ scheduleId: id }, 'Schedule deactivated — stopped CronJob');
      }
    }

    // New or changed schedules: start
    for (const schedule of dbSchedules) {
      const existing = activeJobs.get(schedule.id);
      const signature = scheduleSignature(schedule as unknown as ScheduleData);
      if (existing && activeSignatures.get(schedule.id) === signature) continue; // unchanged

      if (existing) {
        existing.stop();
        activeJobs.delete(schedule.id);
        activeSignatures.delete(schedule.id);
      }

      try {
        const job = new CronJob(
          schedule.cron,
          async () => {
            try {
              // v7.1.0: only one instance runs this fire; no overlap with a still-running run
              const outcome = await scheduleTick(lockRedis(), schedule.id, async () => {
                log.info({ scheduleId: schedule.id, name: schedule.name }, 'Schedule-triggered backup starting');
                const row = schedule as unknown as ScheduleRow;
                const started = await startScheduleBackup(row, 'CRON');
                if (!started) {
                  await prisma.backupSchedule.update({ where: { id: schedule.id }, data: { lastRunAt: new Date(), lastStatus: 'INVALID' } }).catch(() => undefined);
                  return null;
                }
                await prisma.backupSchedule.update({ where: { id: schedule.id }, data: { lastJobId: started.jobId, lastStatus: 'RUNNING' } }).catch(() => undefined);
                return { done: started.done.then((o) => finishScheduleRun(row, o, 'CRON')) };
              });
              if (outcome !== 'ran') {
                log.info({ scheduleId: schedule.id, outcome }, 'Scheduled backup skipped (handled by another instance or still running)');
              }
            } catch (err) {
              log.error({ err, scheduleId: schedule.id }, 'Scheduled backup failed');
              await prisma.backupSchedule.update({
                where: { id: schedule.id },
                data: { lastRunAt: new Date(), lastStatus: 'FAILED' },
              }).catch(() => undefined);
              await notifyBackupFailure(schedule as unknown as ScheduleRow, {
                jobId: '—', status: 'FAILED', total: 1, failed: 1, errorMsg: err instanceof Error ? err.message : String(err),
              });
            }
          },
          null,
          true,
          'UTC',
        );
        activeJobs.set(schedule.id, job);
        activeSignatures.set(schedule.id, signature);
        log.info({ scheduleId: schedule.id, cron: schedule.cron, name: schedule.name }, 'Schedule registered');
      } catch (err) {
        // invalid cron expression — DB update + skip
        log.error({ err, scheduleId: schedule.id, cron: schedule.cron }, 'Invalid cron expression');
        await prisma.backupSchedule.update({
          where: { id: schedule.id },
          data: { lastStatus: 'INVALID_CRON' },
        }).catch(() => undefined);
      }
    }
  } catch (err) {
    log.error({ err }, 'reloadSchedules failed');
  }
}

interface RunOpts {
  triggeredBy?: string;
  scheduleId?: string;
}

/**
 * Status of a full backup: all mailboxes failed → FAILED; some failed → COMPLETED with an error text.
 * `partial` mailboxes have a backup without some unreadable messages; they count as failed in the outcome.
 */
export function fullBackupOutcome(jobId: string, total: number, failed: number, partial = 0): JobOutcome {
  if (total > 0 && failed === total) {
    return { jobId, status: 'FAILED', total, failed, errorMsg: `Alle ${total} Postfach-Sicherungen fehlgeschlagen` };
  }
  const errors = [
    ...(failed > 0 ? [`${failed} von ${total} Postfach-Sicherungen fehlgeschlagen`] : []),
    ...(partial > 0 ? [`${partial} von ${total} Postfach-Sicherungen unvollständig (Nachrichten nicht lesbar)`] : []),
  ];
  return { jobId, status: 'COMPLETED', total, failed: failed + partial, errorMsg: errors.join(', ') || null };
}

/** Outcome of a stored mailbox backup; `errorMsg` = messages are missing in it. */
const completedOutcome = (jobId: string, errorMsg?: string): JobOutcome => ({ jobId, status: 'COMPLETED', total: 1, failed: errorMsg ? 1 : 0, errorMsg: errorMsg ?? null });

type SnapshotColumns = {
  downloadUrl: string; sizeBytes: bigint; logicalBytes?: bigint; messageCount: number; sha256: string; errorClass?: string; errorMsg?: string;
};
type ChildColumns = Partial<Omit<SnapshotColumns, 'errorClass' | 'errorMsg'>> & {
  errorClass?: string | null; errorMsg?: string | null; status: 'RUNNING' | 'COMPLETED' | 'FAILED'; progressMeta: Record<string, unknown>; completedAt?: Date; durationMs?: number;
};

export interface FullBackupMailbox {
  mailboxId: string;
  /** null = shared mailbox. */
  userId: string | null;
  email: string;
}

/**
 * 10.9.3: what a full backup covers — EVERY mailbox: user mailboxes of active
 * and deactivated users, and shared mailboxes (before: only active users).
 */
export async function fullBackupMailboxes(): Promise<FullBackupMailbox[]> {
  const rows = await prisma.mailbox.findMany({
    orderBy: { createdAt: 'asc' },
    select: { id: true, userId: true, user: { select: { email: true } }, sharedBox: { select: { email: true } } },
  });
  return rows.flatMap((m: { id: string; userId: string | null; user: { email: string } | null; sharedBox: { email: string } | null }) => {
    const email = m.user?.email ?? m.sharedBox?.email;
    return email ? [{ mailboxId: m.id, userId: m.userId, email }] : [];
  });
}

/**
 * v3.18.26 fix: writes ONE master job upfront with status=RUNNING, then
 * child jobs per mailbox. The frontend immediately sees a RUNNING job.
 */
export async function runFullBackup(opts: RunOpts & { format?: 'zip' | 'snapshot'; secondCopy?: boolean } = {}): Promise<{ jobId: string; done: Promise<JobOutcome> }> {
  const format = opts.format ?? 'zip';
  // the monthly ZIP copy: written only when it fits, every archive read back before it counts
  const copy = opts.secondCopy ? { secondCopy: true } : {};
  // an admin gets the reason at once; a scheduled run becomes a failed run with a notice (below)
  if (format === 'snapshot' && opts.triggeredBy !== 'CRON') await assertSnapshotPossible();
  const startedAt = new Date();
  const masterJob = await prisma.backupJob.create({
    data: {
      scope: 'full',
      format,
      status: 'RUNNING',
      triggeredBy: opts.triggeredBy ?? 'MANUAL',
      ...(opts.scheduleId ? { scheduleId: opts.scheduleId } : {}),
      startedAt,
    },
  });

  const work = async (): Promise<JobOutcome> => {
    const hb = new JobHeartbeat(async (meta, progress) => {
      await prisma.backupJob.update({ where: { id: masterJob.id }, data: { progressMeta: meta as never, ...(progress !== undefined ? { progress } : {}) } });
    }, { phase: 'user-export', ...copy }).start();
    let hold: StoreHold | null = null;
    try {
      // asked now, not from the cache: the free space of a few minutes ago does not go with what is stored now
      const room = opts.secondCopy ? await storageRoom(new Date(), { force: true }) : null;
      // an external storage takes the copy (always, or when it does not fit here); it is never written to the main bucket instead
      const ext = room?.external?.next ? room.external : null;
      const extMissing = ext && ext.freeBytes !== null ? Math.max(0, room!.copy.expectedBytes - ext.freeBytes) : 0;
      if (room && (ext ? extMissing > 0 : !room.copy.fits)) {
        const missing = ext ? extMissing : room.copy.missingBytes;
        const errorMsg = ext ? `Zu wenig Platz auf dem externen Speicher für die ZIP-Kopie: es fehlen ${gbText(missing)} (erwartete Größe ${gbText(room.copy.expectedBytes)}, frei ${gbText(ext.freeBytes!)})` : `Zu wenig Speicher für die ZIP-Kopie: es fehlen ${gbText(room.copy.missingBytes)} (erwartete Größe ${gbText(room.copy.expectedBytes)}, belegt ${gbText(room.usedBytes)} von ${gbText(room.budgetBytes!)}, Reserve für die täglichen Sicherungen ${gbText(room.reserveBytes)})`;
        const meta = hb.stop();
        await prisma.backupJob.update({
          where: { id: masterJob.id },
          data: { status: 'SKIPPED', errorMsg, completedAt: new Date(), durationMs: Date.now() - startedAt.getTime(), progressMeta: { ...meta, phase: 'skipped', missingBytes: missing } as never },
        });
        log.warn({ masterJobId: masterJob.id, missingBytes: missing, external: !!ext }, 'Monthly ZIP copy skipped: not enough room');
        return { jobId: masterJob.id, status: 'SKIPPED', total: 0, failed: 0, errorMsg };
      }
      if (format === 'snapshot') await assertSnapshotPossible();
      const store = format === 'snapshot' ? backupStore() : null; // one S3 client for the run
      if (store) hold = await holdStore(store, () => hb.update({ phase: 'wait' }));
      const users = await fullBackupMailboxes();
      let total = 0;
      let failed = 0;
      let partial = 0;
      let totalSize = 0n;
      let totalMessages = 0;
      let totalLogical = 0n;
      const usedKeys = new Set<string>();

      for (let i = 0; i < users.length; i++) {
        const user = users[i]!;
        // Progress update on the master job
        await hb.update(
          { phase: 'user-export', current: i + 1, total: users.length, currentUser: user.email },
          Math.round((i / Math.max(1, users.length)) * 100),
        );

        const childStarted = new Date();
        const childMeta = { parentJobId: masterJob.id, mailboxId: user.mailboxId, email: user.email, ...copy };
        let planned: { jobId: string; extraKeys: string[] } | null = null;
        /** The mailbox's job: created when it ends, for an incremental backup already before its first upload. */
        const saveChild = async (data: ChildColumns): Promise<string> => {
          const jobId = (planned as { jobId: string } | null)?.jobId;
          if (jobId) {
            await prisma.backupJob.update({ where: { id: jobId }, data: data as never });
            return jobId;
          }
          return (await prisma.backupJob.create({
            data: {
              userId: user.userId, scope: 'user', format, startedAt: childStarted, triggeredBy: opts.triggeredBy ?? 'MANUAL', parentJobId: masterJob.id,
              ...(opts.scheduleId ? { scheduleId: opts.scheduleId } : {}), ...data as object,
            },
          })).id;
        };
        try {
          let part: { columns: SnapshotColumns; meta: Record<string, unknown> };
          if (store) {
            part = await snapshotMailbox(user, fullBackupMailboxKey(usedKeys, startedAt, masterJob.id, user), null, store, hold!, async (extraKeys) => {
              // host + heartbeat: the start-up cleanup and the watchdog know it like any running job
              const progressMeta = { phase: 'upload', ...childMeta, extraKeys, host: currentHost(), heartbeatAt: new Date().toISOString() };
              planned = { jobId: await saveChild({ status: 'RUNNING', progressMeta }), extraKeys };
            });
          } else {
            const outPath = join(tmpdir(), `coremail-backup-${user.mailboxId}-${Date.now()}.zip`);
            const { messageCount, catalogue } = await exportZip(user.userId, null, outPath, user.mailboxId);
            await assertReadable(messageCount, catalogue.skipped, outPath);
            const localKey = fullBackupMailboxKey(usedKeys, startedAt, masterJob.id, user);
            const s3Key = ext ? externalKey(localKey, ext.id) : localKey;
            const fileSize = (await stat(outPath).catch(() => null))?.size ?? 0;
            if (ext) {
              // nothing lists an external storage: the job names the archive before it is written, so a restart never leaves one nobody knows
              // with the temporary names an SFTP server or a folder writes under: a crash leaves those, and they go with the job
              const names = [`${s3Key}${ENCRYPTED_SUFFIX}`, `${s3Key}.index${ENCRYPTED_SUFFIX}`];
              const extraKeys = [...names, ...names.map((k) => `${k}.part`)];
              planned = { jobId: await saveChild({ status: 'RUNNING', progressMeta: { phase: 'upload', ...childMeta, extraKeys, host: currentHost(), heartbeatAt: new Date().toISOString() } }), extraKeys };
            }
            // Stored encrypted under <s3Key>.enc; the plaintext temp file is removed even on failure
            const stored = await storeArchive(outPath, s3Key, 'application/zip', catalogue, async () => ({ mailboxId: user.mailboxId, userId: user.userId, owner: user.email }));
            if (opts.secondCopy) await assertReadBack(stored, () => hb.touch());
            part = {
              columns: { downloadUrl: stored.key, sizeBytes: BigInt(fileSize), messageCount, sha256: stored.sha256, ...incomplete(catalogue.skipped) },
              meta: stored.extraKeys.length ? { extraKeys: stored.extraKeys } : {},
            };
          }

          await saveChild({
            // null: the watchdog may have written an error during a very slow upload
            status: 'COMPLETED', errorClass: null, errorMsg: null, ...part.columns, completedAt: new Date(), durationMs: Date.now() - childStarted.getTime(),
            progressMeta: { phase: 'done', ...childMeta, ...part.meta },
          });
          total++;
          if (part.columns.errorClass) partial++;
          totalSize += part.columns.sizeBytes;
          totalLogical += part.columns.logicalBytes ?? 0n;
          totalMessages += part.columns.messageCount;
        } catch (err) {
          failed++;
          log.error({ err, userId: user.userId, mailboxId: user.mailboxId }, 'Mailbox backup failed');
          // the planned keys stay on the job: the clean-up after the error may have failed too
          const extraKeys = (planned as { extraKeys: string[] } | null)?.extraKeys ?? (err instanceof CopyNotReadableError ? err.left : unverifiedKeys(err));
          await saveChild({
            status: 'FAILED', errorMsg: err instanceof Error ? err.message : String(err), errorClass: classifyError(err), completedAt: new Date(),
            progressMeta: { phase: 'failed', ...childMeta, ...(extraKeys ? { extraKeys } : {}) },
            // its job may have been deleted meanwhile: the other mailboxes still get their backup
          }).catch((e: unknown) => log.error({ err: e, mailboxId: user.mailboxId }, 'Failed mailbox backup not recorded'));
          // the same for every other mailbox, and each would leave a locked archive behind
          if (err instanceof ObjectLockUnverifiedError) throw err;
          // the external storage does not take the copy: every other mailbox would wait for the same answer
          if (err instanceof ExternalStorageError) throw err;
        }
      }

      const outcome = fullBackupOutcome(masterJob.id, users.length, failed, partial);
      const finishedAt = new Date();
      const meta = hb.stop();
      await prisma.backupJob.update({
        where: { id: masterJob.id },
        data: {
          status: outcome.status,
          progress: 100,
          completedAt: finishedAt,
          durationMs: finishedAt.getTime() - startedAt.getTime(),
          sizeBytes: totalSize,
          ...(format === 'snapshot' ? { logicalBytes: totalLogical } : {}),
          messageCount: totalMessages,
          errorMsg: outcome.errorMsg,
          ...(outcome.failed > 0 ? { errorClass: outcome.status === 'FAILED' ? 'UNKNOWN' : 'PARTIAL' } : {}),
          progressMeta: { ...meta, phase: 'done', current: total, total: users.length, failed: outcome.failed } as never,
        },
      });
      log.info({ userCount: total, failed, partial, masterJobId: masterJob.id }, 'Full backup complete');
      if (store) await checkStoreAfterRun(store);
      return outcome;
    } catch (err) {
      hb.stop();
      log.error({ err, masterJobId: masterJob.id }, 'Full backup failed');
      const errorMsg = err instanceof Error ? err.message : String(err);
      await prisma.backupJob.update({
        where: { id: masterJob.id },
        data: {
          status: 'FAILED',
          errorMsg,
          errorClass: classifyError(err),
          completedAt: new Date(),
        },
      }).catch(() => undefined);
      return { jobId: masterJob.id, status: 'FAILED', total: 0, failed: 0, errorMsg };
    } finally {
      await (hold as StoreHold | null)?.lease.release();
    }
  };
  // v7.1.0: done settles when the backup has finished (scheduler run lock)
  const done = runInBackground(work, masterJob.id);
  return { jobId: masterJob.id, done };
}

/**
 * v3.18.26: per-mailbox backup (admin action or schedule).
 * Synchronously returnable jobId, the async worker does the rest.
 */
export async function runSingleMailboxBackup(opts: {
  userId: string;
  /** 'snapshot' = incremental into the deduplicated store: always the whole mailbox. */
  format: 'mbox' | 'zip' | 'snapshot';
  folderIds?: string[] | null;
  triggeredBy?: string;
  scheduleId?: string;
  /** 10.13: case reference of an admin export (validated by the caller), stored on the job and in the manifest. */
  caseReference?: string | null;
}): Promise<{ jobId: string; done: Promise<JobOutcome> }> {
  if (opts.format === 'snapshot' && opts.triggeredBy !== 'CRON') await assertSnapshotPossible();
  const startedAt = new Date();
  const job = await prisma.backupJob.create({
    data: {
      userId: opts.userId,
      scope: 'user',
      format: opts.format,
      status: 'RUNNING',
      triggeredBy: opts.triggeredBy ?? 'MANUAL',
      ...(opts.scheduleId ? { scheduleId: opts.scheduleId } : {}),
      ...(opts.caseReference ? { caseReference: opts.caseReference } : {}),
      startedAt,
    },
  });

  const work = async (): Promise<JobOutcome> => {
    const hb = new JobHeartbeat(async (meta) => {
      await prisma.backupJob.update({ where: { id: job.id }, data: { progressMeta: meta as never } });
    }, { phase: 'export' }).start();
    let hold: StoreHold | null = null;
    try {
      if (opts.format === 'snapshot') {
        const box = await prisma.mailbox.findFirst({ where: { userId: opts.userId }, select: { id: true, user: { select: { email: true } } } });
        if (!box) throw new Error('Postfach nicht gefunden');
        const store = backupStore();
        hold = await holdStore(store, () => hb.update({ phase: 'wait' }));
        const snap = await snapshotMailbox(
          { mailboxId: box.id, userId: opts.userId, email: box.user?.email ?? '' }, `mailbox/${opts.userId}/${Date.now()}.zip`, opts.caseReference ?? null, store, hold,
          async (extraKeys) => {
            await hb.update({ phase: 'upload', extraKeys }); // for the next heartbeats; may skip this write
            await prisma.backupJob.update({ where: { id: job.id }, data: { progressMeta: hb.snapshot() as never } });
          },
        );
        const finishedAt = new Date();
        const meta = hb.stop();
        await prisma.backupJob.update({
          where: { id: job.id },
          data: {
            status: 'COMPLETED', progress: 100, ...snap.columns, completedAt: finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime(),
            progressMeta: { ...meta, phase: 'done', ...snap.meta } as never,
          },
        });
        await checkStoreAfterRun(store);
        return completedOutcome(job.id, snap.columns.errorMsg);
      }
      const outPath = join(tmpdir(), `coremail-mbox-${opts.userId}-${Date.now()}.${opts.format === 'mbox' ? 'mbox' : 'zip'}`);
      const folderIds = opts.folderIds ?? null;
      let messageCount = 0;
      let skipped = 0;
      let catalogue: Catalogue | null = null;

      if (opts.format === 'mbox') {
        ({ messageCount, skipped } = await exportMbox(opts.userId, folderIds, outPath));
      } else {
        ({ messageCount, catalogue } = await exportZip(opts.userId, folderIds, outPath, undefined, { caseReference: opts.caseReference ?? null }));
        skipped = catalogue.skipped;
      }
      await assertReadable(messageCount, skipped, outPath);

      const s3Key = `mailbox/${opts.userId}/${Date.now()}.${opts.format === 'mbox' ? 'mbox' : 'zip'}`;
      const contentType = opts.format === 'mbox' ? 'application/mbox' : 'application/zip';
      const fileSize = (await stat(outPath).catch(() => null))?.size ?? 0;
      await hb.update({ phase: 'upload' });
      // Stored encrypted under <s3Key>.enc; the plaintext temp file is removed even on failure
      const box = await prisma.mailbox.findFirst({ where: { userId: opts.userId }, select: { id: true, user: { select: { email: true } } } }).catch(() => null);
      const stored = await storeArchive(outPath, s3Key, contentType, catalogue, async () => ({ mailboxId: box?.id ?? null, userId: opts.userId, owner: box?.user?.email ?? null }));

      const finishedAt = new Date();
      const meta = hb.stop();
      await prisma.backupJob.update({
        where: { id: job.id },
        data: {
          status: 'COMPLETED',
          progress: 100,
          // the stored key — downloads go through /backup/admin/download/:jobId (MinIO is internal only)
          downloadUrl: stored.key,
          completedAt: finishedAt,
          durationMs: finishedAt.getTime() - startedAt.getTime(),
          sizeBytes: BigInt(fileSize),
          messageCount,
          // 10.13: hash of the archive as the admin downloads it (decrypted) — export evidence
          sha256: stored.sha256,
          ...incomplete(skipped),
          progressMeta: { ...meta, phase: 'done', ...(box ? { mailboxId: box.id } : {}), ...(stored.extraKeys.length ? { extraKeys: stored.extraKeys } : {}) } as never,
        },
      });
      return completedOutcome(job.id, incomplete(skipped).errorMsg);
    } catch (err) {
      const meta = hb.stop();
      log.error({ err, jobId: job.id }, 'Single-mailbox backup failed');
      const errorMsg = err instanceof Error ? err.message : String(err);
      const extraKeys = opts.format === 'snapshot' ? undefined : unverifiedKeys(err); // an incremental backup has named its keys already
      await prisma.backupJob.update({
        where: { id: job.id },
        data: {
          status: 'FAILED',
          errorMsg,
          errorClass: classifyError(err),
          completedAt: new Date(),
          ...(extraKeys ? { progressMeta: { ...meta, phase: 'failed', extraKeys } as never } : {}),
        },
      }).catch(() => undefined);
      return { jobId: job.id, status: 'FAILED', total: 1, failed: 1, errorMsg };
    } finally {
      await hold?.lease.release();
    }
  };
  const done = runInBackground(work, job.id);
  return { jobId: job.id, done };
}
