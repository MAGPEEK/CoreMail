/**
 * Routes of the external storage: who may change it, what is refused before anything is saved, and that nothing
 * changes while a copy is written. Real routes over an in-memory database and object store.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import { day, fakeRedis, jobs, resetDb, settings } from '../test-support/fake-db.js';
import { s3Delete, s3Objects, s3Versioning, s3Versions } from '../test-support/fake-s3.js';

type Row = Record<string, unknown>;
const { registerCopyTargetRoutes } = await import('./copy-target-routes.js');
const { registerDeleteRoutes } = await import('../delete-routes.js');
const { copyTarget, resetTargetCache } = await import('./copy-target.js');
const express = (await import('express')).default;

let role = 'ORGANIZATION_MANAGEMENT';
const as: RequestHandler = (req, _res, next) => { Object.assign(req, { userId: 'admin', role }); next(); };
/** One app as it runs, one where this host and this disk count as a storage (the tests have nothing else). */
const serve = async (deps?: Parameters<typeof registerCopyTargetRoutes>[2]) => {
  const app = express();
  app.use(express.json());
  registerCopyTargetRoutes(app, as, deps);
  registerDeleteRoutes(app, as);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  after(() => server.close());
  return async (method: string, body?: object, path = 'settings/copy-target'): Promise<{ status: number; json: Row }> => {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/backup/admin/${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() as Row };
  };
};
const real = await serve();
const local = await serve({ allowed: () => true, mounted: async () => true });
const eager = await serve({ allowed: () => true, mounted: async () => true, checkGapMs: 0 });
const quick = await serve({ allowed: () => true, mounted: async () => true, move: { settleMs: 5, waitMs: 5, retryMs: 5 } });
/** While a check runs, something else happens to the stored target. */
let meanwhile: (() => void) | null = null;
const racing = await serve({ allowed: () => true, mounted: async () => { meanwhile?.(); return true; }, checkGapMs: 0 });

let dir = '';
beforeEach(async () => {
  resetDb(); resetTargetCache(); s3Objects.clear(); s3Versions.clear(); s3Versioning.enabled = false; role = 'ORGANIZATION_MANAGEMENT';
  dir = await mkdtemp(join(tmpdir(), 'copy-routes-'));
  process.env['BACKUP_COPY_PATH'] = dir;
  process.env['BACKUP_STORAGE_ALLOW_INSECURE'] = 'true'; // the object store of the tests speaks plain HTTP
});

const s3 = () => ({ kind: 's3', endpoint: process.env['S3_ENDPOINT'], bucket: 'copies', accessKey: 'AK', secret: 's3cret' });
const del = (id: string, discard = false) => local('DELETE', undefined, `jobs/${id}${discard ? '?discard=1' : ''}`);
const stored = () => settings.rows[0]?.['copyTarget'] as Row | undefined;

test('check on demand: each step is told once the storage let us in, one answer before that; the result is kept', async () => {
  const check = (via = eager) => via('POST', undefined, 'settings/copy-target/check');
  assert.deepEqual([(await check()).status, (await check()).json['code']], [404, 'COPY_TARGET_NONE']);
  assert.equal((await local('PUT', s3())).status, 200);
  // saving checked it: the view shows that check, also after a reload
  const saved = (await local('GET')).json['check'] as Row;
  assert.deepEqual([saved['ok'], saved['write'], saved['read'], saved['delete'], typeof saved['at']], [true, true, true, true, 'string']);
  role = 'SERVER_MANAGEMENT';
  assert.equal((await check()).status, 403);
  role = 'ORGANIZATION_MANAGEMENT';
  assert.equal(((await check(local)).json['check'] as Row)['ok'], true);
  assert.deepEqual([(await check(local)).status, s3Objects.size], [429, 0]); // not again within ten seconds; no test object stays

  // the address no longer answers: one failed step, nothing about the others, and no word about what is there
  (stored() as Row)['endpoint'] = 'http://127.0.0.1:1';
  resetTargetCache();
  const down = (await check()).json['check'] as Row;
  assert.deepEqual([down['ok'], down['write'], down['read'], down['delete'], down['code']], [false, false, null, null, 'COPY_TARGET_FAILED']);
  assert.deepEqual((await local('GET')).json['check'], down);

  // a folder says itself what is wrong
  assert.equal((await local('PUT', { kind: 'folder' })).status, 200);
  const fsp = (await import('node:fs')).promises;
  const { syncBuiltinESMExports } = await import('node:module');
  const mkdir = fsp.mkdir;
  fsp.mkdir = (async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); }) as typeof fsp.mkdir;
  syncBuiltinESMExports();
  try {
    const denied = (await check()).json['check'] as Row;
    assert.deepEqual([denied['ok'], denied['write'], denied['code']], [false, false, 'COPY_TARGET_NOT_WRITABLE']);
  } finally {
    fsp.mkdir = mkdir;
    syncBuiltinESMExports();
  }
  assert.equal(((await check()).json['check'] as Row)['ok'], true);
  // removed: its check goes with it
  assert.equal((await local('DELETE')).status, 200);
  assert.equal((await local('GET')).json['check'], null);
});

