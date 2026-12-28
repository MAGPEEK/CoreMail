/**
 * Schedule routes: creating the monthly ZIP copy (one only, also with requests at the same time), what an update
 * may change, and the recommended setup next to it. Real routes over an in-memory database and Redis.
 * Run: node --import tsx --test src/scheduler/schedule-routes.test.ts  (in packages/backup-service)
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import { fakeRedis, resetDb, schedules } from '../test-support/fake-db.js';
import '../test-support/fake-s3.js';

type Row = Record<string, unknown>;
const redis = fakeRedis();
(globalThis as Row)['__backupRedis'] = redis;
const { registerScheduleRoutes } = await import('./schedule-routes.js');
const { peekRedisClient } = await import('@coremail/core');
const express = (await import('express')).default;

const app = express();
app.use(express.json());
registerScheduleRoutes(app, ((req, _res, next) => { Object.assign(req, { userId: 'admin' }); next(); }) as RequestHandler);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(() => { server.close(); peekRedisClient()?.disconnect(); });

async function call(method: string, path: string, body?: object): Promise<{ status: number; json: Row & Row[] }> {
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/backup/admin/schedules${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, json: await r.json() as Row & Row[] };
}
const COPY = { name: 'Kopie', cron: '0 5 1 * *', secondCopy: true };
const copies = () => schedules.rows.filter((s) => s['secondCopy']);

beforeEach(() => { resetDb(); redis.keys.clear(); });

test('create: 201 with the fixed values and listed; a second one 409, also next to a disabled one', async () => {
  const made = await call('POST', '', COPY);
  assert.equal(made.status, 201);
  const { scope, format, retentionDays, keepLast, enabled, secondCopy, createdBy } = made.json;
  assert.deepEqual([scope, format, retentionDays, keepLast, enabled, secondCopy, createdBy], ['full', 'zip', 1, 1, true, true, 'admin']);
  assert.deepEqual((await call('GET', '')).json.map((s) => s['secondCopy']), [true]);
  schedules.rows[0]!['enabled'] = false;
  const second = await call('POST', '', COPY);
  assert.deepEqual([second.status, second.json['code'], copies().length], [409, 'BACKUP_COPY_EXISTS', 1]);
  assert.equal((await call('POST', '', { name: 'n', cron: '0 2 * * *' })).status, 201, 'other schedules are not limited');
  assert.equal(redis.keys.size, 0, 'the lock is released');
});

test('create: refused bodies answer 400 with a code and store nothing', async () => {
  const code = async (b: object) => { const r = await call('POST', '', { ...COPY, ...b }); return [r.status, r.json['code']]; };
  assert.deepEqual(await code({ format: 'snapshot' }), [400, 'BACKUP_COPY_FIXED']);
  assert.deepEqual(await code({ cron: '0 5 * * *' }), [400, 'BACKUP_COPY_MONTHLY']);
  assert.deepEqual(await code({ secondCopy: 'true' }), [400, undefined]);
  assert.deepEqual(await code({ cron: '0 25 1 * *' }), [400, undefined], 'no such hour');
  assert.equal(schedules.rows.length, 0);
});

test('requests at the same time create one copy, also together with the recommended setup', async () => {
  const create = schedules.api['create']!;
  schedules.api['create'] = async (a) => { await new Promise((r) => setTimeout(r, 30)); return create(a); }; // wide race window
  try {
    const both = await Promise.all([call('POST', '', COPY), call('POST', '', COPY)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
    assert.equal(copies().length, 1);
    resetDb();
    await Promise.all([call('POST', '/recommended'), call('POST', '', COPY), call('POST', '/recommended')]);
    assert.equal(copies().length, 1);
    assert.equal(schedules.rows.length, 3);
  } finally {
    schedules.api['create'] = create;
  }
});

test('Redis does not answer: 503 with a code, nothing stored; other schedules do not need it', async () => {
  const real = redis.eval;
  redis.eval = async () => { throw new Error('connection refused'); };
  try {
    for (const [path, body] of [['', COPY], ['/recommended', undefined]] as const) {
      const r = await call('POST', path, body);
      assert.deepEqual([r.status, r.json['code']], [503, 'SCHEDULE_LOCK_UNAVAILABLE'], path);
    }
    assert.equal(schedules.rows.length, 0);
    assert.equal((await call('POST', '', { name: 'n', cron: '0 2 * * *' })).status, 201);
  } finally {
    redis.eval = real;
  }
});

test('a request that lost the lock before its insert does not write', async () => {
  const steal = () => { for (const k of redis.keys.keys()) redis.keys.set(k, 'another owner'); };
  const { findFirst, findMany } = schedules.api as Record<string, (a: object) => Promise<unknown>>;
  schedules.api['findFirst'] = async (a) => { const row = await findFirst!(a); steal(); return row; };
  schedules.api['findMany'] = async (a) => { const rows = await findMany!(a); steal(); return rows; };
  try {
    for (const [path, body] of [['', COPY], ['/recommended', undefined]] as const) {
      const r = await call('POST', path, body);
      assert.deepEqual([r.status, r.json['code'], schedules.rows.length], [503, 'SCHEDULE_LOCK_UNAVAILABLE', 0], path);
      assert.deepEqual([...redis.keys.values()], ['another owner'], 'the lock of the other owner is not released');
      redis.keys.clear();
    }
  } finally {
    Object.assign(schedules.api, { findFirst, findMany });
  }
});

test('update: name, time and enabled of the copy; nothing else, and no switch in either direction', async () => {
  schedules.add({ id: 'copy', ...COPY, targetUserId: null, retentionDays: 1, keepLast: 1 });
  schedules.add({ id: 'zip', name: 'n' });
  const put = async (id: string, b: object) => { const r = await call('PUT', `/${id}`, b); return [r.status, r.json['code']]; };
  assert.deepEqual(await put('copy', { name: 'neu', cron: '0 6 2 * *', enabled: false }), [200, undefined]);
  assert.deepEqual([copies()[0]!['name'], copies()[0]!['cron'], copies()[0]!['enabled']], ['neu', '0 6 2 * *', false]);
  assert.deepEqual(await put('copy', { retentionDays: 30 }), [400, 'BACKUP_COPY_FIXED']);
  assert.deepEqual(await put('copy', { secondCopy: false }), [400, 'BACKUP_COPY_SWITCH']);
  assert.deepEqual(await put('zip', { secondCopy: true }), [400, 'BACKUP_COPY_SWITCH']);
  assert.equal(copies().length, 1);
});

test('recommended setup: creates the three schedules once', async () => {
  const first = await call('POST', '/recommended');
  assert.deepEqual([first.status, first.json['alreadyConfigured'], schedules.rows.length, copies().length], [201, false, 3, 1]);
  const again = await call('POST', '/recommended');
  assert.deepEqual([again.status, again.json, schedules.rows.length], [200, { created: [], alreadyConfigured: true }, 3]);
});

test('time zone: stored, kept by an update that does not name it, unknown ones refused; the next start follows it', async () => {
  const made = await call('POST', '', { name: 'n', cron: '0 3 * * *', timeZone: 'Europe/Berlin' });
  assert.deepEqual([made.status, schedules.rows[0]!['timeZone']], [201, 'Europe/Berlin']);
  assert.equal((await call('POST', '', { name: 'n', cron: '0 3 * * *', timeZone: 'Mars/Base' })).status, 400);
  await call('POST', '', { name: 'utc', cron: '0 3 * * *' });
  const local = (zone: string, iso: unknown) => new Date(iso as string).toLocaleTimeString('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });
  const list = (await call('GET', '')).json;
  assert.equal(local('Europe/Berlin', list.find((s) => s['name'] === 'n')!['nextRunAt']), '03:00');
  assert.equal(local('UTC', list.find((s) => s['name'] === 'utc')!['nextRunAt']), '03:00');
  assert.equal((await call('PUT', `/${schedules.rows[0]!.id}`, { enabled: false })).status, 200);
  assert.equal(schedules.rows[0]!['timeZone'], 'Europe/Berlin');
  await call('PUT', `/${schedules.rows[0]!.id}`, { timeZone: null });
  assert.equal(schedules.rows[0]!['timeZone'], null);
});

test('a run that was due while the server was off is started once; nothing for new, edited, paused or unreadable ones', async () => {
  const { missedSince, catchUpMissedRuns } = await import('./index.js');
  const now = new Date('2026-12-28T08:00:00Z');
  const missed = (updatedAt: string, cron = '0 2 * * *', timeZone: string | null = null) => missedSince({ cron, timeZone, updatedAt: new Date(updatedAt) }, now)?.toISOString() ?? null;
  assert.equal(missed('2026-12-27T02:01:00Z'), '2026-12-28T02:00:00.000Z');
  assert.equal(missed('2026-12-28T02:00:01Z'), null, 'it has run or was started');
  assert.equal(missed('2026-12-28T07:00:00Z'), null, 'created, edited or switched on after the time');
  assert.equal(missed('2026-12-20T02:01:00Z'), '2026-12-21T02:00:00.000Z', 'several nights are one run');
  assert.equal(missed('2026-12-27T12:00:00Z', '0 9 * * *', 'Europe/Berlin'), '2026-12-28T08:00:00.000Z');
  assert.equal(missed('2026-12-27T02:01:00Z', 'nonsense'), null);

  const old = new Date(Date.now() - 3 * 86_400_000);
  schedules.add({ id: 'late', name: 'l', cron: '0 5 * * *', updatedAt: new Date(Date.now() - 2 * 86_400_000) });
  schedules.add({ id: 'early', name: 'e', cron: '0 5 * * *', updatedAt: old });
  schedules.add({ id: 'paused', name: 'p', cron: '0 5 * * *', enabled: false, updatedAt: old });
  schedules.add({ id: 'fresh', name: 'f', cron: '0 5 * * *', updatedAt: new Date() });
  const fired: Array<[string, boolean]> = [];
  await catchUpMissedRuns(async (s, stillDue) => {
    if (s.id === 'late') schedules.rows.find((r) => r.id === 'late')!['updatedAt'] = new Date(); // another instance was faster
    fired.push([s.id, await stillDue!()]);
  });
  assert.deepEqual(fired, [['early', true], ['late', false]]);
});
