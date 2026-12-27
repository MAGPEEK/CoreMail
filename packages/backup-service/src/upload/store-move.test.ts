/**
 * All backups on the external storage: the move there and back (copy, read back, switch), what happens to writes
 * and deletes meanwhile, the restart, the clean-up of the old storage, and the storages that are no bucket.
 * Run: node --import tsx --test src/upload/store-move.test.ts  (in packages/backup-service)
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fakeRedis, jobs, resetDb, settings, type Row } from '../test-support/fake-db.js';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { s3Delete, s3Get, s3Hold, s3List, s3Modified, s3Objects, s3Put, s3Requests, s3Versions } from '../test-support/fake-s3.js';

const redis = fakeRedis();
(globalThis as unknown as Record<string, unknown>)['__backupRedis'] = redis;

const { azureTarget, externalKey, openTarget, resetTargetCache, targetId } = await import('./copy-target.js');
const { backupStoreIo, clearStoreMoved, deleteObject, ExternalStorageError, listBackups, objectSize, openBackupDownload, place, resetPlace, storeIdOf, StoreMovingError, storePlace, switchLimits, uploadToS3 } = await import('./s3.js');
const { checkTarget, TargetError } = await import('./copy-target.js');
const { claimStore } = await import('../store/lease.js');
const { seal } = await import('../store/io.js');
const { loadKeyring } = await import('../crypto/backup-crypto.js');
const { commandClient } = await import('./target-store.js');
const { BUSY_MS, cancelMove, leaveTarget, loadMove, mainView, moveIdle, startCleanup, startMove } = await import('./store-move.js');
const { storageRoom } = await import('../scheduler/storage-budget.js');

const FOLDER = { kind: 'folder', mode: 'overflow', secret: '', hostKey: '' } as const;
const fast = { settleMs: 5, waitMs: 5, retryMs: 5, pageSize: 2, target: { mounted: async () => true, allowed: () => true } };
const row = (): Row => settings.rows[0]!;
const bytes = async (s: Readable): Promise<Buffer> => { const p: Buffer[] = []; for await (const c of s) p.push(c as Buffer); return Buffer.concat(p); };
const until = async (ok: () => boolean | Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 2_000; i++) { if (await ok()) return; await new Promise((go) => setTimeout(go, 5)); }
  throw new Error('waited too long');
};

let dir = '';
const inFolder = (key: string): Promise<Buffer | null> => readFile(join(dir, key)).catch(() => null);
const readdirSafe = (path: string): Promise<string[]> => readdir(path).catch(() => []);
const toFolder = async (key: string, data: Buffer | string): Promise<void> => { await mkdir(dirname(join(dir, key)), { recursive: true }); await writeFile(join(dir, key), data); };

const ARCHIVE = 'full-backup/2026-12-01/run_1/anna_at_ex.test.zip.enc';
const OBJECTS = ['objects/ab/11/one', 'objects/ab/22/two', 'objects/ab/33/three'];

beforeEach(async () => {
  await moveIdle();
  resetDb(); resetTargetCache(); resetPlace();
  redis.keys.clear(); redis.users.clear();
  s3Objects.clear(); s3Versions.clear(); s3Modified.clear(); s3Requests.length = 0;
  Object.assign(s3List, { page: 1000, cut: false });
  s3Put.hook = null; s3Delete.hook = null; s3Get.hook = null; s3Hold.clear();
  Object.assign(switchLimits, { waitMs: 0, pollMs: 5, mirrorMs: 60_000 });
  dir = await mkdtemp(join(tmpdir(), 'store-move-'));
  process.env['BACKUP_COPY_PATH'] = dir;
  await writeFile(join(dir, '.coremail-copies'), 'checked\n');
  settings.add({ id: 'singleton', copyTarget: { ...FOLDER }, copyTargetCheck: { at: '2026-12-27T10:00:00.000Z', ok: true, write: true, read: true, delete: true }, storeId: await storeIdOf('default') });
  for (const [i, key] of OBJECTS.entries()) s3Objects.set(key, Buffer.alloc(300 + i, i + 1));
  s3Objects.set(ARCHIVE, Buffer.alloc(70_000, 7));
  s3Objects.set('store/gc-pending.enc', Buffer.from('list one'));
});

test('to a folder: everything is copied and read back, then the folder is the storage; the bucket keeps what it had', async () => {
  const before = new Map(s3Objects);
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  const m = await loadMove();
  assert.deepEqual([m?.state, m?.to, m?.copied, m?.error], ['done', 'target', 5, undefined]);
  assert.deepEqual([row()['mainOnTarget'], row()['storeId'], row()['storeMovedAt']], [true, await storeIdOf('target'), null]);
  for (const [key, data] of before) assert.ok((await inFolder(key))?.equals(data), key);
  // nothing was deleted, and nothing but the copies was written
  assert.deepEqual([...s3Objects.keys()].sort(), [...before.keys()].sort());
  assert.equal(s3Requests.filter((r) => r.method === 'DELETE' || r.method === 'PUT').length, 0);

  // from now on every part of the service reads and writes the folder
  assert.equal((await place(true)).main, 'target');
  const io = backupStoreIo();
  await io.put('objects/ab/44/four', Buffer.from('four'));
  assert.ok(!s3Objects.has('objects/ab/44/four') && (await inFolder('objects/ab/44/four'))?.toString() === 'four');
  assert.equal(await io.head('objects/ab/44/four'), 4);
  assert.equal(await io.head('objects/ab/99/none'), null);
  assert.equal((await io.get(OBJECTS[1]!)).length, 301);
  const listed: string[] = [];
  for await (const o of io.list('objects/')) listed.push(o.key);
  assert.deepEqual(listed, [...OBJECTS, 'objects/ab/44/four']);
  await toFolder('mailbox/2026-12-01/u1/s1.snap.enc', 'index');
  assert.deepEqual(await io.indexKeys(), ['mailbox/2026-12-01/u1/s1.snap.enc']);
  assert.deepEqual((await listBackups('full-backup')).map((b) => [b.key, b.size]), [[ARCHIVE, 70_000]]);

  const file = join(dir, '..', `plain-${Date.now()}.zip`);
  await writeFile(file, 'a zip, encrypted on its way');
  const stored = await uploadToS3(file, 'full-backup/2026-12-02/run_2/bert_at_ex.test.zip');
  assert.ok(!s3Objects.has(stored.key) && (await stat(join(dir, stored.key))).size > 27);
  assert.equal((await bytes((await openBackupDownload(stored.key)).stream)).toString(), 'a zip, encrypted on its way');
  await deleteObject(stored.key);
  assert.equal(await objectSize(stored.key), null);

  // the size of the storage is that of the folder now, and no copy is sent "out" any more
  jobs.add({ id: 'snap', scope: 'full', format: 'snapshot', status: 'COMPLETED', logicalBytes: 1000n, sizeBytes: 500n });
  const room = await storageRoom();
  assert.deepEqual([room.detection.source, room.external?.next, (room.detection.freeBytes ?? 0) > 0], ['volume', false, true]);
});

test('while it copies: what is written meanwhile follows, a delete reaches both storages, and the switch waits for a running backup', async () => {
  jobs.add({ id: 'run', status: 'RUNNING' });
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await until(async () => (await loadMove())?.waiting === true);
  assert.equal((await place(true)).dest, 'target');
  assert.equal(row()['mainOnTarget'], undefined);

  // a backup still writes to the bucket, and a retention delete must not leave its copy in the folder
  await backupStoreIo().put('objects/ab/55/late', Buffer.from('late'));
  assert.ok(s3Objects.has('objects/ab/55/late'));
  assert.ok(await inFolder(ARCHIVE));
  await deleteObject(ARCHIVE);
  assert.ok(!s3Objects.has(ARCHIVE) && !(await inFolder(ARCHIVE)));
  // the work lists are rewritten in place, here with the same size
  s3Objects.set('store/gc-pending.enc', Buffer.from('list two'));

  jobs.rows.length = 0;
  await moveIdle();
  assert.equal((await loadMove())?.state, 'done');
  assert.equal((await inFolder('objects/ab/55/late'))?.toString(), 'late');
  assert.equal((await inFolder('store/gc-pending.enc'))?.toString(), 'list two');
  assert.equal(await inFolder(ARCHIVE), null);
});

test('the switch itself: writes are refused, and one that ends after it fails instead of counting', async () => {
  const io = backupStoreIo();
  row()['storeMove'] = { id: 'm1', to: 'target', state: 'pausing' };
  resetPlace();
  await assert.rejects(io.put('objects/ab/66/x', Buffer.from('x')), StoreMovingError);
  await assert.rejects(deleteObject(ARCHIVE), StoreMovingError);
  const file = join(dir, '..', `plain-${Date.now()}.zip`);
  await writeFile(file, 'zip');
  await assert.rejects(uploadToS3(file, 'full-backup/2026-12-02/run_2/bert_at_ex.test.zip'), StoreMovingError);
  assert.ok(!s3Objects.has('objects/ab/66/x') && s3Objects.has(ARCHIVE));

  // the storage is switched while the upload is on its way: the object lies on the old one, and the caller is told
  row()['storeMove'] = {};
  resetPlace();
  s3Put.hook = () => { row()['mainOnTarget'] = true; resetPlace(); return undefined; };
  await assert.rejects(io.put('objects/ab/77/y', Buffer.from('y')), StoreMovingError);
});

test('a restart goes on behind the stored place and reads back what the broken pass may have written', async () => {
  // pass 2 ended in the page up to objects/ab/22/two: its copy is there in full size, but was never read back
  Object.assign(s3List, { page: 2 });
  for (const key of OBJECTS) await toFolder(key, Buffer.alloc(s3Objects.get(key)!.length, 9));
  row()['storeMove'] = { id: 'm1', to: 'target', state: 'copying', pass: 2, cursor: ARCHIVE, until: OBJECTS[1], seen: 1, copied: 1, bytes: 70_000, startedAt: '2026-12-27T10:00:00.000Z', updatedAt: '2026-12-27T10:00:00.000Z', by: 'admin' };
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.equal((await loadMove())?.state, 'done');
  // nothing before the stored place was asked for again in that pass …
  assert.ok((await inFolder(OBJECTS[0]!))?.equals(s3Objects.get(OBJECTS[0]!)!));
  assert.ok((await inFolder(OBJECTS[1]!))?.equals(s3Objects.get(OBJECTS[1]!)!));
  // … and what lay behind the page in work was taken as copied, as in every later pass
  assert.equal((await inFolder(OBJECTS[2]!))?.[0], 9);
});

test('a copy that does not read back as it was read stops the move; nothing is switched, and it goes on when asked', async () => {
  row()['mainOnTarget'] = true;
  row()['storeId'] = await storeIdOf('target');
  resetPlace();
  s3Objects.clear();
  await toFolder(OBJECTS[0]!, 'the object');
  // the bucket stores something else than it was sent
  s3Put.hook = (key) => { queueMicrotask(() => s3Objects.set(key, Buffer.from('not it at all'))); return undefined; };
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await moveIdle();
  const failed = await loadMove();
  // the card names no key (a key holds the address of a mailbox); the log does
  assert.deepEqual([failed?.state, failed?.error], ['failed', 'Eine Kopie stimmt nicht mit dem Original überein. Welche, steht im Protokoll des Sicherungsdienstes.']);
  assert.ok(!s3Objects.has(OBJECTS[0]!), 'the wrong copy is gone');
  // what is deleted while the move stands still is deleted at its destination too, so nothing comes back when it goes on
  assert.deepEqual([row()['mainOnTarget'], (await place(true)).dest], [true, 'default']);

  s3Put.hook = null;
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await moveIdle();
  assert.deepEqual([(await loadMove())?.state, row()['mainOnTarget'], row()['storeId']], ['done', false, await storeIdOf('default')]);
  assert.equal(s3Objects.get(OBJECTS[0]!)?.toString(), 'the object');
});

test('the old storage is cleared only when asked: what the storage in use holds as well, nothing else', async () => {
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.equal((await loadMove())?.state, 'done');
  assert.equal(s3Objects.size, 5);

  // written to the bucket by something else since: it is not on the folder, so it stays
  s3Objects.set('objects/ab/88/only-here', Buffer.from('only here'));
  // a backup the database knows is missing at the folder: nothing is cleared while that is so
  jobs.add({ id: 'known', scope: 'full', status: 'COMPLETED', downloadUrl: ARCHIVE });
  const { rename } = await import('node:fs/promises');
  await rename(join(dir, ARCHIVE), join(dir, 'lost'));
  assert.equal(await startCleanup('admin', fast), 'ok');
  await moveIdle();
  assert.deepEqual([(await loadMove())?.cleanup?.state, (await loadMove())?.cleanup?.deleted, s3Objects.size], ['failed', 0, 6]);
  await rename(join(dir, 'lost'), join(dir, ARCHIVE));
  // an archive that expired since the switch is gone at the folder: its copy at the old storage goes as well
  s3Objects.set('full-backup/2026-11-01/run_0/old.zip.enc', Buffer.from('expired since'));
  // the address book beside the archive is named by its job and missing at the folder: the last copy stays
  const PIM = 'full-backup/2026-12-01/run_1/anna_at_ex.test.pim.zip.enc';
  jobs.rows.find((j) => j['id'] === 'known')!['progressMeta'] = { extraKeys: [PIM] };
  s3Objects.set(PIM, Buffer.from('address book'));
  // an archive the folder holds cut off: the whole one stays
  s3Objects.set('mailbox/x/1.zip.enc', Buffer.from('the whole archive'));
  await toFolder('mailbox/x/1.zip.enc', 'the who');
  assert.equal(await startCleanup('admin', fast), 'ok');
  await moveIdle();
  const c = (await loadMove())?.cleanup;
  assert.deepEqual([c?.state, c?.deleted, c?.kept, c?.error], ['done', 6, 3, undefined]);
  assert.deepEqual([...s3Objects.keys()].sort(), [PIM, 'mailbox/x/1.zip.enc', 'objects/ab/88/only-here']);
  for (const key of [...OBJECTS, ARCHIVE]) assert.ok(await inFolder(key), key);
});

test('the external storage is the bucket of the backups under another name: nothing moves, so nothing can be cleared', async (t) => {
  // what is written to the one shows at the other
  const get = s3Objects.get.bind(s3Objects);
  s3Objects.get = ((key: string) => (key.endsWith('.same') ? Buffer.from('coremail') : get(key))) as typeof s3Objects.get;
  t.after(() => { s3Objects.get = get; });
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: false, code: 'STORE_MOVE_ONE_PLACE' });
  assert.equal(await loadMove(), null);
  assert.equal((await readdirSafe(join(dir, 'check'))).length, 0); // the check object is gone again
});

test('an object repaired in place during the move (same key, same size) arrives as it is now', async () => {
  jobs.add({ id: 'run', scope: 'full', status: 'RUNNING' });
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await until(async () => (await loadMove())?.waiting === true);
  assert.ok((await inFolder(OBJECTS[0]!))?.equals(Buffer.alloc(300, 1)));
  s3Objects.set(OBJECTS[0]!, Buffer.alloc(300, 9));
  s3Modified.set(OBJECTS[0]!, new Date());
  jobs.rows.find((j) => j['id'] === 'run')!['status'] = 'COMPLETED';
  await moveIdle();
  assert.equal((await loadMove())?.state, 'done');
  assert.ok((await inFolder(OBJECTS[0]!))?.equals(Buffer.alloc(300, 9)));
});

test('files of others in a shared bucket or folder are neither read, moved nor deleted, and the move names them', async () => {
  s3Objects.set('photos/a.jpg', Buffer.from('theirs'));
  await toFolder('docs/x.txt', 'theirs too');
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.deepEqual([(await loadMove())?.state, (await loadMove())?.others, await inFolder('photos/a.jpg')], ['done', ['photos/'], null]);
  assert.ok(!s3Requests.some((r) => r.key.startsWith('photos/')), 'nothing of others is asked for');
  assert.equal(await startCleanup('admin', fast), 'ok');
  await moveIdle();
  assert.deepEqual([(await loadMove())?.cleanup?.state, s3Objects.has('photos/a.jpg'), s3Objects.has(OBJECTS[0]!)], ['done', true, false]);
  // the way back leaves the files of the folder's other users where they are
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await moveIdle();
  assert.deepEqual([(await loadMove())?.state, (await loadMove())?.others, s3Objects.has('docs/x.txt'), s3Objects.has(OBJECTS[0]!)], ['done', ['docs/'], false, true]);
  assert.equal(await startCleanup('admin', fast), 'ok');
  await moveIdle();
  assert.deepEqual([(await loadMove())?.cleanup?.state, (await inFolder('docs/x.txt'))?.toString(), await inFolder(OBJECTS[0]!)], ['done', 'theirs too', null]);
});

test('clearing works on the two storages of the switch only: an external storage set up since is never "the old one"', async () => {
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await moveIdle();
  assert.equal((await loadMove())?.state, 'done');
  // another folder becomes the external storage, with a mirror of the backups someone keeps there
  const first = dir;
  dir = await mkdtemp(join(tmpdir(), 'store-move-other-'));
  process.env['BACKUP_COPY_PATH'] = dir;
  await writeFile(join(dir, '.coremail-copies'), 'checked\n');
  for (const key of OBJECTS) await toFolder(key, s3Objects.get(key)!);
  resetTargetCache();
  assert.equal(await startCleanup('admin', fast), 'ok');
  await moveIdle();
  const c = (await loadMove())?.cleanup;
  assert.deepEqual([c?.state, c?.deleted, /nicht mehr die des Umzugs/.test(c?.error ?? '')], ['failed', 0, true]);
  for (const key of OBJECTS) assert.ok(await inFolder(key), key);
  assert.ok(await readFile(join(first, OBJECTS[0]!)));
});

test('the switch refuses writes for a limited time only: a last pass that takes longer is broken off, backups run on, and it is tried again', async () => {
  jobs.add({ id: 'run', scope: 'full', status: 'RUNNING' });
  assert.deepEqual(await startMove('target', 'admin', { ...fast, pauseMs: 60 }), { ok: true });
  await until(async () => (await loadMove())?.waiting === true);
  // the work list is read again in every pass: its download stands still during the switch
  const list = 'store/gc-pending.enc';
  s3Objects.set(list, Buffer.alloc(100, 3));
  let release = (): void => undefined;
  const gate = new Promise<void>((go) => { release = go; });
  s3Get.hook = (key) => { if (key === list && (row()['storeMove'] as Row | undefined)?.['state'] === 'pausing') s3Hold.set(key, gate); return undefined; };
  jobs.rows.find((j) => j['id'] === 'run')!['status'] = 'COMPLETED';
  await until(() => s3Hold.has(list));
  await until(async () => (await loadMove())?.state === 'copying');
  // writes are let in again although the last pass still hangs, and nothing was switched
  assert.deepEqual([row()['mainOnTarget'], (await place(true)).pausing], [undefined, false]);
  await backupStoreIo().put('objects/ab/66/six', Buffer.from('six'));
  s3Get.hook = null;
  s3Hold.clear();
  release();
  await moveIdle();
  const m = await loadMove();
  assert.deepEqual([m?.state, m?.pauses, row()['mainOnTarget'], (await inFolder('objects/ab/66/six'))?.toString()], ['done', 1, true, 'six']);
});

test('a last pass that hangs for good: the store is free for backups at once, and the move stops instead of waiting', async () => {
  jobs.add({ id: 'run', scope: 'full', status: 'RUNNING' });
  assert.deepEqual(await startMove('target', 'admin', { ...fast, pauseMs: 60, hangMs: 400 }), { ok: true });
  await until(async () => (await loadMove())?.waiting === true);
  const list = 'store/gc-pending.enc';
  let release = (): void => undefined;
  const gate = new Promise<void>((go) => { release = go; });
  s3Get.hook = (key) => { if (key === list && (row()['storeMove'] as Row | undefined)?.['state'] === 'pausing') s3Hold.set(key, gate); return undefined; };
  jobs.rows.find((j) => j['id'] === 'run')!['status'] = 'COMPLETED';
  await until(() => s3Hold.has(list));
  await until(async () => (await loadMove())?.state === 'copying');
  // the request still hangs, yet an incremental backup gets the store (without the fix the lock stays until the hang ends)
  const mine = await Promise.race([claimStore(), new Promise<null>((go) => setTimeout(() => go(null), 200))]);
  assert.ok(mine, 'the lock of the store is free while the broken-off pass still hangs');
  await mine.release();
  await until(async () => (await loadMove())?.state === 'failed');
  assert.match((await loadMove())!.error!, /antwortet nicht mehr/);
  assert.deepEqual([row()['mainOnTarget'], (await place(true)).pausing], [undefined, false]);
  // when the request comes back after all, the pass it belongs to writes and stores nothing more
  const puts = s3Requests.length;
  s3Get.hook = null; s3Hold.clear(); release();
  await moveIdle();
  await new Promise((go) => setTimeout(go, 50));
  assert.deepEqual([(await loadMove())?.state, s3Requests.slice(puts).filter((r) => r.method === 'PUT').length], ['failed', 0]);
});

test('a delete that gets no answer at the other storage of a move ends with a time limit', async () => {
  row()['mainOnTarget'] = true;
  row()['storeId'] = await storeIdOf('target');
  row()['storeMove'] = { id: 'm1', to: 'default', state: 'copying', pass: 2, cursor: null, until: null };
  resetPlace();
  await toFolder(ARCHIVE, 'archive');
  switchLimits.mirrorMs = 40;
  let release = (): void => undefined;
  s3Hold.set(`DELETE ${ARCHIVE}`, new Promise<void>((go) => { release = go; }));
  await assert.rejects(deleteObject(ARCHIVE), /antwortet nicht/);
  release();
  row()['storeMove'] = {};
});

test('one of the two storages is another one when the move goes on: nothing is switched', async () => {
  // the address of the storage the backups are read from changed (or the external one was set up anew) since the start
  for (const pinned of [{ src: 'another-storage' }, { dst: 'another-storage' }]) {
    row()['storeMove'] = { id: 'm1', to: 'target', state: 'copying', pass: 2, cursor: null, until: null, seen: 0, copied: 0, bytes: 0, startedAt: '2026-12-27T10:00:00.000Z', updatedAt: '2026-12-27T10:00:00.000Z', by: 'admin', dst: await storeIdOf('target'), src: await storeIdOf('default'), ...pinned };
    resetPlace();
    assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
    await moveIdle();
    const m = await loadMove();
    assert.deepEqual([m?.state, m?.error, row()['mainOnTarget'] ?? false], ['failed', 'Ein Speicher des Umzugs wurde währenddessen geändert. Es wurde nicht umgeschaltet.', false]);
  }
  // a new move notes both
  row()['storeMove'] = {};
  resetPlace();
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  const done = await loadMove();
  assert.deepEqual([done?.state, done?.dst, done?.src], ['done', await storeIdOf('target'), await storeIdOf('default')]);
});

test('a storage that came back empty lists nothing to copy: without the known backups at the new one nothing is switched', async () => {
  jobs.add({ id: 'known', scope: 'full', status: 'COMPLETED', downloadUrl: ARCHIVE });
  s3Objects.clear();
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  const m = await loadMove();
  assert.deepEqual([m?.state, row()['mainOnTarget'] ?? false, row()['storeMovedAt'] ?? null], ['failed', false, null]);
  assert.match(m!.error!, /^Am neuen Speicher fehlen 1 Sicherungen/);
});

test('what was changed in place while a pass was broken off is compared again: only a pass that ran to its end moves the window', async () => {
  // pass 2 ran to its end three hours ago; pass 3 began a minute ago and was broken off before it reached the object
  const ago = (min: number): string => new Date(Date.now() - min * 60_000).toISOString();
  for (const key of [...OBJECTS, ARCHIVE, 'store/gc-pending.enc']) { await toFolder(key, s3Objects.get(key)!); s3Modified.set(key, new Date(Date.now() - 86_400_000)); }
  // repaired in place 90 minutes ago: same key, same size, other content than the copy
  s3Objects.set(OBJECTS[2]!, Buffer.alloc(302, 9));
  s3Modified.set(OBJECTS[2]!, new Date(Date.now() - 90 * 60_000));
  row()['storeMove'] = { id: 'm1', to: 'target', state: 'copying', pass: 3, cursor: null, until: null, seen: 0, copied: 0, bytes: 0, startedAt: ago(600), prevAt: ago(180), passAt: ago(1), updatedAt: ago(1), by: 'admin' };
  resetPlace();
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.deepEqual([(await loadMove())?.state, (await inFolder(OBJECTS[2]!))?.[0]], ['done', 9]);
});

test('a folder that is not the share: while the backups lie there or move there, no check makes it pass by writing the marker', async () => {
  const mounted = { mounted: async () => true }; // in a container the path is always a mount of its own
  await rm(join(dir, '.coremail-copies'));
  await assert.rejects(checkTarget({ ...FOLDER }, process.env, { ...mounted, inUse: true }), (err: unknown) => err instanceof TargetError && err.reason === 'not-mounted');
  assert.equal(await inFolder('.coremail-copies'), null, 'the marker is not written');
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: false, code: 'STORE_MOVE_CHECK' });
  assert.equal(await inFolder('.coremail-copies'), null);
  // setting it up (nothing lies there yet) writes the marker; a check while in use keeps it as it is
  await checkTarget({ ...FOLDER }, process.env, mounted);
  assert.ok(await inFolder('.coremail-copies'));
  await writeFile(join(dir, '.coremail-copies'), 'mine\n');
  await checkTarget({ ...FOLDER }, process.env, { ...mounted, inUse: true });
  assert.equal((await inFolder('.coremail-copies'))?.toString(), 'mine\n');
});

test('backups of another installation: a destination that holds them is refused; its objects in a shared bucket are neither moved nor cleared', async () => {
  const theirs = `objects/${'0'.repeat(16)}/ab/ab${'c'.repeat(62)}`;
  await toFolder(theirs, 'their object');
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: false, code: 'STORE_MOVE_FOREIGN' });
  await rm(join(dir, 'objects'), { recursive: true });
  // an archive under one of our prefixes, sealed with a key this installation does not have
  const other = loadKeyring({ BACKUP_ENCRYPTION_KEY: 'd'.repeat(64) }).current;
  await toFolder('mailbox/x/1.zip.enc', await seal(Buffer.from('their archive'), other));
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: false, code: 'STORE_MOVE_FOREIGN' });
  assert.equal(await loadMove(), null);
  await rm(join(dir, 'mailbox'), { recursive: true });
  // in the bucket the backups leave: it stays where it is, through the move and the clearing
  s3Objects.set(theirs, Buffer.from('their object'));
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.equal(await inFolder(theirs), null);
  // the card names what stayed
  assert.deepEqual([(await loadMove())?.others, (await loadMove())?.was], [[`objects/${'0'.repeat(16)}/`], ['0'.repeat(16)]]);
  // a storage another installation keeps data on is never cleared: its archives cannot be told from expired ones of ours
  const held = s3Objects.size;
  assert.equal(await startCleanup('admin', fast), 'shared');
  assert.deepEqual([(await loadMove())?.cleanup, s3Objects.size], [undefined, held]);
  // their data does not stand in the way of the way back to that bucket, also after that way back was stopped once
  jobs.add({ id: 'run', status: 'RUNNING' }); // the move waits for it, so it can be stopped
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await until(async () => (await loadMove())?.waiting === true);
  assert.equal(await cancelMove(), 'ok');
  await moveIdle();
  jobs.rows.splice(jobs.rows.findIndex((j) => j['id'] === 'run'), 1);
  assert.equal(await loadMove(), null);
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await moveIdle();
  assert.equal((await loadMove())?.state, 'done');
});

/** An incremental backup under a key of this installation that is not configured any more: its index, one object, its job. */
const oldKeyBackup = async (put: (key: string, data: Buffer) => unknown): Promise<{ id: string; object: string; index: string }> => {
  const old = loadKeyring({ BACKUP_ENCRYPTION_KEY: 'd'.repeat(64) }).current;
  const id = old.id.toString('hex');
  const b = { id, object: `objects/${id}/ab/ab${'c'.repeat(62)}`, index: 'mailbox/anna/1.snap.enc' };
  await put(b.object, Buffer.from('a mail of the old backup'));
  await put(b.index, await seal(Buffer.from('index of the old backup'), old));
  jobs.add({ id: 'old-key', scope: 'user', format: 'snapshot', status: 'COMPLETED', downloadUrl: b.index, createdAt: new Date(Date.now() - 86_400_000) });
  return b;
};

