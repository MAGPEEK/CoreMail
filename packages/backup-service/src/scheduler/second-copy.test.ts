/**
 * The monthly ZIP copy: it fits into the storage or is skipped, every archive is read back, and only then the
 * previous copy goes. Real backup and expiry code over an in-memory database and an in-memory S3 server.
 * Run: node --import tsx --test src/scheduler/second-copy.test.ts  (in packages/backup-service)
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { audits, day, fakeRedis, jobs, resetDb, schedules, settings, storeRuns } from '../test-support/fake-db.js';
import { s3Lock, s3Locked, s3Modified, s3Objects, s3Put, s3Versions } from '../test-support/fake-s3.js';

type Row = Record<string, unknown>;
const objects = new Map<string, Buffer>();
(globalThis as Row)['__objectStore'] = {
  driver: 'filesystem', location: 'memory', init: async () => ({ lifecycle: false }),
  put: async (key: string, data: Buffer) => { objects.set(key, Buffer.from(data)); },
  get: async (key: string) => { const d = objects.get(key); if (!d) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' }); return Buffer.from(d); },
  exists: async (key: string) => objects.has(key),
  stat: async (key: string) => (objects.has(key) ? { size: objects.get(key)!.length, lastModified: new Date() } : null),
  delete: async (key: string) => { objects.delete(key); },
};
const { createFake, emptyDb } = await import('../../../storage/src/test-support/mailbox-fake.js');
const db = emptyDb();
const empty = { findMany: async () => [], findFirst: async () => null };
const fake = createFake(db) as unknown as Record<string, Record<string, unknown>>;
(globalThis as Row)['__prisma'] = {
  ...fake, message: { ...fake['message'], aggregate: async () => ({ _sum: { rawSize: db.messages.reduce((n, m) => n + Number(m['rawSize']), 0) } }) },
  backupJob: jobs.api, backupSettings: settings.api, backupSchedule: schedules.api, auditLog: audits.api, backupStoreRun: storeRuns.api,
  contact: empty, contactGroup: empty, calendar: empty, note: empty, notebook: empty, notebookShare: empty,
  task: empty, taskList: empty, taskAttachment: empty, taskListShare: empty,
};
const redis = fakeRedis();
(globalThis as Row)['__backupRedis'] = redis;

const { storeRawMessage } = await import('@coremail/storage');
const { getRedisClient, peekRedisClient } = await import('@coremail/core');
const { startScheduleBackup, finishScheduleRun } = await import('./index.js');
const { dailyExpiry, runResult } = await import('./backup-runs.js');
const { buildOverview } = await import('./overview.js');
const { missingRoom, parseStorageBudget, storageRoom, storeReserve } = await import('./storage-budget.js');
const { bucketLockState } = await import('../upload/s3.js');
// expiry and the notice to the admins use the shared client: the same in-memory one
Object.assign(getRedisClient(), { get: redis.get, set: redis.set, eval: redis.eval });
after(() => { peekRedisClient()?.disconnect(); });

const GB = 1024 ** 3;
const COPY = { id: 'copy', name: 'Monat', cron: '0 5 1 * *', scope: 'full' as const, format: 'zip' as const, targetUserId: null, retentionDays: 1, keepLast: 1, enabled: true, secondCopy: true };

beforeEach(async () => {
  resetDb();
  s3Objects.clear(); s3Modified.clear(); s3Locked.clear(); s3Versions.clear(); objects.clear(); redis.keys.clear();
  s3Put.hook = null; s3Lock.enabled = false;
  for (const t of [db.users, db.mailboxes, db.folders, db.messages]) t.length = 0;
  await bucketLockState(true);
  schedules.add({ ...COPY, createdAt: day(0) });
  redis.keys.set('backup:retention:enforced-since', day(0).toISOString());
  for (const name of ['alice', 'bob']) {
    db.users.push({ id: name, email: `${name}@x.test`, active: true, quotaBytes: 0n, usedBytes: 0n });
    db.mailboxes.push({ id: `mb-${name}`, userId: name, sharedBoxId: null, uidNext: 100, highestModSeq: 100n, createdAt: day(0), user: { email: `${name}@x.test` }, sharedBox: null });
    db.folders.push({ id: `f-${name}`, mailboxId: `mb-${name}`, name: 'INBOX', displayName: 'INBOX', parentId: null, totalCount: 0, unreadCount: 0 });
    const raw = Buffer.from(`From: carol@x.test\r\nSubject: ${name}\r\nMessage-ID: <${name}@x.test>\r\n\r\nText\r\n`);
    db.messages.push({
      id: `m-${name}`, folderId: `f-${name}`, uid: 1, modSeq: 1n, flags: [], toAddrs: [], ccAddrs: [], bccAddrs: [], replyTo: null, inReplyTo: null, subject: name, fromAddr: 'carol@x.test',
      fromName: 'Carol', messageId: `<${name}@x.test>`, date: day(1), bodyText: '', bodyHtml: '', deletedAt: null, createdAt: day(1), rawSize: raw.length, storagePath: (await storeRawMessage(raw)).storagePath,
    });
  }
});

/** One run of the monthly schedule with what follows it; its jobs are dated `at`. */
async function runCopy(at: Date, schedule = COPY): Promise<{ id: string; status: string }> {
  const started = (await startScheduleBackup(schedule, 'MANUAL'))!;
  const outcome = await started.done;
  for (const j of jobs.rows) if (j.id === started.jobId || j['parentJobId'] === started.jobId) j['createdAt'] = at;
  await finishScheduleRun(schedule, outcome, 'MANUAL');
  return { id: started.jobId, status: outcome.status };
}
const archives = (runId: string): string[] => [...s3Objects.keys()].filter((k) => k.includes(`/${runId}/`) && k.endsWith('.zip.enc')).map((k) => k.replace(/.*\/(\w+)_at.*/, '$1')).sort();
const DAY = 86_400_000;
const ago = (n: number): Date => new Date(Date.now() - n * DAY);