test('all backups on the external storage: only the organization management, refusals with their code, and the storage in use keeps its place', async (t) => {
  const { storeIdOf, resetPlace } = await import('./s3.js');
  const { moveIdle } = await import('./store-move.js');
  resetPlace();
  const g = globalThis as unknown as Record<string, unknown>;
  g['__backupRedis'] = fakeRedis(); // the mover holds its leases there
  t.after(() => { delete g['__backupRedis']; resetPlace(); });
  const move = (method: string, body?: object, sub = '') => quick(method, body, `settings/store-move${sub}`);
  const code = async (r: Promise<{ status: number; json: Row }>) => { const a = await r; return [a.status, a.json['code']]; };
  role = 'SERVER_MANAGEMENT';
  assert.deepEqual([(await move('POST', { to: 'target' })).status, (await move('DELETE')).status, (await move('POST', { confirm: true }, '/cleanup')).status, (await move('POST', { confirm: true }, '/leave')).status], [403, 403, 403, 403]);
  role = 'ORGANIZATION_MANAGEMENT';
  assert.deepEqual(await code(move('POST', { to: 'elsewhere' })), [400, 'STORE_MOVE_INVALID']);
  assert.deepEqual(await code(move('POST', { to: 'target' })), [409, 'STORE_MOVE_KIND']); // nothing is set up
  assert.deepEqual(await code(move('DELETE')), [404, 'STORE_MOVE_NONE']);
  assert.deepEqual(await code(move('POST', { confirm: 'yes' }, '/cleanup')), [400, 'STORE_MOVE_CONFIRM']);
  assert.deepEqual(await code(move('POST', { confirm: true }, '/cleanup')), [409, 'STORE_MOVE_NONE']);
  assert.deepEqual(await code(move('POST', {}, '/leave')), [400, 'STORE_MOVE_CONFIRM']);
  assert.deepEqual(await code(move('POST', { confirm: true }, '/leave')), [409, 'STORE_MOVE_NONE']); // the backups do not lie there

  assert.equal((await quick('PUT', { kind: 'folder' })).status, 200);
  settings.rows[0]!['storeId'] = await storeIdOf('default');
  s3Objects.set('objects/ab/11/one', Buffer.alloc(300, 1));
  assert.deepEqual(await code(move('POST', { to: 'default' })), [409, 'STORE_MOVE_SAME']);
  const started = await move('POST', { to: 'target' });
  assert.deepEqual([started.status, (started.json['main'] as Row)['where']], [200, 'default']);
  await moveIdle();
  const main = (await quick('GET')).json['main'] as Row;
  assert.deepEqual([main['where'], (main['move'] as Row)['state'], (main['move'] as Row)['copied']], ['target', 'done', 1]);
  // the storage answers: the backups move back, they are not left behind
  assert.deepEqual(await code(move('POST', { confirm: true }, '/leave')), [409, 'STORE_MOVE_ANSWERS']);
  // not beside a backup that runs: its own code, so the panel does not speak of a move
  jobs.add({ id: 'busy', status: 'RUNNING', createdAt: new Date() });
  assert.deepEqual(await code(move('POST', { confirm: true }, '/leave')), [409, 'STORE_MOVE_BUSY']);
  jobs.rows.splice(jobs.rows.findIndex((j) => j['id'] === 'busy'), 1);
  // the place all backups lie on is neither removed nor swapped; the same place may get new access data
  assert.deepEqual(await code(quick('DELETE')), [409, 'STORE_MOVE_IN_USE']);
  assert.deepEqual(await code(quick('PUT', s3())), [409, 'STORE_MOVE_IN_USE']);
  assert.equal((await quick('PUT', { kind: 'folder', mode: 'always' })).status, 200);
  assert.equal(s3Objects.has('objects/ab/11/one'), true); // nothing left the old storage by itself
  assert.equal((await move('POST', { confirm: true }, '/cleanup')).status, 200);
  await moveIdle();
  assert.equal(s3Objects.has('objects/ab/11/one'), false);
});

test('check: only a refused delete is missing rights; a target changed during its check keeps its own result; a failure of a replaced storage is not shown', async (t) => {
  t.after(() => { s3Delete.hook = null; meanwhile = null; });
  const check = async (via = eager) => { const r = await via('POST', undefined, 'settings/copy-target/check'); return [r.status, ((r.json['check'] ?? r.json) as Row)['code'], (r.json['check'] as Row | undefined)?.['delete']]; };
  // a transfer the storage before this one did not take
  jobs.add({ id: 'f0', scope: 'full', status: 'FAILED', errorMsg: 'Externer Speicher: nicht erreichbar', createdAt: new Date(Date.now() - 60_000) });
  assert.equal((await local('PUT', s3())).status, 200);
  assert.equal((await local('GET')).json['lastTransfer'], null);
  const placedAt = stored()!['placedAt'];
  assert.equal(typeof placedAt, 'string');
  assert.equal((await local('GET')).json['target'] && 'placedAt' in ((await local('GET')).json['target'] as Row), false);
  // a new secret for the same place keeps the date, and a failure since then is this storage's
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await local('PUT', { ...s3(), secret: 'other' })).status, 200);
  assert.equal(stored()!['placedAt'], placedAt);
  jobs.add({ id: 'f1', scope: 'full', status: 'FAILED', errorMsg: 'Externer Speicher: nicht erreichbar', createdAt: new Date(Date.now() + 1000) });
  assert.equal(((await local('GET')).json['lastTransfer'] as Row)['ok'], false);

  s3Delete.hook = () => 403;
  assert.deepEqual(await check(), [200, 'COPY_TARGET_NO_DELETE', false]);
  // no answer is not a missing right
  s3Delete.hook = () => 503;
  assert.deepEqual(await check(), [200, 'COPY_TARGET_FAILED', false]);
  s3Delete.hook = null;

  assert.equal((await racing('PUT', { kind: 'folder' })).status, 200);
  const before = settings.rows[0]!['copyTargetCheck'];
  meanwhile = () => { (stored() as Row)['mode'] = 'always'; };
  assert.deepEqual((await check(racing)).slice(0, 2), [409, 'COPY_TARGET_CHANGED']);
  assert.deepEqual(settings.rows[0]!['copyTargetCheck'], before);
});