test('the key was replaced while all backups lay in a mounted folder: the way back takes the objects of the old key along', async () => {
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.equal(await startCleanup('admin', fast), 'ok');
  await moveIdle();
  // made in the folder under the key of then; a move of an earlier version noted no keys
  const b = await oldKeyBackup(toFolder);
  (row()['storeMove'] as Record<string, unknown>)['ids'] = [];
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await moveIdle();
  const m = await loadMove();
  assert.deepEqual([m?.state, m?.others, m?.ids?.includes(b.id), s3Objects.get(b.object)?.toString()], ['done', [], true, 'a mail of the old backup']);
  assert.equal(await startCleanup('admin', fast), 'ok');
  await moveIdle();
  assert.deepEqual([(await loadMove())?.cleanup?.kept, await inFolder(b.object), s3Objects.has(b.index), s3Objects.has(b.object)], [0, null, true, true]);
});

test('the key is replaced while a move stands still: going on asks for the keys again and splits no backup', async () => {
  // the first object never arrives: the move stops
  s3Get.hook = (key) => (key === OBJECTS[0] ? 500 : undefined);
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.equal((await loadMove())?.state, 'failed');
  s3Get.hook = null;
  // meanwhile: a backup under a key that is not configured (any more), unknown to the move so far
  const b = await oldKeyBackup((key, data) => s3Objects.set(key, data));
  assert.equal((await loadMove())?.ids?.includes(b.id), false);
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  const m = await loadMove();
  assert.deepEqual([m?.state, m?.ids?.includes(b.id), m?.others, (await inFolder(b.object))?.toString()], ['done', true, [], 'a mail of the old backup']);
  // stopping a move keeps what it knew of the keys
  jobs.add({ id: 'run', status: 'RUNNING' });
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await until(async () => (await loadMove())?.waiting === true);
  assert.equal(await cancelMove(), 'ok');
  await moveIdle();
  assert.equal((row()['storeMove'] as { ids: string[] }).ids.includes(b.id), true);
});

