/**
 * Admin API: SMTP queue management (BullMQ)
 *
 * GET  /api/v1/admin/queues/stats                — counters per queue state (503 when the queue is unreadable)
 * GET  /api/v1/admin/queues/jobs                 — jobs, newest first (paginated, filterable by state; 503 as above)
 * POST /api/v1/admin/queues/jobs/:id/retry       — retry a single job
 * POST /api/v1/admin/queues/retry-failed         — retry all failed jobs
 * DELETE /api/v1/admin/queues/jobs/:id           — delete a single job
 * POST /api/v1/admin/queues/flush                — flush queue by state
 * GET  /api/v1/admin/queues/settings             — queue settings
 * PUT  /api/v1/admin/queues/settings             — update queue settings
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { Queue, type Job } from 'bullmq';
import { z } from 'zod';
import { createBullMqConnection, createLogger, getRedisClient, CHANNEL_SETTINGS_RELOAD } from '@coremail/core';
import {
  prisma, adminRetryJobData, invalidateQueueSettingsCache, deleteOutboundAttachments, cleanJobsWithAttachments,
  loadQueueSettings, touchMessages, COMPLETED_MAX_COUNT,
} from '@coremail/storage';
import { requireArea } from '../../middleware/auth.js';

const log = createLogger('admin:queues');
export const adminQueuesRouter: RouterType = Router();
adminQueuesRouter.use(requireArea('servers'));

const OUTBOUND_QUEUE_NAME = 'smtp-outbound';

let sharedQueue: Queue | null = null;
/** One queue per process: BullMQ does not close a connection handed to it, so one per request leaks. */
export async function withQueue<T>(fn: (q: Queue) => Promise<T>): Promise<T> {
  // Test seam (the same as in routes/mail.ts)
  const seam = (globalThis as { __outboundQueue?: Queue }).__outboundQueue;
  return fn(seam ?? (sharedQueue ??= new Queue(OUTBOUND_QUEUE_NAME, { connection: createBullMqConnection() })));
}

