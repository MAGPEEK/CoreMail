import { initRuntimeLogLevel } from '@coremail/core';
import express from 'express';
import { CronJob } from 'cron';
import { z } from 'zod';
import { connectDatabase } from '@coremail/storage';
import { startLogForwarding } from '@coremail/storage';
import {
  getRedisClient, createLogger,
  installProcessGuards, installAsyncErrorHandling, errorMiddleware, requireInternal, resolveBindHost,
} from '@coremail/core';
import { parseLimit, isSafeArchiveKey, canDownloadBackup } from './http-utils.js';
import { authenticateBackupRequest, mayUseBackupAdmin } from './auth.js';
import {
  runFullBackup, runSingleMailboxBackup, startBackupScheduler, startRetentionRun,
  startScheduleBackup, finishScheduleRun, previewRetentionExclusive, assertSnapshotPossible, notifyStoreCheckProblem, notifyGcProblem, resumeStoreImport,
} from './scheduler/index.js';
import { checkTarget, HostKeyError, isExternalKey, loadTarget, parseTarget, resetTargetCache, saveTarget, targetView } from './upload/copy-target.js';
import { parseStorageBudget, storageRoom } from './scheduler/storage-budget.js';
import { parseCaseReference } from './export/manifest.js';
import {
  listBackups, ensureBackupBucket, openBackupDownload, backupKeyring, streamObject,
  bucketLockState, loadObjectLockSettings,
} from './upload/s3.js';
import { parseObjectLockInput } from './upload/object-lock.js';
import { BackupDecryptError, BackupKeyConfigError, openDecryptedStream } from './crypto/backup-crypto.js';
import { prepareUploadedFile } from './restore/import-file.js';
import { KEEP_FIELDS, parseRetentionDays, parseScheduleInput, recommendedSchedules, type ScheduleData } from './scheduler/schedule-input.js';
import { backfillParentJobIds, parsePinNote, previewExpiry, setManualRetention, setRunPin } from './scheduler/backup-runs.js';
import { listRuns, utcRange } from './scheduler/run-list.js';
import { cachedOverview, clearOverviewCache } from './scheduler/overview.js';
import { withLock, LOCK_KEYS, type LockRedis } from './scheduler/locks.js';
import { RUNNING_STATUSES, isStale, isStalled, stallTimeoutMs, isOrphanAtStartup, currentHost } from './scheduler/job-progress.js';
import { parseRestoreRequest, parseUploadQuery, restoreFolderName, restoreConfirmations } from './restore/source.js';
import { registerDeleteRoutes } from './delete-routes.js';
import { liveStoreRuns } from './store/runs.js';
import { isSnapshotKey } from './store/object-codec.js';
import { registerStoreRoutes, sendSnapshot, sendSnapshotRefusal } from './store/routes.js';
import { openForRestore } from './store/snapshot-read.js';
import { registerItemRoutes, RESTORE_BUSY, RESTORE_LOCK_TTL_MS, sendRestoreError } from './restore/item-routes.js';
import {
  RestoreHttpError, restoreConfig, resolveArchive, resolveTarget, createRestoreJob,
  executeRestoreJob, removeStaleTempDirs, restoreTempDir, writeCapped, writeUploadCapped, detectFormat, zipManifestHead,
  assertTargetConfirmed, assertRestoreQuota, fileSha256, previousRestoreFolder, restoreErrorMessage,
  isLegacyImportQuery, legacyImportResult, legacyImportTimeoutMs, waitWithTimeout,
  type PreparedRestore,
} from './restore/job.js';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { prisma } from '@coremail/storage';

const log = createLogger('backup-service');
installProcessGuards(log);
installAsyncErrorHandling(express);
const app = express();
// 9.1: routes match case-sensitively, like the RBAC path checks in http-utils.ts
// (Express matches case-insensitively by default: /backup/admin/DOWNLOAD/x would
// otherwise reach the download handler). Must be set before the first route.
app.set('case sensitive routing', true);
const PORT = parseInt(process.env['BACKUP_PORT'] ?? '3004', 10);

// v3.18.30 CRITICAL FIX: BigInt fields (BackupJob.sizeBytes) crash
// JSON.stringify(). A global replacer converts BigInt → String. Prevents
// the whole backup-service from crashing on every /jobs call and supervisord
// restarting it — which caused the symptoms "no users in dropdown" + "no status
// for running jobs".
//
// Monkey-patch of res.json — alternatively one could serialize manually per
// endpoint, but that is error-prone. Global is cleaner.
const _origJson = express.response.json;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(express.response as any).json = function (this: express.Response, body: unknown): express.Response {
  const safe = JSON.parse(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  return _origJson.call(this, safe);
};

app.use(express.json({ limit: '2mb' })); // restore-items / download-items name up to 1000 archive paths

// Auth middleware (auth.ts): revoked sessions, deactivated accounts → 401; the
// role and the admin scope come from the database, not from the token.
async function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
  const outcome = await authenticateBackupRequest(req.get('Authorization') ?? '');
  if (!outcome.ok) {
    if (outcome.status === 503) res.set('Retry-After', '30');
    res.status(outcome.status).json(outcome.body);
    return;
  }
  const authed = req as AuthedRequest;
  authed.userId = outcome.caller.userId;
  authed.role = outcome.caller.role;
  authed.scoped = outcome.caller.scoped;
  next();
}

// v6 RBAC: backups belong to the "servers" area of the api-gateway matrix
// (ORGANIZATION_MANAGEMENT + SERVER_MANAGEMENT write, VIEW_ONLY_ORG read);
// organisation-wide only — a domain-scoped admin is refused (docs/rbac.md).
async function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
  await requireAuth(req, res, () => {
    if (!mayUseBackupAdmin(req as AuthedRequest, req.method, req.path)) {
      res.status(403).json({ error: 'Admin role required' }); return;
    }
    next();
  });
}

