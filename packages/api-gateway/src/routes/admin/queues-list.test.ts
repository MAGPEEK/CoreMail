/**
 * Queue list of the admin API: 503 when unreadable, newest first across states,
 * real run times, retry vs. scheduled, and discarding (in-memory queue).
 * Run: node --import tsx --test --test-force-exit src/routes/admin/queues-list.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { installFakePrisma, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();
process.env['QUEUE_READ_TIMEOUT_MS'] = '50';

const rowUpdates: Array<Record<string, unknown>> = [];
installFakePrisma({
  mailbox: { update: () => ({ highestModSeq: 2n }) },
  message: {
    aggregate: () => ({ _max: { uid: null, modSeq: null } }),
    findMany: (args) => {
      const ids = (args as { where: { scheduledJobId?: { in: string[] } } }).where.scheduledJobId?.in ?? [];
      return ids.map((id) => ({ id: `msg-${id}`, folder: { mailboxId: 'box' } }));
    },
    updateMany: (args) => { rowUpdates.push((args as { data: Record<string, unknown> }).data); return { count: 1 }; },
  },
});
(globalThis as unknown as { __objectStore: unknown }).__objectStore = { delete: async () => undefined };
(globalThis as unknown as { __realtimeRedis: unknown }).__realtimeRedis = null;

const { adminQueuesRouter, adminRemoveJob, adminFlushQueue, adminFlushRetries } = await import('./queues.js');

interface Fake { id: string; set: 'wait' | 'active' | 'delayed' | 'failed' | 'completed'; timestamp: number; atm?: number; processedOn?: number; runAt?: number }

function install(jobs: Fake[]): { removed: string[] } {
  const removed: string[] = [];
  const of = (set: string) => jobs.filter((j) => j.set === set);
  const client = {
    zrange: async () => of('delayed').sort((a, b) => a.runAt! - b.runAt!).flatMap((j) => [j.id, String(j.runAt! * 4096 + 1)]),
    pipeline() {
      const keys: string[] = [];
      return {
        hmget(key: string) { keys.push(key); },
        exec: async () => keys.map((key) => {
          const j = jobs.find((x) => `k:${x.id}` === key);
          return [null, [j ? String(j.timestamp) : null, j?.atm ? String(j.atm) : null, j?.processedOn ? String(j.processedOn) : null]];
        }),
      };
    },
  };
  (globalThis as unknown as { __outboundQueue: unknown }).__outboundQueue = {
    client: Promise.resolve(client),
    toKey: (id: string) => `k:${id}`,
    getRanges: async (types: string[]) => types.flatMap((t) => of(t).map((j) => j.id)),
    getWaitingCount: async () => of('wait').length,
    getActiveCount: async () => of('active').length,
    getDelayedCount: async () => of('delayed').length,
    getFailedCount: async () => of('failed').length,
    getCompletedCount: async () => of('completed').length,
    getJob: async (id: string) => {
      const j = jobs.find((x) => x.id === id);
      return j && {
        id, name: 'send', data: { from: 'a@corp.test', to: ['x@ext.test'] }, opts: {}, timestamp: j.timestamp,
        attemptsMade: j.atm ?? 0, processedOn: j.processedOn, delay: 1000,
        remove: async () => { removed.push(id); },
      };
    },
  };
  return { removed };
}

/** Calls the router's GET handler without a server (the area guard sits in front of the routes). */
async function get(path: '/jobs' | '/stats', query: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const layer = (adminQueuesRouter as unknown as { stack: Array<{ route?: { path: string; stack: Array<{ handle: (req: Request, res: Response) => Promise<void> }> } }> })
    .stack.find((l) => l.route?.path === path)!;
  const out = { status: 200, body: undefined as unknown };
  const res = {
    status(code: number) { out.status = code; return res; },
    json(body: unknown) { out.body = body; return res; },
  };
  await layer.route!.stack.at(-1)!.handle({ query } as unknown as Request, res as unknown as Response);
  return out;
}

const T = 1_800_000_000_000;
const mixed = (): Fake[] => [
  { id: 'w', set: 'wait', timestamp: T + 1 },
  { id: 'a', set: 'active', timestamp: T + 5 },
  // ran once (no counted attempt left after a later reschedule would still have processedOn)
  { id: 'r', set: 'delayed', timestamp: T + 2, atm: 2, processedOn: T + 100, runAt: T + 900_000 },
  { id: 's', set: 'delayed', timestamp: T + 4, runAt: T + 3_600_000 },
  { id: 'f', set: 'failed', timestamp: T + 3, atm: 12 },
  { id: 'c', set: 'completed', timestamp: T + 6 },
];