// An unreachable Redis does not fail a command (maxRetriesPerRequest: null), it waits for ever.
const READ_TIMEOUT_MS = 4000;
export function withTimeout<T>(work: Promise<T>, ms = Number(process.env['QUEUE_READ_TIMEOUT_MS']) || READ_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Queue read timed out')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// ── Reading the queue ─────────────────────────────────────────────────────────

export type QueueJobState = 'waiting' | 'active' | 'retry' | 'scheduled' | 'failed' | 'completed';

// shortcut: at most this many jobs per state are listed and split into retry / scheduled (dead letters
// are capped at the same number); a larger queue needs an index maintained by the worker.
const SCAN_CAP = 10_000;

interface IndexRow {
  id: string;
  /** Enqueue time (ms). */
  timestamp: number;
  state: QueueJobState;
  /** Delayed jobs: when BullMQ will run them. */
  runAt?: number;
}

/** A job that ran before waits for a retry; one that never ran is scheduled (or in the undo-send hold). */
const hasRun = (attemptsMade: unknown, processedOn: unknown): boolean => Number(attemptsMade) > 0 || Number(processedOn) > 0;

/** `[id, timestamp, attemptsMade, processedOn]` of each id that still exists — never the job data (rawMessage). */
async function jobMarks(q: Queue, ids: string[]): Promise<Map<string, [number, string | null, string | null]>> {
  const marks = new Map<string, [number, string | null, string | null]>();
  if (ids.length === 0) return marks;
  const pipeline = (await q.client).pipeline();
  for (const id of ids) pipeline.hmget(q.toKey(id), 'timestamp', 'atm', 'processedOn');
  const replies = (await pipeline.exec()) ?? [];
  replies.forEach(([err, values], i) => {
    if (err) throw err;
    const [timestamp, atm, processedOn] = values as Array<string | null>;
    if (timestamp) marks.set(ids[i]!, [Number(timestamp), atm ?? null, processedOn ?? null]);
  });
  return marks;
}

/** Ids of the delayed set, soonest first, with their run time (BullMQ score = ms × 4096 + sequence). */
async function delayedRuns(q: Queue, end: number): Promise<Map<string, number>> {
  const flat = await (await q.client).zrange(q.toKey('delayed'), 0, end, 'WITHSCORES');
  const runs = new Map<string, number>();
  for (let i = 0; i + 1 < flat.length; i += 2) runs.set(flat[i]!, Math.floor(Number(flat[i + 1]) / 4096));
  return runs;
}

/**
 * The jobs of the `listed` states, newest first, and the counters. BullMQ applies a
 * range to each state on its own and orders most sets by other times, so the order
 * across states is built here from the enqueue times.
 */
async function readQueue(q: Queue, listed: ReadonlySet<QueueJobState>) {
  const [waiting, active, delayed, failed, completed] = await Promise.all([
    q.getWaitingCount(), q.getActiveCount(), q.getDelayedCount(), q.getFailedCount(), q.getCompletedCount(),
  ]);
  const ids = (types: Parameters<Queue['getRanges']>[0], state: QueueJobState): Promise<string[]> =>
    listed.has(state) ? q.getRanges(types, 0, SCAN_CAP - 1, false) : Promise.resolve([]);
  const [waitingIds, activeIds, failedIds, completedIds, runs] = await Promise.all([
    ids(['wait', 'paused'], 'waiting'), ids(['active'], 'active'), ids(['failed'], 'failed'),
    ids(['completed'], 'completed'), delayedRuns(q, SCAN_CAP - 1),
  ]);
  const marks = await jobMarks(q, [...new Set([...waitingIds, ...activeIds, ...failedIds, ...completedIds, ...runs.keys()])]);

  const rows = new Map<string, IndexRow>(); // a job may move between two reads: listed once
  const add = (id: string, state: QueueJobState, runAt?: number) => {
    const mark = marks.get(id);
    if (mark && !rows.has(id)) rows.set(id, { id, state, timestamp: mark[0], ...(runAt ? { runAt } : {}) });
  };
  let retry = 0;
  for (const [id, runAt] of runs) {
    const mark = marks.get(id);
    if (!mark) continue;
    const state: QueueJobState = hasRun(mark[1], mark[2]) ? 'retry' : 'scheduled';
    if (state === 'retry') retry++;
    if (listed.has(state)) add(id, state, runAt);
  }
  activeIds.forEach((id) => add(id, 'active'));
  waitingIds.forEach((id) => add(id, 'waiting'));
  failedIds.forEach((id) => add(id, 'failed'));
  completedIds.forEach((id) => add(id, 'completed'));

  return {
    rows: [...rows.values()].sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)),
    counts: { waiting, active, delayed, failed, completed, retry, scheduled: Math.max(0, delayed - retry) },
  };
}

/** `?state=`: one value or a comma list; `delayed` = retry + scheduled, `all` = everything not delivered. */
function listedStates(value: string): Set<QueueJobState> {
  const map: Record<string, QueueJobState[]> = {
    all: ['waiting', 'active', 'retry', 'scheduled', 'failed'], delayed: ['retry', 'scheduled'],
    waiting: ['waiting'], active: ['active'], retry: ['retry'], scheduled: ['scheduled'], failed: ['failed'], completed: ['completed'],
  };
  const states = value.split(',').flatMap((v) => map[v] ?? []);
  return new Set(states.length ? states : ['waiting']);
}

function serializeJob(job: Job, row: IndexRow) {
  const d = job.data as {
    messageId?: string; from?: string; to?: string[];
    rawMessage?: string; senderUserId?: string;
    dkimDomain?: string; dkimSelector?: string;
  };
  return {
    id:            job.id,
    state:         row.state,
    name:          job.name,
    messageId:     d.messageId,
    from:          d.from,
    to:            d.to,
    attemptsMade:  job.attemptsMade,
    maxAttempts:   job.opts.attempts ?? 10,
    createdAt:     new Date(job.timestamp).toISOString(),
    processedAt:   job.processedOn  ? new Date(job.processedOn).toISOString()  : undefined,
    finishedAt:    job.finishedOn   ? new Date(job.finishedOn).toISOString()   : undefined,
    delay:         job.delay,
    nextRunAt:     row.runAt ? new Date(row.runAt).toISOString() : undefined,
    failedReason:  job.failedReason,
    stacktrace:    (job.stacktrace ?? []).slice(0, 3),
    dkimDomain:    d.dkimDomain,
    // rawMessage is NOT serialized (can be MBs in size)
  };
}