test('only the organization management changes it; input is refused with its code before anything is saved', async () => {
  role = 'SERVER_MANAGEMENT';
  assert.equal((await local('PUT', { kind: 'folder' })).status, 403);
  assert.equal((await local('DELETE')).status, 403);
  assert.equal((await local('GET')).status, 200);
  role = 'ORGANIZATION_MANAGEMENT';
  for (const [body, code] of [
    [{ kind: 'ftp' }, 'COPY_TARGET_INVALID'],
    [{ ...s3(), bucket: '' }, 'COPY_TARGET_INVALID'],
    [{ ...s3(), secret: '' }, 'COPY_TARGET_SECRET'],
    // ciphertext of another secret would be decrypted and sent to the address of the caller
    [{ ...s3(), secret: 'enc:v1:AAAA:BBBB:CCCC' }, 'COPY_TARGET_SECRET'],
    [{ kind: 'azure', containerUrl: 'https://acc.blob.ex.test/copies', secret: 'enc:v1:AAAA:BBBB:CCCC' }, 'COPY_TARGET_SECRET'],
    [{ kind: 'sftp', host: 'nas.ex.test', user: 'u', directory: '/c', secret: 'enc:v1:AAAA:BBBB:CCCC' }, 'COPY_TARGET_SECRET'],
  ] as const) {
    const r = await local('PUT', body);
    assert.deepEqual([r.status, r.json['code']], [400, code], JSON.stringify(body));
  }
  delete process.env['BACKUP_STORAGE_ALLOW_INSECURE'];
  assert.equal((await local('PUT', s3())).json['code'], 'COPY_TARGET_INSECURE');
  assert.equal(settings.rows.length, 0);
});

test('check: an address of this host, a closed port and a wrong login give one answer; a bucket with versions and a folder that is no mount are named', async () => {
  // as it runs: this host is never connected to, and the answer does not tell
  const blocked = await real('PUT', s3());
  const closed = await local('PUT', { kind: 'sftp', host: '127.0.0.1', port: '1', user: 'u', directory: '/c', secret: 'pw' });
  assert.deepEqual([blocked.status, blocked.json['code']], [422, 'COPY_TARGET_FAILED']);
  assert.deepEqual(closed.json, blocked.json);
  assert.equal(s3Objects.size, 0);

  const folder = await real('PUT', { kind: 'folder' });
  assert.deepEqual([folder.status, folder.json['code']], [422, 'COPY_TARGET_NOT_MOUNTED']);
  assert.deepEqual(await readdir(dir), []);

  // mounted, but owned by another user than the one the service runs as, or read-only: said plainly, nothing saved
  const fsp = (await import('node:fs')).promises;
  const { syncBuiltinESMExports } = await import('node:module');
  for (const [fn, code] of [['mkdir', 'EACCES'], ['access', 'EROFS']] as const) {
    const original = fsp[fn];
    Object.assign(fsp, { [fn]: async () => { throw Object.assign(new Error(code), { code }); } });
    syncBuiltinESMExports();
    try {
      const denied = await local('PUT', { kind: 'folder' });
      assert.deepEqual([denied.status, denied.json['code']], [422, 'COPY_TARGET_NOT_WRITABLE'], code);
      assert.equal(settings.rows[0]?.['copyTarget'] ?? null, null);
    } finally {
      Object.assign(fsp, { [fn]: original });
      syncBuiltinESMExports();
    }
  }

  // something that answers "fine" to everything (any web server) is no storage, and gets the same answer as a closed port
  const http = await import('node:http');
  const web = http.createServer((_q, res) => { res.writeHead(200, { 'content-length': '2' }); res.end('ok'); }).listen(0, '127.0.0.1');
  await new Promise((r) => web.once('listening', r));
  const anyWeb = await local('PUT', { ...s3(), endpoint: `http://127.0.0.1:${(web.address() as AddressInfo).port}` });
  web.close();
  assert.deepEqual(anyWeb.json, blocked.json);

  s3Versioning.enabled = true; // the bucket keeps versions: a deleted copy would only be hidden
  const versioned = await local('PUT', s3());
  assert.deepEqual([versioned.status, versioned.json['code']], [422, 'COPY_TARGET_VERSIONED']);
  assert.equal(settings.rows.length, 0);

  s3Versioning.enabled = false;
  const ok = await local('PUT', s3());
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json['target'], { kind: 's3', mode: 'overflow', hostKey: '', endpoint: process.env['S3_ENDPOINT'], region: 'us-east-1', bucket: 'copies', accessKey: 'AK', hasSecret: true });
  assert.equal(s3Objects.size, 0); // the test object is gone
  assert.ok(String(stored()?.['secret']).startsWith('enc:v1:'));
});