type AuthedRequest = express.Request & { userId: string; role: string; scoped: boolean };

// Health
app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'backup-service' }));

// ─── Admin backup ────────────────────────────────────────────────────────────

// The dashboard shows an admin's own change at once, not after the cache time
app.use('/backup/admin', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') res.on('finish', clearOverviewCache);
  next();
});

// GET /backup/admin/overview?month=YYYY-MM — figures of the backup dashboard (UTC month, default: this one)
app.get('/backup/admin/overview', requireAdmin, async (req, res) => {
  const month = req.query['month'] ?? new Date().toISOString().slice(0, 7);
  if (typeof month !== 'string' || month.length !== 7 || !utcRange(month)) { res.status(400).json({ error: 'month must be YYYY-MM' }); return; }
  res.json(await cachedOverview(month));
});

// GET /backup/admin/runs?scheduleId=&day=YYYY-MM-DD&cursor= — backup runs, newest first
app.get('/backup/admin/runs', requireAdmin, async (req, res) => {
  const { scheduleId, cursor, day } = req.query;
  for (const v of [scheduleId, cursor]) {
    if (v !== undefined && (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v))) { res.status(400).json({ error: 'invalid scheduleId or cursor' }); return; }
  }
  const range = typeof day === 'string' && day.length === 10 ? utcRange(day) : null;
  if (day !== undefined && !range) { res.status(400).json({ error: 'day must be YYYY-MM-DD' }); return; }
  res.json(await listRuns({
    ...(scheduleId ? { scheduleId: scheduleId as string } : {}), ...(cursor ? { cursor: cursor as string } : {}), ...(range ? { day: range } : {}),
  }));
});

// Retention of manual backups: null = kept until deleted. Changing it: ORGANIZATION_MANAGEMENT only.
app.get('/backup/admin/settings/retention', requireAdmin, async (_req, res) => {
  const row = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { manualRetentionDays: true } });
  res.json({ manualRetentionDays: row?.manualRetentionDays ?? null });
});

app.put('/backup/admin/settings/retention', requireAdmin, async (req, res) => {
  if ((req as AuthedRequest).role !== 'ORGANIZATION_MANAGEMENT') {
    res.status(403).json({ error: 'Die Aufbewahrung manueller Sicherungen darf nur die Organisationsverwaltung ändern' });
    return;
  }
  const days = (req.body as { manualRetentionDays?: unknown } | undefined)?.manualRetentionDays;
  const parsed = days === null ? { ok: true as const, days: null } : parseRetentionDays(days, 'manualRetentionDays');
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  await setManualRetention(parsed.days, (req as AuthedRequest).userId);
  res.json({ manualRetentionDays: parsed.days });
});

// GET/PUT /backup/admin/settings/storage — storage available for backups, what is used, and whether the next monthly ZIP copy fits
app.get('/backup/admin/settings/storage', requireAdmin, async (_req, res) => {
  res.json(await storageRoom());
});

app.put('/backup/admin/settings/storage', requireAdmin, async (req, res) => {
  if ((req as AuthedRequest).role !== 'ORGANIZATION_MANAGEMENT') {
    res.status(403).json({ error: 'Den verfügbaren Speicher für Sicherungen darf nur die Organisationsverwaltung ändern' });
    return;
  }
  const parsed = parseStorageBudget(req.body);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  const data = { storageBudgetBytes: parsed.bytes === null ? null : BigInt(parsed.bytes), updatedBy: (req as AuthedRequest).userId };
  await prisma.backupSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', ...data }, update: data });
  res.json(await storageRoom());
});

// POST /backup/admin/settings/storage/detect — ask the storage again how much room it has (no input: what is asked comes from the configuration)
app.post('/backup/admin/settings/storage/detect', requireAdmin, async (_req, res) => {
  res.json(await storageRoom(new Date(), { force: true }));
});

// GET/PUT/DELETE /backup/admin/settings/copy-target — external storage for the monthly ZIP copy.
// Changing it: ORGANIZATION_MANAGEMENT only (the server connects to the address). PUT checks the target
// (write, read back, delete) and saves only what passed; the secret is never returned.
app.get('/backup/admin/settings/copy-target', requireAdmin, async (_req, res) => {
  res.json(await targetView());
});

const orgOnly = (req: express.Request, res: express.Response): boolean => {
  if ((req as AuthedRequest).role === 'ORGANIZATION_MANAGEMENT') return true;
  res.status(403).json({ error: 'Den externen Speicher darf nur die Organisationsverwaltung ändern' });
  return false;
};

app.put('/backup/admin/settings/copy-target', requireAdmin, async (req, res) => {
  if (!orgOnly(req, res)) return;
  resetTargetCache(); // the stored secret as it is now, not as it was up to 30 seconds ago
  const parsed = parseTarget(req.body, await loadTarget());
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  try {
    await checkTarget(parsed.config);
  } catch (err) {
    // an SFTP server nobody confirmed yet: the admin compares its fingerprint (`id`) and sends it back as hostKey
    if (err instanceof HostKeyError) { res.status(409).json({ error: 'Der SFTP-Server ist noch nicht bestätigt', id: err.fingerprint }); return; }
    log.warn({ err, kind: parsed.config.kind }, 'External storage did not pass its check');
    res.status(422).json({ error: `Der Speicher hat die Prüfung nicht bestanden: ${err instanceof Error ? err.message : String(err)}` });
    return;
  }
  await saveTarget(parsed.config, (req as AuthedRequest).userId);
  res.json(await targetView());
});