test('back to the external storage after it was given up: its backups under an older key are found there and are no reason to refuse', async () => {
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  const b = await oldKeyBackup(toFolder);
  await rm(join(dir, '.coremail-copies'));
  assert.equal(await leaveTarget(), 'ok');
  // the storage is back; the note is taken back and the move starts at once. Nothing noted the old key: only the index at the external storage names it
  await writeFile(join(dir, '.coremail-copies'), 'checked\n');
  row()['storeMove'] = {};
  await clearStoreMoved();
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  const m = await loadMove();
  assert.deepEqual([m?.state, m?.ids?.includes(b.id), (await inFolder(b.object))?.toString()], ['done', true, 'a mail of the old backup']);
});

test('backups made under an earlier key of this installation are not split: their objects move with their index, are cleared with it, and the way back stays open', async () => {
  // BACKUP_ENCRYPTION_KEY was replaced since; the incremental backup from before is still listed
  const old = loadKeyring({ BACKUP_ENCRYPTION_KEY: 'd'.repeat(64) }).current;
  const id = old.id.toString('hex');
  const object = `objects/${id}/ab/ab${'c'.repeat(62)}`;
  const index = 'mailbox/anna/1.snap.enc';
  s3Objects.set(object, Buffer.from('a mail of the old backup'));
  s3Objects.set(index, await seal(Buffer.from('index of the old backup'), old));
  jobs.add({ id: 'old-key', scope: 'user', format: 'snapshot', status: 'COMPLETED', downloadUrl: index, createdAt: new Date(Date.now() - 86_400_000) });
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  let m = await loadMove();
  assert.deepEqual([m?.state, m?.ids?.includes(id), m?.was, m?.others], ['done', true, [], []]);
  assert.equal((await inFolder(object))?.toString(), 'a mail of the old backup');
  assert.ok(await inFolder(index));
  assert.equal(await startCleanup('admin', fast), 'ok');
  await moveIdle();
  m = await loadMove();
  assert.deepEqual([m?.cleanup?.state, m?.cleanup?.kept, s3Objects.size], ['done', 0, 0]);
  // the way back, also when that backup has expired meanwhile and nothing but the note of the move knows the key
  jobs.rows.find((j) => j['id'] === 'old-key')!['status'] = 'EXPIRED';
  await rm(join(dir, index));
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await moveIdle();
  assert.deepEqual([(await loadMove())?.state, s3Objects.get(object)?.toString()], ['done', 'a mail of the old backup']);
});