test('while a copy is written nothing changes: 409, and a refused request never cuts the connection of the run', async () => {
  assert.equal((await local('PUT', { kind: 'folder' })).status, 200);
  const before = stored();
  const inUse = await copyTarget();
  // a request that is refused leaves the opened target as it is
  assert.equal((await local('PUT', { kind: 'ftp' })).status, 400);
  assert.equal(await copyTarget(), inUse);

  jobs.add({ id: 'm1', scope: 'full', status: 'RUNNING', progressMeta: { secondCopy: true } });
  for (const r of [await local('PUT', { kind: 'folder', mode: 'always' }), await local('PUT', s3()), await local('DELETE')]) {
    assert.deepEqual([r.status, r.json['code']], [409, 'COPY_TARGET_BUSY']);
  }
  assert.deepEqual(stored(), before);
  assert.equal(await copyTarget(), inUse);

  jobs.rows[0]!['status'] = 'COMPLETED';
  assert.equal((await local('PUT', { kind: 'folder', mode: 'always' })).status, 200);
  assert.equal(stored()?.['mode'], 'always');
  assert.equal((await local('DELETE')).status, 200);
  assert.equal((await local('GET')).json['target'], null);
});

test('backups on a former storage: never expired or deleted unseen, marked in the list, out of the way of the clean-up, and discarded only on purpose', async () => {
  const { recordStorePlace, storeMovedAt } = await import('./s3.js');
  const { expireRuns } = await import('../scheduler/backup-runs.js');
  const { listRuns } = await import('../scheduler/run-list.js');
  const { storageRoom } = await import('../scheduler/storage-budget.js');
  const { targetId } = await import('./copy-target.js');
  const S = { id: 's', name: 'Nightly' };
  const key = 'manual/2026-01-01/anna_at_ex.test.zip.enc';
  jobs.add({ id: 'old', scheduleId: 's', userId: 'u1', createdAt: day(1), downloadUrl: key, sizeBytes: 10n });
  jobs.add({ id: 'm0', scope: 'full', status: 'COMPLETED', sizeBytes: 5n, progressMeta: { secondCopy: true }, createdAt: day(1) }); // the size of the last copy is known
  const env = { ...process.env };
  s3Objects.set(key, Buffer.from('x'));
  await recordStorePlace(env); // the first start finds the backups where they are: nothing was moved
  assert.equal(storeMovedAt(), null);
  assert.equal((await storageRoom()).moved, null);

  s3Objects.delete(key); // the new storage does not have it
  await recordStorePlace({ ...env, S3_ENDPOINT: 'http://other.ex.test:9000' });
  const at = storeMovedAt();
  assert.ok(at && settings.rows[0]?.['storeMovedAt'] === at);
  assert.deepEqual((await storageRoom()).moved, { at, runs: 1 });
  await recordStorePlace({ ...env, S3_ENDPOINT: 'http://other.ex.test:9000' }); // a restart at the same place keeps the date
  assert.equal(storeMovedAt(), at);

  // a newer backup that is on this storage, and a copy on an external storage that is no longer set up
  jobs.add({ id: 'new', scheduleId: 's', userId: 'u1', createdAt: day(40), downloadUrl: 'manual/2026-02-09/anna_at_ex.test.zip.enc' });
  s3Objects.set('manual/2026-02-09/anna_at_ex.test.zip.enc', Buffer.from('x'));
  const lost = 'full-backup/2026-01-01/run9.ext.0123456789/anna_at_ex.test.zip.enc';
  jobs.add({ id: 'run9', scope: 'full', scheduleId: 's', createdAt: day(3) });
  jobs.add({ id: 'copy', scheduleId: 's', userId: 'u2', parentJobId: 'run9', createdAt: day(3), downloadUrl: lost });
  jobs.add({ id: 'copy-new', scheduleId: 's', userId: 'u2', createdAt: day(40), downloadUrl: 'manual/2026-02-09/bob_at_ex.test.zip.enc' });
  s3Objects.set('manual/2026-02-09/bob_at_ex.test.zip.enc', Buffer.from('x'));

  // the real expiry: both old backups are due, neither is "deleted", and nobody is warned every night
  const problems: string[] = [];
  assert.equal(await expireRuns(S, { retentionDays: 30 }, day(41), { since: day(0), redis: fakeRedis(), onProblem: (s: string) => problems.push(s) }), 0);
  for (const [id, master] of [['old', 'old'], ['copy', 'run9']] as const) {
    const j = jobs.rows.find((r) => r.id === id)!;
    const marked = (jobs.rows.find((r) => r.id === master)!['keepReasons'] as string[]).includes('elsewhere');
    assert.deepEqual([j['status'], !!j['downloadUrl'], marked], ['COMPLETED', true, true], id);
  }
  assert.deepEqual(problems, []);
  const listed = (await listRuns({ scheduleId: 's' }, day(41), { since: day(0) })).items;
  assert.deepEqual(listed.filter((r) => r.keepReasons.includes('elsewhere' as never)).map((r) => [r.id, r.expiresAt]).sort(), [['old', null], ['run9', null]]);

  // deleting says why it cannot; discarding removes the entry, only for the organization management, only when nothing of it is here
  assert.deepEqual([(await del('old')).status, (await del('old')).json['code']], [409, 'BACKUP_ELSEWHERE']);
  assert.equal((await del('copy')).json['code'], 'BACKUP_ELSEWHERE');
  assert.equal((await local('DELETE', undefined, `archive?key=${encodeURIComponent(lost)}`)).json['code'], 'BACKUP_ELSEWHERE');
  // a copy that failed on the removed storage names what it may have left there, and has no archive: no nightly notice,
  // deleting says why it cannot, and the entry can be discarded like the others
  const left = 'full-backup/2026-01-01/run8.ext.0123456789/bob_at_ex.test.zip.enc';
  jobs.add({ id: 'run8', scope: 'full', status: 'FAILED', scheduleId: 's', createdAt: day(4) });
  jobs.add({ id: 'fc', status: 'FAILED', scheduleId: 's', userId: 'u2', parentJobId: 'run8', createdAt: day(4), downloadUrl: null, keepReasons: ['delete-failed'], progressMeta: { extraKeys: [left, `${left}.part`] } });
  const { dailyExpiry } = await import('../scheduler/backup-runs.js');
  const nightly: string[] = [];
  await dailyExpiry(day(41), { since: day(0), redis: fakeRedis(), onProblem: (s: string) => nightly.push(s) });
  assert.deepEqual(nightly, []);
  assert.deepEqual([(await del('fc')).status, (await del('fc')).json['code']], [409, 'BACKUP_ELSEWHERE']);
  assert.ok((await listRuns({ scheduleId: 's' }, day(41), { since: day(0) })).items.find((r) => r.id === 'run8')!.keepReasons.includes('elsewhere' as never));
  assert.deepEqual((await del('run8', true)).json, { ok: true, discarded: 1 });

  // a NEWER backup whose archive is missing did not stay on the former storage: it is a failed delete, not "elsewhere"
  jobs.add({ id: 'later', scheduleId: 's', userId: 'u3', createdAt: new Date(Date.now() + 60_000), downloadUrl: 'manual/later/carl_at_ex.test.zip.enc' });
  assert.equal((await del('later', true)).json['code'], 'BACKUP_NOT_ELSEWHERE');
  assert.equal((await del('later')).status, 200);

  // only the archive stayed behind, its companion was copied over: not discarded, or the companion would be left without an entry
  jobs.add({ id: 'half', scheduleId: 's', userId: 'u4', createdAt: day(1), downloadUrl: 'manual/half/dora_at_ex.test.zip.enc', progressMeta: { extraKeys: ['manual/half/dora_at_ex.test.zip.index.enc'] } });
  s3Objects.set('manual/half/dora_at_ex.test.zip.index.enc', Buffer.from('x'));
  assert.equal((await del('half', true)).json['code'], 'BACKUP_NOT_ELSEWHERE');
  assert.equal((await del('half')).status, 200);

  role = 'SERVER_MANAGEMENT';
  assert.equal((await del('old', true)).status, 403);
  role = 'ORGANIZATION_MANAGEMENT';
  assert.deepEqual([(await del('new', true)).status, (await del('new', true)).json['code']], [409, 'BACKUP_NOT_ELSEWHERE']);
  assert.deepEqual((await del('old', true)).json, { ok: true, discarded: 1 });
  assert.deepEqual((await del('run9', true)).json, { ok: true, discarded: 1 });
  assert.deepEqual(jobs.rows.map((r) => r.id).sort(), ['copy-new', 'm0', 'new']);
  assert.equal(s3Objects.size, 2); // nothing was deleted anywhere

  // copied over: it expires like any other
  jobs.add({ id: 'old2', scheduleId: 's', userId: 'u1', createdAt: day(2), downloadUrl: key });
  s3Objects.set(key, Buffer.from('x'));
  assert.equal(await expireRuns(S, { retentionDays: 30 }, day(41), { since: day(0), redis: fakeRedis() }), 1);
  assert.equal(s3Objects.has(key), false);
  assert.equal(targetId.length > 0, true);

  settings.rows.length = 0;
  await recordStorePlace(env); // leaves the module as the other tests expect it
});

