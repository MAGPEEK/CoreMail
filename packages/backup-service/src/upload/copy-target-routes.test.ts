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
import { jobs, resetDb, settings } from '../test-support/fake-db.js';
import { s3Lock, s3Objects, s3Versions } from '../test-support/fake-s3.js';

type Row = Record<string, unknown>;
const { registerCopyTargetRoutes } = await import('./copy-target-routes.js');
const { copyTarget, resetTargetCache } = await import('./copy-target.js');
const express = (await import('express')).default;

let role = 'ORGANIZATION_MANAGEMENT';
const as: RequestHandler = (req, _res, next) => { Object.assign(req, { userId: 'admin', role }); next(); };
/** One app as it runs, one where this host and this disk count as a storage (the tests have nothing else). */
const serve = async (deps?: Parameters<typeof registerCopyTargetRoutes>[2]) => {
  const app = express();
  app.use(express.json());
  registerCopyTargetRoutes(app, as, deps);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  after(() => server.close());
  return async (method: string, body?: object): Promise<{ status: number; json: Row }> => {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/backup/admin/settings/copy-target`, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() as Row };
  };
};
const real = await serve();
const local = await serve({ allowed: () => true, mounted: async () => true });

let dir = '';
beforeEach(async () => {
  resetDb(); resetTargetCache(); s3Objects.clear(); s3Versions.clear(); s3Lock.enabled = false; role = 'ORGANIZATION_MANAGEMENT';
  dir = await mkdtemp(join(tmpdir(), 'copy-routes-'));
  process.env['BACKUP_COPY_PATH'] = dir;
  process.env['BACKUP_STORAGE_ALLOW_INSECURE'] = 'true'; // the object store of the tests speaks plain HTTP
});

const s3 = () => ({ kind: 's3', endpoint: process.env['S3_ENDPOINT'], bucket: 'copies', accessKey: 'AK', secret: 's3cret' });
const stored = () => settings.rows[0]?.['copyTarget'] as Row | undefined;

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

  s3Lock.enabled = true; // the bucket keeps versions: a deleted copy would only be hidden
  const versioned = await local('PUT', s3());
  assert.deepEqual([versioned.status, versioned.json['code']], [422, 'COPY_TARGET_VERSIONED']);
  assert.equal(settings.rows.length, 0);

  s3Lock.enabled = false;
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

test('the storage of the backups was changed: noted once, shown with the older backups, and none of them expires unseen', async () => {
  const { recordStorePlace, storeMovedAt } = await import('./s3.js');
  const { deleteJobObjects } = await import('../scheduler/backup-runs.js');
  const { storageRoom } = await import('../scheduler/storage-budget.js');
  const key = 'manual/2026-01-01/anna_at_ex.test.zip.enc';
  const job = { id: 'old', scope: 'user', status: 'COMPLETED' as const, downloadUrl: key, sizeBytes: 10n, createdAt: new Date('2026-01-01'), progressMeta: {} };
  jobs.add(job);
  jobs.add({ id: 'm0', scope: 'full', status: 'COMPLETED', sizeBytes: 5n, progressMeta: { secondCopy: true } }); // the size of the last copy is known
  const env = { ...process.env };
  await recordStorePlace(env); // the first start notes the place; nothing was moved
  assert.equal(storeMovedAt(), null);
  assert.equal((await storageRoom()).moved, null);
  await recordStorePlace(env);
  assert.equal(storeMovedAt(), null);

  await recordStorePlace({ ...env, S3_ENDPOINT: 'http://other.ex.test:9000' });
  const at = storeMovedAt();
  assert.ok(at && settings.rows[0]?.['storeMovedAt'] === at);
  assert.deepEqual((await storageRoom()).moved, { at, runs: 1 });
  // the archive is not on this storage: deleting it here would delete nothing, so the job keeps it
  await assert.rejects(deleteJobObjects(job as never), /nicht auf dem jetzigen Speicher/);
  assert.equal(jobs.rows[0]!['downloadUrl'], key);
  // copied over: it expires like any other
  s3Objects.set(key, Buffer.from('x'));
  await deleteJobObjects(job as never);
  assert.equal(s3Objects.has(key), false);

  await recordStorePlace({ ...env, S3_ENDPOINT: 'http://other.ex.test:9000' }); // a restart at the same place keeps the date
  assert.equal(storeMovedAt(), at);
  settings.rows.length = 0;
  await recordStorePlace(env); // leaves the module as the other tests expect it
});
