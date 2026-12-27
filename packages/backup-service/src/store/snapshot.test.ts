/**
 * Incremental backups as backup runs: what a run uploads, and how it behaves in the run
 * list, overview, expiry, pin, delete, browse, item restore and download. Real backup,
 * store, route and restore code over an in-memory database and an in-memory S3 server.
 * Run: node --import tsx --test src/store/snapshot.test.ts  (in packages/backup-service)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import { audits, jobs, schedules, settings, storeRuns, fakeRedis, day } from '../test-support/fake-db.js';
import { s3Hold, s3Lock, s3LockOf, s3Objects, s3Put, s3Requests } from '../test-support/fake-s3.js';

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
(globalThis as Row)['__prisma'] = {
  ...createFake(db), backupJob: jobs.api, backupSettings: settings.api, backupSchedule: schedules.api, auditLog: audits.api, backupStoreRun: storeRuns.api,
  contact: empty, contactGroup: empty, calendar: empty, note: empty, notebook: empty, notebookShare: empty,
  task: empty, taskList: empty, taskAttachment: empty, taskListShare: empty,
};

const { storeRawMessage } = await import('@coremail/storage');
const { peekRedisClient } = await import('@coremail/core');
const { runFullBackup, runSingleMailboxBackup, startScheduleBackup } = await import('../scheduler/index.js');
const { expireRuns, jobObjectKeys, loadRuns, previewExpiry, setRunPin } = await import('../scheduler/backup-runs.js');
const { listRuns } = await import('../scheduler/run-list.js');
const { buildOverview } = await import('../scheduler/overview.js');
const { backupKeyring, backupStore, bucketLockState, deleteObject, listBackups } = await import('../upload/s3.js');
const { loadKeyring } = await import('../crypto/backup-crypto.js');
const { deleteArchive } = await import('../catalogue/build-index.js');
const { readIndexRows, IndexFormatError } = await import('../catalogue/index-file.js');
const { registerItemRoutes } = await import('../restore/item-routes.js');
const { openZip } = await import('../restore/zip-reader.js');
const { restorePrepared, detectFormat } = await import('../restore/job.js');
const { knownFromPrevious, runMailboxSnapshot, snapshotKeys } = await import('./snapshot.js');
const { openForRestore, openSnapshot, sendSnapshotZip, snapshotHeader } = await import('./snapshot-read.js');
const { objectNamer } = await import('./object-codec.js');
const { checkStore, startStoreCheck } = await import('./check.js');
const { registerStoreRoutes, sendSnapshot, sendSnapshotRefusal } = await import('./routes.js');
const express = (await import('express')).default;

const redis = fakeRedis();
(globalThis as Row)['__backupRedis'] = redis;
const admin = ((req, _res, next) => { (req as unknown as Row)['userId'] = 'admin'; next(); }) as RequestHandler;
const app = express();
app.use(express.json());
registerItemRoutes(app, admin, () => redis as never);
registerStoreRoutes(app, admin, () => undefined, () => undefined);
const dl = { closed: false, done: false };
app.get('/dl', (req, res) => {
  Object.assign(dl, { closed: false, done: false });
  res.once('close', () => { dl.closed = true; });
  void sendSnapshot(res, String(req.query['key'])).then(() => { dl.done = true; });
});
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const base = `${origin}/backup/admin`;
const dir = mkdtempSync(join(tmpdir(), 'cm-snap-'));
// the notice about a failed check asks Redis for its throttle: there is none here
after(() => { server.close(); peekRedisClient()?.disconnect(); rmSync(dir, { recursive: true, force: true }); });

const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response): Promise<any> => r.json();
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const storeKeys = (): string[] => [...s3Objects.keys()].filter((k) => k.startsWith('objects/')).sort();
const objectPuts = (): number => s3Requests.filter((q) => q.method === 'PUT' && q.key.startsWith('objects/')).length;
const jobRow = (id: string): Row => jobs.rows.find((j) => j['id'] === id)!;
const metaOf = (j: Row): Row => j['progressMeta'] as Row;
const childrenOf = (id: string): Row[] => jobs.rows.filter((j) => j['parentJobId'] === id);
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(done(), 'timed out');
  await new Promise((r) => setTimeout(r, 20));
}
const checksDone = () => until(() => storeRuns.rows.every((r) => r['status'] !== 'RUNNING'));

// ── two mailboxes that share one message ─────────────────────────────────────
let seq = 0;
/** An empty mailbox without an address book, to restore into. */
const addTarget = (name: string): void => { addMailbox(name, ['INBOX']); db.mailboxes.at(-1)!['userId'] = null; };
function addMailbox(userId: string, folders: string[]): Record<string, string> {
  db.users.push({ id: userId, email: `${userId}@x.test`, active: true, quotaBytes: 0n, usedBytes: 0n });
  db.mailboxes.push({ id: `mb-${userId}`, userId, sharedBoxId: null, uidNext: 100, highestModSeq: 100n, user: { email: `${userId}@x.test` }, sharedBox: null });
  return Object.fromEntries(folders.map((name) => {
    const id = `f-${userId}-${++seq}`;
    db.folders.push({ id, mailboxId: `mb-${userId}`, name, displayName: name, parentId: null, totalCount: 0, unreadCount: 0 });
    return [name, id];
  }));
}
const alice = addMailbox('alice', ['INBOX', 'Akten']);
const bob = addMailbox('bob', ['INBOX']);
const eml = (subject: string): Buffer => Buffer.from(`From: carol@x.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@x.test>\r\n\r\nText ${subject}\r\n`);
async function addMessage(folderId: string, uid: number, subject: string, flags: string[] = []): Promise<Row> {
  const raw = eml(subject);
  const row: Row = {
    id: `${folderId}-${uid}`, folderId, uid, modSeq: BigInt(uid), flags, toAddrs: ['alice@x.test'], ccAddrs: [], bccAddrs: [], replyTo: null, inReplyTo: null,
    subject, fromAddr: 'carol@x.test', fromName: 'Carol', messageId: `<${subject}@x.test>`, date: day(uid), bodyText: '', bodyHtml: '',
    deletedAt: null, createdAt: day(uid, 9), rawSize: raw.length, storagePath: (await storeRawMessage(raw)).storagePath,
  };
  db.messages.push(row);
  return row;
}
const m1 = await addMessage(alice['INBOX']!, 1, 'eins', ['\\Seen']);
const m2 = await addMessage(alice['INBOX']!, 2, 'zwei');
const m3 = await addMessage(alice['INBOX']!, 3, 'drei');
await addMessage(bob['INBOX']!, 1, 'eins');