test('only the newest copy stays, and it goes after the new one was read back; incremental backups are never touched', async () => {
  jobs.add({ id: 'night', scope: 'full', format: 'snapshot', scheduleId: 'other', createdAt: ago(60), downloadUrl: 'full-backup/x/night/alice_at_x.test.snap.enc', sizeBytes: 5n });
  for (const key of ['objects/k/aa/x', 'full-backup/x/night/alice_at_x.test.snap.enc']) s3Objects.set(key, Buffer.from('x'));
  const first = await runCopy(ago(31));
  assert.deepEqual([first.status, archives(first.id)], ['COMPLETED', ['alice', 'bob']]);
  let present: string[] = [];
  s3Put.hook = (key) => { if (key.includes('bob') && key.endsWith('.zip.enc')) present = archives(first.id); return undefined; };
  const second = await runCopy(ago(0));
  assert.deepEqual(present, ['alice', 'bob'], 'the previous copy is there while the new one is written');
  assert.deepEqual([archives(first.id), archives(second.id)], [[], ['alice', 'bob']]);
  assert.ok(s3Objects.has('objects/k/aa/x') && s3Objects.has('full-backup/x/night/alice_at_x.test.snap.enc'));
  assert.ok(jobs.rows.filter((j) => j.id === second.id || j['parentJobId'] === second.id).every((j) => (j['progressMeta'] as Row)['secondCopy'] === true), 'marked, so that the import leaves it alone');
});

test('an archive that does not read back is no copy: the mailbox keeps its previous one, the run is partial', async () => {
  const first = await runCopy(ago(31));
  s3Put.hook = (key) => {
    if (key.includes('bob') && key.endsWith('.zip.enc')) { const b = Buffer.from(s3Objects.get(key)!); b[b.length - 20]! ^= 1; s3Objects.set(key, b); }
    return undefined;
  };
  const second = await runCopy(ago(0));
  s3Put.hook = null;
  assert.equal(runResult(jobs.rows.find((j) => j.id === second.id) as never), 'partial');
  assert.deepEqual([archives(first.id), archives(second.id)], [['bob'], ['alice']]);
  const bad = jobs.rows.find((j) => j['parentJobId'] === second.id && j['userId'] === 'bob')!;
  assert.deepEqual([bad['status'], bad['downloadUrl']], ['FAILED', null]);
  assert.match(String(bad['errorMsg']), /zurücklesen/);
  await dailyExpiry();
  assert.deepEqual(archives(first.id), ['bob']);
  const third = await runCopy(new Date());
  assert.deepEqual([archives(first.id), archives(third.id)], [[], ['alice', 'bob']]);
});