test('first start after the upgrade with another bucket or address: the backups that stayed behind are found missing and never expire', async () => {
  const { recordStorePlace, storeMovedAt } = await import('./s3.js');
  const { expireRuns } = await import('../scheduler/backup-runs.js');
  const S = { id: 's', name: 'Nightly' };
  jobs.add({ id: 'old', scheduleId: 's', userId: 'u1', createdAt: day(1), downloadUrl: 'manual/2026-01-02/anna_at_ex.test.zip.enc' });
  jobs.add({ id: 'new', scheduleId: 's', userId: 'u1', createdAt: day(40), downloadUrl: 'manual/2026-02-10/anna_at_ex.test.zip.enc' });
  const env = { ...process.env };
  delete env['BACKUP_S3_ENDPOINT']; // only the bucket (or the address of the store) was changed
  try {
    await recordStorePlace(env); // no place noted yet, and none of the newest backups is here
    assert.ok(storeMovedAt());
    assert.equal(await expireRuns(S, { retentionDays: 30 }, day(41), { since: day(0), redis: fakeRedis() }), 0);
    assert.deepEqual(jobs.rows.map((j) => [j.id, j['status'], !!j['downloadUrl']]), [['old', 'COMPLETED', true], ['new', 'COMPLETED', true]]);

    // There and back (the bucket was changed and changed back, the note stays): a backup from before whose archive
    // IS here expires as usual, only the one that really is missing stays.
    jobs.add({ id: 'here', scheduleId: 's', userId: 'u1', createdAt: day(2), downloadUrl: 'manual/2026-01-03/anna_at_ex.test.zip.enc' });
    s3Objects.set('manual/2026-01-03/anna_at_ex.test.zip.enc', Buffer.from('x'));
    assert.equal(await expireRuns(S, { retentionDays: 30 }, day(41), { since: day(0), redis: fakeRedis() }), 1);
    assert.deepEqual(jobs.rows.map((j) => [j.id, j['status']]), [['old', 'COMPLETED'], ['new', 'COMPLETED'], ['here', 'EXPIRED']]);
    assert.equal(s3Objects.has('manual/2026-01-03/anna_at_ex.test.zip.enc'), false);
    jobs.rows.pop();
  } finally {
    jobs.rows.length = 0;
    settings.rows.length = 0;
    await recordStorePlace(env); // no backups: nothing to ask, nothing moved
    assert.equal(storeMovedAt(), null);
  }
});