app.delete('/backup/admin/settings/copy-target', requireAdmin, async (req, res) => {
  if (!orgOnly(req, res)) return;
  await saveTarget(null, (req as AuthedRequest).userId);
  res.json(await targetView());
});

// PUT/DELETE /backup/admin/jobs/:id/pin — a pinned run survives every retention rule and cannot be deleted
app.put('/backup/admin/jobs/:id/pin', requireAdmin, async (req, res) => {
  const parsed = parsePinNote(req.body);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  sendPinResult(res, await setRunPin((req.params as { id: string }).id, { userId: (req as AuthedRequest).userId, note: parsed.note }), true, parsed.note);
});

app.delete('/backup/admin/jobs/:id/pin', requireAdmin, async (req, res) => {
  sendPinResult(res, await setRunPin((req.params as { id: string }).id, null), false, null);
});

function sendPinResult(res: express.Response, out: Awaited<ReturnType<typeof setRunPin>>, pinned: boolean, note: string | null): void {
  if (out === 'not-found') res.status(404).json({ error: 'Sicherung nicht gefunden' });
  else if (out === 'no-archive') res.status(409).json({ error: 'Die Sicherung ist bereits abgelaufen und kann nicht mehr angeheftet werden' });
  else res.json({ jobId: out.jobId, pinned, note });
}

// POST /backup/admin/full — trigger immediate full backup
// v3.18.26: returns the job ID so the frontend can see the RUNNING job immediately
// Body { format: 'snapshot' } = incremental into the deduplicated store (default: zip).
app.post('/backup/admin/full', requireAdmin, async (req, res) => {
  const format = (req.body as { format?: unknown } | undefined)?.format ?? 'zip';
  if (format !== 'zip' && format !== 'snapshot') { res.status(400).json({ error: 'format must be zip or snapshot' }); return; }
  try {
    const { jobId } = await runFullBackup({ triggeredBy: 'MANUAL', format });
    res.status(202).json({ message: 'Full backup started', jobId, format });
  } catch (err) {
    if (sendSnapshotRefusal(res, err)) return;
    log.error({ err }, 'Manual full backup failed to start');
    res.status(500).json({ error: 'Failed to start backup', detail: err instanceof Error ? err.message : String(err) });
  }
});

// v3.18.26 — POST /backup/admin/mailbox/:userId — single-mailbox backup
app.post('/backup/admin/mailbox/:userId', requireAdmin, async (req, res) => {
  const { userId } = req.params as { userId: string };
  const format = ((req.body as { format?: string })?.format ?? 'zip') as 'mbox' | 'zip' | 'snapshot';
  if (format !== 'mbox' && format !== 'zip' && format !== 'snapshot') {
    res.status(400).json({ error: 'format must be mbox, zip or snapshot' });
    return;
  }
  // 10.13: optional case reference (export evidence: job + manifest)
  const caseRef = parseCaseReference((req.body as { caseReference?: unknown })?.caseReference);
  if (!caseRef.ok) { res.status(400).json({ error: caseRef.error }); return; }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true } });
  if (!user) { res.status(404).json({ error: 'User not found' }); return; }
  try {
    const { jobId } = await runSingleMailboxBackup({ userId, format, triggeredBy: 'MANUAL', caseReference: caseRef.value });
    res.status(202).json({ message: 'Mailbox backup started', jobId, userEmail: user.email, caseReference: caseRef.value });
  } catch (err) {
    if (sendSnapshotRefusal(res, err)) return;
    log.error({ err, userId }, 'Manual mailbox backup failed to start');
    res.status(500).json({ error: 'Failed to start backup', detail: err instanceof Error ? err.message : String(err) });
  }
});

/** Cron smoke test via the CronJob constructor (same parser the scheduler uses). */
function validCron(cron: string): boolean {
  try {
    new CronJob(cron, () => undefined, null, false, 'UTC');
    return true;
  } catch {
    return false;
  }
}

// 9.1.x — GET /backup/admin/encryption — key state for the BCP (never the key itself)
app.get('/backup/admin/encryption', requireAdmin, (_req, res) => {
  try {
    const ring = backupKeyring();
    res.json({
      encrypted: true,
      keySource: ring.current.source, // 'env' = BACKUP_ENCRYPTION_KEY, 'derived' = from JWT_SECRET + PEPPER
      keyId: ring.current.id.toString('hex'),
      decryptKeys: ring.keys.length,
    });
  } catch (err) {
    res.json({ encrypted: false, keySource: null, error: err instanceof Error ? err.message : String(err) });
  }
});

// 10.13 — S3 Object Lock for stored backups: settings + the bucket's capability.
// `bucket.available=false` (reason not-enabled | unreachable) = the feature is unavailable;
// CoreMail never enables Object Lock on an existing bucket.
app.get('/backup/admin/object-lock', requireAdmin, async (_req, res) => {
  const [settings, bucket] = await Promise.all([loadObjectLockSettings(), bucketLockState(true)]);
  res.json({ settings, bucket });
});

// PUT — ORGANIZATION_MANAGEMENT only (COMPLIANCE mode cannot be shortened by anyone).
// Switching it on needs a bucket with Object Lock (409 otherwise).
app.put('/backup/admin/object-lock', requireAdmin, async (req, res) => {
  if ((req as AuthedRequest).role !== 'ORGANIZATION_MANAGEMENT') {
    res.status(403).json({ error: 'Die Objektsperre darf nur die Organisationsverwaltung ändern' });
    return;
  }
  const parsed = parseObjectLockInput(req.body);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  const bucket = await bucketLockState(true);
  if (parsed.value.enabled && !bucket.available) {
    res.status(409).json({
      error: bucket.reason === 'not-enabled'
        ? 'Der Backup-Bucket wurde ohne Objektsperre (Object Lock) angelegt — sie lässt sich nur für einen neuen Bucket einschalten'
        : 'Der Backup-Speicher ist nicht erreichbar — Objektsperre nicht prüfbar',
      bucket,
    });
    return;
  }
  const v = parsed.value;
  const data = { objectLockEnabled: v.enabled, objectLockMode: v.mode, objectLockDays: v.days, updatedBy: (req as AuthedRequest).userId };
  await prisma.backupSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', ...data }, update: data });
  res.json({ settings: v, bucket });
});