test('a locked previous copy stays and goes with the first daily pass after its lock', async () => {
  s3Lock.enabled = true;
  await bucketLockState(true);
  const first = await runCopy(ago(31));
  const keys = [...s3Objects.keys()].filter((k) => k.includes(`/${first.id}/`));
  for (const k of keys) s3Locked.add(k);
  const second = await runCopy(ago(2));
  assert.deepEqual([archives(first.id), archives(second.id)], [['alice', 'bob'], ['alice', 'bob']]);
  assert.ok((jobs.rows.find((j) => j.id === first.id)!['keepReasons'] as string[]).includes('locked'));
  await dailyExpiry();
  assert.deepEqual(archives(first.id), ['alice', 'bob']);
  s3Locked.clear();
  await dailyExpiry();
  assert.deepEqual([archives(first.id), archives(second.id)], [[], ['alice', 'bob']]);
});

test('schedule deleted and created again: the old copy goes with the first daily pass after a newer one', async () => {
  s3Lock.enabled = true;
  await bucketLockState(true);
  const [pinned, locked, first] = [await runCopy(ago(95)), await runCopy(ago(64), { ...COPY, id: 'older' }), await runCopy(ago(33), { ...COPY, id: 'old' })];
  schedules.rows.length = 0;
  jobs.rows.find((j) => j.id === pinned.id)!['pinnedAt'] = ago(90);
  for (const k of s3Objects.keys()) if (k.includes(`/${locked.id}/`)) s3Locked.add(k);
  // a backup of another deleted schedule is no copy
  jobs.add({ id: 'night', scope: 'full', scheduleId: 'gone', createdAt: ago(60) });
  jobs.add({ id: 'night-a', userId: 'alice', scheduleId: 'gone', parentJobId: 'night', createdAt: ago(60), downloadUrl: 'full-backup/x/night/alice_at_x.test.zip.enc', sizeBytes: 5n });
  s3Objects.set('full-backup/x/night/alice_at_x.test.zip.enc', Buffer.from('x'));
  await dailyExpiry();
  assert.deepEqual(archives(first.id), ['alice', 'bob'], 'the newest copy stays, also without a schedule');

  const again = { ...COPY, id: 'new' };
  schedules.add({ ...again, createdAt: ago(3) });
  const second = await runCopy(ago(2), again);
  await dailyExpiry();
  assert.deepEqual([pinned, locked, first, second].map((r) => archives(r.id)), [['alice', 'bob'], ['alice', 'bob'], [], ['alice', 'bob']]);
  assert.deepEqual(archives('night'), ['alice']);
  assert.ok(audits.rows.some((a) => a['targetId'] === first.id && (a['changes'] as Row)['scheduleId'] === 'old'));
  s3Locked.clear();
  await dailyExpiry();
  assert.deepEqual([archives(locked.id), archives(pinned.id)], [[], ['alice', 'bob']]);
});