test('the external storage is gone for good: the previous storage is used again without the backups there, which stay listed and never expire', async () => {
  jobs.add({ id: 'old', scope: 'full', status: 'COMPLETED', downloadUrl: ARCHIVE, createdAt: new Date(Date.now() - 86_400_000) });
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.equal((await place(true)).main, 'target');
  // while it answers there is a better way: move back
  assert.equal(await leaveTarget(), 'answers');
  await rm(join(dir, '.coremail-copies')); // the share is gone
  // not beside a backup that runs; one that has hung on the dead storage for hours does not block the way out
  jobs.add({ id: 'run', scope: 'full', status: 'RUNNING', createdAt: new Date() });
  assert.equal(await leaveTarget(), 'busy');
  // a long run that still makes progress counts, however long ago it began; one without progress for an hour does not
  const run = jobs.rows.find((j) => j['id'] === 'run')!;
  run['createdAt'] = new Date(Date.now() - 5 * BUSY_MS);
  run['progressMeta'] = { progressAt: new Date(Date.now() - 60_000).toISOString() };
  assert.equal(await leaveTarget(), 'busy');
  run['progressMeta'] = { heartbeatAt: new Date().toISOString(), progressAt: new Date(Date.now() - 2 * BUSY_MS).toISOString() };
  await assert.rejects(backupStoreIo().put('objects/ab/66/x', Buffer.from('x')), ExternalStorageError);
  const before = (await readdirSafe(join(dir, 'objects', 'ab'))).length;
  assert.equal(await leaveTarget(), 'ok');
  assert.deepEqual([(await place(true)).main, row()['storeId'], await loadMove(), await storePlace()], ['default', await storeIdOf('default'), null, 'moved']);
  assert.ok((row()['storeMovedAt'] as Date).getTime() > Date.now() - 5_000);
  // new backups go to the bucket; nothing was deleted at the folder
  await backupStoreIo().put('objects/ab/66/x', Buffer.from('x'));
  assert.ok(s3Objects.has('objects/ab/66/x'));
  assert.equal((await readdirSafe(join(dir, 'objects', 'ab'))).length, before);
  assert.equal(await leaveTarget(), 'none');
  await clearStoreMoved(); // what this process remembers, for the tests that follow
});