const T = { mailboxId: 'mb-alice', userId: 'alice', email: 'alice@x.test' };
const rowsOf = async (indexKey: string): Promise<Map<string, { folder: string; flags: string[]; sha256: string }>> => {
  const d = mkdtempSync(join(dir, 'idx-'));
  const { path, header } = await openSnapshot(indexKey, backupStore(), d);
  const out = new Map<string, { folder: string; flags: string[]; sha256: string }>();
  for await (const r of readIndexRows(path)) out.set(r.subject!, { folder: header.folders[r.folder]!.name, flags: r.flags ?? [], sha256: r.sha256 });
  return out;
};

schedules.add({ id: 's', name: 'Nacht' });
let first = '';
let second = '';

test('full run: a message in two mailboxes is stored once; a run like any other in the list and the overview; the check follows', async () => {
  const run = await runFullBackup({ scheduleId: 's', format: 'snapshot' });
  assert.equal((await run.done).status, 'COMPLETED');
  first = run.jobId;
  await checksDone();
  assert.equal(objectPuts(), 3, 'four messages, three contents');
  assert.equal(storeKeys().length, 3);

  const logical = eml('eins').length * 2 + eml('zwei').length + eml('drei').length;
  const children = childrenOf(first);
  assert.deepEqual(children.map((c) => [c['format'], c['status'], c['messageCount']]), [['snapshot', 'COMPLETED', 3], ['snapshot', 'COMPLETED', 1]]);
  assert.ok(children.every((c) => /^full-backup\/.*\.snap\.enc$/.test(c['downloadUrl'] as string)));
  assert.equal(Number(jobRow(first)['logicalBytes']), logical);

  const item = (await listRuns({ scheduleId: 's' }, undefined, { since: day(0) })).items.find((i) => i.id === first)!;
  assert.deepEqual([item.format, item.result, item.archives, item.logicalBytes, item.mailboxes], ['snapshot', 'ok', 2, logical, { total: 2, failed: 0 }]);
  assert.ok(item.keepReasons.includes('newest'));

  const o = await buildOverview('2026-01', undefined, { store: async () => true, key: () => 'env', tempFree: async () => 1e12 });
  assert.equal(o.mailboxes.protected, 2);
  assert.equal(o.mailboxes.items.find((m) => m.email === 'bob@x.test')!.lastBackupBytes, eml('eins').length, 'the size of the mail, not of the upload');

  const check = storeRuns.rows.at(-1)!;
  assert.deepEqual([check['kind'], check['status'], check['objectsTotal'], check['objectsReferenced'], check['objectsMissing']], ['check', 'COMPLETED', 3, 3, 0]);
  const store = await json(await fetch(`${base}/store`));
  assert.deepEqual([store.snapshots.count, store.snapshots.logicalBytes, store.store.objects, store.checkRunning], [2, logical, 3, false]);
});

test('listing: the indexes are listed, never the objects or the pim archives; objects/ is not paged through', async () => {
  const keys = (await listBackups('')).map((b) => b.key);
  assert.equal(keys.length, 2);
  assert.ok(keys.every((k) => k.endsWith('.snap.enc')));
  assert.deepEqual(await listBackups('objects/'), []);
});