test('does not fit: SKIPPED, nothing written, the previous copy stays; it is no result of the backups', async () => {
  const first = await runCopy(ago(31));
  jobs.rows.find((j) => j.id === first.id)!['sizeBytes'] = BigInt(5 * GB); // what the next one is expected to need
  settings.add({ id: 'singleton', storageBudgetBytes: BigInt(5 * GB) });
  const files = new Map(s3Objects);
  const second = await runCopy(ago(0));
  assert.equal(second.status, 'SKIPPED');
  assert.deepEqual(new Map(s3Objects), files);
  const row = jobs.rows.find((j) => j.id === second.id)!;
  assert.match(String(row['errorMsg']), /es fehlen 0,5 GB/);
  assert.equal(schedules.rows[0]!['lastStatus'], 'SKIPPED');
  assert.ok(!jobs.rows.some((j) => j['parentJobId'] === second.id));
  const o = await buildOverview(new Date().toISOString().slice(0, 7), new Date(), { store: async () => true, key: () => 'env', tempFree: async () => null });
  assert.ok(o.health.reasons.some((r) => r.code === 'copy-skipped' && r.missingBytes > 0));
  assert.equal(o.lastRun!.id, first.id);
  assert.equal(o.health.lastFullBackupAt, null, 'a copy is no nightly backup');
  const copySchedule = schedules.rows.splice(0);
  const without = await buildOverview(new Date().toISOString().slice(0, 7), new Date(), { store: async () => true, key: () => 'env', tempFree: async () => null });
  assert.equal(without.health.lastFullBackupAt, null, 'also when its schedule is deleted');
  schedules.rows.push(...copySchedule);
  assert.equal(o.failedRuns.failed, 0);
  assert.equal(o.storage.budgetBytes, 5 * GB);
  assert.ok(o.storage.copyBytes > 0);

  settings.rows[0]!['storageBudgetBytes'] = BigInt(6 * GB);
  assert.equal((await runCopy(new Date())).status, 'COMPLETED');
  jobs.rows.find((j) => j.id === second.id)!['createdAt'] = ago(500);
  await dailyExpiry();
  assert.ok(!jobs.rows.some((j) => j.id === second.id), 'the row of a skipped run goes after a while');
});

test('expected size, used space and reserve', async () => {
  assert.deepEqual([storeReserve(100, null), storeReserve(100, 1), storeReserve(1000, 1)], [10, 30, 100]);
  assert.equal(missingRoom({ budget: null, used: 1e15, reserve: 1e15 }, 1e15), 0, 'nothing known, nothing checked');
  assert.equal(missingRoom({ budget: 100, used: 50, reserve: 10 }, 40), 0);
  assert.equal(missingRoom({ budget: 100, used: 50, reserve: 10 }, 41), 1, 'the reserve is never used');

  const mail = db.messages.reduce((n, m) => n + Number(m['rawSize']), 0);
  assert.equal((await storageRoom()).copy.expectedBytes, Math.ceil(mail * 0.78), 'no backup yet: all messages');
  jobs.add({ id: 'n1', scope: 'full', format: 'snapshot', scheduleId: 'x', createdAt: ago(3), sizeBytes: 900n, logicalBytes: 1000n, progressMeta: {} });
  jobs.add({ id: 'n2', scope: 'full', format: 'snapshot', scheduleId: 'x', createdAt: ago(1), sizeBytes: 40n, logicalBytes: 2000n, progressMeta: {} });
  jobs.add({ id: 'n2a', createdAt: ago(1), format: 'snapshot', downloadUrl: 'full-backup/d/n2/a.snap.enc', sizeBytes: 40n, progressMeta: { snapshotBytes: 7 } });
  settings.add({ id: 'singleton', storageBudgetBytes: 1000n });
  let r = await storageRoom();
  assert.deepEqual([r.copy.expectedBytes, r.usedBytes, r.reserveBytes], [1560, 40, 600], 'newest incremental run; 20 bytes a day');
  for (const [id, at] of [['i1', 20], ['i2', 2]] as const) jobs.add({ id, scope: 'full', format: 'snapshot', scheduleId: 'x', createdAt: ago(at), sizeBytes: 70_000n, progressMeta: { importedAt: ago(0).toISOString() } });
  assert.equal((await storageRoom()).reserveBytes, 600, 'neither backups taken over from a ZIP nor the first incremental one are daily growth');
  storeRuns.add({ id: 'c', kind: 'check', status: 'COMPLETED', bytesTotal: 500n });
  // two copies are stored at the moment (one of them locked): both count as used, none is counted twice
  for (const [id, at, size] of [['c1', 40, 300n], ['c2', 10, 400n]] as const) {
    jobs.add({ id, scope: 'full', scheduleId: 'copy', createdAt: ago(at), sizeBytes: size, progressMeta: { secondCopy: true } });
    jobs.add({ id: `${id}a`, parentJobId: id, createdAt: ago(at), downloadUrl: `full-backup/d/${id}/a.zip.enc`, sizeBytes: size, progressMeta: { secondCopy: true } });
  }
  r = await storageRoom();
  assert.deepEqual([r.copy.expectedBytes, r.usedBytes, r.copy.fits, r.copy.missingBytes], [400, 500 + 7 + 700, false, 400 + 1207 + 600 - 1000]);

  const partial = (id: string, at: number, sizeBytes: bigint) => jobs.add({ id, scope: 'full', scheduleId: 'copy', createdAt: ago(at), sizeBytes, errorClass: 'PARTIAL', progressMeta: { secondCopy: true } });
  partial('c3', 5, 450n);
  assert.equal((await storageRoom()).copy.expectedBytes, 450, 'a message that can never be read does not freeze the figure');
  partial('c4', 1, 10n);
  assert.equal((await storageRoom()).copy.expectedBytes, 400, 'a copy that lacks a lot does not shrink it');

  assert.deepEqual(parseStorageBudget({ storageBudgetBytes: null }), { ok: true, bytes: null });
  assert.deepEqual(parseStorageBudget({ storageBudgetBytes: 2 * GB }), { ok: true, bytes: 2 * GB });
  for (const v of [undefined, 0, -1, GB - 1, 1.5 * GB + 0.5, '5', Infinity, 2 ** 60]) assert.equal(parseStorageBudget({ storageBudgetBytes: v }).ok, false, String(v));
});