test('a backup that starts during the switch waits for its end; a database that is away for a moment does not fail a stored upload', async () => {
  const io = backupStoreIo();
  switchLimits.waitMs = 5_000;
  row()['storeMove'] = { id: 'm1', to: 'target', state: 'pausing' };
  resetPlace();
  const put = io.put('objects/ab/66/x', Buffer.from('x'));
  await new Promise((go) => setTimeout(go, 40));
  assert.ok(!s3Objects.has('objects/ab/66/x'), 'nothing is written during the switch');
  row()['storeMove'] = {};
  await put;
  assert.ok(s3Objects.has('objects/ab/66/x'));

  const api = settings.api as unknown as Record<string, (a: unknown) => Promise<unknown>>;
  const find = api['findUnique']!;
  let down = 0;
  s3Put.hook = () => { down = 2; resetPlace(); return undefined; };
  api['findUnique'] = async (a) => { if (down-- > 0) throw new Error('database away'); return find(a); };
  try {
    await io.put('objects/ab/77/y', Buffer.from('y'));
  } finally {
    api['findUnique'] = find;
  }
  assert.ok(s3Objects.has('objects/ab/77/y'));
});

test('a switch that fails again and again gives up instead of refusing writes for ever', async () => {
  // copying works every time; only the last pass of the switch fails
  s3Get.hook = (key) => (key === 'store/gc-pending.enc' && (row()['storeMove'] as Row | undefined)?.['state'] === 'pausing' ? 403 : undefined);
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.deepEqual([(await loadMove())?.state, row()['mainOnTarget'], (await place(true)).pausing], ['failed', undefined, false]);
});