test('no change: no upload; then one new, one moved, one re-flagged, one deleted message: exactly one upload', async () => {
  s3Requests.length = 0;
  const same = await runSingleMailboxBackup({ userId: 'alice', format: 'snapshot' });
  assert.equal((await same.done).status, 'COMPLETED');
  await checksDone();
  assert.equal(objectPuts(), 0);
  assert.equal(s3Requests.filter((q) => q.method === 'HEAD' && q.key.startsWith('objects/')).length, 0, 'the previous index saves the lookups');

  await addMessage(alice['INBOX']!, 4, 'neu');
  m1['folderId'] = alice['Akten'];
  m1['uid'] = 1;
  m2['flags'] = ['\\Flagged'];
  db.messages.splice(db.messages.indexOf(m3), 1);
  s3Requests.length = 0;
  const run = await runFullBackup({ scheduleId: 's', format: 'snapshot' });
  await run.done;
  second = run.jobId;
  await checksDone();
  assert.equal(objectPuts(), 1);
  const rows = await rowsOf(childrenOf(second)[0]!['downloadUrl'] as string);
  assert.deepEqual([...rows.keys()].sort(), ['eins', 'neu', 'zwei']);
  assert.equal(rows.get('eins')!.folder, 'Akten');
  assert.deepEqual(rows.get('zwei')!.flags, ['\\Flagged']);
  assert.equal(rows.get('neu')!.sha256, sha(eml('neu')));
});

test('browse, item restore and .eml download from an incremental backup; a damaged object is never delivered', async () => {
  const job = childrenOf(first).find((c) => c['userId'] === 'alice')!['id'] as string;
  const points = (await json(await fetch(`${base}/restore-points?mailboxId=mb-alice`))).items as Row[];
  assert.ok(points.some((p) => p['jobId'] === job));
  const folders = await json(await fetch(`${base}/archives/browse/folders?job=${job}`));
  assert.ok(folders.folders.some((f: Row) => f['name'] === 'INBOX'), JSON.stringify(folders));
  const items = (await json(await fetch(`${base}/archives/browse/messages?job=${job}`))).items as Row[];
  const path = items.find((i) => i['subject'] === 'drei')!['path'];

  const dl = await post('/archives/download-items', { job, paths: [path] });
  assert.equal(dl.status, 200);
  assert.ok(Buffer.from(await dl.arrayBuffer()).equals(eml('drei')));

  const r = await json(await post('/restore-items', { job, paths: [path], target: 'original' }));
  await until(() => jobRow(r.jobId)?.['status'] !== 'RUNNING');
  assert.deepEqual([jobRow(r.jobId)['status'], metaOf(jobRow(r.jobId))['imported']], ['COMPLETED', 1]);
  const back = db.messages.find((m) => m['subject'] === 'drei')!;
  assert.equal(back['folderId'], alice['INBOX']);
  assert.ok(objects.get(back['storagePath'] as string)!.equals(eml('drei')));

  // another message's object under this name: valid encryption, wrong content
  const nameOf = objectNamer(backupKeyring().current);
  const [key, other] = [nameOf(sha(eml('drei'))), nameOf(sha(eml('zwei')))];
  const good = s3Objects.get(key)!;
  s3Objects.set(key, s3Objects.get(other)!);
  try {
    const bad = await post('/archives/download-items', { job, paths: [path] });
    assert.ok(bad.status >= 400, `status ${bad.status}`);
    const before = db.messages.length;
    const rb = await json(await post('/restore-items', { job, paths: [path], target: 'restore-folder' }));
    await until(() => jobRow(rb.jobId)?.['status'] !== 'RUNNING');
    assert.equal(metaOf(jobRow(rb.jobId))['failed'], 1);
    assert.equal(db.messages.length, before);
  } finally {
    s3Objects.set(key, good);
  }
});

test('download: a ZIP archive the upload restore reads; a lost object breaks it off', async () => {
  const key = childrenOf(first).find((c) => c['userId'] === 'alice')!['downloadUrl'] as string;
  const res = await fetch(`${origin}/dl?key=${encodeURIComponent(key)}`);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.match(res.headers.get('content-disposition')!, /filename="alice_at_x\.test\.zip"/);
  const file = join(dir, 'dl.zip');
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  assert.equal(await detectFormat(file), 'zip');
  const zip = await openZip(file);
  assert.equal(zip.entries.filter((e) => e.name.endsWith('.eml')).length, 3);
  await zip.close();
  addTarget('dora');
  const counts = await restorePrepared({ path: file, format: 'zip', mailboxId: 'mb-dora', mode: 'original', folderId: null, rootName: 'R' }, { maxMessageBytes: 1e7 });
  assert.deepEqual([counts.imported, counts.failed], [3, 0]);
  db.mailboxes.splice(db.mailboxes.findIndex((m) => m['id'] === 'mb-dora'), 1);

  const lost = objectNamer(backupKeyring().current)(sha(eml('zwei')));
  const good = s3Objects.get(lost)!;
  s3Objects.delete(lost);
  try {
    await assert.rejects(fetch(`${origin}/dl?key=${encodeURIComponent(key)}`).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status))))));
  } finally {
    s3Objects.set(lost, good);
  }
  assert.equal((await fetch(`${origin}/dl?key=${encodeURIComponent('mailbox/alice/1.snap.enc')}`)).status, 500);
});

