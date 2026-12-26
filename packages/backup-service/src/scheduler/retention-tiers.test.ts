/**
 * Keep rules of backup runs: buckets, adding up, pin, newest per mailbox, null rules.
 * Run: node --import tsx --test src/scheduler/retention-tiers.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRetention, type RetentionPolicy, type RetentionRun } from './retention-tiers.js';

const SINCE = new Date('2020-01-01T00:00:00Z');
const run = (iso: string, over: Partial<RetentionRun> = {}): RetentionRun =>
  ({ id: iso, createdAt: new Date(iso), group: 'full:', counts: true, complete: true, pinned: false, newest: false, ...over });
const P = (p: Partial<RetentionPolicy>): RetentionPolicy => ({ retentionDays: 1, ...p });
/** ids kept by `reason` */
const keptBy = (v: ReturnType<typeof evaluateRetention>, reason: string): string[] =>
  [...v].filter(([, x]) => x.keepReasons.includes(reason as never)).map(([id]) => id);

test('daily: the newest run of a UTC day; 23:59:59 and 00:00 are different days', () => {
  const runs = [run('2026-03-01T23:59:59Z'), run('2026-03-02T00:00:00Z'), run('2026-03-02T02:00:00Z'), run('2026-02-28T02:00:00Z')];
  const v = evaluateRetention(runs, P({ keepDaily: 2 }), new Date('2026-04-01T00:00:00Z'), SINCE);
  assert.deepEqual(keptBy(v, 'daily').sort(), ['2026-03-01T23:59:59Z', '2026-03-02T02:00:00Z']);
  assert.equal(v.get('2026-03-02T00:00:00Z')!.due, true, 'older run of the same day');
  assert.equal(v.get('2026-02-28T02:00:00Z')!.due, true);
});

test('weekly: one ISO week across the year change is one bucket; Sunday and Monday are two', () => {
  // ISO week 2026-W01 = Mon 2025-12-29 … Sun 2026-01-04
  const runs = [run('2025-12-28T02:00:00Z'), run('2025-12-29T02:00:00Z'), run('2025-12-31T02:00:00Z'), run('2026-01-01T02:00:00Z'), run('2026-01-04T02:00:00Z'), run('2026-01-05T02:00:00Z')];
  const v = evaluateRetention(runs, P({ keepWeekly: 10 }), new Date('2026-03-01T00:00:00Z'), SINCE);
  assert.deepEqual(keptBy(v, 'weekly').sort(), ['2025-12-28T02:00:00Z', '2026-01-04T02:00:00Z', '2026-01-05T02:00:00Z']);
});

test('monthly and yearly borders; last counts runs', () => {
  const runs = [run('2025-12-31T23:00:00Z'), run('2026-01-01T01:00:00Z'), run('2026-01-31T02:00:00Z'), run('2026-02-01T02:00:00Z')];
  const now = new Date('2026-06-01T00:00:00Z');
  const v = evaluateRetention(runs, P({ keepMonthly: 2, keepYearly: 2, keepLast: 1 }), now, SINCE);
  assert.deepEqual(keptBy(v, 'monthly').sort(), ['2026-01-31T02:00:00Z', '2026-02-01T02:00:00Z']);
  assert.deepEqual(keptBy(v, 'yearly').sort(), ['2025-12-31T23:00:00Z', '2026-02-01T02:00:00Z']);
  assert.deepEqual(v.get('2026-02-01T02:00:00Z')!.keepReasons, ['last', 'monthly', 'yearly'], 'rules add up');
  assert.deepEqual([...v].filter(([, x]) => x.due).map(([id]) => id), ['2026-01-01T01:00:00Z']);
});

test('missed days do not shorten the history: only buckets with a run count', () => {
  const runs = [run('2026-05-01T02:00:00Z'), run('2026-05-10T02:00:00Z'), run('2026-05-20T02:00:00Z')];
  const v = evaluateRetention(runs, P({ keepDaily: 3 }), new Date('2026-05-30T00:00:00Z'), SINCE);
  assert.equal(keptBy(v, 'daily').length, 3);
});