test('an unreadable or silent queue answers 503, never zeros', async () => {
  for (const client of [Promise.reject(new Error('down')), new Promise(() => undefined)]) {
    client.catch(() => undefined);
    install([]);
    (globalThis as unknown as { __outboundQueue: { client: unknown } }).__outboundQueue.client = client;
    for (const path of ['/jobs', '/stats'] as const) {
      const res = await get(path);
      assert.equal(res.status, 503);
      assert.ok(res.body.error);
    }
  }
});

test('jobs of all states are paged newest first, with their real state, counts and run time', async () => {
  install(mixed());
  const first = await get('/jobs', { limit: '3' });
  const second = await get('/jobs', { limit: '3', page: '2' });
  assert.deepEqual([...first.body.jobs, ...second.body.jobs].map((j) => `${j.id}:${j.state}`),
    ['a:active', 's:scheduled', 'f:failed', 'r:retry', 'w:waiting']);
  assert.equal(first.body.total, 5);
  assert.deepEqual(first.body.counts, { waiting: 1, active: 1, delayed: 2, failed: 1, completed: 1, retry: 1, scheduled: 1 });
  // the delayed set's score, not enqueue time + delay
  assert.equal(second.body.jobs[0].nextRunAt, new Date(T + 900_000).toISOString());
  assert.deepEqual(first.body.delivered, { hours: 24, capped: false });
});

test('state filters: retry, scheduled, delayed (both) and a comma list', async () => {
  install(mixed());
  const ids = async (state: string) => (await get('/jobs', { state })).body.jobs.map((j: { id: string }) => j.id);
  assert.deepEqual(await ids('retry'), ['r']);
  assert.deepEqual(await ids('scheduled'), ['s']);
  assert.deepEqual(await ids('delayed'), ['s', 'r']);
  assert.deepEqual(await ids('waiting,active'), ['a', 'w']);
  assert.deepEqual(await ids(['retry', 'scheduled'] as never), ['s', 'r']);
});

test('discarding the retries leaves scheduled mail alone', async () => {
  const { removed } = install([
    ...mixed(),
    // a scheduled mail that failed once is a retry, even with a reset attempt counter
    { id: 'r2', set: 'delayed', timestamp: T, processedOn: T + 50, runAt: T + 1000 },
  ]);
  const q = (globalThis as unknown as { __outboundQueue: never }).__outboundQueue;
  assert.equal(await adminFlushRetries(q), 2);
  assert.deepEqual(removed.sort(), ['r', 'r2']);
});

test('a removed job settles the PENDING Sent copy: cancelled if it never ran, else failed', async () => {
  rowUpdates.length = 0; // the flush above settled its rows too
  await adminRemoveJob({ id: 'held', data: {}, remove: async () => undefined } as never);
  await adminRemoveJob({ id: 'tried', data: {}, attemptsMade: 1, remove: async () => undefined } as never);
  assert.deepEqual(rowUpdates.map((d) => d['scheduledStatus']), ['CANCELLED', 'FAILED']);
});

test('flushing "waiting": a mail that was tried before settles as failed, the others as cancelled', async () => {
  rowUpdates.length = 0;
  const jobs = [{ id: 'tried', data: {} }, { id: 'new', data: {} }];
  const q = { getJobs: async () => jobs, clean: async () => jobs.map((j) => j.id) };
  await adminFlushQueue(q as never, 'wait', new Set(['tried']));
  assert.deepEqual(rowUpdates.map((d) => d['scheduledStatus']), ['FAILED', 'CANCELLED']);
});

test('the dashboard marks the counts of a silent queue instead of passing zeros off as real', async () => {
  (globalThis as unknown as { __outboundQueue: unknown }).__outboundQueue = { getJobCounts: () => new Promise(() => undefined) };
  const { adminDashboardRouter } = await import('./dashboard.js');
  const layer = (adminDashboardRouter as unknown as { stack: Array<{ route?: { path: string; stack: Array<{ handle: (req: unknown, res: unknown) => Promise<void> }> } }> })
    .stack.find((l) => l.route?.path === '/')!;
  let body: any;
  const res = { status() { return res; }, json(b: unknown) { body = b; return res; }, setHeader() { return res; } };
  await layer.route!.stack.at(-1)!.handle({ query: {}, apiUser: { userId: 'u', role: 'ORGANIZATION_MANAGEMENT' } }, res);
  assert.equal(body.queues?.unreadable, true, JSON.stringify(body));
});