test('check: a removed object and a vanished index are found and reported; the next run puts the object back; an expired index is no problem', async () => {
  const lost = objectNamer(backupKeyring().current)(sha(eml('neu')));
  s3Objects.delete(lost);
  let problem = '';
  const check = (await startStoreCheck(backupStore(), 'MANUAL', (s) => { problem = s; }))!;
  assert.equal(await startStoreCheck(backupStore(), 'MANUAL'), null, 'one at a time');
  assert.deepEqual([(await post('/store/check', {})).status, storeRuns.rows.length], [409, 4]);
  await check.done;
  assert.match(problem, /1 Objekt\(e\) fehlen/);
  assert.equal(storeRuns.rows.at(-1)!['status'], 'FAILED');

  assert.equal((await knownFromPrevious(T, backupStore())).size, 0, 'nothing is taken for granted after a bad check');
  await (await runSingleMailboxBackup({ userId: 'alice', format: 'snapshot' })).done;
  await checksDone();
  assert.ok(s3Objects.has(lost));

  const gone = 'mailbox/alice/9.snap.enc';
  assert.equal((await checkStore(backupStore(), [gone])).snapshotsUnreadable, 1);
  const expired = await checkStore(backupStore(), [gone], async () => false);
  assert.deepEqual([expired.snapshots, expired.snapshotsUnreadable], [0, 0]);
  const accepted = await post('/store/check', {});
  assert.equal(accepted.status, 202);
  await checksDone();
  assert.equal(storeRuns.rows.at(-1)!['status'], 'COMPLETED');
});

test('content that differs from its key: warning, stored under its real hash; two messages with swapped content do not block each other', async () => {
  const [a, b] = [await addMessage(alice['Akten']!, 11, 'tausch-a'), await addMessage(alice['Akten']!, 12, 'tausch-b')];
  objects.set(a['storagePath'] as string, eml('tausch-b'));
  objects.set(b['storagePath'] as string, eml('tausch-a'));
  const r = await runMailboxSnapshot(T, snapshotKeys('mailbox/alice/50.zip'), backupStore());
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0]!, /^2 Nachricht/);
  const rows = await rowsOf(r.indexKey);
  assert.equal(rows.get('tausch-a')!.sha256, sha(eml('tausch-b')));
  assert.equal((await checkStore(backupStore(), [r.indexKey])).objectsMissing, 0);
  // unreadable source: left out and counted, the backup goes on
  db.messages.splice(0, db.messages.length, ...db.messages.filter((m) => m !== a && m !== b));
  const c = await addMessage(alice['Akten']!, 13, 'verloren');
  objects.delete(c['storagePath'] as string);
  const r2 = await runMailboxSnapshot(T, snapshotKeys('mailbox/alice/51.zip'), backupStore());
  assert.equal(r2.messages, r.messages - 2);
  assert.match(r2.warnings[0]!, /^1 Nachricht\(en\) nicht lesbar/);
  db.messages.splice(db.messages.indexOf(c), 1);
});

test('a run that breaks off before its index is no backup; the next run completes it and uploads only the rest', async () => {
  await addMessage(alice['Akten']!, 21, 'abbruch-a');
  await addMessage(alice['Akten']!, 22, 'abbruch-b');
  const store = backupStore();
  const keys = snapshotKeys('mailbox/alice/60.zip');
  let puts = 0;
  const failing = { ...store, io: { ...store.io, put: async (k: string, d: Buffer) => { if (++puts === 2) throw new Error('store gone'); await store.io.put(k, d); } } };
  await assert.rejects(runMailboxSnapshot(T, keys, failing, { concurrency: 1 }), /store gone/);
  assert.ok(!s3Objects.has(keys.index));
  const r = await runMailboxSnapshot(T, keys, store);
  assert.equal(r.newObjects, 1);
  assert.equal((await rowsOf(keys.index)).size, r.messages);
});