test('the storage does not answer at the first start: not known is kept over restarts, nothing is deleted, and the late answer judges only what was there before', async () => {
  const { recordStorePlace, storeMovedAt, storePlace } = await import('./s3.js');
  const { expireRuns } = await import('../scheduler/backup-runs.js');
  const { storageRoom } = await import('../scheduler/storage-budget.js');
  const S = { id: 's', name: 'Nightly' };
  const kept = (): unknown => jobs.rows.filter((j) => j.id !== 'm0').map((j) => [j.id, j['status'], !!j['downloadUrl']]);
  const down = async (): Promise<never> => { throw new Error('connect ECONNREFUSED'); };
  jobs.add({ id: 'old', scheduleId: 's', userId: 'u1', createdAt: day(1), downloadUrl: 'manual/2026-01-02/anna_at_ex.test.zip.enc' });
  jobs.add({ id: 'mid', scheduleId: 's', userId: 'u1', createdAt: day(40), downloadUrl: 'manual/2026-02-10/anna_at_ex.test.zip.enc' });
  jobs.add({ id: 'm0', scope: 'full', status: 'COMPLETED', sizeBytes: 5n, progressMeta: { secondCopy: true }, createdAt: day(1) });
  const env = { ...process.env };
  try {
    await recordStorePlace(env, down);
    const since = settings.rows[0]?.['storeUnknownSince'] as Date;
    assert.ok(since instanceof Date && !settings.rows[0]?.['storeId']);
    assert.deepEqual([await storePlace(env, down), storeMovedAt(), (await storageRoom()).placeKnown, (await storageRoom()).moved], ['unknown', null, false, null]);
    // nothing expires and nothing is deleted by hand while it is not known
    const problems: string[] = [];
    assert.equal(await expireRuns(S, { retentionDays: 30 }, day(41), { since: day(0), redis: fakeRedis(), onProblem: (s: string) => problems.push(s) }), 0);
    assert.match(problems.join(), /noch nicht geantwortet/);
    assert.deepEqual([(await del('old')).status, (await del('old')).json['code']], [503, 'BACKUP_STORE_UNKNOWN']);
    assert.deepEqual(kept(), [['old', 'COMPLETED', true], ['mid', 'COMPLETED', true]]);

    // a backup is written to the new storage, then the service restarts and the storage still does not answer
    jobs.add({ id: 'fresh', scheduleId: 's', userId: 'u1', createdAt: new Date(since.getTime() + 1_000), downloadUrl: 'manual/fresh/anna_at_ex.test.zip.enc' });
    s3Objects.set('manual/fresh/anna_at_ex.test.zip.enc', Buffer.from('x'));
    await recordStorePlace(env, down);
    assert.equal(settings.rows[0]?.['storeUnknownSince'], since, 'the first unanswered start stays noted');

    // it answers: the fresh backup does not count, the older ones are not here, so they stayed behind and never expire
    await recordStorePlace(env);
    assert.deepEqual([await storePlace(), storeMovedAt(), settings.rows[0]?.['storeUnknownSince'], !!settings.rows[0]?.['storeId']], ['moved', since, null, true]);
    assert.equal(await expireRuns(S, { retentionDays: 30 }, new Date(since.getTime() + 60 * 86_400_000), { since: day(0), redis: fakeRedis() }), 0);
    assert.deepEqual(kept(), [['old', 'COMPLETED', true], ['mid', 'COMPLETED', true], ['fresh', 'COMPLETED', true]]);
    const room = await storageRoom();
    assert.deepEqual([room.placeKnown, room.moved?.runs], [true, 2]);

    // noted by mistake: only the organization management takes it back, and then the usual rules apply again
    role = 'SERVER_MANAGEMENT';
    assert.equal((await local('DELETE', undefined, 'settings/storage/moved')).status, 403);
    role = 'ORGANIZATION_MANAGEMENT';
    const back = await local('DELETE', undefined, 'settings/storage/moved');
    assert.deepEqual([back.status, back.json['moved'], storeMovedAt(), settings.rows[0]?.['storeMovedAt']], [200, null, null, null]);
    await recordStorePlace(env); // a restart keeps it
    assert.equal(await storePlace(), 'same');

    // and the other answer: the backups are here = the same storage, known from then on
    settings.rows.length = 0;
    await recordStorePlace(env, down);
    s3Objects.set('manual/2026-02-10/anna_at_ex.test.zip.enc', Buffer.from('x'));
    // nobody has to open a page for it: the watchdog asks storePlace() every five minutes, which asks the storage
    // again once a minute has passed
    assert.equal(await storePlace(env), 'unknown', 'not again within the minute');
    assert.equal(await storePlace(env, undefined, Date.now() + 61_000), 'same');
    assert.deepEqual([storeMovedAt(), settings.rows[0]?.['storeUnknownSince'], !!settings.rows[0]?.['storeId']], [null, null, true]);

    // one backup that is there settles it, even when the storage refuses to say anything about the others
    settings.rows.length = 0;
    await recordStorePlace(env, async () => [undefined, 10, undefined]);
    assert.equal(await storePlace(), 'same');
    settings.rows.length = 0;
    await recordStorePlace(env, async () => [undefined, null, null]); // none found, one not told: not known
    assert.equal(await storePlace(), 'unknown');

    // the answer is "none of them is here", but it cannot be stored: never "the same storage", and nothing expires
    settings.rows.length = 0;
    s3Objects.clear();
    const { prisma } = await import('@coremail/storage');
    const table = prisma.backupSettings as unknown as { upsert: unknown };
    const upsert = table.upsert;
    table.upsert = async () => { throw new Error('database gone'); };
    try {
      await assert.rejects(recordStorePlace(env), /database gone/);
      assert.equal(await storePlace(), 'unknown');
      assert.equal(await expireRuns(S, { retentionDays: 30 }, day(41), { since: day(0), redis: fakeRedis() }), 0);
      assert.equal(jobs.rows.find((j) => j.id === 'old')?.['status'], 'COMPLETED');
    } finally {
      table.upsert = upsert;
    }
    assert.equal(await storePlace(env, undefined, Date.now() + 61_000), 'moved');

    // the database is gone while the first question is asked (nothing can be stored), a backup is then written to this
    // storage, and only then the question is asked again: that backup must not make the old ones look present
    settings.rows.length = 0;
    const read = prisma.backupSettings as unknown as { findUnique: unknown };
    const findUnique = read.findUnique;
    read.findUnique = async () => { throw new Error('database gone'); };
    await assert.rejects(recordStorePlace(env), /database gone/);
    read.findUnique = findUnique;
    assert.equal(settings.rows.length, 0, 'nothing was stored');
    jobs.add({ id: 'after', scheduleId: 's', userId: 'u1', createdAt: new Date(Date.now() + 5_000), downloadUrl: 'manual/after/anna_at_ex.test.zip.enc' });
    s3Objects.set('manual/after/anna_at_ex.test.zip.enc', Buffer.from('x'));
    assert.equal(await storePlace(env, undefined, Date.now() + 61_000), 'moved');
    assert.ok(storeMovedAt()! < new Date(Date.now() + 5_000));

    // a second process of the service took the note back: this one reads what is stored, not what it remembers
    settings.rows[0]!['storeMovedAt'] = null;
    assert.equal(await storePlace(env, undefined, Date.now() + 200_000), 'same');
  } finally {
    jobs.rows.length = 0;
    settings.rows.length = 0;
    await recordStorePlace(env);
  }
});