const UNREADABLE = { error: 'Warteschlange nicht erreichbar' };

// ── GET /stats ────────────────────────────────────────────────────────────────
adminQueuesRouter.get('/stats', async (_req: Request, res: Response) => {
  try {
    const { counts } = await withTimeout(withQueue((q) => readQueue(q, new Set())));
    res.json({ ...counts, timestamp: new Date().toISOString() });
  } catch (err) {
    log.error({ err }, 'Failed to get queue stats');
    res.status(503).json(UNREADABLE);
  }
});

// ── GET /jobs ─────────────────────────────────────────────────────────────────
adminQueuesRouter.get('/jobs', async (req: Request, res: Response) => {
  const states = listedStates(String(req.query['state'] || 'all')); // a repeated parameter is an array;
  const page  = Math.max(1, parseInt(String(req.query['page'] ?? '1'), 10) || 1);
  const limit = Math.min(Math.max(1, parseInt(String(req.query['limit'] ?? '50'), 10) || 50), 200);
  const start = (page - 1) * limit;

  try {
    const { jobs, rows, counts } = await withTimeout(withQueue(async (q) => {
      const { rows, counts } = await readQueue(q, states);
      const found = await Promise.all(rows.slice(start, start + limit).map(async (row) => {
        const job = await q.getJob(row.id);
        return job ? serializeJob(job, row) : null; // removed meanwhile
      }));
      return { jobs: found.filter((j) => j !== null), rows, counts };
    }));
    const { completedRetentionHours } = await loadQueueSettings();
    res.json({
      jobs,
      total: rows.length,
      page,
      limit,
      counts,
      // completed jobs are kept this long, but never more than COMPLETED_MAX_COUNT
      delivered: { hours: completedRetentionHours, capped: counts.completed >= COMPLETED_MAX_COUNT },
    });
  } catch (err) {
    log.error({ err }, 'Failed to get queue jobs');
    res.status(503).json(UNREADABLE);
  }
});

/**
 * Admin "Retry" of a dead letter: the retry window starts again now
 * (`expiryBaseMs`, otherwise an expired message fails again at once and the
 * sender gets a second 5.4.7 NDR) and the attempt counter is reset. Delivery
 * progress and the recipients that already got a final NDR stay in the job
 * data — the worker never sends them a second final NDR.
 */
export async function adminRetryJob(
  job: Pick<Job, 'data' | 'updateData' | 'retry'>,
  now = Date.now(),
): Promise<void> {
  await job.updateData(adminRetryJobData((job.data ?? {}) as Record<string, unknown>, now));
  await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
}

/**
 * The Sent copy of a scheduled / held mail stays PENDING until the worker is done with
 * the job. A job removed here never gets there, so its row is settled like a cancel.
 */
async function settleMessageRows(jobIds: string[], scheduledStatus: 'CANCELLED' | 'FAILED'): Promise<void> {
  if (jobIds.length === 0) return;
  try {
    const rows = await prisma.message.findMany({
      where: { scheduledJobId: { in: jobIds }, scheduledStatus: 'PENDING' },
      select: { id: true, folder: { select: { mailboxId: true } } },
    });
    for (const row of rows) {
      await prisma.$transaction((tx) => touchMessages(
        tx, [row.id], { scheduledStatus }, { mailboxId: row.folder.mailboxId, where: { scheduledStatus: 'PENDING' } },
      ));
    }
  } catch (err) {
    log.warn({ err, jobIds: jobIds.length }, 'scheduledStatus update after removing queue jobs failed');
  }
}