test('new backup key: everything into a new part of the store; the old backup stays readable; previous hashes are not reused', async () => {
  const store = backupStore();
  const old = snapshotKeys('mailbox/alice/60.zip').index;
  const ring = loadKeyring({ BACKUP_ENCRYPTION_KEY: 'd'.repeat(64), BACKUP_ENCRYPTION_KEYS_OLD: 'c'.repeat(64) });
  const rotated = { ...store, keyring: { current: ring.current, keys: [ring.current, ...store.keyring.keys] } };
  assert.ok((await knownFromPrevious(T, store)).size > 0);
  assert.equal((await knownFromPrevious(T, rotated)).size, 0);
  const r = await runMailboxSnapshot(T, snapshotKeys('mailbox/alice/61.zip'), rotated);
  assert.equal(r.newObjects, r.messages);
  assert.ok(storeKeys().some((k) => k.startsWith(`objects/${ring.current.id.toString('hex')}/`)));
  assert.deepEqual((await checkStore(rotated, [old, r.indexKey])).objectsMissing, 0);
  const d = mkdtempSync(join(dir, 'old-'));
  const { path } = await openSnapshot(old, rotated, d);
  addTarget('emil');
  const counts = await restorePrepared({ path, format: 'snapshot', mailboxId: 'mb-emil', mode: 'original', folderId: null, rootName: 'R' }, { maxMessageBytes: 1e7 }, undefined, undefined, rotated);
  assert.deepEqual([counts.failed, counts.imported], [0, r.messages]);
  db.mailboxes.splice(db.mailboxes.findIndex((m) => m['id'] === 'mb-emil'), 1);
  // the index of another backup under this key is refused
  await assert.rejects(snapshotHeader(path, r.indexKey), IndexFormatError);
});

test('expiry, pin, job delete and archive delete never touch objects/; the newest backup of a mailbox stays', async () => {
  const before = storeKeys();
  const at = (id: string, n: number): void => { for (const j of [jobRow(id), ...childrenOf(id)]) j['createdAt'] = day(n); };
  for (const j of jobs.rows) if (!j['scheduleId']) j['createdAt'] = day(0);
  at(first, 1);
  at(second, 2);
  const newest = await runFullBackup({ scheduleId: 's', format: 'snapshot' });
  await newest.done;
  await checksDone();
  const objectsNow = storeKeys();
  assert.ok(before.every((k) => objectsNow.includes(k)));

  const preview = await previewExpiry('s', { retentionDays: 7 }, new Date(), { since: day(0), retention: async () => null });
  const own = childrenOf(first).reduce((n, c) => n + Number(metaOf(c)['snapshotBytes']), 0);
  assert.equal(preview.runs.find((r) => r.id === first)!.expiringBytes, own, 'frees the index and pim archive, not the shared objects');
  assert.equal(preview.lastRunBytes, null);
  assert.ok(preview.growth!.dailyBytes! > 0);
  const secondMeta = childrenOf(second).map((c) => [c, c['progressMeta']] as const);
  for (const [c, meta] of secondMeta) c['progressMeta'] = { ...(meta as object), importedAt: day(3).toISOString() };
  const without = await previewExpiry('s', { retentionDays: 7 }, new Date(), { since: day(0), retention: async () => null });
  assert.ok(without.growth!.dailyBytes! < preview.growth!.dailyBytes!, 'a backup taken over from a ZIP is no daily growth');
  for (const [c, meta] of secondMeta) c['progressMeta'] = meta;

  assert.deepEqual(await setRunPin(second, { userId: 'admin', note: null }), { jobId: second });
  const firstKeys = childrenOf(first).flatMap((c) => [c['downloadUrl'] as string, ...(metaOf(c)['extraKeys'] as string[])]);
  assert.equal(firstKeys.length, 4);
  assert.equal(await expireRuns({ id: 's', name: 'x' }, { retentionDays: 7 }, new Date(), { since: day(0), redis: redis as never }), 2);
  assert.ok(firstKeys.every((k) => !s3Objects.has(k)), 'index and pim archive gone');
  assert.ok(childrenOf(first).every((c) => c['status'] === 'EXPIRED' && c['downloadUrl'] === null));
  assert.ok(childrenOf(second).every((c) => s3Objects.has(c['downloadUrl'] as string)), 'pinned');
  assert.ok(childrenOf(newest.jobId).every((c) => s3Objects.has(c['downloadUrl'] as string)), 'newest');
  assert.deepEqual(storeKeys(), objectsNow, 'after expiry');

  const [index, pim] = [childrenOf(second)[0]!['downloadUrl'] as string, (metaOf(childrenOf(second)[0]!)['extraKeys'] as string[])[0]!];
  await deleteArchive(index);
  assert.ok(!s3Objects.has(index) && !s3Objects.has(pim));
  assert.deepEqual(storeKeys(), objectsNow, 'after deleting an archive');
  const own2 = jobObjectKeys(childrenOf(second)[1]! as never); // what DELETE /jobs/:id removes
  assert.equal(own2.length, 2);
  for (const k of own2) await deleteObject(k);
  assert.ok(own2.every((k) => !s3Objects.has(k)));
  assert.deepEqual(storeKeys(), objectsNow, 'after deleting a job');
  await assert.rejects(deleteObject(objectsNow[0]!), 'an object can never be deleted by its key');
  assert.deepEqual(storeKeys(), objectsNow);
});