test('a bucket keeps its newest complete run; a partial run only when there is no complete one', () => {
  const partial = { complete: false };
  const runs = [
    run('2026-05-03T20:00:00Z', partial), run('2026-05-03T12:00:00Z'), run('2026-05-03T02:00:00Z'),
    run('2026-05-02T20:00:00Z', partial), run('2026-05-02T02:00:00Z', partial),
    run('2026-05-01T02:00:00Z'),
  ];
  const v = evaluateRetention(runs, P({ keepDaily: 2 }), new Date('2026-05-30T00:00:00Z'), SINCE);
  assert.deepEqual(keptBy(v, 'daily').sort(), ['2026-05-02T20:00:00Z', '2026-05-03T12:00:00Z']);
});

test('failed and emptied runs take no bucket; other mailbox sets do not compete', () => {
  const runs = [
    run('2026-05-03T02:00:00Z', { counts: false }), // failed run
    run('2026-05-02T02:00:00Z'), // partial runs are passed as counts: true
    run('2026-05-01T02:00:00Z', { group: 'user:u1' }),
  ];
  const v = evaluateRetention(runs, P({ keepDaily: 1 }), new Date('2026-05-30T00:00:00Z'), SINCE);
  assert.deepEqual(keptBy(v, 'daily').sort(), ['2026-05-01T02:00:00Z', '2026-05-02T02:00:00Z']);
  assert.equal(v.get('2026-05-03T02:00:00Z')!.due, true, 'age only');
});

test('pin, lock, newest archive', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const v = evaluateRetention([
    run('2026-01-01T00:00:00Z', { pinned: true }),
    run('2026-01-02T00:00:00Z', { newest: true }),
    run('2026-01-03T00:00:00Z', { lock: { until: new Date('2026-07-01T00:00:00Z') } }),
    run('2026-01-04T00:00:00Z', { lock: { until: null } }),
    run('2026-01-05T00:00:00Z', { lock: { until: new Date('2026-05-01T00:00:00Z') } }),
  ], P({}), now, SINCE);
  assert.deepEqual(v.get('2026-01-01T00:00:00Z'), { keepReasons: ['pinned'], due: false, expiresAt: null });
  assert.deepEqual(v.get('2026-01-02T00:00:00Z'), { keepReasons: ['newest'], due: true, expiresAt: null }, 'the caller keeps only the newest archives');
  assert.deepEqual(v.get('2026-01-03T00:00:00Z'), { keepReasons: ['locked'], due: false, expiresAt: new Date('2026-07-01T00:00:00Z') });
  assert.deepEqual(v.get('2026-01-04T00:00:00Z'), { keepReasons: ['locked'], due: false, expiresAt: null }, 'legal hold has no date');
  assert.equal(v.get('2026-01-05T00:00:00Z')!.due, true, 'lock ended');
});

test('all keep rules null = age only, exactly retentionDays; nothing from before the first enforcement', () => {
  const now = new Date('2026-06-30T12:00:00Z');
  const runs = [run('2026-05-31T12:00:00Z'), run('2026-05-31T11:59:59Z'), run('2026-05-01T00:00:00Z')];
  const v = evaluateRetention(runs, { retentionDays: 30, keepLast: null, keepDaily: null, keepWeekly: null, keepMonthly: null, keepYearly: null }, now, new Date('2026-05-15T00:00:00Z'));
  assert.deepEqual(v.get('2026-05-31T12:00:00Z'), { keepReasons: ['age'], due: false, expiresAt: now });
  assert.equal(v.get('2026-05-31T11:59:59Z')!.due, true);
  assert.deepEqual(v.get('2026-05-01T00:00:00Z'), { keepReasons: ['preexisting'], due: false, expiresAt: null });
});

test('no policy (manual backups by default): nothing is ever due', () => {
  const v = evaluateRetention([run('2020-02-01T00:00:00Z', { newest: true })], null, new Date('2026-06-01T00:00:00Z'), SINCE);
  assert.deepEqual([...v.values()], [{ keepReasons: [], due: false, expiresAt: null }]);
});
