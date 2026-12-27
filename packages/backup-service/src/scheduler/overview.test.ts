/**
 * Backup dashboard: every health rule, the figures and calendar of /overview, /runs.
 * Run: node --import tsx --test src/scheduler/overview.test.ts  (in packages/backup-service)
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addFullRun, day, jobs, mailboxes, resetDb, schedules, users } from '../test-support/fake-db.js';
import { backupHealth, type HealthInput } from './backup-health.js';

const { buildOverview, cachedOverview, clearOverviewCache, cronTimes } = await import('./overview.js');
const { dailyGrowth } = await import('./backup-runs.js');
const { listRuns, utcRange } = await import('./run-list.js');
beforeEach(resetDb);

const H = 3_600_000;
const NOW = day(10);
const sched = (over: Partial<HealthInput['schedules'][number]> = {}): HealthInput['schedules'][number] =>
  ({ id: 'f', name: 'Full', scope: 'full', createdAt: day(0), intervalMs: 24 * H, lastResult: 'ok', ...over });
const sys = sched({ id: 'd', name: 'DB', scope: 'system' });
const good: HealthInput = {
  now: NOW, storeReachable: true, keySource: 'env', schedules: [sched(), sys], lastFullBackupAt: day(9, 2),
  mailboxesWithoutBackup: 0, expiryFailed: false, tempFreeBytes: 50 * 1024 ** 3, largestArchiveBytes: 1024 ** 3, store: null,
};
const codes = (over: Partial<HealthInput>): [string, string[]] => {
  const h = backupHealth({ ...good, ...over });
  return [h.state, h.reasons.map((r) => r.code)];
};

test('health: all fine', () => assert.deepEqual(codes({}), ['ok', []]));

test('health: deduplicated store', () => {
  const store = { check: { at: day(1), failed: false }, verifyFailed: false, gcBraked: false, lastGcAt: day(9), since: day(0) };
  assert.deepEqual(codes({ store }), ['ok', []]);
  assert.deepEqual(codes({ store: { ...store, check: { at: day(9), failed: true } } }), ['error', ['store-check-failed']]);
  assert.deepEqual(codes({ store: { ...store, lastGcAt: day(15) }, now: day(15, 1), lastFullBackupAt: day(15) }), ['warning', ['store-check-stale']]);
  assert.deepEqual(codes({ store: { ...store, lastGcAt: day(6) } }), ['warning', ['store-gc-stale']]);
  assert.deepEqual(codes({ store: { ...store, lastGcAt: null } }), ['warning', ['store-gc-stale']], 'never went through');
  assert.deepEqual(codes({ store: { ...store, check: null, lastGcAt: null, since: day(9) } }), ['ok', []], 'the first check and the first pass have time');
  assert.deepEqual(codes({ store: { ...store, verifyFailed: true, gcBraked: true } }), ['warning', ['store-verify-failed', 'store-gc-braked']]);
});

test('daily growth: the first stored run is left out, nothing before a day has passed', () => {
  const r = (n: number, sizeBytes: number, hour = 0) => ({ createdAt: day(n, hour), sizeBytes });
  assert.equal(dailyGrowth([]), null);
  assert.equal(dailyGrowth([r(1, 10, 5), r(1, 1000)]), null);
  assert.equal(dailyGrowth([r(4, 30), r(3, 10), r(2, 1000)]), 20);
});

test('health: every error rule', () => {
  assert.deepEqual(codes({ schedules: [sys] }), ['error', ['no-full-schedule']]);
  assert.deepEqual(codes({ schedules: [sched({ lastResult: 'failed' }), sys] }), ['error', ['last-run-failed']]);
  assert.deepEqual(codes({ lastFullBackupAt: day(8) }), ['ok', []], 'exactly two intervals is not older');
  assert.deepEqual(codes({ lastFullBackupAt: day(7, 23) }), ['error', ['full-backup-stale']]);
  assert.deepEqual(codes({ lastFullBackupAt: null }), ['error', ['full-backup-stale']]);
  assert.deepEqual(codes({ lastFullBackupAt: null, schedules: [sched({ createdAt: day(9), lastResult: null }), sys] }), ['ok', []], 'new schedule, first run still to come');
  assert.deepEqual(codes({ storeReachable: false }), ['error', ['store-unreachable']]);
  assert.deepEqual(codes({ keySource: null }), ['error', ['key-invalid']]);
});

test('health: every warning rule; an error wins', () => {
  assert.deepEqual(codes({ schedules: [sched({ lastResult: 'partial' }), sys] }), ['warning', ['last-run-partial']]);
  assert.deepEqual(codes({ expiryFailed: true }), ['warning', ['expiry-failed']]);
  assert.deepEqual(codes({ mailboxesWithoutBackup: 2 }), ['warning', ['mailboxes-without-backup']]);
  assert.deepEqual(codes({ keySource: 'derived' }), ['warning', ['key-derived']]);
  assert.deepEqual(codes({ schedules: [sched()] }), ['warning', ['no-system-schedule']]);
  assert.deepEqual(codes({ tempFreeBytes: 1024 ** 3 }), ['warning', ['temp-space-low']]);
  assert.deepEqual(codes({ tempFreeBytes: null }), ['ok', []]);
  assert.deepEqual(codes({ storeReachable: false, keySource: 'derived' }), ['error', ['store-unreachable', 'key-derived']]);
});

test('health: the monthly ZIP copy says nothing about the nightly backup; a skipped one warns, with and without an older copy', () => {
  const copy = sched({ id: 'c', name: 'Copy', secondCopy: true, intervalMs: 31 * 24 * H });
  assert.deepEqual(codes({ schedules: [copy, sys] }), ['error', ['no-full-schedule']]);
  assert.deepEqual(codes({ schedules: [sched(), copy, sys], lastFullBackupAt: day(7) }), ['error', ['full-backup-stale']]);
  assert.deepEqual(codes({ copySkipped: { missingBytes: 5, lastCopyAt: day(1) } }), ['warning', ['copy-skipped']]);
  assert.deepEqual(codes({ copySkipped: { missingBytes: 5, lastCopyAt: null } }), ['warning', ['copy-missing']]);
});

test('cron interval: the longest gap, so a weekday schedule is not stale on Monday', () => {
  assert.equal(cronTimes('0 2 * * *')!.intervalMs, 24 * H);
  assert.equal(cronTimes('0 2 * * 1-5')!.intervalMs, 72 * H);
  assert.equal(cronTimes('nonsense'), null);
});

function seed(): void {
  schedules.add({ id: 's', name: 'Nightly', createdAt: day(0) });
  users.add({ id: 'a', email: 'a@ex.test' });
  users.add({ id: 'b', email: 'b@ex.test' });
  users.add({ id: 'adm', email: 'adm@ex.test' });
  mailboxes.add({ id: 'mb-b', userId: 'b', user: { email: 'b@ex.test' }, sharedBox: null });
  mailboxes.add({ id: 'mb-a', userId: 'a', user: { email: 'a@ex.test' }, sharedBox: null });
  mailboxes.add({ id: 'mb-t', userId: null, user: null, sharedBox: { email: "te'am@ex.test" } });
  addFullRun('r1', day(7, 2), ['a']);
  addFullRun('r2', day(8, 2), ['a'], { errorClass: 'PARTIAL', progressMeta: { total: 3, failed: 1 }, pinnedAt: day(8, 9), pinnedBy: 'adm', pinNote: 'case' });
  jobs.add({ id: 'r2-t', scheduleId: 's', createdAt: day(8, 3), parentJobId: 'r2', downloadUrl: 'full-backup/2026-01-09/r2/shared/te_am_at_ex.test.zip.enc', sizeBytes: 50n });
  jobs.add({ id: 'r2-b', scheduleId: 's', createdAt: day(8, 3), parentJobId: 'r2', userId: 'b', status: 'FAILED', errorMsg: 'boom', progressMeta: { mailboxId: 'mb-b' } });
  jobs.add({ id: 'r0', scope: 'full', scheduleId: 's', createdAt: day(6, 2), status: 'EXPIRED' });
  jobs.add({ id: 'dead', scope: 'full', scheduleId: 's', createdAt: day(8, 5), status: 'FAILED' });
  jobs.add({ id: 'res', scope: 'restore', userId: 'a', createdAt: day(8, 6) });
}

const probes = { store: async () => true, key: () => 'env' as const, tempFree: async () => null };

test('/overview: coverage, storage, last and failed runs, calendar', async () => {
  seed();
  const o = await buildOverview('2026-01', NOW, probes);
  assert.deepEqual([o.mailboxes.total, o.mailboxes.protected], [3, 2]);
  assert.deepEqual(o.mailboxes.items.map((m) => [m.email, m.backups, m.lastBackupBytes, m.lastError]), [
    ['a@ex.test', 2, 100, null], ['b@ex.test', 0, null, 'boom'], ["te'am@ex.test", 1, 50, null],
  ]);
  assert.deepEqual(o.storage, { bytes: 250, runs: 2, copyBytes: 0, budgetBytes: null, store: null });
  assert.deepEqual(o.lastRun, { id: 'dead', scope: 'full', at: day(8, 5), result: 'failed' });
  assert.deepEqual(o.failedRuns, { days: 7, failed: 1, partial: 1 });
  assert.deepEqual(o.calendar, { month: '2026-01', days: [
    { date: '2026-01-07', result: 'ok', runs: 1, failed: 0 }, // expired since: it was a good run
    { date: '2026-01-08', result: 'ok', runs: 1, failed: 0 },
    { date: '2026-01-09', result: 'failed', runs: 2, failed: 1 },
  ] });
  assert.deepEqual(o.health.lastFullBackupAt, day(8, 2));
  assert.deepEqual(o.health.reasons.map((r) => r.code), ['last-run-failed', 'mailboxes-without-backup', 'no-system-schedule']);
  assert.ok(o.nextRunAt);
  assert.deepEqual((await buildOverview('2025-12', NOW, probes)).calendar.days, []);
});

test('/overview is cached per month until something changes', async () => {
  let n = 0;
  const build = async () => { n++; return {} as never; };
  await cachedOverview('2026-01', build); await cachedOverview('2026-01', build);
  assert.equal(n, 1);
  clearOverviewCache();
  await cachedOverview('2026-01', build);
  assert.equal(n, 2);
  clearOverviewCache();
  await assert.rejects(cachedOverview('2026-01', async () => { throw new Error('db'); }));
  await cachedOverview('2026-01', build);
  assert.equal(n, 3, 'an error is not cached');
  clearOverviewCache();
});

test('/runs: state, reasons, pin, lock, failures; a day also lists its restores', async () => {
  seed();
  const deps = { since: day(0), retention: async (k: string) => (k.includes('/r1/') ? { until: day(50), mode: 'GOVERNANCE' } : null) };
  const { items, nextCursor } = await listRuns({}, NOW, deps);
  assert.equal(nextCursor, null);
  assert.deepEqual(items.map((r) => [r.id, r.result, r.expired, r.archives, r.sizeBytes, r.keepReasons]), [
    ['dead', 'failed', false, 0, 0, []],
    ['r2', 'partial', false, 2, 150, ['age', 'pinned', 'newest']],
    ['r1', 'ok', false, 1, 100, ['age', 'locked']],
    ['r0', 'ok', true, 0, 0, []],
  ]);
  const [, r2, r1] = items;
  assert.deepEqual(r2!.pin, { at: day(8, 9), by: 'adm@ex.test', note: 'case' });
  assert.deepEqual(r2!.failures, [{ userId: 'b', email: 'b@ex.test', error: 'boom' }]);
  assert.deepEqual([r2!.scheduleName, r2!.mailboxes, r2!.expiresAt], ['Nightly', { total: 3, failed: 1 }, null]);
  assert.deepEqual([r1!.lock, r1!.expiresAt], [{ until: day(50), mode: 'GOVERNANCE' }, day(50)]);
  const onDay = await listRuns({ day: utcRange('2026-01-09')! }, NOW, deps);
  assert.deepEqual(onDay.items.map((r) => r.id), ['res', 'dead', 'r2']);
});

test('/runs pages by cursor; dates are validated', async () => {
  for (let d = 0; d < 60; d++) addFullRun(`r${d}`, day(d), ['a']);
  const one = await listRuns({ scheduleId: 's' }, day(61), { since: day(0), retention: async () => null });
  assert.equal(one.items.length, 50);
  const two = await listRuns({ cursor: one.nextCursor! }, day(61), { since: day(0), retention: async () => null });
  assert.deepEqual([two.items.length, two.items[0]!.id, two.nextCursor], [10, 'r9', null]);
  assert.deepEqual(one.items[0]!.keepReasons, [], 'the schedule is gone: no rule, kept until deleted');
  for (const bad of ['2026-02-30', '2026-13', 'x', '2026-1-1']) assert.equal(utcRange(bad), null, bad);
});