// v3.18.26 — backup schedules CRUD (DB-driven instead of env variable)

// GET /backup/admin/schedules — list all schedules
app.get('/backup/admin/schedules', requireAdmin, async (_req, res) => {
  const schedules = await prisma.backupSchedule.findMany({
    orderBy: { createdAt: 'desc' },
  });
  res.json(schedules);
});

/** True = answered with 409: Object Lock is switched on, but the bucket cannot lock an incremental backup. */
async function refuseSnapshot(res: express.Response): Promise<boolean> {
  try {
    await assertSnapshotPossible();
    return false;
  } catch (err) {
    if (sendSnapshotRefusal(res, err)) return true;
    throw err;
  }
}

// POST /backup/admin/schedules — create a new schedule
app.post('/backup/admin/schedules', requireAdmin, async (req, res) => {
  // 9.1.x: scope/format/target/retention validated (scope 'user' without a target never ran)
  const parsed = parseScheduleInput(req.body);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  const body = parsed.data as ScheduleData;
  if (!validCron(body.cron)) { res.status(400).json({ error: 'Invalid cron expression' }); return; }
  if (body.format === 'snapshot' && await refuseSnapshot(res)) return;
  if (body.targetUserId && !(await prisma.user.findUnique({ where: { id: body.targetUserId }, select: { id: true } }))) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  const actorId = (req as express.Request & { userId: string }).userId;
  const created = await prisma.backupSchedule.create({
    data: {
      name: body.name,
      cron: body.cron,
      scope: body.scope,
      format: body.format,
      ...(body.targetUserId ? { targetUserId: body.targetUserId } : {}),
      retentionDays: body.retentionDays,
      ...Object.fromEntries(KEEP_FIELDS.flatMap((f) => (body[f] == null ? [] : [[f, body[f]]]))),
      enabled: body.enabled,
      createdBy: actorId,
    },
  });
  res.status(201).json(created);
});

// PUT /backup/admin/schedules/:id — edit a schedule
app.put('/backup/admin/schedules/:id', requireAdmin, async (req, res) => {
  const { id } = req.params as { id: string };
  const current = await prisma.backupSchedule.findUnique({ where: { id } });
  if (!current) { res.status(404).json({ error: 'Schedule not found' }); return; }
  const parsed = parseScheduleInput(req.body, current as unknown as ScheduleData);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  const body = parsed.data;
  if (body.cron !== undefined && !validCron(body.cron)) { res.status(400).json({ error: 'Invalid cron expression' }); return; }
  if (body.format === 'snapshot' && await refuseSnapshot(res)) return;
  if (body.targetUserId && !(await prisma.user.findUnique({ where: { id: body.targetUserId }, select: { id: true } }))) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  const updates: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) if (v !== undefined) updates[k] = v;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updated = await prisma.backupSchedule.update({ where: { id }, data: updates as any });
  res.json(updated);
});

// POST /backup/admin/schedules/:id/retention-preview — dry run of keep rules (body: retentionDays and
// keep fields; a missing field = the stored value). Nothing is saved or deleted.
app.post('/backup/admin/schedules/:id/retention-preview', requireAdmin, async (req, res) => {
  const { id } = req.params as { id: string };
  const current = await prisma.backupSchedule.findUnique({ where: { id } });
  if (!current) { res.status(404).json({ error: 'Schedule not found' }); return; }
  const parsed = parseScheduleInput(req.body, current as unknown as ScheduleData);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  res.json(await previewExpiry(id, { ...current, ...parsed.data }));
});

// DELETE /backup/admin/schedules/:id
app.delete('/backup/admin/schedules/:id', requireAdmin, async (req, res) => {
  const { id } = req.params as { id: string };
  await prisma.backupSchedule.delete({ where: { id } }).catch(() => undefined);
  res.json({ ok: true });
});

// POST /backup/admin/schedules/:id/run-now — trigger a schedule manually
// 9.3: scope "system" too; lastRunAt / lastStatus / retention follow the finished job
app.post('/backup/admin/schedules/:id/run-now', requireAdmin, async (req, res) => {
  const { id } = req.params as { id: string };
  const schedule = await prisma.backupSchedule.findUnique({ where: { id } });
  if (!schedule) { res.status(404).json({ error: 'Schedule not found' }); return; }
  try {
    const row = schedule as unknown as ScheduleData & { id: string };
    const started = await startScheduleBackup(row, 'MANUAL');
    if (!started) { res.status(400).json({ error: 'Schedule has invalid scope/targetUserId combination' }); return; }
    await prisma.backupSchedule.update({ where: { id }, data: { lastJobId: started.jobId, lastStatus: 'RUNNING' } }).catch(() => undefined);
    void started.done.then((o) => finishScheduleRun(row, o, 'MANUAL'));
    res.json({ message: 'Triggered', jobId: started.jobId });
  } catch (err) {
    if (sendSnapshotRefusal(res, err)) return;
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to trigger' });
  }
});