test('an object lost between two single-mailbox runs is reported by the check after the next run and stored again by the one after it', async () => {
  const single = async (): Promise<void> => {
    assert.equal((await (await runSingleMailboxBackup({ userId: 'alice', format: 'snapshot' })).done).status, 'COMPLETED');
    await checksDone();
  };
  await single();
  assert.ok((await knownFromPrevious(T, backupStore())).size > 0);
  const lost = objectNamer(backupKeyring().current)(sha(eml('zwei')));
  s3Objects.delete(lost);
  await single();
  assert.deepEqual([storeRuns.rows.at(-1)!['status'], storeRuns.rows.at(-1)!['objectsMissing']], ['FAILED', 1]);
  await single();
  assert.ok(s3Objects.has(lost));
  assert.equal(storeRuns.rows.at(-1)!['objectsMissing'], 0);
  // a clean check from before the newest index says nothing about it
  const check = storeRuns.rows.at(-1)!;
  const startedAt = check['startedAt'];
  check['startedAt'] = new Date((jobs.rows.filter((j) => j['format'] === 'snapshot').at(-1)!['completedAt'] as Date).getTime() - 1);
  assert.equal((await knownFromPrevious(T, backupStore())).size, 0);
  check['startedAt'] = startedAt;
});

test('client gone while the index loads, or while a message is read: the download ends, the process goes on', async () => {
  const key = jobs.rows.filter((j) => j['userId'] === 'alice' && j['downloadUrl']).at(-1)!['downloadUrl'] as string;
  let release = (): void => undefined;
  s3Hold.set(key, new Promise((r) => { release = r; }));
  const abort = new AbortController();
  s3Requests.length = 0;
  const req = fetch(`${origin}/dl?key=${encodeURIComponent(key)}`, { signal: abort.signal }).catch(() => 'aborted');
  await until(() => s3Requests.some((q) => q.key === key));
  abort.abort();
  assert.equal(await req, 'aborted');
  await until(() => dl.closed);
  release();
  s3Hold.delete(key);
  await until(() => dl.done);
  assert.equal(s3Requests.filter((q) => q.key.startsWith('objects/')).length, 0, 'nothing is read for nobody');

  const store = backupStore();
  const snap = await openSnapshot(key, store, mkdtempSync(join(dir, 'gone-')));
  // gone right after the check for it: only the listener on the archive is left
  let asked = 0;
  await assert.rejects(sendSnapshotZip(snap, null, store, Object.defineProperty(new PassThrough().destroy(), 'destroyed', { get: () => asked++ > 0 })));
  const out = new PassThrough().resume();
  const leaving = { ...store, io: { ...store.io, get: async () => { out.destroy(); await new Promise((r) => setTimeout(r, 20)); throw new Error('read stopped'); } } };
  await assert.rejects(sendSnapshotZip(snap, null, leaving, out));
  await new Promise((r) => setTimeout(r, 20)); // an error without a listener would fail this test
});

test('download: a message above the size limit of a restore is delivered', async () => {
  const key = jobs.rows.filter((j) => j['userId'] === 'alice' && j['downloadUrl']).at(-1)!;
  process.env['BACKUP_RESTORE_MAX_MESSAGE_BYTES'] = '20';
  try {
    const file = join(dir, 'large.zip');
    writeFileSync(file, Buffer.from(await (await fetch(`${origin}/dl?key=${encodeURIComponent(key['downloadUrl'] as string)}`)).arrayBuffer()));
    const zip = await openZip(file);
    assert.equal(zip.entries.filter((e) => e.name.endsWith('.eml')).length, key['messageCount']);
    await zip.close();
  } finally {
    delete process.env['BACKUP_RESTORE_MAX_MESSAGE_BYTES'];
  }
});

test('restore by key without a job: the quota is checked against the messages, not against the small index', async () => {
  const r = await runMailboxSnapshot(T, snapshotKeys('mailbox/alice/70.zip'), backupStore());
  const bob = db.users.find((u) => u['id'] === 'bob')!;
  const stored = s3Objects.get(r.indexKey)!;
  const open = (force: boolean) => openForRestore(Readable.from([stored]), backupKeyring(), r.indexKey, join(dir, 'quota.ndjson'), { mailboxId: 'mb-bob', force });
  bob['quotaBytes'] = BigInt(r.logicalBytes - 1);

  try {
    await assert.rejects(open(false), (err) => (err as { extra: Row }).extra['code'] === 'RESTORE_OVER_QUOTA');
    assert.equal((await open(true)).totals.logicalBytes, r.logicalBytes);
  } finally {
    bob['quotaBytes'] = 0n;
  }
});

