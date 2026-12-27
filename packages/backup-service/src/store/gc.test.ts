/**
 * Collector, data check and repair of the deduplicated store: real store, backup and S3 client
 * code over an in-memory database, an in-memory S3 server and an in-memory Redis. Time passes by
 * moving the dates of the objects and of the pending list back.
 * Run: node --import tsx --test src/store/gc.test.ts  (in packages/backup-service)
 */
import { test, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import { audits, day, fakeRedis, jobs, schedules, settings, storeRuns, users } from '../test-support/fake-db.js';
import {
  s3Conditional, s3Delete, s3List, s3Lock, s3Locked, s3LockOf, s3Modified, s3Objects, s3Put, s3Requests, s3Retention, s3Versions, versionsOf,
} from '../test-support/fake-s3.js';

type Row = Record<string, unknown>;
const DAY = 86_400_000;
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
(globalThis as Row)['__prisma'] = {
  ...createFake(db), backupJob: jobs.api, backupSettings: settings.api, backupSchedule: schedules.api, auditLog: audits.api, backupStoreRun: storeRuns.api, user: users.api,
  contact: empty, contactGroup: empty, calendar: empty, note: empty, notebook: empty, notebookShare: empty,
  task: empty, taskList: empty, taskAttachment: empty, taskListShare: empty,
};
let redis = fakeRedis();

const { storeRawMessage } = await import('@coremail/storage');
const { getRedisClient, peekRedisClient } = await import('@coremail/core');
const { backupKeyring, backupStore, bucketLockState, collectorAccess, DELETE_TIMEOUT_MS, deleteObject, deleteStoreObject } = await import('../upload/s3.js');
const { BackupLockStateUnknownError, BackupObjectLockedError, ObjectLockUnverifiedError, snapshotLocks } = await import('../upload/object-lock.js');
const { loadKeyring } = await import('../crypto/backup-crypto.js');
const { deleteArchive } = await import('../catalogue/build-index.js');
const { readIndexRows } = await import('../catalogue/index-file.js');
const { executeRestoreJob, restoreConfig, restoreTempDir } = await import('../restore/job.js');
const { runFullBackup, runSingleMailboxBackup, dailyStoreCare, finishScheduleRun, gcNotice } = await import('../scheduler/index.js');
const { DELETE_FAILED, dailyExpiry, deleteJobObjects, expireRuns, jobObjectKeys } = await import('../scheduler/backup-runs.js');
const { listRuns } = await import('../scheduler/run-list.js');
const { objectReader, readWorkList, seal, unseal, writeWorkList } = await import('./io.js');
const { LockLostError } = await import('../scheduler/locks.js');
const { claimStore, LEASE_TTL_MS, shareStore, StoreBusyError } = await import('./lease.js');
const { DEAD_MS, liveStoreRuns } = await import('./runs.js');
const { buildOverview } = await import('../scheduler/overview.js');
const { encodeObject, objectNamer, PENDING_KEY, REPAIR_KEY } = await import('./object-codec.js');
const { knownFromPrevious, objectsToRenew, runMailboxSnapshot, snapshotKeys } = await import('./snapshot.js');
const { openSnapshot } = await import('./snapshot-read.js');
const { startStoreCheck, storeOverview } = await import('./check.js');
const { nextParts, partOf, startStoreVerify, verifyCycleDays } = await import('./verify.js');
const { brakes, collect, emptyGcResult, gcLimits, GcRefusedError, planSweep, startGc } = await import('./gc.js');
const { registerStoreRoutes } = await import('./routes.js');
const { registerDeleteRoutes } = await import('../delete-routes.js');
const express = (await import('express')).default;

const tmp = mkdtempSync(join(tmpdir(), 'cm-gc-'));
let role = 'ORGANIZATION_MANAGEMENT';
const app = express();
const admin: RequestHandler = (req, _res, next) => { Object.assign(req, { userId: 'admin', role }); next(); };
registerStoreRoutes(app, admin, () => undefined, () => undefined);
registerDeleteRoutes(app, admin);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/backup/admin/store`;
after(() => {
  server.close();
  peekRedisClient()?.disconnect();
  rmSync(tmp, { recursive: true, force: true });
});

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const eml = (subject: string): Buffer => Buffer.from(`From: carol@x.test\r\nSubject: ${subject}\r\n\r\nText ${subject}\r\n`);
const nameOf = objectNamer(backupKeyring().current);
const keyOf = (subject: string): string => nameOf(sha(eml(subject)));
const stored = (): string[] => [...s3Objects.keys()].filter((k) => k.startsWith('objects/')).sort();
const T = { mailboxId: 'mb-a', userId: null, email: 'a@x.test' };
const NO_BRAKE = { graceMs: 7 * DAY, maxDeletePercent: 100 };
const noLease = { assertHeld: async () => undefined, assertRecent: () => undefined };

function addBox(name: string): void {
  db.mailboxes.push({ id: `mb-${name}`, userId: name, sharedBoxId: null, uidNext: 100, highestModSeq: 100n, user: { email: `${name}@x.test` }, sharedBox: null });
  db.folders.push({ id: `f-${name}`, mailboxId: `mb-${name}`, name: 'INBOX', displayName: 'INBOX', parentId: null, totalCount: 0, unreadCount: 0 });
}
let uid = 0;
async function addMessage(box: string, subject: string): Promise<void> {
  const raw = eml(subject);
  uid++;
  db.messages.push({
    id: `m${uid}`, folderId: `f-${box}`, uid, modSeq: BigInt(uid), flags: [], toAddrs: [], ccAddrs: [], bccAddrs: [], replyTo: null, inReplyTo: null, subject,
    fromAddr: 'carol@x.test', fromName: 'Carol', messageId: `<${uid}@x.test>`, date: day(1), bodyText: '', bodyHtml: '', deletedAt: null, createdAt: day(1),
    rawSize: raw.length, storagePath: (await storeRawMessage(raw)).storagePath,
  });
}
const removeMessage = (box: string, subject: string): void => {
  db.messages.splice(0, db.messages.length, ...db.messages.filter((m) => m['folderId'] !== `f-${box}` || m['subject'] !== subject));
};
let run = 0;
/** One incremental backup without a job, as the scheduler makes it; returns its index key. */
async function backup(box = 'a', opts: Parameters<typeof runMailboxSnapshot>[3] = {}): Promise<string> {
  const t = { mailboxId: `mb-${box}`, userId: null, email: `${box}@x.test` };
  return (await runMailboxSnapshot(t, snapshotKeys(`mailbox/${box}/${++run}.zip`), backupStore(), {
    known: await knownFromPrevious(t, backupStore()), renew: await objectsToRenew(backupStore()), ...opts,
  })).indexKey;
}
const pending = async (): Promise<Record<string, number>> => (await readWorkList(backupStore(), PENDING_KEY) ?? {}) as Record<string, number>;
/** `days` go by for every object and the collector's list. */
async function pass(days: number): Promise<void> {
  const list = await pending();
  if (s3Objects.has(PENDING_KEY)) await writeWorkList(backupStore(), PENDING_KEY, Object.fromEntries(Object.entries(list).map(([k, t]) => [k, t - days * DAY])));
  const ago = (d: Date): Date => new Date(d.getTime() - days * DAY);
  for (const [k, list] of s3Versions) for (const v of versionsOf(k) && list) Object.assign(v, { modified: ago(v.modified), ...(v.until ? { until: ago(v.until) } : {}) });
  for (const k of s3Objects.keys()) s3Modified.set(k, ago(s3Modified.get(k) ?? new Date()));
}
const gc = async (o: Partial<Parameters<typeof startGc>[2]> = {}) => {
  const problems: string[] = [];
  const started = await startGc(backupStore(), collectorAccess(), { triggeredBy: 'CRON', dryRun: false, limits: NO_BRAKE, onProblem: (p) => { problems.push(p); }, ...o });
  return { ...await started.done, runId: started.runId, problems, row: storeRuns.rows.find((r) => r['id'] === started.runId)! };
};
/** Every message a backup lists can be read from the store. */
async function assertRestorable(indexKey: string): Promise<void> {
  const dir = await restoreTempDir();
  const { path, header } = await openSnapshot(indexKey, backupStore(), dir);
  const read = objectReader(backupStore().io, backupKeyring(), header.keyId, 1e7);
  for await (const row of readIndexRows(path)) assert.deepEqual(await read(row.sha256), eml(row.subject), `${indexKey}: ${row.subject}`);
  rmSync(dir, { recursive: true, force: true });
}
/** Backup of "keep" + "gone", then the backup of "gone" expired: its object is unlisted. */
async function orphan(): Promise<{ kept: string; expired: string }> {
  await addMessage('a', 'keep');
  await addMessage('a', 'gone');
  const expired = await backup();
  removeMessage('a', 'gone');
  const kept = await backup();
  await deleteArchive(expired);
  return { kept, expired };
}

beforeEach(async () => {
  s3Objects.clear(); s3Modified.clear(); s3Locked.clear(); s3Versions.clear(); objects.clear();
  s3Requests.length = 0;
  Object.assign(s3Retention, { hook: null, modeChange: false, hidden: false });
  s3Conditional.status = null;
  Object.assign(s3List, { page: 1000, cut: false });
  s3Lock.enabled = false;
  s3Delete.hook = s3Put.hook = null;
  for (const t of [jobs, settings, audits, storeRuns, users]) t.rows.length = 0;
  users.add({ id: 'admin', email: 'admin@x.test' });
  for (const k of ['mailboxes', 'folders', 'messages'] as const) db[k].length = 0;
  addBox('a');
  addBox('b');
  redis = fakeRedis();
  (globalThis as Row)['__backupRedis'] = redis;
  role = 'ORGANIZATION_MANAGEMENT';
  await bucketLockState(true);
});

// ── pure decisions ───────────────────────────────────────────────────────────
test('decision: who waits, who goes', () => {
  const now = 100 * DAY;
  const at = (d: number): Date => new Date(d * DAY);
  const one = (seen: unknown, modified: Date | undefined, listed = false) => {
    const o = { key: 'k', size: 5, ...(modified ? { modified } : {}) };
    const p = planSweep([o], new Set(listed ? ['k'] : []), seen === undefined ? {} : { k: seen }, now, 7 * DAY);
    return [p.pending['k'], p.due.length];
  };
  assert.deepEqual(one(50 * DAY, at(1), true), [undefined, 0], 'a listed object is no candidate, and leaves the list');
  assert.deepEqual(one(undefined, at(1)), [now, 0], 'first sighting: only noted');
  assert.deepEqual(one(93 * DAY, at(1)), [93 * DAY, 1], 'exactly the waiting time');
  assert.deepEqual(one(93 * DAY, at(93)), [93 * DAY, 1], 'stored right before the first sighting: as old as the waiting time');
  assert.deepEqual(one(93 * DAY, new Date(93 * DAY + 1)), [now, 0], 'younger than the waiting time');
  assert.deepEqual(one(93 * DAY + 1, at(1)), [93 * DAY + 1, 0]);
  assert.deepEqual(one(50 * DAY, at(60)), [now, 0], 'stored again after the first sighting: the wait starts again');
  assert.deepEqual(one(200 * DAY, at(1)), [now, 0], 'first sighting in the future');
  assert.deepEqual(one('x', at(1)), [now, 0], 'unreadable first sighting');
  assert.deepEqual(one(50 * DAY, undefined), [now, 0], 'unknown age');
});

test('decision: brake and limits', () => {
  assert.equal(brakes(20, 100, 20), false);
  assert.equal(brakes(21, 100, 20), true);
  assert.equal(brakes(21, 100, 20, 21), false);
  assert.equal(brakes(22, 100, 20, 21), true, 'a confirmation covers the confirmed number only');
  assert.deepEqual(gcLimits({}), { graceMs: 7 * DAY, maxDeletePercent: 20 });
  assert.deepEqual(gcLimits({ BACKUP_GC_GRACE_DAYS: '0', BACKUP_GC_MAX_DELETE_PERCENT: '200' }), { graceMs: 7 * DAY, maxDeletePercent: 20 }, 'never without a wait');
  assert.deepEqual(gcLimits({ BACKUP_GC_GRACE_DAYS: '14', BACKUP_GC_MAX_DELETE_PERCENT: '5' }), { graceMs: 14 * DAY, maxDeletePercent: 5 });
});

test('decision: data check covers the store once per cycle and catches up', () => {
  assert.deepEqual([verifyCycleDays({}), verifyCycleDays({ BACKUP_VERIFY_CYCLE_DAYS: '0' }), verifyCycleDays({ BACKUP_VERIFY_CYCLE_DAYS: 'x' })], [90, 0, 90]);
  assert.deepEqual(nextParts(null, 90, day(5)), [0]);
  assert.deepEqual(nextParts({ cycle: 90, part: 88, at: day(4) }, 90, day(5)), [89]);
  assert.deepEqual(nextParts({ cycle: 90, part: 88, at: day(2) }, 90, day(5)), [89, 0, 1]);
  assert.equal(nextParts({ cycle: 90, part: 0, at: day(0) }, 90, day(50)).length, 7);
  assert.deepEqual(nextParts({ cycle: 30, part: 5, at: day(4) }, 90, day(5)), [0], 'another cycle starts over');
  assert.ok(Array.from({ length: 200 }, (_, i) => partOf(keyOf(`x${i}`), 90)).every((p) => p >= 0 && p < 90));
});

// ── when an object goes ──────────────────────────────────────────────────────
test('an unlisted object goes in the second pass after the waiting time, nothing else does; one audit row per pass', async () => {
  const { kept } = await orphan();
  await pass(30);
  const first = await gc();
  assert.deepEqual([first.candidates, first.due, first.deleted], [1, 0, 0], 'old, but unlisted for the first time');
  await pass(6);
  assert.equal((await gc()).deleted, 0, 'waiting time not over');
  await pass(1.1);
  const last = await gc();
  assert.deepEqual([last.deleted, last.row['objectsDeleted'], last.row['status'], last.problems], [1, 1, 'COMPLETED', []]);
  assert.deepEqual(stored(), [keyOf('keep')]);
  await assertRestorable(kept);
  assert.equal((await gc()).candidates, 0);
  assert.deepEqual(await pending(), {});
  assert.deepEqual(audits.rows.map((a) => [a['action'], a['actorEmail'], a['success'], (a['changes'] as Row)['deleted']]),
    [0, 0, 1, 0].map((n) => ['backup.store.gc', 'System', true, n]));
});

test('an object listed again, or stored again, starts to wait again', async () => {
  await orphan();
  await pass(30);
  await gc();
  await pass(8);
  await addMessage('b', 'gone');
  const again = await backup('b');
  assert.deepEqual([(await gc()).candidates, await pending()], [0, {}], 'listed again');
  await deleteArchive(again);
  await pass(8);
  assert.equal((await gc()).due, 0, 'unlisted for the first time again');
  assert.ok(s3Objects.has(keyOf('gone')));
});

test('an index in the bucket that no job knows protects its objects; an expired backup whose index is still there too', async () => {
  await addMessage('a', 'gone');
  const indexKey = await backup();
  jobs.add({ id: 'x', format: 'snapshot', status: 'EXPIRED', downloadUrl: null, createdAt: day(0) });
  for (let i = 0; i < 3; i++) { await pass(30); assert.equal((await gc()).candidates, 0); }
  await assertRestorable(indexKey);
});

test('a backup that stayed on the previous storage does not stop the clean-up of the new one; a missing index of a newer backup still does', async () => {
  const { recordStorePlace } = await import('../upload/s3.js');
  await addMessage('a', 'kept');
  const indexKey = await backup();
  jobs.add({ id: 'left', format: 'snapshot', scope: 'user', status: 'COMPLETED', downloadUrl: 'snapshots/left.index.enc', createdAt: new Date(Date.now() - DAY) });
  assert.match((await gc()).problems.join(), /Der Index einer Sicherung fehlt/);
  const env = { ...process.env };
  try {
    // the storage did not answer at the first start: not known is not "moved", the pass stops as it always did
    await recordStorePlace(env, async () => { throw new Error('no answer'); });
    assert.match((await gc()).problems.join(), /Der Index einer Sicherung fehlt/);
    await recordStorePlace(env); // it answers: the backup from before is not here, so the storage was changed
    assert.deepEqual((await gc()).problems, []);
    assert.equal((await check())['status'], 'COMPLETED', 'the structure check does not report it as damaged either');
    jobs.add({ id: 'lost', format: 'snapshot', scope: 'user', status: 'COMPLETED', downloadUrl: 'snapshots/lost.index.enc', createdAt: new Date(Date.now() + DAY) });
    assert.match((await gc()).problems.join(), /snapshots\/lost\.index\.enc/);
  } finally {
    jobs.rows.length = 0; // no backups: nothing to look for, nothing moved
    settings.rows.length = 0;
    await recordStorePlace(env);
  }
  await assertRestorable(indexKey);
});

test('an object of a crashed run is collected after the waiting time; a young one is not, even when long on the list', async () => {
  await addMessage('a', 'gone');
  await assert.rejects(backup('a', { beforeCommit: async () => { throw new Error('crash'); } }));
  assert.equal(stored().length, 1);
  await gc();
  await pass(8);
  s3Modified.set(keyOf('gone'), new Date(Date.now() - DAY));
  assert.equal((await gc()).deleted, 0);
  await pass(8);
  assert.equal((await gc()).deleted, 1);
});

test('without the lock: a run stores objects on the pending list again, so a pass in the middle of it deletes nothing', async () => {
  await orphan();
  await pass(30);
  await gc();
  await pass(8);
  await addMessage('b', 'gone');
  const r = emptyGcResult();
  const indexKey = await backup('b', { beforeCommit: async () => { await collect(backupStore(), collectorAccess(), noLease, r, NO_BRAKE); } });
  assert.deepEqual([r.candidates, r.deleted], [1, 0], 'unlisted at this moment, but new');
  await assertRestorable(indexKey);
});

test('without the lock: a pending object whose message the mail store lost is renewed from its own copy', async () => {
  await orphan();
  await gc();
  await pass(8);
  await addMessage('b', 'gone');
  objects.clear();
  const indexKey = await backup('b');
  assert.ok(s3Modified.get(keyOf('gone'))!.getTime() > Date.now() - DAY);
  await assertRestorable(indexKey);
});

test('without the lock: an index that appears between the mark and the deletes stops the pass', async () => {
  const { kept } = await orphan();
  await gc();
  await pass(8);
  const copy = s3Objects.get(kept)!;
  s3Put.hook = (key) => { if (key === PENDING_KEY) s3Objects.set('mailbox/b/new.snap.enc', copy); return undefined; };
  const r = await gc();
  assert.deepEqual([r.deleted, r.row['status']], [0, 'FAILED']);
  assert.match(r.problems[0]!, /dazugekommen/);
});

// ── passes that end without deleting ─────────────────────────────────────────
test('an index that is damaged, incomplete, of a missing key or lists too little aborts the pass', async () => {
  const { kept } = await orphan();
  await gc();
  await pass(8);
  const good = s3Objects.get(kept)!;
  const damaged = Buffer.from(good);
  damaged[damaged.length - 1]! ^= 1;
  const other = loadKeyring({ BACKUP_ENCRYPTION_KEY: 'd'.repeat(64) });
  const { gzipSync, gunzipSync } = await import('node:zlib');
  const text = gunzipSync(await unseal(good, backupKeyring())).toString();
  const fewer = `${text.split('\n')[0]!}\n`; // the header promises one message
  for (const [name, bytes] of [
    ['damaged', damaged], ['truncated', good.subarray(0, good.length - 5)], ['empty', Buffer.alloc(0)],
    ['other key', await seal(await unseal(good, backupKeyring()), other.current)], ['rows missing', await seal(gzipSync(fewer), backupKeyring().current)],
    ['unknown key id', await seal(gzipSync(text.replace(/"keyId":"[0-9a-f]{16}"/, `"keyId":"${'0'.repeat(16)}"`)), backupKeyring().current)],
  ] as const) {
    s3Objects.set(kept, Buffer.from(bytes));
    const r = await gc();
    assert.deepEqual([r.deleted, r.row['status'], r.problems.length], [0, 'FAILED', 1], name);
    assert.match(r.problems[0]!, /Index nicht lesbar/, name);
    assert.equal((audits.rows.at(-1)!['changes'] as Row)['aborted'], r.problems[0]);
  }
  s3Objects.set(kept, good);
  assert.equal((await gc()).deleted, 1, 'the same pass with the readable index');
});

test('a listing that is cut off, or lacks the index of a known backup, aborts the pass; pages are read to the end', async () => {
  const { kept } = await orphan();
  await gc();
  await pass(8);
  s3List.cut = true;
  const cut = await gc();
  assert.deepEqual([cut.deleted, cut.row['status']], [0, 'FAILED']);
  assert.match(cut.problems[0]!, /unvollständig/);
  s3List.cut = false;
  jobs.add({ id: 'j', format: 'snapshot', downloadUrl: 'mailbox/a/lost.snap.enc', createdAt: day(0) });
  const lost = await gc();
  assert.equal(lost.deleted, 0);
  assert.match(lost.problems[0]!, /Index einer Sicherung fehlt/);
  jobs.rows[0]!['downloadUrl'] = kept;
  s3List.page = 1;
  assert.deepEqual([(await gc()).deleted, stored()], [1, [keyOf('keep')]]);
});

test('brake: nothing is deleted; the admin confirms exactly that number, for the same backups, with the id of the pass', async () => {
  const { kept } = await orphan();
  await gc();
  await pass(8);
  const limits = { graceMs: 7 * DAY, maxDeletePercent: 20 };
  const braked = await gc({ limits });
  assert.deepEqual([braked.deleted, braked.due, braked.braked, braked.row['status'], braked.problems.length], [0, 1, true, 'FAILED', 1]);
  await assert.rejects(gc({ limits, confirm: 'other' }), (e) => (e as { code: string }).code === 'GC_CONFIRM_INVALID');
  braked.row['finishedAt'] = new Date(Date.now() - 2 * DAY);
  await assert.rejects(gc({ limits, confirm: braked.runId }), GcRefusedError, 'too old');
  braked.row['finishedAt'] = new Date();
  await gc({ limits, dryRun: true }); // someone else looks: the confirmation stays valid
  jobs.add({ id: 'since', format: 'snapshot', completedAt: new Date(Date.now() + 1000) });
  await assert.rejects(gc({ limits, confirm: braked.runId }), GcRefusedError, 'a backup since then');
  jobs.rows.pop();
  const index = s3Objects.get(kept)!;
  s3Objects.delete(kept);
  const other = await gc({ limits, confirm: braked.runId });
  assert.deepEqual([other.deleted, other.row['status']], [0, 'FAILED'], 'other indexes');
  assert.match(other.problems[0]!, /Sicherungen geändert/);
  s3Objects.set(kept, index);
  await assert.rejects(gc({ limits, confirm: braked.runId }), GcRefusedError, 'a real pass since then');
  const again = await gc({ limits });
  assert.equal(again.braked, true);
  assert.equal((await gc({ limits, confirm: again.runId })).deleted, 1);
});

test('dry run: numbers only — no write to the bucket, no delete, no notice, backups go on', async () => {
  await orphan();
  await gc();
  await pass(8);
  const before = [...s3Objects.keys()];
  const list = s3Objects.get(PENDING_KEY);
  const lease = await shareStore();
  const r = await gc({ dryRun: true, limits: { ...NO_BRAKE, maxDeletePercent: 20 } });
  await lease.release();
  assert.deepEqual([r.due, r.deleted, r.braked, r.row['status'], r.row['dryRun'], r.problems], [1, 0, true, 'COMPLETED', true, []]);
  assert.deepEqual([...s3Objects.keys()], before);
  assert.equal(s3Objects.get(PENDING_KEY), list);
  assert.equal((audits.rows.at(-1)!['changes'] as Row)['dryRun'], true);
});

test('a failed delete stays on the list and is tried again; a locked object is skipped', async () => {
  await orphan();
  await gc();
  await pass(8);
  s3Delete.hook = () => 403;
  const failed = await gc();
  assert.deepEqual([failed.deleted, failed.failed, failed.row['status'], failed.problems.length], [0, 1, 'FAILED', 1]);
  s3Delete.hook = null;
  assert.ok((await pending())[keyOf('gone')]);
  // a lock of a single object, on a bucket whose Object Lock appeared after the start of the pass
  s3Locked.add(keyOf('gone'));
  let asked = 0;
  const access = { ...collectorAccess(), refusal: async () => { if (asked++) { s3Lock.enabled = true; await bucketLockState(true); } return null; } };
  const r = await (await startGc(backupStore(), access, { triggeredBy: 'CRON', dryRun: false, limits: NO_BRAKE })).done;
  assert.deepEqual([r.deleted, r.locked, r.failed], [0, 1, 0]);
  s3Lock.enabled = false;
  s3Locked.clear();
  await bucketLockState(true);
  assert.equal((await gc()).deleted, 1);
});

/** `n` due objects no backup lists. */
async function dueObjects(n: number): Promise<string[]> {
  await addMessage('a', 'keep');
  await backup();
  const keys = Array.from({ length: n }, (_, i) => keyOf(`x${i}`));
  const sealed = await seal(await encodeObject(eml('x')), backupKeyring().current);
  for (const k of keys) s3Objects.set(k, sealed);
  await pass(8);
  await gc();
  await pass(8);
  return keys;
}

test('a delete without an answer: no further batch, the lock stays until it expires, and backups wait even when Redis loses it', async () => {
  assert.ok(LEASE_TTL_MS / 2 >= 5 * DELETE_TIMEOUT_MS);
  const keys = await dueObjects(45);
  let asked = 0;
  s3Delete.hook = () => (++asked === 1 ? 504 : undefined);
  const r = await gc();
  s3Delete.hook = null;
  assert.deepEqual([asked, r.deleted, r.failed, r.unanswered, r.row['status']], [20, 19, 1, 1, 'FAILED'], 'one attempt each, one batch');
  assert.match(r.problems[0]!, /nicht beantwortet/);
  await assert.rejects(shareStore({ waitMs: 20, pollMs: 5 }), StoreBusyError);
  redis.keys.clear();
  await assert.rejects(gc(), (e) => (e as { code: string }).code === 'STORE_BUSY');
  const started = await runSingleMailboxBackup({ userId: 'a', format: 'snapshot' });
  assert.equal(await Promise.race([started.done, new Promise((res) => setTimeout(() => res('waiting'), 200))]), 'waiting');
  // the late delete lands now, and the time is over
  s3Objects.delete(keys.find((k) => s3Objects.has(k))!);
  (r.row['progress'] as Row)['fencedUntil'] = new Date(0).toISOString();
  assert.equal((await started.done).status, 'COMPLETED');
});

test('the lock is lost during a batch: that batch is the last one, and a backup waits for the row of the pass', async () => {
  await dueObjects(45);
  let go = (): void => undefined;
  const store = backupStore();
  const access = collectorAccess();
  const gate = new Promise<void>((res) => { go = res; });
  let sent = 0;
  const started = await startGc(store, { ...access, remove: async (o, may) => { sent++; redis.keys.clear(); await gate; return access.remove(o, may); } },
    { triggeredBy: 'CRON', dryRun: false, limits: NO_BRAKE });
  while (!sent) await new Promise((res) => setTimeout(res, 5));
  const job = await runSingleMailboxBackup({ userId: 'a', format: 'snapshot' });
  assert.equal(await Promise.race([job.done, new Promise((res) => setTimeout(() => res('waiting'), 200))]), 'waiting');
  go();
  const r = await started.done;
  assert.deepEqual([sent, r.deleted], [20, 20]);
  assert.equal((await job.done).status, 'COMPLETED');
});

test('a process that stood still after the question to Redis sends no delete', async () => {
  await dueObjects(2);
  const r = emptyGcResult();
  const lease = { assertHeld: async () => undefined, assertRecent: () => { throw new LockLostError('x', 'old'); } };
  await assert.rejects(collect(backupStore(), collectorAccess(), lease, r, NO_BRAKE), LockLostError);
  assert.deepEqual([r.due, r.deleted, r.failed, stored().length], [2, 0, 0, 3]);
  const real = (await claimStore())!;
  real.assertRecent();
  const now = Date.now;
  Date.now = () => now() + LEASE_TTL_MS;
  try { assert.throws(() => real.assertRecent(), LockLostError); } finally { Date.now = now; }
  await real.release();
});

test('an object stored again between the listing and its delete stays (another installation on the same bucket)', async () => {
  await dueObjects(2);
  s3Put.hook = (key) => { if (key === PENDING_KEY) s3Modified.set(keyOf('x0'), new Date()); return undefined; };
  const r = await gc();
  assert.deepEqual([r.deleted, r.changed, s3Objects.has(keyOf('x0')), r.row['status']], [1, 1, true, 'COMPLETED']);
});

test('a backup whose renewed or reused object vanished before its index is written fails', async () => {
  await orphan();
  await gc();
  await addMessage('b', 'gone');
  const indexes = await backupStore().io.indexKeys();
  await assert.rejects(backup('b', { beforeCommit: async () => { s3Objects.delete(keyOf('gone')); } }), /verschwunden/);
  assert.deepEqual(await backupStore().io.indexKeys(), indexes);
  await assertRestorable(await backup('b'));
});

test('a result that could not be recorded is tried again; a row left behind closes itself, one of a live run stays', async () => {
  const table = storeRuns.api as Record<string, (a: never) => Promise<unknown>>;
  const update = table['update']!;
  let failed = 0;
  table['update'] = (a) => (failed++ ? update(a) : Promise.reject(new Error('database gone')));
  try { assert.equal((await gc()).row['status'], 'COMPLETED'); } finally { table['update'] = update; }
  assert.equal(failed, 2);

  const old = new Date(Date.now() - DEAD_MS - 1000);
  storeRuns.add({ id: 'alive', kind: 'gc', status: 'RUNNING', startedAt: old, progress: { beatAt: new Date().toISOString() } });
  storeRuns.add({ id: 'dead', kind: 'verify', status: 'RUNNING', startedAt: old });
  assert.deepEqual((await liveStoreRuns()).map((r) => r.id), ['alive']);
  assert.equal(storeRuns.rows.find((r) => r.id === 'dead')!['status'], 'FAILED');
  await assert.rejects(gc(), GcRefusedError);
  storeRuns.rows.find((r) => r.id === 'alive')!['progress'] = null;
  const lock = (await claimStore())!;
  assert.equal((await liveStoreRuns()).length, 1, 'its lock is held: another instance is in the middle of it');
  await lock.release();
  assert.equal((await gc()).row['status'], 'COMPLETED');
});

test('notice: does not promise that no backup is affected', () => {
  const { bodyText } = gcNotice('Index nicht lesbar: x', 'h');
  assert.doesNotMatch(bodyText, /nicht betroffen/);
  assert.match(bodyText, /nicht wiederherstellen/);
});

test('Object Lock on, but the bucket has none, or its state is unreadable: refused', async () => {
  await orphan();
  settings.add({ id: 'singleton', objectLockEnabled: true });
  await assert.rejects(gc(), (e) => (e as { code: string }).code === 'STORE_OBJECT_LOCK');
  settings.rows.length = 0;
  await gc();
  await assert.rejects(startGc(backupStore(), { ...collectorAccess(), refusal: async () => 'nicht lesbar' }, { triggeredBy: 'CRON', dryRun: true }), GcRefusedError);
});

test('foreign names and objects of an unknown key are never touched; only objects can be deleted this way', async () => {
  const other = objectNamer(loadKeyring({ BACKUP_ENCRYPTION_KEY: 'd'.repeat(64) }).current)(sha(eml('x')));
  s3Objects.set(other, Buffer.alloc(99));
  s3Objects.set('objects/readme.txt', Buffer.alloc(9));
  await pass(30);
  await gc();
  await pass(30);
  assert.deepEqual([(await gc()).candidates, stored().length], [0, 2]);
  const done = await verify();
  assert.deepEqual([done, storeRuns.rows.at(-1)!['status'], (storeRuns.rows.at(-1)!['progress'] as Row)['foreign']], [0, 'COMPLETED', 2], 'no error of the data check');
  // the brake counts own objects only: 1 of 2 is more than 40 %, 1 of 4 is not
  await orphan();
  await gc();
  await pass(8);
  assert.equal((await gc({ limits: { ...NO_BRAKE, maxDeletePercent: 40 } })).braked, true);
  await assert.rejects(deleteStoreObject({ key: 'mailbox/a/1.snap.enc', size: 1 }, () => undefined, {} as never), /not an object/);
});

// ── one at a time ────────────────────────────────────────────────────────────
test('the collector does not start while a backup, check or restore holds the store; those wait for it', async () => {
  const user = await shareStore();
  await assert.rejects(gc(), (e) => (e as { code: string }).code === 'STORE_BUSY');
  await user.assertHeld();
  await user.release();
  await assert.rejects(user.assertHeld(), /lost/);

  const collector = (await claimStore())!;
  assert.equal(await claimStore(), null);
  await assert.rejects(shareStore({ waitMs: 30, pollMs: 10 }), StoreBusyError);
  let waited = 0;
  const waiting = shareStore({ pollMs: 5, onWait: () => { waited++; } });
  await new Promise((r) => setTimeout(r, 30));
  await collector.release();
  const next = await waiting;
  assert.ok(waited > 0);
  redis.users.clear(); // expired
  await assert.rejects(next.assertHeld(), /lost/);
});

test('real entry points: a backup and a check during a pass wait, a pass during a backup is refused', async () => {
  await addMessage('a', 'keep');
  let refusedBy: unknown;
  s3Put.hook = (key) => {
    if (key.startsWith('objects/')) void gc().catch((e: unknown) => { refusedBy = e; });
    return undefined;
  };
  assert.equal((await (await runSingleMailboxBackup({ userId: 'a', format: 'snapshot' })).done).status, 'COMPLETED');
  s3Put.hook = null;
  assert.equal((refusedBy as { code?: string }).code, 'STORE_BUSY');
  assert.equal(storeRuns.rows.some((r) => r['kind'] === 'gc'), false);
  for (let i = 0; i < 200 && storeRuns.rows.some((r) => r['status'] === 'RUNNING'); i++) await new Promise((r) => setTimeout(r, 5));
  for (let i = 0; i < 200 && redis.users.size; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(redis.users.size, 0, 'every lease given back');

  const collector = (await claimStore())!;
  const started = await runSingleMailboxBackup({ userId: 'a', format: 'snapshot' });
  const check = (await startStoreCheck(backupStore(), 'MANUAL:admin'))!;
  const puts: string[] = [];
  s3Put.hook = (key) => { puts.push(key); return undefined; };
  assert.equal(await Promise.race([started.done, check.done, new Promise((r) => setTimeout(() => r('waiting'), 100))]), 'waiting');
  assert.deepEqual(puts, []);
  await collector.release();
  assert.equal((await started.done).status, 'COMPLETED');
  await check.done;
  assert.equal(storeRuns.rows.find((r) => r['id'] === check.runId)!['status'], 'COMPLETED');
  for (let i = 0; i < 200 && (redis.users.size || storeRuns.rows.some((r) => r['status'] === 'RUNNING')); i++) await new Promise((r) => setTimeout(r, 5));
});

test('a data check and a restore of an incremental backup wait for the collector too', async () => {
  await addMessage('a', 'keep');
  await backup();
  jobs.add({ id: 'restore', scope: 'restore', status: 'RUNNING' });
  const collector = (await claimStore())!;
  let read = false;
  const checked = (await startStoreVerify(backupStore(), 'CRON', 1))!;
  const restored = executeRestoreJob('restore', { format: 'snapshot', mode: 'folder', rootName: 'R', source: 'x', mailboxId: 'mb-a', dir: join(tmp, 'none') } as never,
    restoreConfig({}), async () => { read = true; throw new Error('enough'); });
  assert.equal(await Promise.race([checked.done, new Promise((r) => setTimeout(() => r('waiting'), 100))]), 'waiting');
  assert.equal(read, false, 'the restore has read nothing yet');
  await collector.release();
  await Promise.all([checked.done, restored]);
  assert.deepEqual([read, storeRuns.rows.at(-1)!['status'], redis.users.size], [true, 'COMPLETED', 0]);
});

test('a row of a running backup or check keeps the collector away even without a lease', async () => {
  for (const [table, row] of [
    [jobs, { id: 'r1', format: 'snapshot', status: 'RUNNING' }], [jobs, { id: 'r2', scope: 'restore', status: 'RUNNING' }], [storeRuns, { id: 'r3', kind: 'verify', status: 'RUNNING' }],
  ] as const) {
    table.add({ ...row, createdAt: new Date() });
    await assert.rejects(gc(), (e) => (e as { code: string }).code === 'STORE_BUSY', row.id);
    table.rows.pop();
  }
  await gc();
});

test('a pass that lost the store deletes nothing; a backup that lost it writes no index; no Redis, no start', async () => {
  await orphan();
  await gc();
  await pass(8);
  s3Put.hook = (key) => { if (key === PENDING_KEY) redis.keys.clear(); return undefined; };
  const r = await gc();
  s3Put.hook = null;
  assert.deepEqual([r.deleted, r.row['status']], [0, 'FAILED']);
  assert.match(r.problems[0]!, /lost/);

  const lease = await shareStore();
  const indexes = await backupStore().io.indexKeys();
  await assert.rejects(backup('a', { lease, beforeCommit: async () => { redis.users.clear(); } }), /lost/);
  assert.deepEqual(await backupStore().io.indexKeys(), indexes);

  (globalThis as Row)['__backupRedis'] = { set: async () => { throw new Error('redis down'); }, eval: async () => { throw new Error('redis down'); } };
  await assert.rejects(gc(), /redis down/);
  const failed = await (await runSingleMailboxBackup({ userId: 'a', format: 'snapshot' })).done;
  assert.deepEqual([failed.status, failed.errorMsg], ['FAILED', 'redis down']);
});

// ── property: any order of runs, expiries and passes ─────────────────────────
test('every kept backup stays restorable after any order of backups, expiries and passes; in the end only listed objects are left', async () => {
  let seed = 20261227;
  const rnd = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  let deleted = 0;
  for (let history = 0; history < 6; history++) {
    s3Objects.clear(); s3Modified.clear(); db.messages.length = 0;
    const kept: string[] = [];
    for (let step = 0; step < 150; step++) {
      const box = ['a', 'b'][rnd(2)]!;
      const subject = `s${rnd(8)}`;
      switch (rnd(6)) {
        case 0: await addMessage(box, subject); break;
        case 1: removeMessage(box, subject); break;
        case 2: kept.push(await backup(box)); break;
        case 3: if (kept.length) await deleteArchive(kept.splice(rnd(kept.length), 1)[0]!); break;
        case 4: await pass(rnd(12)); break;
        default: { const r = await gc(); assert.deepEqual(r.problems, []); deleted += r.deleted; for (const k of kept) await assertRestorable(k); }
      }
    }
    await gc();
    await pass(8);
    await gc();
    const listed = new Set<string>();
    for (const k of kept) {
      await assertRestorable(k);
      const { path } = await openSnapshot(k, backupStore(), mkdtempSync(join(tmp, 'p-')));
      for await (const row of readIndexRows(path)) listed.add(nameOf(row.sha256));
    }
    assert.deepEqual(stored(), [...listed].sort());
  }
  assert.ok(deleted > 20, `the histories deleted ${deleted} objects`);
});

// ── data check and repair ────────────────────────────────────────────────────
const verify = async (): Promise<number> => (await startStoreVerify(backupStore(), 'CRON', 1))!.done;
const check = async (): Promise<Row> => { await (await startStoreCheck(backupStore(), 'CRON'))!.done; return storeRuns.rows.at(-1)!; };

test('data check: altered bytes, a cut object and wrong content are damaged; an unreachable object is not', async () => {
  for (const s of ['ok', 'altered', 'cut', 'swapped']) await addMessage('a', s);
  await backup();
  const altered = Buffer.from(s3Objects.get(keyOf('altered'))!);
  altered[altered.length - 1]! ^= 1;
  s3Objects.set(keyOf('altered'), altered);
  s3Objects.set(keyOf('cut'), s3Objects.get(keyOf('cut'))!.subarray(0, -3));
  s3Objects.set(keyOf('swapped'), await seal(await encodeObject(eml('something else')), backupKeyring().current));
  assert.equal(await verify(), 3);
  assert.deepEqual(Object.keys((await readWorkList(backupStore(), REPAIR_KEY))!).sort(), [keyOf('altered'), keyOf('cut'), keyOf('swapped')].sort());

  const store = backupStore();
  const io = { ...store.io, get: async (): Promise<Buffer> => { throw new Error('503'); } };
  assert.equal(await (await startStoreVerify({ ...store, io }, 'CRON', 1))!.done, 0);
  const row = storeRuns.rows.at(-1)!;
  assert.deepEqual([row['status'], row['objectsDamaged'], (row['progress'] as Row)['part']], ['FAILED', 0, undefined], 'nothing read: the same part again next time');
  assert.equal(await startStoreVerify(store, 'CRON', 0), null, 'switched off');
});

test('repair: a mailbox that still has the message stores it again; a backup nobody can repair is marked', async () => {
  const child = async (id: string, key: string): Promise<void> => { jobs.add({ id, format: 'snapshot', downloadUrl: key, createdAt: day(run), completedAt: day(run), parentJobId: null, progressMeta: { mailboxId: 'mb-a' } }); };
  for (const s of ['has', 'lost']) await addMessage('a', s);
  await child('old', await backup());
  removeMessage('a', 'lost');
  await child('new', await backup());
  assert.equal((await check())['status'], 'COMPLETED');
  for (const s of ['has', 'lost']) s3Objects.set(keyOf(s), await seal(await encodeObject(eml('wrong')), backupKeyring().current));
  assert.equal(await verify(), 2);
  const found = await check();
  assert.deepEqual([found['status'], found['objectsDamaged']], ['FAILED', 2]);
  const damagedOf = (id: string): unknown => (jobs.rows.find((j) => j.id === id)!['progressMeta'] as Row)['damaged'];
  assert.deepEqual([damagedOf('old'), damagedOf('new')], [1, undefined], '"has" is still in the mailbox');
  assert.deepEqual((await listRuns({}, undefined, { since: day(0) })).items.map((i) => [i.id, i.damaged]), [['new', 0], ['old', 1]]);

  await backup();
  assert.deepEqual(await objectReader(backupStore().io, backupKeyring(), backupKeyring().current.id.toString('hex'), 1e6)(sha(eml('has'))), eml('has'));
  assert.equal((await check())['objectsDamaged'], 1);
  assert.deepEqual(Object.keys((await readWorkList(backupStore(), REPAIR_KEY))!), [keyOf('lost')]);
  await addMessage('b', 'lost');
  await backup('b');
  assert.deepEqual([(await check())['status'], damagedOf('old')], ['COMPLETED', undefined], 'whole again');
  assert.deepEqual(await readWorkList(backupStore(), REPAIR_KEY), {});
});

test('daily care: collector, data check, then a structure check when none ran; nothing before the first incremental backup', async () => {
  await dailyStoreCare(1);
  assert.equal(storeRuns.rows.length, 0);
  await addMessage('a', 'keep');
  await backup();
  await check();
  storeRuns.rows[0]!['startedAt'] = new Date(Date.now() - DAY);
  await dailyStoreCare(1);
  assert.deepEqual(storeRuns.rows.map((r) => [r['kind'], r['status']]), [['check', 'COMPLETED'], ['gc', 'COMPLETED'], ['verify', 'COMPLETED'], ['check', 'COMPLETED']]);
  const o = await storeOverview();
  assert.deepEqual([o.lastGc?.dryRun, o.lastGc?.bytesDeleted, o.lastVerify?.status], [false, 0, 'COMPLETED']);
});

test('storage figure: archives, index and pim archives, and the measured store — also when the big first run is gone', async () => {
  const probes = { store: async () => true, key: () => 'env' as const, tempFree: async () => null };
  const bytes = async (): Promise<number> => (await buildOverview('2026-01', day(2), probes)).storage.bytes;
  jobs.add({ id: 'zip', sizeBytes: 1000n, downloadUrl: 'mailbox/a/1.zip.enc', createdAt: day(0) });
  jobs.add({ id: 'snap', format: 'snapshot', sizeBytes: 5000n, progressMeta: { mailboxId: 'mb-a', snapshotBytes: 70 }, downloadUrl: 'mailbox/a/2.snap.enc', createdAt: day(1) });
  assert.equal(await bytes(), 6000, 'not measured yet: what the run wrote');
  storeRuns.add({ id: 'c', kind: 'check', status: 'COMPLETED', objectsTotal: 9, bytesTotal: 8000n });
  assert.equal(await bytes(), 9070);
  jobs.rows.pop();
  assert.equal(await bytes(), 9000, 'the store is still full');
});

// ── route ────────────────────────────────────────────────────────────────────
test('POST /store/gc: a dry run without a confirmation; only ORGANIZATION_MANAGEMENT deletes', async () => {
  await orphan();
  await gc();
  await pass(8);
  const post = async (q = ''): Promise<[number, Row]> => {
    const r = await fetch(`${base}/gc${q}`, { method: 'POST' });
    const body = await r.json() as Row;
    for (let i = 0; i < 200 && storeRuns.rows.at(-1)!['status'] === 'RUNNING'; i++) await new Promise((x) => setTimeout(x, 5));
    return [r.status, body];
  };
  role = 'VIEW_ONLY_ORG';
  const [status, dry] = await post();
  assert.deepEqual([status, dry['dryRun'], stored().length], [202, true, 2]);
  const id = dry['runId'] as string;
  assert.equal((await post(`?confirm=${id}`))[0], 403);
  role = 'SERVER_MANAGEMENT';
  assert.equal((await post(`?confirm=${id}`))[0], 403);
  role = 'ORGANIZATION_MANAGEMENT';
  assert.equal((await post('?confirm=a/b'))[0], 400);
  assert.deepEqual((await post('?confirm=other')).map((x) => (typeof x === 'number' ? x : x['code'])), [409, 'GC_CONFIRM_INVALID']);
  assert.equal(stored().length, 2);
  assert.deepEqual(await post(`?confirm=${id}`).then(([s, b]) => [s, b['dryRun']]), [202, false]);
  assert.deepEqual(stored(), [keyOf('keep')]);
  assert.deepEqual([audits.rows.at(-1)!['actorId'], audits.rows.at(-1)!['actorEmail']], ['admin', 'admin@x.test']);
  settings.add({ id: 'singleton', objectLockEnabled: true });
  assert.deepEqual((await post()).map((x) => (typeof x === 'number' ? x : x['code'])), [409, 'STORE_OBJECT_LOCK']);
});

// ── Object Lock ──────────────────────────────────────────────────────────────
type LockSettings = Parameters<typeof snapshotLocks>[0];
const LOCK: LockSettings = { enabled: true, mode: 'GOVERNANCE', days: 30 };
/** The bucket has Object Lock; with `s` it is switched on in the settings too. */
async function lockOn(s?: LockSettings): Promise<void> {
  s3Lock.enabled = true;
  settings.rows.length = 0;
  if (s) settings.add({ id: 'singleton', objectLockEnabled: s.enabled, objectLockMode: s.mode, objectLockDays: s.days });
  await bucketLockState(true);
}
/** A backup with Object Lock; `trust` = the next one may rely on its index (a completed job, then a clean check). */
async function lockedBackup(box = 'a', s = LOCK, opts: { created?: Date; trust?: boolean } & Parameters<typeof runMailboxSnapshot>[3] = {}): Promise<string> {
  const { trust = true, ...rest } = opts;
  const created = opts.created ?? new Date();
  const locks = snapshotLocks(s, created);
  const t = { mailboxId: `mb-${box}`, userId: null, email: `${box}@x.test` };
  const indexKey = await backup(box, { created, locks, known: await knownFromPrevious(t, backupStore(), locks.objects), ...rest });
  if (trust) {
    const at = new Date();
    jobs.rows.splice(0);
    jobs.add({ id: `j${indexKey}`, format: 'snapshot', downloadUrl: indexKey, progressMeta: { mailboxId: t.mailboxId }, createdAt: at, completedAt: at });
    storeRuns.add({ id: `c${indexKey}`, kind: 'check', status: 'COMPLETED', startedAt: at, finishedAt: at, objectsMissing: 0, objectsDamaged: 0 });
  }
  return indexKey;
}
const retentions = (): string[] => s3Requests.filter((q) => q.op === 'retention').map((q) => q.key);
const ends = (key: string): number => s3LockOf(key)?.until.getTime() ?? 0;
/** The index and everything it lists are locked at least until the date of the run. */
async function assertProtected(indexKey: string, s = LOCK): Promise<void> {
  const dir = await restoreTempDir();
  const { path, header } = await openSnapshot(indexKey, backupStore(), dir);
  const { run } = snapshotLocks(s, new Date(header.created));
  const keys = [indexKey, ...header.files.map(nameOf)];
  for await (const row of readIndexRows(path)) keys.push(nameOf(row.sha256));
  for (const k of keys) {
    // any version counts: what a store refuses to change is stored again next to the old one
    assert.ok(versionsOf(k).some((v) => v.data && (v.until?.getTime() ?? 0) >= run.until.getTime() && (s.mode === 'GOVERNANCE' || v.mode === 'COMPLIANCE')), `${indexKey}: ${k} not locked until ${run.until.toISOString()}`);
  }
  rmSync(dir, { recursive: true, force: true });
}
/** Every lock ends now. */
const expireLocks = (): void => { for (const list of s3Versions.values()) for (const v of list) if (v.until) v.until = new Date(Date.now() - 1000); };

test('Object Lock: every upload of a backup carries its lock, so there is no moment without one', async () => {
  await lockOn(LOCK);
  await addMessage('a', 'one');
  await addMessage('a', 'two');
  await assertProtected(await lockedBackup());
  const puts = s3Requests.filter((q) => q.method === 'PUT' && !q.op);
  assert.equal(puts.length, 3);
  assert.ok(puts.every((q) => q.lockUntil && q.lockMode === 'GOVERNANCE'));
  assert.deepEqual(retentions(), []);
});

test('Object Lock: the first backup of a period extends every object, later ones only what the previous index lacks', async () => {
  await lockOn(LOCK);
  await addMessage('a', 'one');
  await addMessage('a', 'two');
  const period = 30 * DAY;
  const start = Math.floor(Date.now() / period) * period; // of this period
  await lockedBackup('a', LOCK, { created: new Date(start + 1000) });
  await addMessage('b', 'three');
  await lockedBackup('b', LOCK, { created: new Date(start - period), trust: false });
  await addMessage('a', 'three'); // in the store already, with the date of the last period
  s3Requests.length = 0;
  await assertProtected(await lockedBackup('a', LOCK, { created: new Date(start + period - 1000) }));
  assert.deepEqual(retentions(), [keyOf('three')]);
  s3Requests.length = 0;
  await assertProtected(await lockedBackup('a', LOCK, { created: new Date(start + period) }));
  assert.deepEqual(retentions().sort(), ['one', 'two', 'three'].map(keyOf).sort(), 'a new period');
  s3Requests.length = 0;
  await assertProtected(await lockedBackup('a', { ...LOCK, days: 40 }, { created: new Date(start + period + 5) }), { ...LOCK, days: 40 });
  assert.equal(retentions().length, 3, 'a longer lock time');
  s3Requests.length = 0;
  s3Retention.modeChange = true;
  await assertProtected(await lockedBackup('a', { ...LOCK, mode: 'COMPLIANCE' }, { created: new Date(start + period + 6) }), { ...LOCK, mode: 'COMPLIANCE' });
  assert.equal(retentions().length, 3, 'a stricter mode');
  assert.equal(stored().every((k) => versionsOf(k).length === 1), true, 'nothing was uploaded again');
});

test('Object Lock switched on later: an index without a lock is no reason to skip an object', async () => {
  await lockOn();
  await addMessage('a', 'one');
  await lockedBackup('a', LOCK, { locks: null });
  assert.equal(ends(keyOf('one')), 0);
  await lockOn(LOCK);
  await assertProtected(await lockedBackup());
});

test('Object Lock: a backup that uses an object again never shortens or weakens its lock', async () => {
  await lockOn(LOCK);
  await addMessage('a', 'one');
  await addMessage('b', 'one');
  const long: LockSettings = { ...LOCK, mode: 'COMPLIANCE', days: 300 };
  const older = await lockedBackup('a', long);
  const before = s3LockOf(keyOf('one'));
  await assertProtected(await lockedBackup('b', { ...LOCK, days: 1 }), { ...LOCK, days: 1 });
  assert.deepEqual([s3LockOf(keyOf('one')), versionsOf(keyOf('one')).length], [before, 1]);
  await assertProtected(older, long);
});

test('Object Lock: an extension that fails halfway fails the backup; it leaves no index, and the next one starts over', async () => {
  await lockOn(LOCK);
  for (const m of ['one', 'two', 'three']) await addMessage('a', m);
  await lockedBackup('a', { ...LOCK, days: 1 });
  let n = 0;
  for (const status of [403, 503]) {
    const indexes = await backupStore().io.indexKeys();
    n = 0;
    s3Retention.hook = () => (++n > 1 ? status : undefined);
    await assert.rejects(lockedBackup('a', LOCK, { concurrency: 1 }));
    assert.deepEqual(await backupStore().io.indexKeys(), indexes);
  }
  // the same through the real entry point: the job fails and says so
  settings.rows[0]!['objectLockDays'] = 200;
  const failed = await (await runSingleMailboxBackup({ userId: 'a', format: 'snapshot' })).done;
  assert.equal(failed.status, 'FAILED');
  s3Retention.hook = null;
  await assertProtected(await lockedBackup());
});

test('Object Lock: a store that refuses another mode gets a new copy with the stricter mode and the longer date', async () => {
  await lockOn(LOCK);
  await addMessage('a', 'one');
  await addMessage('a', 'two');
  await lockedBackup('a', { ...LOCK, days: 300 });
  const until = ends(keyOf('one'));
  const old = versionsOf(keyOf('one'))[0]!;
  objects.delete([...objects].find(([, d]) => d.equals(eml('two')))![0]); // the mail store lost one: its copy in the backup will do
  const strict: LockSettings = { ...LOCK, mode: 'COMPLIANCE' };
  const index = await lockedBackup('a', strict);
  await assertProtected(index, strict);
  await assertRestorable(index);
  assert.deepEqual(s3LockOf(keyOf('one')), { mode: 'COMPLIANCE', until: new Date(until) });
  assert.deepEqual([versionsOf(keyOf('one')).length, versionsOf(keyOf('one'))[0]], [2, old], 'the old copy stays as it was');
  assert.equal(versionsOf(keyOf('two')).length, 2);
});

test('Object Lock: an object stored again keeps the longer lock of the copy it covers — also when the setting is off', async () => {
  await lockOn(LOCK);
  await addMessage('a', 'one');
  for (const locks of [snapshotLocks({ ...LOCK, days: 1 }, new Date()), null]) {
    await lockedBackup('a', { ...LOCK, days: 300 });
    const until = ends(keyOf('one'));
    await writeWorkList(backupStore(), REPAIR_KEY, { [keyOf('one')]: Date.now() });
    const copies = versionsOf(keyOf('one')).length;
    await backup('a', { locks });
    assert.deepEqual([versionsOf(keyOf('one')).length, ends(keyOf('one'))], [copies + 1, until]);
    s3Objects.delete(REPAIR_KEY);
  }
});

test('Object Lock: two backups store the same object at once — one copy with the longer lock, with or without conditional writes', async () => {
  await lockOn(LOCK);
  const { io } = backupStore();
  const lock = (days: number) => snapshotLocks({ ...LOCK, days }, new Date()).objects;
  const data = Buffer.alloc(100);
  await io.put('objects/x', data, { lock: lock(9), ifAbsent: true });
  await io.put('objects/x', data, { lock: lock(5), ifAbsent: true });
  assert.deepEqual([versionsOf('objects/x').length, ends('objects/x')], [1, lock(9).until.getTime()]);
  await io.put('objects/x', data, { lock: lock(20), ifAbsent: true });
  assert.deepEqual([versionsOf('objects/x').length, ends('objects/x')], [1, lock(20).until.getTime()]);
  s3Conditional.status = 501;
  await io.put('objects/x', data, { lock: lock(5), ifAbsent: true });
  assert.deepEqual([versionsOf('objects/x').length, ends('objects/x')], [2, lock(20).until.getTime()]);
  // stored in spite of an error answer: the attempt after it finds the object
  s3Conditional.status = null;
  s3Objects.set('objects/stub', Buffer.alloc(3));
  await io.put('objects/stub', data, { lock: lock(5), ifAbsent: true });
  assert.equal(s3Objects.get('objects/stub')!.length, 100, 'a cut object is replaced');
});

test('Object Lock: a backup that runs over the end of a lock period does not rely on the shorter locks of the old one', async () => {
  await lockOn(LOCK);
  await addMessage('a', 'one');
  const period = 30 * DAY;
  const end = (Math.floor(Date.now() / period) + 1) * period;
  mock.timers.enable({ apis: ['Date'], now: end - 60_000 });
  try {
    const first = await runSingleMailboxBackup({ userId: 'a', format: 'snapshot' });
    assert.equal((await first.done).status, 'COMPLETED');
    mock.timers.setTime(end - 30_000);
    storeRuns.add({ id: 'clean', kind: 'check', status: 'COMPLETED', startedAt: new Date(), finishedAt: new Date(), objectsMissing: 0, objectsDamaged: 0 });
    s3Requests.length = 0;
    // the clock passes the border when the backup reads its predecessor
    const { api } = storeRuns as { api: Record<string, (a: never) => Promise<unknown>> };
    const findFirst = api['findFirst']!;
    api['findFirst'] = async (a) => { const row = await findFirst(a); if ((a as Row)['where'] && ((a as Row)['where'] as Row)['kind'] === 'check') mock.timers.setTime(end + 60_000); return row; };
    try {
      const run2 = await runSingleMailboxBackup({ userId: 'a', format: 'snapshot' });
      assert.equal((await run2.done).status, 'COMPLETED');
    } finally { api['findFirst'] = findFirst; }
    const index = jobs.rows.at(-1)!['downloadUrl'] as string;
    await assertProtected(index);
    assert.ok(ends(keyOf('one')) >= ends(index), 'no object ends before the index that lists it');
  } finally { mock.timers.reset(); }
});

test('Object Lock: the collector does not try what is locked, nor lets it trip the brake; afterwards the object goes with every version', async () => {
  await lockOn(LOCK);
  await addMessage('a', 'keep');
  await addMessage('a', 'gone');
  await addMessage('a', 'gone2');
  const expired = await lockedBackup('a', { ...LOCK, days: 40 }, { trust: false });
  await writeWorkList(backupStore(), REPAIR_KEY, { [keyOf('gone')]: Date.now() });
  await lockedBackup('a', { ...LOCK, days: 40 }, { trust: false }).then((k) => { s3Objects.delete(k); s3Versions.delete(k); });
  s3Objects.delete(REPAIR_KEY);
  removeMessage('a', 'gone');
  removeMessage('a', 'gone2');
  const kept = await lockedBackup('a', { ...LOCK, days: 300 });
  await assert.rejects(deleteArchive(expired), BackupObjectLockedError);
  s3Objects.delete(expired); s3Versions.delete(expired); // as if its own lock were over
  await gc();
  await pass(8);
  s3Requests.length = 0;
  const brake = { graceMs: 7 * DAY, maxDeletePercent: 1 };
  for (const dryRun of [true, false]) {
    const r = await gc({ limits: brake, dryRun });
    assert.deepEqual([r.due, r.locked, r.deleted, r.failed, r.braked, r.row['status']], [0, 2, 0, 0, false, 'COMPLETED']);
  }
  assert.equal(s3Requests.filter((q) => q.method === 'DELETE' && q.key.startsWith('objects/')).length, 0);
  await pass(80);
  assert.equal(versionsOf(keyOf('gone')).length, 2);
  const r = await gc();
  assert.deepEqual([r.deleted, r.locked, r.failed], [2, 0, 0]);
  for (const m of ['gone', 'gone2']) assert.deepEqual(versionsOf(keyOf(m)), [], 'no version, no delete marker');
  await assertRestorable(kept);
  await assertProtected(kept, { ...LOCK, days: 200 });
});

test('Object Lock: replaced versions go when their lock and the waiting time are over and the current copy is intact', async () => {
  await lockOn(LOCK);
  await addMessage('a', 'one');
  await lockedBackup('a', { ...LOCK, days: 20 }, { created: new Date(Date.now() - 1000), trust: false });
  await writeWorkList(backupStore(), REPAIR_KEY, { [keyOf('one')]: Date.now() });
  const index = await lockedBackup('a', LOCK, { trust: false });
  const versions = (): number => versionsOf(keyOf('one')).length;
  assert.equal(versions(), 2);
  await pass(3);
  expireLocks();
  assert.deepEqual([(await gc()).versions, versions()], [0, 2], 'replaced a short while ago');
  await pass(8);
  const old = versionsOf(keyOf('one'))[0]!;
  old.mode = 'GOVERNANCE';
  old.until = new Date(Date.now() + DAY);
  await gc();
  assert.equal(versions(), 2, 'its own lock runs');
  old.until = new Date(0);
  const good = s3Objects.get(keyOf('one'))!;
  const current = versionsOf(keyOf('one'))[1]!;
  const damaged = Buffer.from(good);
  damaged[60]! ^= 1;
  current.data = damaged;
  s3Objects.set(keyOf('one'), damaged);
  await gc();
  assert.equal(versions(), 2, 'the only good copy');
  current.data = good;
  s3Objects.set(keyOf('one'), good);
  const r = await gc();
  assert.ok(r.versions >= 1);
  assert.equal(versions(), 1);
  assert.equal(versionsOf(keyOf('one'))[0], current);
  await pass(8);
  assert.ok((await gc()).versions > 0, 'the work lists too');
  assert.ok(versionsOf(PENDING_KEY).length <= 2);
  await assertRestorable(index);
  // somebody deleted the current copy: what lies below it is all there is
  const long = new Date(Date.now() - 30 * DAY);
  s3Versions.set(keyOf('one'), [{ id: 'old', data: good, modified: long }, { ...current, modified: long }, { id: 'marker', data: null, modified: long }]);
  s3Objects.delete(keyOf('one'));
  await gc();
  assert.equal(versions(), 3);
});

test('Object Lock: a delete that breaks off never brings an older version back', async () => {
  await lockOn();
  await io3('mailbox/a/9.zip.enc');
  let n = 0;
  s3Delete.hook = () => (++n === 2 ? 403 : undefined);
  await assert.rejects(deleteObject('mailbox/a/9.zip.enc'));
  assert.equal(s3Objects.get('mailbox/a/9.zip.enc')!.toString(), 'v3');
  s3Delete.hook = null;
  await deleteObject('mailbox/a/9.zip.enc');
  assert.deepEqual(versionsOf('mailbox/a/9.zip.enc'), []);
});
/** Three versions of a key. */
async function io3(key: string): Promise<void> {
  for (const v of ['v1', 'v2', 'v3']) await backupStore().io.put(key, Buffer.from(v));
}

test('Object Lock: deleting an archive removes its versions and markers, not those of a longer key; one locked or unreadable version refuses it', async () => {
  await lockOn();
  const key = 'mailbox/a/9.zip.enc';
  await io3(key);
  await io3(`${key}.other`);
  versionsOf(key).push({ id: 'marker', data: null, modified: new Date() }); // an earlier release deleted it this way
  s3Objects.delete(key);
  const oldest = versionsOf(key)[0]!;
  Object.assign(oldest, { mode: 'GOVERNANCE', until: new Date(Date.now() + DAY) });
  s3List.page = 1;
  await assert.rejects(deleteObject(key), BackupObjectLockedError);
  oldest.until = new Date(0);
  s3List.cut = true;
  s3List.page = 1000;
  await assert.rejects(deleteObject(key), BackupLockStateUnknownError);
  s3List.cut = false;
  assert.equal(versionsOf(key).length, 4);
  s3List.page = 1;
  await deleteObject(key);
  assert.deepEqual([versionsOf(key).length, versionsOf(`${key}.other`).length], [0, 3]);
  s3Requests.length = 0;
  await deleteObject('mailbox/a/never.zip.enc');
  assert.equal(s3Requests.filter((q) => q.method === 'DELETE').length, 0, 'no marker for a key that never was');
});

test('Object Lock: a failed backup whose index was stored keeps what is locked; its job names it until the lock is over', async () => {
  await lockOn({ ...LOCK, days: 5 });
  await addMessage('a', 'one');
  s3Put.hook = (key) => (key.endsWith('.snap.enc') ? 400 : undefined);
  const started = await runSingleMailboxBackup({ userId: 'a', format: 'snapshot', scheduleId: 's' });
  assert.equal((await started.done).status, 'FAILED');
  s3Put.hook = null;
  const keys = jobObjectKeys(jobs.rows.find((j) => j.id === started.jobId) as never);
  assert.equal(keys.length, 2);
  assert.ok(keys.every((k) => s3Objects.has(k)));
  await assertProtected(keys.find((k) => k.endsWith('.snap.enc'))!, { ...LOCK, days: 5 });
  // the job is older than the time rows are kept, its objects are still locked
  const row = jobs.rows.find((j) => j.id === started.jobId)!;
  row['createdAt'] = new Date(Date.now() - 500 * DAY);
  const deps = { since: new Date(0), redis: redis as never };
  const expiry = async (): Promise<void> => { await expireRuns({ id: 's', name: 'x' }, { retentionDays: 7 }, new Date(), deps); await dailyExpiry(new Date(), deps); };
  await expiry();
  assert.ok(jobs.rows.includes(row), 'the row stays as long as it names objects');
  assert.ok(keys.every((k) => s3Objects.has(k)));
  expireLocks();
  await expiry();
  assert.ok(keys.every((k) => !versionsOf(k).length));
  assert.ok(!jobs.rows.includes(row));
});

test('Object Lock: a longer key with the same prefix is not touched when the key itself does not exist', async () => {
  await lockOn();
  await io3('mailbox/a/9.zip.enc.other');
  s3Requests.length = 0;
  await deleteObject('mailbox/a/9.zip.enc');
  assert.equal(s3Requests.filter((q) => q.method === 'DELETE').length, 0);
  assert.equal(versionsOf('mailbox/a/9.zip.enc.other').length, 3);
});

// two runs over a period border: each interleaving on its own
for (const when of ['before the new copy is stored', 'after'] as const) {
  test(`Object Lock: another run extends the replaced copy ${when} — the current copy gets the longer date`, async () => {
    await lockOn(LOCK);
    const { io } = backupStore();
    const lock = (days: number) => ({ mode: 'GOVERNANCE' as const, until: new Date(Math.floor(Date.now() / 1000) * 1000 + days * DAY) });
    const [short, long] = [lock(9), lock(39)];
    await io.put('objects/x', Buffer.alloc(100), { lock: short });
    let once = true;
    if (when === 'after') {
      // this run is the one that extends: a copy with the shorter date lands on the version it has just looked at
      s3Retention.hook = () => {
        if (once) { once = false; s3Objects.set('objects/x', Buffer.alloc(100, 1)); Object.assign(versionsOf('objects/x').at(-1)!, short); }
        return undefined;
      };
      await io.put('objects/x', Buffer.alloc(100), { lock: long, ifAbsent: true });
    } else {
      s3Put.hook = () => { if (once) { once = false; versionsOf('objects/x')[0]!.until = long.until; } return undefined; };
      await io.put('objects/x', Buffer.alloc(100), { lock: short });
    }
    assert.equal(once, false);
    assert.deepEqual([versionsOf('objects/x').length, ends('objects/x')], [2, long.until.getTime()]);
  });
}

test('Object Lock: locks that cannot be read back fail the run at its first upload; the job names what was stored', async () => {
  await lockOn(LOCK);
  for (const m of ['one', 'two', 'three', 'four']) await addMessage('a', m);
  await addMessage('b', 'five');
  s3Retention.hidden = true;
  for (const format of ['snapshot', 'zip'] as const) {
    s3Requests.length = 0;
    jobs.rows.length = 0;
    const started = await runSingleMailboxBackup({ userId: 'a', format });
    const o = await started.done;
    assert.equal(o.status, 'FAILED', format);
    assert.match(o.errorMsg ?? '', /Aufbewahrungsfristen zu lesen/);
    assert.equal(s3Requests.filter((q) => q.method === 'PUT' && !q.op).length, 1, `${format}: nothing after the first upload`);
    const keys = jobObjectKeys(jobs.rows[0] as never);
    if (format === 'zip') assert.deepEqual(keys, [...s3Objects.keys()].filter((k) => k.startsWith('mailbox/')));
    jobs.rows.length = 0;
    const full = await (await runFullBackup({ format })).done;
    assert.deepEqual([full.status, /Aufbewahrungsfristen zu lesen/.test(full.errorMsg ?? '')], ['FAILED', true]);
    assert.equal(jobs.rows.filter((j) => j['scope'] !== 'full').length, 1, `${format}: the other mailboxes are not tried`);
  }
  // a lock that only has to be extended: the storage takes it, but does not show it
  s3Retention.hidden = false;
  const { io } = backupStore();
  const { objects: lock } = snapshotLocks(LOCK, new Date());
  await io.put('objects/x', Buffer.alloc(100));
  s3Retention.hidden = true;
  await assert.rejects(backupStore().io.put('objects/x', Buffer.alloc(100), { lock, ifAbsent: true }), ObjectLockUnverifiedError);
  await assert.rejects(backupStore().io.extendLock('objects/x', lock), ObjectLockUnverifiedError);
});

/** DELETE of a job or an archive, as the panel sends it. */
const remove = async (path: string): Promise<[number, string | undefined]> => {
  const r = await fetch(`${base.replace('/store', '')}/${path}`, { method: 'DELETE' });
  return [r.status, (await r.json() as Row)['code'] as string | undefined];
};
const jobRow = (id: string): Row | undefined => jobs.rows.find((j) => j.id === id);

test('deleting a job or an archive the storage refuses to delete: an error, and the job stays', async () => {
  await lockOn(LOCK);
  await addMessage('a', 'one');
  const index = await lockedBackup();
  const id = `j${index}`;
  Object.assign(jobRow(id)!, { progressMeta: { extraKeys: [index.replace('.snap.enc', '.pim.enc')] } });
  s3Retention.hidden = true; // the check before the delete sees no lock, the storage knows better
  const before = structuredClone(jobRow(id));
  assert.deepEqual(await remove(`jobs/${encodeURIComponent(id)}`), [502, 'BACKUP_DELETE_FAILED']);
  assert.deepEqual(await remove(`archive?key=${encodeURIComponent(index)}`), [502, 'BACKUP_DELETE_FAILED']);
  assert.deepEqual(jobRow(id), before);
  assert.ok(s3Objects.has(index));
  s3Retention.hidden = false;
  assert.deepEqual(await remove(`jobs/${encodeURIComponent(id)}`), [409, undefined]);
  assert.ok(jobRow(id));
  expireLocks();
  assert.deepEqual(await remove(`jobs/${encodeURIComponent(id)}`), [200, undefined]);
  assert.equal(jobRow(id), undefined);
});

test('a delete that gets the archive but not its companion: an error, no job names the archive, and the rest goes later', async () => {
  const zip = 'mailbox/a/1.zip.enc';
  const companion = 'mailbox/a/1.zip.index.enc';
  // the last job does not know its companion: storing that one had answered an error
  for (const [path, extraKeys] of [['jobs/z', [companion]], [`archive?key=${encodeURIComponent(zip)}`, [companion]], [`archive?key=${encodeURIComponent(zip)}`, []]] as const) {
    jobs.rows.length = 0;
    jobs.add({ id: 'z', downloadUrl: zip, createdAt: new Date(), progressMeta: { extraKeys } });
    for (const k of [zip, companion]) s3Objects.set(k, Buffer.from('x'));
    s3Delete.hook = (key) => (key === companion ? 403 : undefined);
    assert.deepEqual(await remove(path), [502, 'BACKUP_DELETE_FAILED'], path);
    assert.deepEqual([jobRow('z')!['downloadUrl'], jobRow('z')!['status'], jobRow('z')!['keepReasons'], jobObjectKeys(jobRow('z') as never)], [null, 'EXPIRED', [DELETE_FAILED], [companion]]);
    const problems: string[] = [];
    const daily = () => dailyExpiry(new Date(), { redis: redis as never, onProblem: (p) => problems.push(p) });
    await daily();
    assert.equal(problems.length, 1);
    s3Delete.hook = null;
    await daily();
    assert.deepEqual([problems.length, s3Objects.size, jobRow('z')!['keepReasons'], jobObjectKeys(jobRow('z') as never)], [1, 0, [], []], 'tried again the next day, the row stays for the calendar');
  }
});

test('a companion that is still locked: nothing is deleted by hand; left over anyway, it goes when its lock is over', async () => {
  await lockOn();
  const [zip, companion] = ['mailbox/a/1.zip.enc', 'mailbox/a/1.zip.index.enc'];
  jobs.add({ id: 'z', downloadUrl: zip, createdAt: new Date(), progressMeta: { extraKeys: [companion] } });
  for (const k of [zip, companion]) s3Objects.set(k, Buffer.from('x'));
  Object.assign(versionsOf(companion)[0]!, { mode: 'GOVERNANCE', until: new Date(Date.now() + DAY) });
  assert.deepEqual(await remove('jobs/z'), [409, undefined]);
  assert.deepEqual(await remove(`archive?key=${encodeURIComponent(zip)}`), [409, undefined]);
  assert.deepEqual([s3Objects.has(zip), jobRow('z')!['downloadUrl']], [true, zip]);
  await assert.rejects(deleteJobObjects(jobRow('z') as never), BackupObjectLockedError);
  assert.deepEqual([jobRow('z')!['downloadUrl'], jobRow('z')!['keepReasons']], [null, ['locked']], 'no reason for a warning');
  expireLocks();
  await dailyExpiry(new Date(), { redis: redis as never });
  assert.deepEqual([s3Objects.size, jobObjectKeys(jobRow('z') as never)], [0, []]);
});

test('expiry the storage refuses: notice and warning until it works; a running lock is neither', async () => {
  await lockOn(LOCK);
  const now = new Date();
  const probes = { store: async () => true, key: () => 'env' as const, tempFree: async () => null };
  const warned = async (): Promise<boolean> => (await buildOverview('2026-01', now, probes)).health.reasons.some((r) => r.code === 'expiry-failed');
  schedules.rows.length = 0;
  schedules.add({ id: 's', name: 'Nightly', retentionDays: 7, createdAt: now });
  const [old, recent] = ['mailbox/a/1.zip.enc', 'mailbox/a/2.zip.enc'];
  for (const [k, ago] of [[old, 30], [recent, 1]] as const) {
    s3Objects.set(k, Buffer.from('x'));
    jobs.add({ id: k, scheduleId: 's', userId: 'a', downloadUrl: k, createdAt: new Date(now.getTime() - ago * DAY) });
  }
  const oldest = versionsOf(old)[0]!;
  Object.assign(oldest, { mode: 'GOVERNANCE', until: new Date(now.getTime() + DAY) });
  const notices: string[] = [];
  // the locks and the notices use the shared client; null = this notice was sent already
  Object.assign(getRedisClient(), {
    set: async (k: string) => { notices.push(k); return k.startsWith('backup:notify') ? null : 'OK'; }, get: async () => new Date(0).toISOString(), eval: async () => 1,
  });
  const finish = () => finishScheduleRun({ id: 's', name: 'Nightly', scope: 'full' } as never, { jobId: 'x', status: 'COMPLETED', total: 1, failed: 0, errorMsg: null }, 'MANUAL');
  const pass1 = () => expireRuns({ id: 's', name: 'x' }, { retentionDays: 7 }, now, { since: new Date(0), redis: redis as never, onProblem: (p) => notices.push(p) });
  await pass1();
  assert.deepEqual([notices, await warned(), jobRow(old)!['downloadUrl']], [[], false, old], 'only locked');
  s3Retention.hidden = true;
  await pass1();
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /1 Sicherung/);
  assert.deepEqual([await warned(), jobRow(old)!['downloadUrl'], s3Objects.has(old)], [true, old, true]);
  notices.length = 0;
  await finish();
  assert.deepEqual(notices.filter((k) => k.startsWith('backup:notify')), ['backup:notify:expiry']);
  oldest.until = new Date(0);
  await pass1();
  assert.deepEqual([await warned(), jobRow(old)!['downloadUrl'], s3Objects.has(old)], [false, null, false]);
});

test('expiry that gets the archive but not its companion: the backup is gone, audited once, and the rest goes later', async () => {
  const now = new Date();
  for (const [id, ago] of [['old', 30], ['new', 1]] as const) {
    jobs.add({ id, scheduleId: 's', userId: 'a', downloadUrl: `mailbox/a/${id}.zip.enc`, createdAt: new Date(now.getTime() - ago * DAY), progressMeta: { extraKeys: [`mailbox/a/${id}.zip.index.enc`] } });
    for (const k of [`mailbox/a/${id}.zip.enc`, `mailbox/a/${id}.zip.index.enc`]) s3Objects.set(k, Buffer.from('x'));
  }
  s3Delete.hook = (key) => (key.endsWith('.index.enc') ? 403 : undefined);
  const deps = { since: new Date(0), redis: redis as never };
  const expire = () => expireRuns({ id: 's', name: 'x' }, { retentionDays: 7 }, now, deps);
  assert.equal(await expire(), 1);
  assert.deepEqual([jobRow('old')!['downloadUrl'], jobRow('old')!['keepReasons']], [null, [DELETE_FAILED]]);
  s3Delete.hook = null;
  await expire();
  await dailyExpiry(now, deps);
  assert.deepEqual([...s3Objects.keys()], ['mailbox/a/new.zip.enc', 'mailbox/a/new.zip.index.enc']);
  assert.deepEqual(audits.rows.map((r) => r['action']), ['backup.expire']);
});

test('job rows older than 400 days: what they still name is deleted first; pinned ones and those with a locked object stay', async () => {
  await lockOn();
  const old = new Date(Date.now() - 500 * DAY);
  const rows = {
    archiveDeleted: { status: 'EXPIRED' }, failedWithoutRules: { status: 'FAILED', scheduleId: 's' }, locked: { status: 'EXPIRED' }, pinned: { status: 'EXPIRED', pinnedAt: old },
    ofPinnedRun: { status: 'EXPIRED', parentJobId: 'pinned' },
  };
  for (const [id, r] of Object.entries(rows)) {
    jobs.add({ id, createdAt: old, progressMeta: { extraKeys: [`mailbox/a/${id}.index.enc`] }, ...r });
    s3Objects.set(`mailbox/a/${id}.index.enc`, Buffer.from('x'));
  }
  Object.assign(versionsOf('mailbox/a/locked.index.enc')[0]!, { mode: 'GOVERNANCE', until: new Date(Date.now() + DAY) });
  await dailyExpiry(new Date(), { redis: redis as never });
  assert.deepEqual(jobs.rows.map((j) => j.id), ['locked', 'pinned', 'ofPinnedRun']);
  assert.deepEqual([...s3Objects.keys()].sort(), ['locked', 'ofPinnedRun', 'pinned'].map((id) => `mailbox/a/${id}.index.enc`));
  expireLocks();
  await dailyExpiry(new Date(), { redis: redis as never });
  assert.deepEqual(jobs.rows.map((j) => j.id), ['pinned', 'ofPinnedRun']);
});

test('Object Lock: the look at replaced versions stops when its time is over; the next pass goes on there', async () => {
  await lockOn();
  const subjects = Array.from({ length: 10 }, (_, i) => `m${i}`);
  for (const m of subjects) await addMessage('a', m);
  await lockedBackup('a', LOCK, { locks: null });
  for (const k of stored()) { s3Objects.set(k, Buffer.from(s3Objects.get(k)!)); versionsOf(k); } // a second copy of everything
  const twice = (): number => stored().filter((k) => versionsOf(k).length > 1).length;
  await pass(8);
  assert.equal(twice(), 10);
  const limits = { ...NO_BRAKE, versionSweepMs: 0 };
  const left: number[] = [];
  let r = await gc({ limits });
  const place = r.versionCursor;
  assert.deepEqual([r.row['status'], twice(), typeof place], ['COMPLETED', 6, 'string']);
  await gc({ dryRun: true });
  // what is before the place waits for the next round, or every pass would only see the first ones
  const first = stored()[0]!;
  s3Objects.set(first, Buffer.from(s3Objects.get(first)!));
  versionsOf(first).forEach((v) => { v.modified = new Date(0); });
  s3Modified.set(first, new Date(0));
  for (let i = 0; i < 2; i++) { r = await gc({ limits }); left.push(twice()); }
  assert.deepEqual([left, r.versionCursor], [[3, 1], null]);
  await gc({ limits });
  assert.equal(twice(), 0);
});