// 9.3 — POST /backup/admin/schedules/recommended — "Empfohlene Sicherung einrichten":
// creates what is missing of nightly system backup, nightly incremental backup, monthly ZIP copy (explicit admin action)
app.post('/backup/admin/schedules/recommended', requireAdmin, async (req, res) => {
  const existing = await prisma.backupSchedule.findMany({ select: { scope: true, enabled: true, format: true, secondCopy: true } });
  const plan = recommendedSchedules(existing as Array<Pick<ScheduleData, 'scope' | 'enabled' | 'format' | 'secondCopy'>>, process.env, validCron);
  if (plan.some((s) => s.format === 'snapshot') && await refuseSnapshot(res)) return;
  const actorId = (req as AuthedRequest).userId;
  const created = [];
  for (const s of plan) {
    created.push(await prisma.backupSchedule.create({ data: { ...s, createdBy: actorId } }));
  }
  res.status(created.length ? 201 : 200).json({ created, alreadyConfigured: created.length === 0 });
});

// v3.18.28 — download a backup job as a stream (uses S3-internal GetObject)
app.get('/backup/admin/download/:jobId', requireAdmin, async (req, res) => {
  const { jobId } = req.params as { jobId: string };
  const job = await prisma.backupJob.findUnique({ where: { id: jobId } });
  if (!job?.downloadUrl) { res.status(404).json({ error: 'Backup nicht gefunden' }); return; }
  if (!canDownloadBackup((req as AuthedRequest).role, job.downloadUrl, job.scope)) {
    res.status(403).json({ error: 'System-Sicherungen darf nur die Organisationsverwaltung herunterladen' });
    return;
  }
  await sendBackup(res, job.downloadUrl, { jobId });
});

/**
 * Streams a stored backup to the client. Encrypted backups (`.enc`)
 * are decrypted on the fly; a wrong key / foreign file is answered with 500
 * before any byte is sent, a corrupted frame later aborts the connection (the
 * client never receives an apparently complete file). An incremental backup is
 * sent as a ZIP archive (store/routes.ts), never as its bare index.
 */