test('unreadable messages: the mailbox is incomplete and the run partial; without one readable message the mailbox fails', async () => {
  const lose = async (folder: string, uid: number, subject: string): Promise<Row> => {
    const m = await addMessage(folder, uid, subject);
    objects.delete(m['storagePath'] as string);
    return m;
  };
  const lost = [await lose(alice['INBOX']!, 31, 'weg-a'), await lose(bob['INBOX']!, 31, 'weg-d')];
  const frank = addMailbox('frank', ['INBOX']);
  await lose(frank['INBOX']!, 1, 'weg-b');
  await lose(frank['INBOX']!, 2, 'weg-c');
  for (const format of ['zip', 'snapshot'] as const) {
    const run = await runFullBackup({ format });
    const outcome = await run.done;
    await checksDone();
    assert.deepEqual([outcome.status, outcome.total, outcome.failed], ['COMPLETED', 3, 3], format);
    const item = (await listRuns({}, undefined, { since: day(0) })).items.find((i) => i.id === run.jobId)!;
    assert.deepEqual([item.result, item.mailboxes, item.archives], ['partial', { total: 3, failed: 3 }, 2], format);
    assert.deepEqual(item.failures.map((f) => [f.email, f.error]).sort(), [
      ['alice@x.test', '1 Nachricht(en) nicht lesbar — nicht in dieser Sicherung'],
      ['bob@x.test', '1 Nachricht(en) nicht lesbar — nicht in dieser Sicherung'],
      ['frank@x.test', 'Keine der 2 Nachrichten ist lesbar — bitte den Mail-Speicher prüfen'],
    ], format);
    const child = childrenOf(run.jobId).find((c) => c['userId'] === 'alice')!;
    assert.equal(child['status'], 'COMPLETED');
    assert.equal((await json(await fetch(`${base}/archives/browse/folders?job=${child['id'] as string}`))).skipped, 1, format);
  }
  for (const format of ['zip', 'mbox', 'snapshot'] as const) {
    const part = await runSingleMailboxBackup({ userId: 'alice', format });
    assert.deepEqual([(await part.done).failed, jobRow(part.jobId)['status'], jobRow(part.jobId)['errorClass']], [1, 'COMPLETED', 'PARTIAL'], format);
    const none = await runSingleMailboxBackup({ userId: 'frank', format });
    assert.equal((await none.done).status, 'FAILED', format);
    await checksDone();
  }
  // the newest archive with every message stays next to the newer incomplete one
  const { keep } = await loadRuns(null);
  const kept = jobs.rows.filter((j) => keep.has(j['id'] as string) && j['userId'] === 'alice').map((j) => j['errorClass']);
  assert.deepEqual(kept.sort(), ['PARTIAL', null].sort());
  db.messages.splice(0, db.messages.length, ...db.messages.filter((m) => !lost.includes(m) && m['folderId'] !== frank['INBOX']));
  db.mailboxes.splice(db.mailboxes.findIndex((m) => m['id'] === 'mb-frank'), 1);
});

test('the job names index and pim archive before the first of them is uploaded, so a run that dies in between can be cleaned up', async () => {
  const seen: Array<{ key: string; status: unknown; keys: string[] }> = [];
  s3Put.hook = (key) => {
    if (!key.endsWith('.pim.zip.enc')) return undefined;
    const owner = jobs.rows.find((j) => jobObjectKeys(j as never).includes(key));
    seen.push({ key, status: owner?.['status'], keys: owner ? jobObjectKeys(owner as never) : [] });
    return undefined;
  };
  try {
    await (await runSingleMailboxBackup({ userId: 'alice', format: 'snapshot' })).done;
    await checksDone();
    const run = await runFullBackup({ format: 'snapshot' });
    await run.done;
    await checksDone();
    assert.equal(seen.length, 3);
    for (const s of seen) assert.deepEqual([s.status, s.keys], ['RUNNING', [s.key.replace('.pim.zip.enc', '.snap.enc'), s.key]]);
    assert.deepEqual(childrenOf(run.jobId).map((c) => [c['status'], jobObjectKeys(c as never).length]), [['COMPLETED', 2], ['COMPLETED', 2]], 'one job per mailbox');
  } finally {
    s3Put.hook = null;
  }
});

test('the job of a mailbox is marked failed by the watchdog, or deleted, during its upload: the backup counts, the other mailboxes go on', async () => {
  const during = async (act: (job: Row) => void): Promise<{ failed: number; children: Row[] }> => {
    let done = false;
    s3Put.hook = (key) => {
      const job = jobs.rows.find((j) => j['status'] === 'RUNNING' && jobObjectKeys(j as never).includes(key));
      if (job && !done) { done = true; act(job); }
      return undefined;
    };
    try {
      const run = await runFullBackup({ format: 'snapshot' });
      const { failed } = await run.done;
      await checksDone();
      return { failed, children: childrenOf(run.jobId) };
    } finally {
      s3Put.hook = null;
    }
  };
  const slow = await during((job) => { Object.assign(job, { status: 'FAILED', errorClass: 'UNKNOWN', errorMsg: 'Watchdog' }); });
  assert.deepEqual(slow.children.map((c) => [c['status'], c['errorClass'], c['errorMsg']]), [['COMPLETED', null, null], ['COMPLETED', null, null]]);
  const gone = await during((job) => { jobs.rows.splice(jobs.rows.indexOf(job as never), 1); });
  assert.deepEqual([gone.failed, gone.children.map((c) => [c['userId'], c['status']])], [1, [['bob', 'COMPLETED']]]);
});