test('a process that lost the move to another one stores nothing for it any more, and a switch whose answer was lost is not copied over', async () => {
  jobs.add({ id: 'run', scope: 'full', status: 'RUNNING' });
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await until(async () => (await loadMove())?.waiting === true);
  // another process took the move over: it has a new id
  (row()['storeMove'] as Row)['id'] = 'taken-over';
  jobs.rows.length = 0;
  await moveIdle();
  assert.deepEqual([(await loadMove())?.id, (await loadMove())?.state, row()['mainOnTarget']], ['taken-over', 'copying', undefined]);

  // the switch is stored, the move still says copying: it is finished, not run again
  Object.assign(row(), { mainOnTarget: true, storeId: await storeIdOf('target') });
  resetPlace();
  s3Objects.set(OBJECTS[0]!, Buffer.alloc(300, 5)); // the bucket is the old storage now: nothing of it goes over the new one
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.deepEqual([(await loadMove())?.state, (await inFolder(OBJECTS[0]!))?.[0]], ['done', 1]);
});

test('an object that is listed but cannot be read stops the move instead of being passed over', async (t) => {
  s3Get.hook = (key) => (key === OBJECTS[0] ? 404 : undefined);
  t.after(() => { s3Get.hook = null; });
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  const m = await loadMove();
  assert.deepEqual([m?.state, m?.error, row()['mainOnTarget'] ?? false], ['failed', 'Ein Objekt ist am Speicher gelistet, lässt sich aber nicht lesen. Welches, steht im Protokoll des Sicherungsdienstes.', false]);
});

