/**
 * Expiry of backup runs. 10.10.2: every expired job is handled in one pass and the
 * newest archive of every mailbox survives however many jobs the schedule has.
 * Run: node --import tsx --test src/scheduler/retention-purge.test.ts  (in packages/backup-service)
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addFullRun, audits, day, fakeRedis, jobs, resetDb, schedules, settings, type Row } from '../test-support/fake-db.js';

const { dailyExpiry, expireRuns, isArchivePinned, isJobPinned, parsePinNote, previewExpiry, setManualRetention, setRunPin } = await import('./backup-runs.js');
const { finishScheduleRun } = await import('./index.js');

const S = { id: 's', name: 'Nightly' };
const job = (id: string): Row | undefined => jobs.rows.find((j) => j.id === id);
const stored = (): string[] => jobs.rows.filter((j) => j['downloadUrl']).map((j) => j.id).sort();
const deleted: string[] = [];
const deps = { since: day(0), redis: fakeRedis(), deleteObject: async (k: string) => { deleted.push(k); } };
beforeEach(() => { resetDb(); deleted.length = 0; });

test('10.10.2: all expired jobs go in one run; each mailbox keeps its newest archive, even an old one', async () => {
  const users = 3000;
  for (let u = 0; u < users; u++) {
    for (const d of [1, 2]) {
      jobs.add({ id: `j${String(d).padStart(2, '0')}-${String(u).padStart(5, '0')}`, scheduleId: 's', userId: `u${u}`, createdAt: day(d), downloadUrl: `k/${d}/${u}.zip` });
    }
  }
  // u0..u9 failed on day 40; everyone else has a new archive on day 40
  for (let u = 10; u < users; u++) {
    jobs.add({ id: `j40-${String(u).padStart(5, '0')}`, scheduleId: 's', userId: `u${u}`, createdAt: day(40), downloadUrl: `k/40/${u}.zip` });
  }
  const removed = await expireRuns(S, { retentionDays: 30 }, day(41), deps);

  assert.equal(removed, 2 * users - 10, 'both old jobs of every renewed mailbox, the older one of the ten others');
  for (let u = 0; u < 10; u++) assert.ok(jobs.rows.some((j) => j['userId'] === `u${u}` && j['downloadUrl'] === `k/2/${u}.zip`), `u${u} keeps its last archive`);
  assert.equal(stored().filter((id) => id.startsWith('j40')).length, users - 10);
  assert.equal(deleted.length, removed);
});

test('an expired backup the storage refuses to delete is kept (job row and object), the others go, the next pass tries again', async () => {
  jobs.add({ id: 'old-refused', scheduleId: 's', userId: 'u1', createdAt: day(1), downloadUrl: 'k/refused.zip' });
  jobs.add({ id: 'old-free', scheduleId: 's', userId: 'u2', createdAt: day(1), downloadUrl: 'k/free.zip' });
  jobs.add({ id: 'new-1', scheduleId: 's', userId: 'u1', createdAt: day(40), downloadUrl: 'k/n1.zip' });
  jobs.add({ id: 'new-2', scheduleId: 's', userId: 'u2', createdAt: day(40), downloadUrl: 'k/n2.zip' });
  const problems: string[] = [];
  const removed = await expireRuns(S, { retentionDays: 30 }, day(41), {
    ...deps, onProblem: (p) => problems.push(p),
    deleteObject: async (k) => { if (k === 'k/refused.zip') throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }); },
  });
  assert.equal(removed, 1);
  assert.equal(job('old-refused')!['downloadUrl'], 'k/refused.zip');
  assert.deepEqual([job('old-refused')!['status'], job('old-refused')!['keepReasons'], problems.length], ['COMPLETED', ['delete-failed'], 1]);
  assert.deepEqual([job('old-free')!['status'], job('old-free')!['downloadUrl']], ['EXPIRED', null], 'the row stays for the calendar, without its archive');
  assert.equal(await expireRuns(S, { retentionDays: 30 }, day(42), deps), 1);
  assert.deepEqual([job('old-refused')!['downloadUrl'], deleted], [null, ['k/refused.zip']]);
});

test('a whole run expires: archives, master job, one audit row; the kept run gets reasons and a date', async () => {
  addFullRun('r1', day(1, 2), ['a', 'b']);
  addFullRun('r2', day(35, 2), ['a', 'b']);
  addFullRun('r3', day(40, 2), ['a', 'b']);
  assert.equal(await expireRuns(S, { retentionDays: 30 }, day(41), deps), 2);
  for (const id of ['r1', 'r1-a', 'r1-b']) assert.equal(job(id)!['status'], 'EXPIRED', id);
  assert.deepEqual(stored(), ['r2-a', 'r2-b', 'r3-a', 'r3-b']);
  assert.deepEqual(job('r2')!['keepReasons'], ['age']);
  assert.deepEqual(job('r2')!['expiresAt'], day(65, 2));
  assert.deepEqual([job('r3')!['keepReasons'], job('r3')!['expiresAt']], [['age', 'newest'], null]);
  assert.deepEqual(audits.rows.map((a) => [a['action'], a['targetId'], a['targetName'], a['changes']]), [
    ['backup.expire', 'r1', 'Nightly', { scheduleId: 's', runDate: day(1, 2).toISOString(), archives: 2, bytes: 200 }],
  ]);
  assert.equal(await expireRuns(S, { retentionDays: 30 }, day(41), deps), 0, 'a second pass finds nothing');
  assert.equal(audits.rows.length, 1);
});

test('a mailbox without a newer backup keeps its archive while the rest of the run goes', async () => {
  addFullRun('r1', day(1, 2), ['a', 'gone']);
  addFullRun('r2', day(40, 2), ['a']);
  await expireRuns(S, { retentionDays: 30 }, day(41), deps);
  assert.deepEqual(stored(), ['r1-gone', 'r2-a']);
  assert.deepEqual([job('r1')!['status'], job('r1')!['keepReasons'], job('r1')!['expiresAt']], ['COMPLETED', ['newest'], null]);
});

test('keep rules only ever keep more than the age rule; a pinned run survives', async () => {
  for (let d = 1; d <= 60; d++) addFullRun(`r${d}`, day(d, 2), ['a']);
  await setRunPin('r3-a', { userId: 'admin', note: 'case 7' }); // pin through a mailbox archive = the whole run
  assert.deepEqual([job('r3')!['pinNote'], job('r3-a')!['pinnedAt']], ['case 7', null]);
  await expireRuns(S, { retentionDays: 2, keepDaily: 3, keepMonthly: 2 }, day(61), deps);
  // age: day 59 02:00, 60; daily: 58..60; monthly: 60 (March 2), 58 = Feb 28; pinned: 3
  assert.deepEqual(stored(), ['r3-a', 'r58-a', 'r59-a', 'r60-a']);
  assert.deepEqual(job('r58')!['keepReasons'], ['daily', 'monthly']);
  await setRunPin('r3', null);
  await expireRuns(S, { retentionDays: 2, keepDaily: 3, keepMonthly: 2 }, day(61), deps);
  assert.ok(!stored().includes('r3-a'), 'unpinned: goes on the next pass');
});

test('a run pinned while the pass runs is spared', async () => {
  addFullRun('r1', day(1), ['a']);
  addFullRun('r2', day(2), ['a']);
  addFullRun('r3', day(40), ['a']);
  await expireRuns(S, { retentionDays: 30 }, day(41), {
    ...deps, deleteObject: async (k) => { deleted.push(k); await setRunPin(k.includes('/r1/') ? 'r2' : 'r1', { userId: 'x', note: null }); },
  });
  assert.equal(deleted.length, 1);
  assert.equal(stored().length, 2);
});

const dropMaster = (id: string): void => { jobs.rows.splice(jobs.rows.findIndex((j) => j.id === id), 1); };

test('a run whose master job was deleted stays one run with its place in the keep rules', async () => {
  for (const d of [1, 2, 3, 20]) addFullRun(`r${d}`, day(d, 2), ['a', 'b']);
  dropMaster('r2');
  await expireRuns(S, { retentionDays: 1, keepDaily: 3 }, day(41), deps);
  assert.deepEqual(stored(), ['r2-a', 'r2-b', 'r20-a', 'r20-b', 'r3-a', 'r3-b'], 'r2 is the third newest day');
});

test('a run without its master job never displaces a complete run; a running run is left alone', async () => {
  addFullRun('r1', day(1, 2), ['a', 'b']);
  dropMaster('r1');
  addFullRun('r2', day(1, 1), ['a', 'b']);
  addFullRun('r3', day(20), ['a', 'b']);
  addFullRun('r4', day(2), ['a'], { status: 'RUNNING' });
  await expireRuns(S, { retentionDays: 1, keepDaily: 5 }, day(41), deps);
  assert.deepEqual(stored(), ['r2-a', 'r2-b', 'r3-a', 'r3-b', 'r4-a']);
});

test('a partial run (master job PARTIAL) gives way to an older complete run of the day', async () => {
  addFullRun('r1', day(1, 2), ['a', 'b']);
  addFullRun('r2', day(1, 20), ['a'], { errorClass: 'PARTIAL' });
  addFullRun('r3', day(20), ['a', 'b']);
  await expireRuns(S, { retentionDays: 1, keepDaily: 2 }, day(41), deps);
  assert.deepEqual(stored(), ['r1-a', 'r1-b', 'r3-a', 'r3-b']);
});

test('a pin set while its own run is being deleted stops the rest of the run', async () => {
  addFullRun('r1', day(1), ['a', 'b', 'c']);
  addFullRun('r2', day(40), ['a', 'b', 'c']);
  const removed = await expireRuns(S, { retentionDays: 30 }, day(41), {
    ...deps, deleteObject: async (k) => { deleted.push(k); await setRunPin('r1', { userId: 'x', note: null }); },
  });
  assert.deepEqual([removed, deleted.length], [1, 1]);
  assert.equal(stored().filter((id) => id.startsWith('r1-')).length, 2);
  assert.deepEqual([job('r1')!['status'], job('r1')!['keepReasons'], job('r1')!['expiresAt']], ['COMPLETED', ['pinned'], null]);
});

test('two passes of one schedule never overlap (scheduled run and "run now" end together)', async () => {
  addFullRun('r1', day(1), ['a', 'b']);
  addFullRun('r2', day(40), ['a', 'b']);
  const slow = { ...deps, deleteObject: async (k: string) => { deleted.push(k); await new Promise((r) => setTimeout(r, 5)); } };
  const removed = await Promise.all([1, 2].map(() => expireRuns(S, { retentionDays: 30 }, day(41), slow)));
  assert.deepEqual([removed.sort(), deleted.length], [[0, 2], 2]);
  assert.equal(audits.rows.length, 1);
  assert.equal(await expireRuns({ id: 'other', name: null }, { retentionDays: 30 }, day(41), slow), 0, 'the lock is released and per schedule');
});

test('a pinned run cannot be deleted by hand: not its master, a mailbox archive or a companion object', async () => {
  addFullRun('r1', day(1), ['a', 'b']);
  jobs.add({ id: 'dump', scope: 'system', createdAt: day(1), downloadUrl: 'system/d/dump/db.enc', progressMeta: { extraKeys: ['system/d/dump/manifest.enc'] } });
  const archive = job('r1-b')!['downloadUrl'] as string;
  const state = async () => [await isJobPinned(job('r1') as never), await isJobPinned(job('r1-a') as never), await isArchivePinned(archive), await isArchivePinned('system/d/dump/manifest.enc')];
  assert.deepEqual(await state(), [false, false, false, false]);
  await setRunPin('r1-a', { userId: 'x', note: null });
  await setRunPin('dump', { userId: 'x', note: null });
  assert.deepEqual(await state(), [true, true, true, true]);
  await setRunPin('r1', null);
  await setRunPin('dump', null);
  assert.deepEqual(await state(), [false, false, false, false]);
});

test('mailbox archives without parentJobId (backfill failed) still share the keep rules of their run', async () => {
  for (const d of [1, 2, 40]) addFullRun(`r${d}`, day(d, 2), ['a', 'b']);
  for (const j of jobs.rows) j['parentJobId'] = null;
  Object.assign(job('r2-a')!, { progressMeta: { parentJobId: 'r2' } }); // the others: run id in the key only
  await expireRuns(S, { retentionDays: 1, keepDaily: 2 }, day(41), deps);
  assert.deepEqual(stored(), ['r2-a', 'r2-b', 'r40-a', 'r40-b']);
});

test('a failed run expires nothing', async () => {
  schedules.add({ id: 's', name: 'Nightly', retentionDays: 1 });
  addFullRun('r1', day(1), ['a']);
  addFullRun('r2', day(2), ['a']);
  await finishScheduleRun({ ...S, scope: 'full' } as never, { jobId: 'x', status: 'FAILED', total: 1, failed: 1, errorMsg: null }, 'MANUAL');
  assert.deepEqual(stored(), ['r1-a', 'r2-a']);
});

test('preview: what would go and why the rest stays; writes and deletes nothing', async () => {
  for (const d of [1, 2, 3, 40]) addFullRun(`r${d}`, day(d, 2), ['a', 'b']);
  const before = JSON.stringify(jobs.rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
  const p = await previewExpiry('s', { retentionDays: 1, keepLast: 2 }, day(41), { since: day(0) });
  assert.deepEqual(p.runs.map((r) => [r.id, r.keepReasons, r.expiringArchives]), [
    ['r40', ['last', 'age', 'newest'], 0], ['r3', ['last'], 0], ['r2', [], 2], ['r1', [], 2],
  ]);
  assert.deepEqual(p.expiring, { runs: 2, archives: 4, bytes: 400 });
  assert.equal(p.lastRunBytes, 200);
  assert.equal(p.includesNextRun, false, 'only stored runs are judged');
  assert.equal(JSON.stringify(jobs.rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v)), before);
});

test('preview: judged as the pass after the next run, which takes a place in every rule itself', async () => {
  for (const d of [1, 8, 15]) addFullRun(`r${d}`, day(d, 2), ['a', 'b']);
  const at = day(16);
  const ids4 = async (policy: { retentionDays: number }) => (await previewExpiry('s', policy, at, { since: day(0), next: day(22, 2) }))
    .runs.filter((r) => r.expiringArchives > 0).map((r) => r.id);
  const ids = async (policy: { retentionDays: number; keepLast?: number }) => {
    const p = await previewExpiry('s', policy, at, { since: day(0), next: day(22, 2) });
    assert.deepEqual([p.includesNextRun, p.runs.length], [true, 3], 'the run to come is not listed');
    return p.runs.filter((r) => r.expiringArchives > 0).map((r) => r.id);
  };
  assert.deepEqual(await ids({ retentionDays: 1, keepLast: 3 }), ['r1']);
  assert.deepEqual(await ids({ retentionDays: 1 }), ['r15', 'r8', 'r1'], 'the newest one loses its protection to the next');
  assert.deepEqual(await ids({ retentionDays: 14 }), ['r8', 'r1'], 'a run made at the same time of day is over the limit by then');
  // the pass starts when the run has ended
  addFullRun('late', new Date(day(21, 2).getTime() + 30 * 60_000), ['a', 'b']);
  job('r15')!['durationMs'] = 3_600_000;
  job('late')!['durationMs'] = 3_600_000;
  assert.ok((await ids4({ retentionDays: 1 })).includes('late'), 'a run of one hour');
  job('late')!['durationMs'] = 0;
  assert.ok(!(await ids4({ retentionDays: 1 })).includes('late'));
  for (const id of ['late', 'late-a', 'late-b']) jobs.rows.splice(jobs.rows.findIndex((r) => r['id'] === id), 1);
  // the schedule backs up something else by now: its next run takes no place here
  const other = await previewExpiry('s', { retentionDays: 1, keepLast: 3 }, at, { since: day(0), next: day(22, 2), kind: { scope: 'user', targetUserId: 'x' } });
  assert.equal(other.expiring.runs, 0);
  // the prediction is what the pass does
  addFullRun('r22', day(22, 2), ['a', 'b']);
  await expireRuns(S, { retentionDays: 14 }, new Date(day(22, 2).getTime() + 60_000), deps);
  assert.deepEqual(stored(), ['r15-a', 'r15-b', 'r22-a', 'r22-b']);
});

test('manual backups: kept until deleted by default; with a retention only they expire, never scheduled runs or restores', async () => {
  const manual = (id: string, d: number) => jobs.add({ id, userId: 'a', createdAt: day(d), downloadUrl: `mailbox/a/${id}.zip.enc`, triggeredBy: 'MANUAL' });
  manual('m1', 1); manual('m2', 2); manual('m40', 40);
  addFullRun('r1', day(1), ['a']);
  jobs.add({ id: 'restore', scope: 'restore', createdAt: day(1) });
  await dailyExpiry(day(41), deps);
  assert.deepEqual(stored(), ['m1', 'm2', 'm40', 'r1-a']);
  settings.add({ id: 'singleton', manualRetentionDays: 10 });
  await setRunPin('m2', { userId: 'admin', note: null });
  await dailyExpiry(day(41), deps);
  assert.deepEqual(stored(), ['m2', 'm40', 'r1-a']);
  assert.equal(audits.rows[0]!['targetId'], 'm1');
  await dailyExpiry(day(1000), deps);
  assert.equal(job('m1'), undefined, 'rows without an archive go after 400 days');
  assert.ok(job('restore') && job('r1'), 'nothing else does');
});

test('manual retention spares every backup from before it was switched on, also when switched off and on again', async () => {
  const redis = fakeRedis();
  await redis.set('backup:retention:enforced-since', day(0).toISOString()); // schedules: enforced long ago
  const pass = (d: number) => dailyExpiry(day(d), { redis, deleteObject: deps.deleteObject });
  for (const d of [1, 12, 14, 32, 60]) jobs.add({ id: `m${d}`, userId: 'a', createdAt: day(d), downloadUrl: `k/${d}` });
  await setManualRetention(5, 'admin', day(10), redis);
  await setManualRetention(3, 'admin', day(13), redis); // a new value is not a new start
  await pass(16);
  assert.deepEqual(stored(), ['m1', 'm14', 'm32', 'm60'], 'm12 expired, m1 is from before');
  await setManualRetention(null, 'admin', day(20), redis);
  await setManualRetention(3, 'admin', day(30), redis);
  await pass(61);
  assert.deepEqual(stored(), ['m1', 'm14', 'm60'], 'm14 was made before it was switched on again');
});

test('manual backups: the newest archive of every shared mailbox survives a newer database backup', async () => {
  settings.add({ id: 'singleton', manualRetentionDays: 1 });
  for (const [run, d] of [['m1', 1], ['m2', 2]] as const) {
    addFullRun(run, day(d), [], { scheduleId: null });
    for (const box of ['info', 'sales']) {
      jobs.add({ id: `${run}-${box}`, createdAt: day(d), parentJobId: run, downloadUrl: `full-backup/2026-01-0${d + 1}/${run}/shared/${box}_at_ex.test.zip.enc` });
    }
  }
  jobs.add({ id: 'dump', scope: 'system', createdAt: day(3), downloadUrl: 'system/2026-01-04/dump/coremail-db.dump.enc' });
  await dailyExpiry(day(41), deps);
  assert.deepEqual(stored(), ['dump', 'm2-info', 'm2-sales']);
});

test('pin: note validation, unknown / restore / expired jobs', async () => {
  assert.deepEqual(parsePinNote({ note: '  case 7 ' }), { ok: true, note: 'case 7' });
  assert.deepEqual(parsePinNote(undefined), { ok: true, note: null });
  assert.equal(parsePinNote({ note: 'x'.repeat(201) }).ok, false);
  assert.equal(parsePinNote({ note: 'a\nb' }).ok, false);
  jobs.add({ id: 'gone', status: 'EXPIRED', createdAt: day(1) });
  jobs.add({ id: 'res', scope: 'restore', createdAt: day(1) });
  assert.equal(await setRunPin('nope', { userId: 'x', note: null }), 'not-found');
  assert.equal(await setRunPin('res', { userId: 'x', note: null }), 'not-found');
  assert.equal(await setRunPin('gone', { userId: 'x', note: null }), 'no-archive');
});