async function sendBackup(res: express.Response, key: string, ctx: Record<string, string>): Promise<void> {
  if (isSnapshotKey(key)) { await sendSnapshot(res, key); return; }
  let dl: Awaited<ReturnType<typeof openBackupDownload>>;
  try {
    dl = await openBackupDownload(key);
  } catch (err) {
    log.error({ err, ...ctx }, 'Download failed');
    const detail = err instanceof BackupDecryptError || err instanceof BackupKeyConfigError ? err.message : undefined;
    res.status(500).json({ error: 'Download failed', ...(detail ? { detail } : {}) });
    return;
  }
  res.setHeader('Content-Type', dl.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${dl.filename}"`);
  if (dl.contentLength) res.setHeader('Content-Length', String(dl.contentLength));
  pipeline(dl.stream, res).catch((err: unknown) => {
    log.error({ err, ...ctx }, 'Stream error during download');
    if (!res.headersSent) res.status(500).json({ error: 'Download failed' });
    else res.destroy();
  });
}

// v3.18.29 — backup archive download (by S3 key, not job ID — for the archive tab
// where objects without a DB reference are shown, e.g. old backups from before
// BackupJob tracking or external imports into the bucket).
app.get('/backup/admin/archive/download', requireAdmin, async (req, res) => {
  const key = typeof req.query['key'] === 'string' ? req.query['key'] : '';
  if (!key) { res.status(400).json({ error: 'key query param required' }); return; }
  if (!isSafeArchiveKey(key)) { res.status(400).json({ error: 'Invalid archive key' }); return; }
  if (!canDownloadBackup((req as AuthedRequest).role, key)) {
    res.status(403).json({ error: 'System-Sicherungen darf nur die Organisationsverwaltung herunterladen' });
    return;
  }
  await sendBackup(res, key, { key });
});

registerDeleteRoutes(app, requireAdmin);

// GET /backup/admin/users — list of all users for the mailbox backup picker
app.get('/backup/admin/users', requireAdmin, async (_req, res) => {
  const users = await prisma.user.findMany({
    where: { active: true },
    select: { id: true, email: true, displayName: true },
    orderBy: { email: 'asc' },
  });
  res.json(users);
});

// GET /backup/admin/list — list all backups in S3
app.get('/backup/admin/list', requireAdmin, async (req, res) => {
  const prefix = (req.query['prefix'] as string) ?? '';
  // `?limit=` (the BCP sends 50) is ignored on purpose: the BCP builds its restore sources from this list
  const backups = await listBackups(prefix);
  // copies on the external storage are in no bucket listing: their jobs name them
  if (!prefix || prefix.startsWith('full-backup')) {
    const jobs = await prisma.backupJob.findMany({ where: { downloadUrl: { contains: '.ext/' } }, select: { downloadUrl: true, sizeBytes: true, createdAt: true } });
    for (const j of jobs) if (isExternalKey(j.downloadUrl) && j.downloadUrl!.startsWith(prefix)) backups.push({ key: j.downloadUrl!, size: Number(j.sizeBytes ?? 0n), lastModified: j.createdAt });
  }
  res.json(backups);
});

// GET /backup/admin/jobs — list all backup jobs
app.get('/backup/admin/jobs', requireAdmin, async (req, res) => {
  
  // v6: `?limit=abc` produced NaN → Prisma validation error → process crash
  const limit = parseLimit(req.query['limit'], 50, 200);
  const jobs = await prisma.backupJob.findMany({
    where: { scope: { not: 'index' } },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
  res.json(jobs);
});

// ─── Internal retention endpoint (called by api-gateway) ─────────────────────

// POST /internal/retention/run — trigger retention policy run
// v6: loopback-only, or X-Internal-Token when INTERNAL_API_TOKEN is set
app.post('/internal/retention/run', requireInternal(), async (_req, res) => {
  try {
    // v7.1.0: never overlaps a scheduled or manual run on any instance;
    // 10.9.6: answers once started — the result lands in the run list
    if (!(await startRetentionRun())) { res.status(409).json({ error: 'A retention run is already in progress' }); return; }
    res.status(202).json({ started: true });
  } catch (err) {
    log.error({ err }, 'Manual retention run failed');
    res.status(500).json({ error: 'Retention run failed' });
  }
});

// 10.13 — POST /internal/retention/preview/:policyId — dry run of one policy (nothing
// written but a run row with dryRun + policyId); synchronous, bounded by
// RETENTION_PREVIEW_MAX_SEC. Not under the run lock: it never writes mail.
app.post('/internal/retention/preview/:policyId', requireInternal(), async (req, res) => {
  const { policyId } = req.params as { policyId: string };
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(policyId)) { res.status(400).json({ error: 'Invalid policy id' }); return; }
  try {
    // 10.13 review: one preview per policy at a time
    const out = await previewRetentionExclusive(policyId);
    if (!out.ran) { res.status(409).json({ error: 'Für diese Richtlinie läuft bereits eine Vorschau', code: 'PREVIEW_RUNNING' }); return; }
    if (!out.value) { res.status(404).json({ error: 'Retention policy not found' }); return; }
    res.json(out.value);
  } catch (err) {
    log.error({ err, policyId }, 'Retention preview failed');
    res.status(500).json({ error: 'Retention preview failed' });
  }
});

// ─── Restore (9.3) ───────────────────────────────────────────────────────────

function lockRedis(): LockRedis {
  return getRedisClient() as unknown as LockRedis;
}

// restore-points, archives/browse/*, restore-items, archives/download-items
registerItemRoutes(app, requireAdmin, lockRedis);
registerStoreRoutes(app, requireAdmin, notifyStoreCheckProblem, notifyGcProblem);

async function checkTargetFolder(mailboxId: string, folderId: string | null): Promise<void> {
  if (!folderId) return;
  const f = await prisma.folder.findFirst({ where: { id: folderId, mailboxId }, select: { id: true } });
  if (!f) throw new RestoreHttpError(404, 'Zielordner nicht im Zielpostfach gefunden');
}

/**
 * POST /backup/admin/restore — restore a STORED archive (job id or object key)
 * into the owner's mailbox (default) or another one. Body: { jobId | key,
 * targetUserId?, mode: subfolder | original | folder, folderId? }. 202 { jobId }
 * once the archive opened and (when encrypted) the key matched; the restore
 * runs as a job (BCP → Jobs).
 */
app.post('/backup/admin/restore', requireAdmin, async (req, res) => {
  const parsed = parseRestoreRequest(req.body);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  const r = parsed.value;
  const conf = restoreConfirmations(req.body as Record<string, unknown> ?? {});
  const cfg = restoreConfig();
  try {
    const archive = await resolveArchive(r, isSafeArchiveKey);
    const targetUserId = r.targetUserId ?? archive.ownerUserId;
    if (!targetUserId && !archive.ownerMailboxId) throw new RestoreHttpError(400, 'Das ursprüngliche Postfach dieses Archivs ist unbekannt — bitte ein Zielpostfach wählen');
    const target = await resolveTarget(targetUserId, archive.ownerMailboxId);
    await assertTargetConfirmed({ userId: archive.ownerUserId, mailboxId: archive.ownerMailboxId, emailGuess: archive.ownerEmailGuess }, target, conf.confirmTarget);
    await checkTargetFolder(target.mailboxId, r.folderId);

    const out = await withLock(lockRedis(), LOCK_KEYS.restore(target.mailboxId), async (lockSignal) => {
      let stream: Readable;
      let archiveBytes = 0;
      try {
        const opened = await streamObject(archive.key);
        stream = opened.stream;
        archiveBytes = opened.contentLength ?? 0;
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        if (status === 404 || (err as { name?: string })?.name === 'NoSuchKey') throw new RestoreHttpError(404, 'Archiv nicht im Backup-Speicher gefunden');
        throw err;
      }
      const snapshot = archive.format === 'snapshot';
      // the stored (compressed) size: an estimate of what the restore adds (incremental: openForRestore)
      if (!snapshot) { try { await assertRestoreQuota(target.mailboxId, archiveBytes, conf.force); } catch (err) { stream.destroy(); throw err; } }
      // Encrypted: the header (format + key id) is checked BEFORE a job exists.
      if (archive.key.endsWith('.enc') && !snapshot) {
        const raw = stream;
        try { stream = await openDecryptedStream(raw, backupKeyring()); } catch (err) { raw.destroy(); throw err; }
      }

      const dir = await restoreTempDir();
      let logicalBytes = 0;
      if (snapshot) {
        // the index is small: unpacked before the job exists, so a wrong key or a damaged index answers here
        const path = join(dir, 'archive.snapshot');
        try {
          logicalBytes = (await openForRestore(stream, backupKeyring(), archive.key, path, { mailboxId: target.mailboxId, force: conf.force })).totals.logicalBytes;
        } catch (err) {
          stream.destroy();
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          throw (err as Error).name === 'IndexFormatError' ? new RestoreHttpError(422, restoreErrorMessage(err)) : err;
        }
      }
      // 9.3 review: provisional name (job / key date); executeRestoreJob resolves
      // the final one after the download with the same rule as an upload
      // (manifest creation time first — restoreRootDate).
      const rootName = restoreFolderName(archive.date);
      const prepared: PreparedRestore = {
        path: join(dir, `archive.${archive.format}`), dir, format: archive.format, sizeBytes: logicalBytes,
        targetUserId: target.userId, mailboxId: target.mailboxId, mode: r.mode, folderId: r.folderId, rootName,
        source: { kind: 'archive', key: archive.key, jobId: archive.jobId, ownerUserId: archive.ownerUserId },
        rootDateFallback: archive.date,
      };
      let jobId: string;
      try {
        jobId = await createRestoreJob(prepared, (req as AuthedRequest).userId);
      } catch (err) {
        stream.destroy();
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
      res.status(202).json({
        jobId, targetUserId: target.userId, targetEmail: target.email, mode: r.mode,
        targetFolder: r.mode === 'subfolder' ? rootName : null, format: archive.format, encrypted: archive.key.endsWith('.enc'),
      });
      await executeRestoreJob(jobId, prepared, cfg, snapshot ? undefined : () => writeCapped(stream, prepared.path, cfg.maxArchiveBytes), lockSignal);
    }, { ttlMs: RESTORE_LOCK_TTL_MS, onRenewError: (err) => log.warn({ err }, 'Restore lock renewal failed') });
    if (!out.ran) res.status(409).json({ error: RESTORE_BUSY });
  } catch (err) {
    if (sendRestoreError(res, err)) return;
    throw err;
  }
});

// POST /backup/admin/import/:userId?mode=subfolder|original|folder&folderId= — restore an UPLOADED file
// 9.3: CoreMail ZIP backups (the default format — the old import turned them into ONE
// garbage message and reported success), MBOX files and encrypted CoreMail backups
// (.zip.enc / .mbox.enc). The body is streamed to a temp file (no 500 MB in memory),
// the restore runs as a job (202 { jobId }) — large imports used to run inside the
// request and hit the gateway's upstream timeout. A folderId alone = mode "folder".
app.post('/backup/admin/import/:userId', requireAdmin, async (req, res) => {
  const { userId } = req.params as { userId: string };
  const q = parseUploadQuery(req.query as Record<string, unknown>);
  if (!q.ok) { req.resume(); res.status(400).json({ error: q.error }); return; }
  // 9.3 review (SemVer MINOR): the pre-9.3 call `?folderId=` without `mode` keeps
  // its contract — synchronous 200 { imported, errors, encrypted } (+ duplicates,
  // jobId); only when it runs longer than BACKUP_IMPORT_SYNC_TIMEOUT_MS: 202 { jobId }.
  const legacy = isLegacyImportQuery(req.query as Record<string, unknown>);
  const conf = restoreConfirmations(req.query as Record<string, unknown>);
  const cfg = restoreConfig();
  try {
    const target = await resolveTarget(userId);
    await checkTargetFolder(target.mailboxId, q.folderId);
    const out = await withLock(lockRedis(), LOCK_KEYS.restore(target.mailboxId), async (lockSignal) => {
      const dir = await restoreTempDir();
      let handedOff = false;
      try {
        const upload = join(dir, 'upload.bin');
        const size = await writeUploadCapped(req, upload, cfg.maxUploadBytes);
        if (size === 0) throw new RestoreHttpError(400, 'Leere Datei');
        const plain = await prepareUploadedFile(upload, dir, backupKeyring);
        const format = await detectFormat(plain.path);
        if (format !== 'zip' && format !== 'mbox') {
          throw new RestoreHttpError(400, 'Unbekanntes Dateiformat — erwartet wird ein CoreMail-Backup (ZIP/MBOX, auch verschlüsselt) oder eine MBOX-Datei');
        }
        const manifest = format === 'zip' ? await zipManifestHead(plain.path) : { createdAt: null, userId: null };
        await assertTargetConfirmed({ userId: manifest.userId }, target, conf.confirmTarget);
        await assertRestoreQuota(target.mailboxId, size, conf.force);
        const sha256 = await fileSha256(plain.path);
        const prepared: PreparedRestore = {
          path: plain.path, dir, format, sizeBytes: size,
          targetUserId: target.userId, mailboxId: target.mailboxId, mode: q.mode, folderId: q.folderId,
          // 9.3 review: same date rule as an archive restore (manifest first; an upload has no job);
          // the same file uploaded again reuses its earlier folder (dedupe works per folder)
          rootName: (await previousRestoreFolder(target.userId, sha256)) ?? restoreFolderName(manifest.createdAt ?? new Date()),
          source: { kind: 'upload', encrypted: plain.encrypted, sha256 },
        };
        const jobId = await createRestoreJob(prepared, (req as AuthedRequest).userId);
        const accepted = {
          jobId, targetUserId: target.userId, targetEmail: target.email, mode: q.mode,
          targetFolder: q.mode === 'subfolder' ? prepared.rootName : null, format, encrypted: plain.encrypted,
        };
        handedOff = true;
        const run = executeRestoreJob(jobId, prepared, cfg, undefined, lockSignal); // removes `dir`
        if (!legacy) {
          res.status(202).json(accepted);
          await run;
          return;
        }
        const waited = await waitWithTimeout(run, legacyImportTimeoutMs());
        if (!waited.done) {
          res.status(202).json(accepted); // documented fallback: still running → poll the job
        } else {
          const errorMsg = waited.value ? null
            : (await prisma.backupJob.findUnique({ where: { id: jobId }, select: { errorMsg: true } }).catch(() => null))?.errorMsg ?? null;
          const r = legacyImportResult(waited.value, plain.encrypted, jobId, errorMsg);
          res.status(r.status).json(r.body);
        }
        await run;
      } finally {
        if (!handedOff) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }, { ttlMs: RESTORE_LOCK_TTL_MS, onRenewError: (err) => log.warn({ err }, 'Restore lock renewal failed') });
    if (!out.ran) { req.resume(); res.status(409).json({ error: RESTORE_BUSY }); }
  } catch (err) {
    if (!req.complete) req.resume();
    if (sendRestoreError(res, err)) return;
    throw err;
  }
});

// v6: shared error middleware (registered last) — no stack/message leaks
app.use(errorMiddleware(log));

async function start() {
  await connectDatabase();
  startLogForwarding('backup-service'); // 10.13: SIEM log forwarding (docs/log-forwarding.md)
  void initRuntimeLogLevel('backup-service', { aliases: ['backup'] }); // BCP per-service log level
  // v5.6.0: initJwtKeys() removed (back to HS256)
  getRedisClient();

  // v3.18.26 bugfix: create the backup bucket idempotently — otherwise
  // listBackups() crashes with NoSuchBucket on every first start.
  await ensureBackupBucket();

  // Backups are encrypted — report the key situation at start (warning
  // for the derived fallback key; an invalid BACKUP_ENCRYPTION_KEY makes every
  // backup run fail instead of silently writing plaintext).
  try {
    const kr = backupKeyring();
    log.info({ keySource: kr.current.source, keyId: kr.current.id.toString('hex') }, 'Backup encryption enabled (AES-256-GCM)');
  } catch (err) {
    log.error({ err }, 'Backup encryption key invalid — backups will fail until BACKUP_ENCRYPTION_KEY is fixed');
  }

  // Before the scheduler: expiry decides per run and needs the parent of every mailbox archive
  try {
    const count = await backfillParentJobIds();
    if (count > 0) log.info({ count }, 'Backup jobs linked to their run');
  } catch (err) {
    log.error({ err }, 'Backup jobs could not be linked to their run (non-fatal)');
  }

  // v3.18.34: orphan cleanup. If the container is restarted during a backup,
  // the job stays stuck in the DB with status RUNNING/… and the frontend shows
  // "running forever". 9.3: jobs of THIS host (progressMeta.host) cannot be
  // running any more; jobs of other hosts only when their heartbeat stopped.
  const failJobs = async (ids: string[], errorClass: string, errorMsg: string): Promise<number> => {
    if (!ids.length) return 0;
    const r = await prisma.backupJob.updateMany({
      where: { id: { in: ids }, status: { in: [...RUNNING_STATUSES] } },
      data: { status: 'FAILED', completedAt: new Date(), errorClass, errorMsg },
    });
    return r.count;
  };
  const runningJobs = () => prisma.backupJob.findMany({
    where: { status: { in: [...RUNNING_STATUSES] } },
    select: { id: true, startedAt: true, createdAt: true, progressMeta: true },
    take: 1000,
  });
  try {
    const now = Date.now();
    const thisHost = currentHost();
    const orphans = (await runningJobs()).filter((j) => isOrphanAtStartup(j, thisHost, now, 3 * 60_000));
    const count = await failJobs(orphans.map((j) => j.id), 'STORAGE', 'Container wurde während des Jobs neu gestartet — Job abgebrochen.');
    if (count > 0) log.warn({ count }, 'Orphan backup jobs marked as FAILED (container restart cleanup)');
  } catch (err) {
    log.error({ err }, 'Orphan-cleanup failed (non-fatal)');
  }
  // only those whose lock is gone: another instance may be in the middle of a run
  await liveStoreRuns().catch((err: unknown) => log.warn({ err }, 'Interrupted store checks not marked as failed'));
  await removeStaleTempDirs().catch((err: unknown) => log.warn({ err }, 'Temp directories of an earlier process not removed'));

  // v3.18.34 watchdog, 9.3: a job is stuck when its heartbeat (written every
  // minute while it works) stopped for 15 minutes — no longer simply 30 minutes
  // after its start, which failed every large full backup / restore still running.
  const WATCHDOG_INTERVAL_MS = 5 * 60 * 1000;   // check every 5 minutes
  const STALE_AFTER_MS       = 15 * 60 * 1000;  // no heartbeat for 15 minutes = stuck
  setInterval(async () => {
    try {
      const now = Date.now();
      const jobs = await runningJobs();
      const stuck = jobs.filter((j) => isStale(j, now, STALE_AFTER_MS));
      const count = await failJobs(stuck.map((j) => j.id), 'UNKNOWN', 'Watchdog: Job seit 15 Min. ohne Lebenszeichen — abgebrochen.');
      if (count > 0) log.warn({ count }, 'Stuck backup jobs auto-FAILED by watchdog');
      // 9.3 review: alive (heartbeat) but no progress for the stall window
      // (hung pg_dump / upload / store call) → FAILED with the reason.
      const stallMs = stallTimeoutMs();
      const stalled = jobs.filter((j) => !stuck.includes(j) && isStalled(j, now, stallMs));
      const stalledCount = await failJobs(stalled.map((j) => j.id), 'UNKNOWN',
        `Watchdog: seit ${Math.round(stallMs / 60_000)} Min. kein Fortschritt (Job hängt) — abgebrochen.`);
      if (stalledCount > 0) log.warn({ count: stalledCount }, 'Stalled backup jobs (no progress) auto-FAILED by watchdog');
    } catch (err) {
      log.error({ err }, 'Watchdog tick failed');
    }
  }, WATCHDOG_INTERVAL_MS);

  startBackupScheduler();
  // an import that was interrupted goes on; the process that ended counts as alive for 30 minutes (store/runs.ts DEAD_MS)
  const RESUME_RETRY_MS = 5 * 60_000;
  const resume = async (left: number): Promise<void> => {
    const again = await resumeStoreImport().then((started) => !started, (err: unknown) => { log.warn({ err }, 'Import of old backups not continued'); return true; });
    if (again && left > 0) setTimeout(() => { void resume(left - 1); }, RESUME_RETRY_MS).unref();
  };
  void resume(7);

  // v6: internal service — loopback by default (INTERNAL_BIND_HOST overrides)
  const host = resolveBindHost();
  app.listen(PORT, host, () => log.info({ port: PORT, host }, 'Backup service listening'));
}

start().catch((err) => { log.error({ err }, 'Startup failed'); process.exit(1); });