test('a failed copy stops the page: nothing goes on copying behind a pass that ended', async () => {
  row()['mainOnTarget'] = true;
  row()['storeId'] = await storeIdOf('target');
  resetPlace();
  s3Objects.clear();
  for (let i = 0; i < 40; i++) await toFolder(`objects/ab/${String(i).padStart(2, '0')}/x`, `object ${i}`);
  s3Put.hook = (key) => (key.startsWith('objects/') ? 403 : undefined);
  assert.deepEqual(await startMove('default', 'admin', { ...fast, pageSize: 50 }), { ok: true });
  await moveIdle();
  assert.equal((await loadMove())?.state, 'failed');
  // three tries, six copies at a time: not forty each
  const puts = s3Requests.filter((r) => r.method === 'PUT' && r.key.startsWith('objects/')).length;
  assert.ok(puts <= 18, String(puts));
});

test('before a move: the storage is checked now, must have the room where it tells, and an unreachable one never gets a backup of the other', async () => {
  // the share is gone since it was set up
  assert.deepEqual(await startMove('target', 'admin', { ...fast, target: { mounted: async () => false } }), { ok: false, code: 'STORE_MOVE_CHECK' });
  // more backups than the folder has room for
  jobs.add({ id: 'big', scope: 'full', format: 'snapshot', status: 'COMPLETED', logicalBytes: 1000n, downloadUrl: ARCHIVE, sizeBytes: 10n ** 18n });
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: false, code: 'STORE_MOVE_SPACE' });
  jobs.rows.length = 0;
  assert.deepEqual(await startMove('target', 'admin', fast), { ok: true });
  await moveIdle();
  assert.equal((await loadMove())?.state, 'done');

  // all backups lie on the folder, and the share is not mounted: a backup fails with that said, and the bucket gets nothing
  const { rm } = await import('node:fs/promises');
  await rm(join(dir, '.coremail-copies'));
  const before = s3Requests.length;
  await assert.rejects(backupStoreIo().put('objects/ab/77/seven', Buffer.from('seven')), (err: Error) => err instanceof ExternalStorageError && /Externer Speicher: .*mounted/.test(err.message));
  const file = join(dir, '..', `plain-${Date.now()}.zip`);
  await writeFile(file, 'a zip');
  await assert.rejects(uploadToS3(file, 'full-backup/2026-12-03/run_3/x.zip'), ExternalStorageError);
  assert.deepEqual([s3Requests.length, s3Objects.has('objects/ab/77/seven')], [before, false]);
});

test('a folder: two writers of one key never share a half-written file, and a share that hangs ends with the time limit of the request', async () => {
  const t = openTarget({ ...FOLDER });
  const slow = new PassThrough();
  const first = t.put('objects/ab/11/same', slow);
  slow.write(Buffer.alloc(10, 1));
  await t.put('objects/ab/11/same', Readable.from([Buffer.alloc(50_000, 2)]));
  slow.end(Buffer.alloc(49_990, 1));
  await first;
  const stored = (await inFolder('objects/ab/11/same'))!;
  assert.ok(stored.length === 50_000 && stored.every((b) => b === 1));
  assert.deepEqual(await readdirSafe(join(dir, 'objects/ab/11')), ['same']);

  // the unfinished upload of a monthly copy after a crash: the job names it <key>.part, it was written as <key>.<random>.part
  const copy = 'full-backup/2026-12-01/run_1.ext.abc/anna.zip.enc';
  await toFolder(`${copy}.0123456789ab.part`, 'half');
  await toFolder(`${copy}.index.enc`, 'another file of the run');
  await t.delete(`${copy}.part`);
  assert.deepEqual(await readdirSafe(join(dir, dirname(copy))), ['anna.zip.enc.index.enc']);

  const hangs = commandClient({ ...t, head: () => new Promise(() => undefined) } as never);
  await assert.rejects(hangs.send(new HeadObjectCommand({ Bucket: '', Key: 'x' }), { abortSignal: AbortSignal.timeout(30) }), /timeout|aborted/i);
});

test('the way back: everything returns to the bucket, the copies that belong on the external storage stay there', async () => {
  await startMove('target', 'admin', fast);
  await moveIdle();
  const copy = `${externalKey('full-backup/2026-12-01/run_9/anna_at_ex.test.zip', targetId({ ...FOLDER }))}.enc`;
  await toFolder(copy, 'a monthly copy');
  await backupStoreIo().put('objects/ab/44/four', Buffer.from('four'));
  s3Objects.set(OBJECTS[2]!, Buffer.alloc(302, 99)); // the bucket was changed by something else while it was not in use
  s3Requests.length = 0;

  assert.deepEqual(await startMove('default', 'admin', fast), { ok: true });
  await moveIdle();
  assert.deepEqual([(await loadMove())?.state, row()['mainOnTarget'], (await place(true)).main], ['done', false, 'default']);
  assert.equal(s3Objects.get('objects/ab/44/four')?.toString(), 'four');
  assert.equal(s3Objects.get(OBJECTS[2]!)?.[0], 3, 'an object of the same size is compared, not trusted');
  // what the bucket holds was read from its listing, not asked for object by object
  assert.equal(s3Requests.filter((r) => r.method === 'HEAD' && OBJECTS.includes(r.key)).length, 0);
  assert.ok(!s3Objects.has(copy));

  assert.equal(await startCleanup('admin', fast), 'ok');
  await moveIdle();
  assert.equal((await loadMove())?.cleanup?.state, 'done');
  assert.equal((await inFolder(copy))?.toString(), 'a monthly copy');
  assert.equal(await inFolder(ARCHIVE), null);
});