test('what the wrapper of a storage tells: S3 and blob requests end by themselves, SFTP and folders are watched by the caller', async () => {
  const { openTarget } = await import('./copy-target.js');
  const env = { ...process.env, BACKUP_STORAGE_ALLOW_INSECURE: 'true', BACKUP_COPY_PATH: process.cwd() };
  const base = { mode: 'always', hostKey: '', secret: 'x' };
  const kinds: Array<[Row, true | undefined]> = [
    [{ ...s3(), ...base, region: 'us-east-1' }, true],
    [{ ...base, kind: 'azure', containerUrl: 'https://blob.ex.test/c', secret: 'sv=1&sig=x' }, true],
    [{ ...base, kind: 'sftp', host: '10.0.0.9', port: 22, user: 'u', directory: '/d' }, undefined],
    [{ ...base, kind: 'folder' }, undefined],
  ];
  for (const [config, own] of kinds) {
    const target = await openTarget(config as never, env, { allowed: () => true });
    assert.equal(target.ownLimits, own, String(config['kind']));
    target.close?.();
  }
});

test('an S3-compatible storage that falls silent after the headers ends the read (limit as in production: above six seconds)', async () => {
  const { openTarget } = await import('./copy-target.js');
  const http = await import('node:http');
  const open = new Set<import('node:net').Socket>();
  const half = http.createServer((_q, res) => { res.writeHead(200, { 'content-length': '1000000', 'content-type': 'application/octet-stream' }); res.write('begin'); })
    .on('connection', (s) => open.add(s)).listen(0, '127.0.0.1');
  await new Promise((r) => half.once('listening', r));
  const target = await openTarget({ ...s3(), mode: 'always', hostKey: '', region: 'us-east-1', endpoint: `http://127.0.0.1:${(half.address() as AddressInfo).port}` } as never,
    { ...process.env, BACKUP_STORAGE_ALLOW_INSECURE: 'true' }, { allowed: () => true, idleMs: 6_500 });
  const started = Date.now();
  try {
    const body = await target.get('full-backup/x/y.ext.0123456789/a.zip.enc');
    await assert.rejects((async () => { for await (const _chunk of body) { /* reads until the storage stops */ } })(), /sent no data/);
    assert.ok(Date.now() - started < 20_000);
  } finally {
    target.close?.();
    for (const s of open) s.destroy();
    half.close();
  }
});