/** Admin delete of one job; its stored attachments go with it (dead letters keep them for a retry). */
export async function adminRemoveJob(
  job: Pick<Job, 'id' | 'data' | 'remove'> & Partial<Pick<Job, 'attemptsMade' | 'processedOn'>>,
): Promise<void> {
  const data = job.data as Parameters<typeof deleteOutboundAttachments>[0];
  await job.remove();
  await deleteOutboundAttachments(data).catch((err: unknown) => log.warn({ err, id: job.id }, 'Attachment cleanup failed'));
  if (job.id) await settleMessageRows([job.id], hasRun(job.attemptsMade, job.processedOn) ? 'FAILED' : 'CANCELLED');
}

const FLUSH_PAGE = 5000;

/** Admin flush of one state, page by page so the removed jobs' attachments can be deleted too. `ran` = ids of jobs that were tried before. */
export async function adminFlushQueue(
  q: Pick<Queue, 'getJobs' | 'clean'>, state: 'failed' | 'delayed' | 'completed' | 'wait', ran: ReadonlySet<string> = new Set(),
): Promise<number> {
  let total = 0;
  for (;;) {
    const removed = await cleanJobsWithAttachments(q, 0, FLUSH_PAGE, state);
    if (state === 'delayed' || state === 'wait') {
      await settleMessageRows(removed.filter((id) => ran.has(id)), 'FAILED');
      await settleMessageRows(removed.filter((id) => !ran.has(id)), 'CANCELLED');
    }
    total += removed.length;
    if (removed.length < FLUSH_PAGE) return total;
  }
}

/** Discards the jobs waiting for a retry — never scheduled mail, which shares BullMQ's delayed set. */
export async function adminFlushRetries(q: Queue): Promise<number> {
  const marks = await jobMarks(q, [...(await delayedRuns(q, -1)).keys()]);
  let total = 0;
  for (const [id, [, attemptsMade, processedOn]] of marks) {
    if (!hasRun(attemptsMade, processedOn)) continue;
    const job = await q.getJob(id);
    if (!job) continue;
    try { await adminRemoveJob(job); total++; } catch (err) { log.info({ err, id }, 'Job not removed (running)'); }
  }
  return total;
}

/**
 * "Retry now" for one job: a dead letter (failed) is retried with a fresh
 * retry window; a job waiting for its next attempt (delayed — the "Retry"
 * section and the overview) is promoted to run at once. `job.retry('failed')`
 * throws for delayed jobs, so before this the button always answered 500.
 * Returns false when the job is in neither state (waiting/active/completed).
 */
export async function adminRetryOrPromoteJob(
  job: Pick<Job, 'data' | 'updateData' | 'retry' | 'promote' | 'getState'>,
  now = Date.now(),
): Promise<boolean> {
  const state = await job.getState();
  if (state === 'failed') { await adminRetryJob(job, now); return true; }
  if (state === 'delayed') { await job.promote(); return true; }
  return false;
}

// ── POST /jobs/:id/retry ──────────────────────────────────────────────────────
adminQueuesRouter.post('/jobs/:id/retry', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  try {
    await withQueue(async (q) => {
      const job = await q.getJob(id);
      if (!job) { res.status(404).json({ error: 'Job nicht gefunden' }); return; }
      if (!(await adminRetryOrPromoteJob(job))) {
        res.status(409).json({ error: 'Job wartet nicht auf einen erneuten Versuch' });
        return;
      }
      log.info({ id }, 'Queue job retried');
      res.json({ ok: true });
    });
  } catch (err) {
    log.error({ err, id }, 'Failed to retry job');
    res.status(500).json({ error: 'Retry fehlgeschlagen' });
  }
});

// ── POST /retry-failed ────────────────────────────────────────────────────────
adminQueuesRouter.post('/retry-failed', async (_req: Request, res: Response) => {
  try {
    const retried = await withQueue(async (q) => {
      const failedJobs = await q.getFailed(0, 999);
      let count = 0;
      for (const job of failedJobs) {
        try { await adminRetryJob(job); count++; } catch { /* skip */ }
      }
      return count;
    });
    log.info({ retried }, 'Bulk retry of failed jobs');
    res.json({ retried });
  } catch (err) {
    log.error({ err }, 'Failed to retry-all');
    res.status(500).json({ error: 'Retry-All fehlgeschlagen' });
  }
});