test('what stands in the way is said, and a move can be stopped before its switch', async () => {
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: false, code: 'STORE_MOVE_SAME' });
  row()['copyTargetCheck'] = { at: '2026-12-27T10:00:00.000Z', ok: false, write: false, read: null, delete: null, code: 'COPY_TARGET_FAILED' };
  assert.deepEqual([(await mainView()).why, await startMove('target', 'admin', fast)], ['check', { ok: false, code: 'STORE_MOVE_CHECK' }]);
  row()['copyTargetCheck'] = { at: '2026-12-27T10:00:00.000Z', ok: true, write: true, read: true, delete: true };
  row()['copyTarget'] = { kind: 'sftp', mode: 'overflow', secret: '', hostKey: '', host: 'sftp.ex.test', port: '22', user: 'u', directory: '/b' };
  resetTargetCache();
  assert.deepEqual([(await mainView()).can, await startMove('target', 'admin', fast)], [false, { ok: false, code: 'STORE_MOVE_KIND' }]);
  row()['copyTarget'] = { ...FOLDER };
  resetTargetCache();

  // the configuration names the storage of all backups: nothing can be chosen
  Object.assign(process.env, { BACKUP_S3_ENDPOINT: 'https://s3.ex.test', BACKUP_S3_ACCESS_KEY: 'k', BACKUP_S3_SECRET_KEY: 's' });
  try {
    assert.deepEqual([(await mainView()).fixed, await startMove('target', 'admin', fast)], [true, { ok: false, code: 'STORE_MOVE_FIXED' }]);
  } finally {
    for (const k of ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_ACCESS_KEY', 'BACKUP_S3_SECRET_KEY']) delete process.env[k];
  }

  assert.equal(await cancelMove(), 'none');
  jobs.add({ id: 'run', status: 'RUNNING' });
  await startMove('target', 'admin', fast);
  await until(async () => (await loadMove())?.waiting === true);
  assert.deepEqual(await startMove('default', 'admin', fast), { ok: false, code: 'STORE_MOVE_RUNNING' });
  assert.equal(await cancelMove(), 'ok');
  await moveIdle();
  assert.deepEqual([await loadMove(), row()['mainOnTarget'], (await place(true)).dest], [null, undefined, null]);
  assert.equal(await startCleanup('admin', fast), 'none');
});

test('a folder lists what it holds in a fixed order, page by page, and never its marker or a half-written file', async () => {
  const t = openTarget({ ...FOLDER });
  for (const key of ['a/1', 'a/2', 'a.b', 'b/c/3', 'b/4', 'full-backup/x', 'c']) await toFolder(key, key);
  await toFolder('b/5.part', 'half');
  const all = await t.list!('');
  assert.deepEqual(all.items.map((i) => i.key), ['a/1', 'a/2', 'a.b', 'b/4', 'b/c/3', 'c', 'full-backup/x']);
  assert.deepEqual((await t.list!('', { startAfter: 'a/2' })).items.map((i) => i.key), ['a.b', 'b/4', 'b/c/3', 'c', 'full-backup/x']);
  assert.deepEqual((await t.list!('', { after: 'b/4' })).items.map((i) => i.key), ['b/c/3', 'c', 'full-backup/x']);
  assert.deepEqual((await t.list!('b/')).items.map((i) => [i.key, i.size]), [['b/4', 3], ['b/c/3', 5]]);
  // only down to the next slash, and a prefix that ends inside a name
  const top = await t.list!('', { shallow: true });
  assert.deepEqual([top.items.map((i) => i.key), top.prefixes], [['a.b', 'c'], ['a/', 'b/', 'full-backup/']]);
  assert.deepEqual((await t.list!('full', { shallow: true })).prefixes, ['full-backup/']);
  // a prefix that is a folder: what lies in it, not the folder itself
  const b = await t.list!('b/', { shallow: true });
  assert.deepEqual([b.items.map((i) => i.key), b.prefixes], [['b/4'], ['b/c/']]);
  assert.deepEqual((await t.head!('b/4'))?.size, 3);
  assert.equal(await t.head!('b'), null);
  await assert.rejects(t.list!('../x'), /invalid key/);
});

test('a blob container lists what it holds: pages, names with special characters, and a start behind a key', async () => {
  const calls: string[] = [];
  const page = (blobs: string[], next = '', prefixes: string[] = []): string => `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ContainerName="c"><Blobs>${
    blobs.map((b) => `<Blob><Name>${b}</Name><Properties><Last-Modified>Sun, 27 Dec 2026 10:00:00 GMT</Last-Modified><Content-Length>${b.length}</Content-Length></Properties></Blob>`).join('')
  }${prefixes.map((p) => `<BlobPrefix><Name>${p}</Name></BlobPrefix>`).join('')}</Blobs><NextMarker>${next}</NextMarker></EnumerationResults>`;
  const answers: Record<string, string> = { '': page(['a/1', 'a/2'], 'm2'), m2: page(['b&amp;c/3'], '') };
  const t = azureTarget({ kind: 'azure', mode: 'overflow', hostKey: '', containerUrl: 'https://acct.blob.ex.test/box', secret: 'sv=1&sig=abc' }, (async (url: string) => {
    calls.push(url);
    const q = new URL(url).searchParams;
    return new Response(q.has('delimiter') ? page(['top'], '', ['a/', 'b&amp;c/']) : answers[q.get('marker') ?? '']);
  }) as unknown as typeof fetch, 0);
  const first = await t.list('');
  assert.deepEqual([first.items.map((i) => [i.key, i.size]), first.next], [[['a/1', 3], ['a/2', 3]], 'm2']);
  assert.equal(calls[0], 'https://acct.blob.ex.test/box?restype=container&comp=list&maxresults=1000&sv=1&sig=abc');
  assert.deepEqual((await t.list('', { after: first.next! })).items.map((i) => i.key), ['b&c/3']);
  assert.deepEqual((await t.list('', { startAfter: 'a/1' })).items.map((i) => i.key), ['a/2']);
  assert.deepEqual((await t.list('', { startAfter: 'a/2' })).items.map((i) => i.key), ['b&c/3']);
  const top = await t.list('a b/', { shallow: true });
  assert.deepEqual([top.items.map((i) => i.key), top.prefixes], [['top'], ['a/', 'b&c/']]);
  assert.match(calls.at(-1)!, /prefix=a%20b%2F&delimiter=%2F&sv=1/);
  // something that is no listing is an error, never an empty storage
  const web = azureTarget({ kind: 'azure', mode: 'overflow', hostKey: '', containerUrl: 'https://acct.blob.ex.test/box', secret: 'sig=abc' }, (async () => new Response('<html>welcome</html>')) as unknown as typeof fetch, 0);
  await assert.rejects(web.list(''), /cannot be read/);
});