test('an S3-compatible storage that never answers ends the request instead of holding the run', async () => {
  const { openTarget } = await import('./copy-target.js');
  const net = await import('node:net');
  const open = new Set<import('node:net').Socket>();
  const silent = net.createServer((s) => { open.add(s); s.on('error', () => undefined); }).listen(0, '127.0.0.1');
  await new Promise((r) => silent.once('listening', r));
  const target = await openTarget({ ...s3(), mode: 'always', hostKey: '', region: 'us-east-1', endpoint: `http://127.0.0.1:${(silent.address() as AddressInfo).port}` } as never,
    { ...process.env, BACKUP_STORAGE_ALLOW_INSECURE: 'true' }, { allowed: () => true, idleMs: 300 });
  const started = Date.now();
  try {
    await assert.rejects(target.size('full-backup/x/y.ext.0123456789/a.zip.enc'));
    await assert.rejects(target.delete('full-backup/x/y.ext.0123456789/a.zip.enc'));
    assert.ok(Date.now() - started < 20_000);
  } finally {
    target.close?.();
    for (const s of open) s.destroy();
    silent.close();
  }
});

test('a request to the blob storage never ends the process: an answer with a status no answer may have is an error of that request', async () => {
  const { guardedFetch } = await import('./target-net.js');
  const http = await import('node:http');
  const server = http.createServer((req, res) => { res.writeHead(Number(req.url!.slice(1))); res.end(); }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const get = guardedFetch(() => true, http.request as never);
  const url = (status: number) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/${status}`;
  try {
    assert.equal((await get(url(205))).status, 205);
    assert.equal((await get(url(204))).status, 204);
    await assert.rejects(get(url(999)), RangeError);
    await assert.rejects(get(url(600)), RangeError);
    assert.equal((await get(url(503))).status, 503);
  } finally {
    server.close();
  }
});

test('the booked size of a storage that tells none: what is free is worked out, before and after all backups moved there', async () => {
  const { storageRoom } = await import('../scheduler/storage-budget.js');
  const { resetPlace } = await import('./s3.js');
  jobs.add({ id: 'snap', scope: 'full', format: 'snapshot', status: 'COMPLETED', logicalBytes: 1000n, sizeBytes: 500n });
  assert.deepEqual([(await local('PUT', { ...s3(), sizeGb: '0' })).status, (await local('PUT', { ...s3(), sizeGb: '1,5' })).status, (await local('PUT', { ...s3(), sizeGb: 1.5 })).status], [400, 400, 400]);
  // a JSON number is taken like the text, not dropped
  assert.equal((await local('PUT', { ...s3(), sizeGb: 500 })).status, 200);
  assert.equal(stored()!['sizeGb'], '500');
  assert.equal((await local('PUT', s3())).status, 200);
  assert.deepEqual([(await storageRoom()).external?.freeBytes, 'sizeGb' in stored()!], [null, false]);
  assert.equal((await local('PUT', { ...s3(), sizeGb: '10' })).status, 200);
  const { targetId, loadTarget } = await import('./copy-target.js');
  jobs.add({ id: 'c', scope: 'user', status: 'COMPLETED', downloadUrl: `full-backup/2026-12-01/r.ext.${targetId((await loadTarget())!)}/a.zip.enc`, sizeBytes: BigInt(1024 ** 3) });
  jobs.add({ id: 'h', scope: 'user', status: 'COMPLETED', downloadUrl: 'full-backup/2026-12-01/r/a.zip.enc', sizeBytes: BigInt(2 * 1024 ** 3) });
  // a copy on a storage that was set up before this one takes none of its room
  jobs.add({ id: 'former', scope: 'user', status: 'COMPLETED', downloadUrl: 'full-backup/2026-11-01/r.ext.0123456789/a.zip.enc', sizeBytes: BigInt(5 * 1024 ** 3) });
  const gb = (n: number | null | undefined): number | null => (n == null ? null : n / 1024 ** 3);
  const look = async () => { const r = await storageRoom(); return [gb(r.external?.freeBytes), gb(r.external?.storedBytes), gb(r.detection.totalBytes), gb(r.detection.freeBytes)]; };
  assert.deepEqual(await look(), [9, 1, null, null], 'the main storage is not sized by it');
  (settings.rows[0] as Row)['mainOnTarget'] = true;
  resetPlace();
  try {
    assert.deepEqual(await look(), [7, 3, 10, 7]);
    // more than booked is stored: nothing is free, never less than that
    jobs.add({ id: 'big', scope: 'user', status: 'COMPLETED', downloadUrl: 'full-backup/2026-12-02/r/a.zip.enc', sizeBytes: BigInt(20 * 1024 ** 3) });
    assert.deepEqual((await look())[3], 0);
  } finally {
    (settings.rows[0] as Row)['mainOnTarget'] = false;
    resetPlace();
  }
});