test('an index upload that failed but was stored: neither index nor pim archive stays', async () => {
  const listed = (await listBackups('')).length;
  s3Put.hook = (key) => (key.endsWith('.snap.enc') ? 400 : undefined);
  let failed: Row;
  try {
    const run = await runSingleMailboxBackup({ userId: 'alice', format: 'snapshot' });
    assert.equal((await run.done).status, 'FAILED');
    failed = jobRow(run.jobId);
  } finally {
    s3Put.hook = null;
  }
  assert.equal((await listBackups('')).length, listed);
  const keys = jobObjectKeys(failed as never);
  assert.equal(keys.length, 2, 'the job still names them');
  assert.ok(keys.every((k) => !s3Objects.has(k)));
});

test('a full run uses one storage client; Object Lock switched on in the middle stops the mailboxes after it', async () => {
  const clients = new Set<unknown>();
  const send = S3Client.prototype.send as (...a: unknown[]) => unknown;
  (S3Client.prototype as unknown as Row)['send'] = function (this: unknown, ...a: unknown[]) {
    if (a[0] instanceof PutObjectCommand) clients.add(this);
    return send.apply(this, a);
  };
  s3Put.hook = (key) => {
    if (key.endsWith('.snap.enc') && !settings.rows.length) settings.add({ id: 'singleton', objectLockEnabled: false });
    return undefined;
  };
  try {
    assert.equal((await (await runFullBackup({ format: 'snapshot' })).done).failed, 0);
    await checksDone();
    assert.equal(clients.size, 1);
    s3Put.hook = (key) => { if (key.endsWith('.snap.enc')) settings.rows[0]!['objectLockEnabled'] = true; return undefined; };
    const run = await runFullBackup({ format: 'snapshot' });
    assert.equal((await run.done).failed, 1);
    await checksDone();
    const second = childrenOf(run.jobId)[1]!;
    assert.deepEqual([second['status'], jobObjectKeys(second as never)], ['FAILED', []]);
    assert.match(second['errorMsg'] as string, /Object Lock/);
  } finally {
    s3Put.hook = null;
    S3Client.prototype.send = send as never;
    settings.rows.length = 0;
  }
});

test('Object Lock on, but the bucket cannot lock: refused before a job exists; a scheduled run becomes a failed run; nothing is stored', async () => {
  await bucketLockState(true);
  settings.add({ id: 'singleton', objectLockEnabled: true, objectLockMode: 'GOVERNANCE', objectLockDays: 5, manualRetentionDays: null });
  const [rows, stored] = [jobs.rows.length, s3Objects.size];
  let status = 0;
  let body: Row = {};
  const res = { status: (s: number) => { status = s; return { json: (b: Row) => { body = b; } }; } };
  await assert.rejects(runFullBackup({ format: 'snapshot' }), (err) => sendSnapshotRefusal(res as never, err));
  assert.deepEqual([status, body['code']], [409, 'SNAPSHOT_OBJECT_LOCK']);
  await assert.rejects(runSingleMailboxBackup({ userId: 'alice', format: 'snapshot' }), /Object Lock/);
  assert.equal(jobs.rows.length, rows);
  for (const scope of ['full', 'user'] as const) {
    const started = (await startScheduleBackup({ id: 's2', name: 'n', cron: '0 2 * * *', scope, format: 'snapshot', targetUserId: scope === 'user' ? 'alice' : null, retentionDays: 30, enabled: true }, 'CRON'))!;
    const outcome = await started.done;
    assert.equal(outcome.status, 'FAILED');
    assert.match(outcome.errorMsg!, /Object Lock/);
    assert.equal(jobRow(started.jobId)['status'], 'FAILED');
  }
  assert.equal(s3Objects.size, stored);
  // the same settings on a bucket with Object Lock
  s3Lock.enabled = true;
  await bucketLockState(true);
  const run = await runFullBackup({ format: 'snapshot' });
  assert.deepEqual([(await run.done).status, (await run.done).failed], ['COMPLETED', 0]);
  await checksDone();
  const keys = childrenOf(run.jobId).flatMap((j) => jobObjectKeys(j as never));
  assert.ok(keys.some((k) => k.endsWith('.pim.zip.enc')));
  const nameOf = objectNamer(backupKeyring().current);
  const listed = (await Promise.all(keys.filter((k) => k.endsWith('.snap.enc')).map(rowsOf))).flatMap((m) => [...m.values()].map((r) => nameOf(r.sha256)));
  assert.ok(listed.length > 1);
  for (const key of [...keys, ...listed]) assert.ok((s3LockOf(key)?.until.getTime() ?? 0) > Date.now() + 4 * 86_400_000, key);
  s3Lock.enabled = false;
  await bucketLockState(true);
  settings.rows.length = 0;
});
