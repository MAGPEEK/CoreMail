/**
 * Backup schedules (v3.18.26: in the DB instead of an env variable): list, create, edit, delete, preview of
 * the keep rules, run now and the recommended setup. Registered on the app with their full paths:
 * requireAdmin classifies by `req.path`.
 */
import { CronJob } from 'cron';
import type { Express, Request, RequestHandler, Response } from 'express';
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { claimOne, type Lease } from '../store/lease.js';
import { sendSnapshotRefusal } from '../store/routes.js';
import { previewExpiry } from './backup-runs.js';
import { assertSnapshotPossible, finishScheduleRun, startScheduleBackup } from './index.js';
import { KEEP_FIELDS, parseScheduleInput, recommendedSchedules, type ScheduleData, type ScheduleInput } from './schedule-input.js';

const log = createLogger('backup:schedules');

type AuthedRequest = Request & { userId: string };

/** Cron smoke test via the CronJob constructor (same parser the scheduler uses). */
function validCron(cron: string): boolean {
  try {
    new CronJob(cron, () => undefined, null, false, 'UTC');
    return true;
  } catch {
    return false;
  }
}

/** True = answered with 409: Object Lock is switched on, but the bucket cannot lock an incremental backup. */
async function refuseSnapshot(res: Response): Promise<boolean> {
  try {
    await assertSnapshotPossible();
    return false;
  } catch (err) {
    if (sendSnapshotRefusal(res, err)) return true;
    throw err;
  }
}

function sendInvalid(res: Response, r: Extract<ScheduleInput, { ok: false }>): void {
  res.status(400).json({ error: r.error, ...(r.code ? { code: r.code } : {}) });
}

/** The lock for creating the monthly ZIP copy is not available: Redis does not answer, it is taken for too long, or it was lost. */
class ScheduleLockError extends Error {}
const lockFailed = (cause: unknown): never => { throw new ScheduleLockError('schedule lock not available', { cause }); };

/**
 * Runs `fn` while nobody else can create the one schedule of the monthly ZIP copy. `fn` calls `assertHeld`
 * right before every insert: a process that stood still for longer than the lock lives must not write.
 */
async function withCopyLock<T>(fn: (assertHeld: () => Promise<void>) => Promise<T>): Promise<T> {
  let lease: Lease | null = null;
  for (let i = 0; i < 70 && !lease; i++) {
    if (i) await new Promise((r) => setTimeout(r, 100));
    lease = await claimOne('copy-schedule').catch(lockFailed);
  }
  const held = lease ?? lockFailed(new Error('held by another request'));
  try {
    return await fn(() => held.assertHeld().catch(lockFailed));
  } finally {
    await held.release();
  }
}

/** Answers 503 when the lock was not available; every other error goes on. */
function sendLockError(res: Response, err: unknown): void {
  if (!(err instanceof ScheduleLockError)) throw err;
  log.warn({ err }, 'Backup schedule not created');
  res.status(503).json({ error: 'Der Zeitplan konnte gerade nicht angelegt werden (Redis nicht erreichbar oder belegt) — bitte später erneut versuchen', code: 'SCHEDULE_LOCK_UNAVAILABLE' });
}

export function registerScheduleRoutes(app: Express, requireAdmin: RequestHandler): void {
  // GET /backup/admin/schedules — list all schedules
  app.get('/backup/admin/schedules', requireAdmin, async (_req, res) => {
    const schedules = await prisma.backupSchedule.findMany({
      orderBy: { createdAt: 'desc' },
    });
    res.json(schedules);
  });

  // POST /backup/admin/schedules — create a new schedule
  app.post('/backup/admin/schedules', requireAdmin, async (req, res) => {
    // 9.1.x: scope/format/target/retention validated (scope 'user' without a target never ran)
    const parsed = parseScheduleInput(req.body);
    if (!parsed.ok) { sendInvalid(res, parsed); return; }
    const body = parsed.data as ScheduleData;
    if (!validCron(body.cron)) { res.status(400).json({ error: 'Invalid cron expression' }); return; }
    if (body.format === 'snapshot' && await refuseSnapshot(res)) return;
    if (body.targetUserId && !(await prisma.user.findUnique({ where: { id: body.targetUserId }, select: { id: true } }))) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    const actorId = (req as AuthedRequest).userId;
    const create = () => prisma.backupSchedule.create({
      data: {
        name: body.name,
        cron: body.cron,
        scope: body.scope,
        format: body.format,
        ...(body.targetUserId ? { targetUserId: body.targetUserId } : {}),
        retentionDays: body.retentionDays,
        ...Object.fromEntries(KEEP_FIELDS.flatMap((f) => (body[f] == null ? [] : [[f, body[f]]]))),
        enabled: body.enabled,
        ...(body.secondCopy ? { secondCopy: true } : {}),
        createdBy: actorId,
      },
    });
    if (!body.secondCopy) { res.status(201).json(await create()); return; }
    try {
      const created = await withCopyLock(async (assertHeld) => {
        if (await prisma.backupSchedule.findFirst({ where: { secondCopy: true }, select: { id: true } })) return null;
        await assertHeld();
        return create();
      });
      if (created) res.status(201).json(created);
      else res.status(409).json({ error: 'Es gibt schon einen Zeitplan für die monatliche ZIP-Kopie (auch ein ausgeschalteter zählt)', code: 'BACKUP_COPY_EXISTS' });
    } catch (err) {
      sendLockError(res, err);
    }
  });

  // PUT /backup/admin/schedules/:id — edit a schedule
  app.put('/backup/admin/schedules/:id', requireAdmin, async (req, res) => {
    const { id } = req.params as { id: string };
    const current = await prisma.backupSchedule.findUnique({ where: { id } });
    if (!current) { res.status(404).json({ error: 'Schedule not found' }); return; }
    const parsed = parseScheduleInput(req.body, current as unknown as ScheduleData);
    if (!parsed.ok) { sendInvalid(res, parsed); return; }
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
    if (!parsed.ok) { sendInvalid(res, parsed); return; }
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
    const plan = async () => {
      const existing = await prisma.backupSchedule.findMany({ select: { scope: true, enabled: true, format: true, secondCopy: true } });
      return recommendedSchedules(existing as Array<Pick<ScheduleData, 'scope' | 'enabled' | 'format' | 'secondCopy'>>, process.env, validCron);
    };
    if ((await plan()).some((s) => s.format === 'snapshot') && await refuseSnapshot(res)) return;
    const actorId = (req as AuthedRequest).userId;
    try {
      const created = await withCopyLock(async (assertHeld) => {
        const rows = [];
        for (const s of await plan()) {
          await assertHeld();
          rows.push(await prisma.backupSchedule.create({ data: { ...s, createdBy: actorId } }));
        }
        return rows;
      });
      res.status(created.length ? 201 : 200).json({ created, alreadyConfigured: created.length === 0 });
    } catch (err) {
      sendLockError(res, err);
    }
  });
}