test('does not fit, but an external storage is set up: the copy goes there, is read back there, and the older one goes from there', async () => {
  const { mkdtemp, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { checkTarget, resetTargetCache } = await import('../upload/copy-target.js');
  const dir = await mkdtemp(join(tmpdir(), 'copy-ext-'));
  process.env['BACKUP_COPY_PATH'] = dir;
  const onTarget = async (): Promise<string[]> => (await readdir(dir, { recursive: true })).map((p) => p.replace(/\\/g, '/')).filter((p) => p.endsWith('.zip.enc')).sort();
  try {
    const first = await runCopy(ago(62));
    jobs.rows.find((j) => j.id === first.id)!['sizeBytes'] = BigInt(5 * GB);
    settings.add({ id: 'singleton', storageBudgetBytes: BigInt(5 * GB), copyTarget: { kind: 'folder', mode: 'overflow', secret: '', hostKey: '' } });
    resetTargetCache();
    await checkTarget({ kind: 'folder', mode: 'overflow', secret: '', hostKey: '' }, process.env, { mounted: async () => true });
    const inBucket = archives(first.id);

    const second = await runCopy(ago(31));
    assert.equal(second.status, 'COMPLETED');
    assert.deepEqual(archives(second.id), [], 'nothing of it in the main bucket');
    assert.equal((await onTarget()).filter((p) => p.includes(`/${second.id}.ext.`)).length, 2);
    const children = jobs.rows.filter((j) => j['parentJobId'] === second.id);
    assert.ok(children.length === 2 && children.every((j) => String(j['downloadUrl']).includes(`/${second.id}.ext.`) && j['sha256']));
    assert.deepEqual(archives(first.id), [], 'the copy before it went once the new one was read back');
    assert.ok(inBucket.length === 2);

    const third = await runCopy(ago(0));
    assert.equal(third.status, 'COMPLETED');
    assert.ok((await onTarget()).every((p) => p.includes(`/${third.id}.ext.`)), 'only the newest copy stays on the external storage');

    // the storage is gone (the share is not mounted): the run stops at the first mailbox instead of trying each one
    await rm(join(dir, '.coremail-copies'));
    (settings.rows[0]!['copyTarget'] as { mode: string }).mode = 'always';
    resetTargetCache();
    const fourth = await runCopy(new Date());
    assert.equal(fourth.status, 'FAILED');
    assert.deepEqual(jobs.rows.filter((j) => j['parentJobId'] === fourth.id).map((j) => j['status']), ['FAILED']);
    assert.ok((await onTarget()).every((p) => p.includes(`/${third.id}.ext.`)), 'the last copy stays');
  } finally {
    delete process.env['BACKUP_COPY_PATH'];
    resetTargetCache();
    await rm(dir, { recursive: true, force: true });
  }
});