// ── DELETE /jobs/:id ──────────────────────────────────────────────────────────
adminQueuesRouter.delete('/jobs/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  try {
    await withQueue(async (q) => {
      const job = await q.getJob(id);
      if (!job) { res.status(404).json({ error: 'Job nicht gefunden' }); return; }
      await adminRemoveJob(job);
      log.info({ id }, 'Queue job removed');
      res.status(204).end();
    });
  } catch (err) {
    log.error({ err, id }, 'Failed to remove job');
    res.status(500).json({ error: 'Löschen fehlgeschlagen' });
  }
});

// ── POST /flush ───────────────────────────────────────────────────────────────
adminQueuesRouter.post('/flush', async (req: Request, res: Response) => {
  const schema = z.object({
    // 'delayed' = retries AND scheduled mail (kept for API clients); 'retry' = retries only
    state: z.enum(['failed', 'delayed', 'retry', 'completed', 'waiting']),
  });
  const p = schema.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'Ungültiger State' }); return; }

  try {
    const { state } = p.data;
    await withQueue(async (q) => {
      if (state === 'retry') await adminFlushRetries(q);
      else {
        // retries first (their rows become FAILED): what stays delayed never ran and is CANCELLED
        if (state === 'delayed') await adminFlushRetries(q);
        // a retried mail ("send now") waits too, although it was tried before
        const marks = state === 'waiting' ? await jobMarks(q, await q.getRanges(['wait', 'paused'], 0, -1, false)) : new Map<string, [number, string | null, string | null]>();
        const ran = new Set([...marks].filter(([, [, atm, processedOn]]) => hasRun(atm, processedOn)).map(([id]) => id));
        await adminFlushQueue(q, state === 'waiting' ? 'wait' : state, ran);
      }
    });
    log.info({ state: p.data.state }, 'Queue flushed');
    res.json({ ok: true });
  } catch (err) {
    log.error({ err }, 'Failed to flush queue');
    res.status(500).json({ error: 'Flush fehlgeschlagen' });
  }
});

// ── GET /settings ─────────────────────────────────────────────────────────────
adminQueuesRouter.get('/settings', async (_req: Request, res: Response) => {
  const settings = await prisma.queueSettings.upsert({
    where:  { id: 'singleton' },
    update: {},
    create: { id: 'singleton' },
  });
  res.json(settings);
});

// ── PUT /settings ─────────────────────────────────────────────────────────────
adminQueuesRouter.put('/settings', async (req: Request, res: Response) => {
  const schema = z.object({
    maxRetryAttempts:        z.number().int().min(1).max(50).optional(),
    retryBackoffDelaySec:    z.number().int().min(10).max(3600).optional(),
    deadLetterRetentionDays: z.number().int().min(1).max(365).optional(),
    outboundRetentionHours:  z.number().int().min(1).max(720).optional(),
    completedRetentionHours: z.number().int().min(1).max(720).optional(),
    autoFlushDead:           z.boolean().optional(),
    notifyOnDeadLetter:      z.boolean().optional(),
  });
  const p = schema.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'Ungültige Einstellungen' }); return; }

  const settings = await prisma.queueSettings.upsert({
    where:  { id: 'singleton' },
    update: p.data as Record<string, unknown>,
    create: { id: 'singleton', ...(p.data as Record<string, unknown>) },
  });
  log.info({ settings: p.data }, 'Queue settings updated');
  // 60 s caches: this process (REST producers) and the smtp-server worker
  // (settings:reload subscriber) pick the new retry/retention values up at once.
  invalidateQueueSettingsCache();
  await getRedisClient().publish(CHANNEL_SETTINGS_RELOAD, JSON.stringify({ kind: 'queues' })).catch(() => undefined);
  res.json(settings);
});
