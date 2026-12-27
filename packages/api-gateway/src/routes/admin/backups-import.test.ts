/**
 * v8.1: POST /api/v1/admin/backups/import/:userId forwards the upload as raw
 * bytes (encrypted .mbox.enc / non-UTF-8 MBOX stay byte-exact) with ?folderId=,
 * capped by BACKUP_IMPORT_MAX_BYTES. A fake backup-service on loopback.
 * Run: node --import tsx --test --test-force-exit src/routes/admin/backups-import.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();
process.env['BACKUP_IMPORT_MAX_BYTES'] = '4096';
const audits: Array<Record<string, unknown>> = [];
let auditFails = false;
installFakePrisma({
  auditLog: { create: (a) => { if (auditFails) throw new Error('db down'); audits.push((a as { data: Record<string, unknown> }).data); return {}; } },
  user: { findUnique: (a) => { const id = (a as { where: { id: string } }).where.id; return { role: id === 'srv' ? 'SERVER_MANAGEMENT' : id === 'comp' ? 'COMPLIANCE_MANAGEMENT' : id === 'view' ? 'VIEW_ONLY_ORG' : 'ORGANIZATION_MANAGEMENT', active: true }; } },
  folder: {
    findMany: (a) => {
      const userId = (a as { where: { mailbox: { userId: string } } }).where.mailbox.userId;
      return userId === 'u1' ? [{ id: 'f-inbox', name: 'INBOX', displayName: 'Inbox' }] : [];
    },
  },
});

// what the backup-service answers for the tab "Schutz" (cipher, stored share, unreadable lock state)
const ENCRYPTION = { encrypted: true, cipher: 'AES-256-GCM', keySource: 'env', keyId: '0123456789abcdef', decryptKeys: 2, stored: { total: 12, unencrypted: 2, newestUnencryptedAt: '2026-01-02T00:00:00.000Z' } };


// fake backup-service
const seen: Array<{ url: string; ct: string | undefined; body: Buffer }> = [];
let downloadClosed = false;
const upstream = http.createServer((req, res) => {
  if (req.url?.startsWith('/backup/admin/download/')) {
    // endless archive: written only as fast as the gateway takes it
    res.setHeader('content-type', 'application/octet-stream');
    res.on('close', () => { downloadClosed = true; });
    const chunk = Buffer.alloc(64 * 1024, 7);
    const write = () => { while (!res.destroyed && res.write(chunk)); if (!res.destroyed) res.once('drain', write); };
    write();
    return;
  }
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    seen.push({ url: req.url ?? '', ct: req.headers['content-type'], body: Buffer.concat(chunks) });
    if (req.url?.startsWith('/backup/admin/archives/download-items') && !Buffer.concat(chunks).includes('gone')) {
      res.writeHead(200, {
        'content-type': 'message/rfc822', 'content-disposition': 'attachment; filename="a.eml"',
        'x-backup-archive': encodeURIComponent('mailbox/u1/1.zip.enc'), 'x-backup-owner': encodeURIComponent('owner@ex.com'), 'x-backup-items': '1', 'x-backup-skipped': '2',
      });
      res.end('raw \u00ff');
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/backup/admin/archives/')) {
      if (req.url.includes('job=old')) { res.statusCode = 202; res.end('{"status":"preparing","jobId":"i1","progress":0}'); return; }
      if (req.url.includes('download-items')) { res.statusCode = 409; res.end('{"error":"x","code":"BACKUP_PREPARING"}'); return; }
      res.end(JSON.stringify({ status: 'ready', archive: { jobId: 'j1', key: 'mailbox/u1/1.zip.enc', owner: 'owner@ex.com' }, items: [] }));
      return;
    }
    if (req.url === '/backup/admin/restore-items') {
      res.statusCode = 202;
      res.end(JSON.stringify({ jobId: 'rj2', count: 2, bytes: 10, targetMailboxId: 'm1', targetEmail: 'owner@ex.com', targetFolder: null }));
      return;
    }
    if (req.url?.startsWith('/backup/admin/jobs/gone')) { res.statusCode = 409; res.end('{}'); return; }
    if (req.url === '/backup/admin/settings/copy-target/check') {
      const n = seen.filter((s) => s.url === req.url).length;
      if (n === 3) { res.statusCode = 429; res.end('{"code":"COPY_TARGET_CHECK_SOON"}'); return; }
      res.end(JSON.stringify({ check: n === 1 ? { ok: true } : { ok: false, code: 'COPY_TARGET_NO_DELETE' } }));
      return;
    }
    if (req.url === '/backup/admin/settings/store-move') {
      if (req.method === 'DELETE') { res.statusCode = 409; res.end('{"code":"STORE_MOVE_LATE"}'); return; }
      res.end('{"main":{"where":"default"}}');
      return;
    }
    if (req.url === '/backup/admin/settings/store-move/leave') { res.statusCode = Buffer.concat(chunks).includes('"confirm":true') ? 409 : 400; res.end(Buffer.concat(chunks).includes('"confirm":true') ? '{"code":"STORE_MOVE_ANSWERS"}' : '{"code":"STORE_MOVE_CONFIRM"}'); return; }
    if (req.url === '/backup/admin/settings/store-move/cleanup') { res.statusCode = Buffer.concat(chunks).includes('"confirm":true') ? 200 : 400; res.end('{"code":"STORE_MOVE_CONFIRM"}'); return; }
    if (req.url === '/backup/admin/settings/copy-target' && Buffer.concat(chunks).includes('refused')) { res.statusCode = 422; res.end('{"code":"COPY_TARGET_FAILED"}'); return; }
    if (req.url === '/backup/admin/schedules' && Buffer.concat(chunks).includes('taken')) { res.statusCode = 409; res.end('{"code":"BACKUP_COPY_EXISTS"}'); return; }
    if (req.url === '/backup/admin/restore') { res.end(JSON.stringify({ jobId: 'rj1', targetUserId: 'u-owner', targetEmail: 'owner@ex.com' })); return; }
    if (req.url === '/backup/admin/encryption') { res.end(JSON.stringify(ENCRYPTION)); return; }
    res.end(JSON.stringify({ imported: 1, errors: 0, encrypted: true }));
  });
});
upstream.listen(0, '127.0.0.1');
await new Promise((r) => upstream.once('listening', r));
process.env['BACKUP_SERVICE_URL'] = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { adminBackupsRouter } = await import('./backups.js');

const token = core.signAccessToken({ sub: 'admin', email: 'admin@ex.com', role: 'ORGANIZATION_MANAGEMENT', domainId: 'd1', sessionId: 's-admin', mfaVerified: true });
let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/backups', adminBackupsRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server?.close(); upstream.close(); });

const post = (path: string, body: Buffer) => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
  body,
});

test('import: raw bytes forwarded unchanged with ?folderId=', async () => {
  // encrypted-backup-like payload: every byte value incl. invalid UTF-8 sequences
  const payload = Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 37) % 256));
  const r = await post('/api/v1/admin/backups/import/u1?folderId=f-inbox', payload);
  assert.equal(r.status, 200, await r.clone().text());
  assert.deepEqual(await r.json(), { imported: 1, errors: 0, encrypted: true });
  const got = seen.at(-1)!;
  // 9.3 review: the pre-9.3 call (folderId, no mode) is forwarded as such — the
  // backup-service keeps its synchronous contract — and keeps its audit action
  assert.equal(got.url, '/backup/admin/import/u1?folderId=f-inbox');
  assert.equal(got.ct, 'application/octet-stream');
  assert.ok(got.body.equals(payload), 'byte-exact (no UTF-8 round trip)');
  for (let i = 0; i < 50 && !audits.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(audits.at(-1)?.['action'], 'backup.mbox.import');

  // the 9.3 call with an explicit mode is a restore job (backup.restore)
  audits.length = 0;
  const r2 = await post('/api/v1/admin/backups/import/u1?mode=folder&folderId=f-inbox', payload);
  assert.equal(r2.status, 200);
  assert.equal(seen.at(-1)!.url, '/backup/admin/import/u1?mode=folder&folderId=f-inbox');
  for (let i = 0; i < 50 && !audits.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(audits.at(-1)?.['action'], 'backup.restore');
});

test('restore: confirmTarget/force forwarded; the audit names the target the backup-service resolved', async () => {
  audits.length = 0;
  const r = await fetch(`${base}/api/v1/admin/backups/restore`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: 'j1', confirmTarget: 'owner@ex.com', force: true, junk: 1 }),
  });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(seen.at(-1)!.body.toString()), { jobId: 'j1', confirmTarget: 'owner@ex.com', force: true });
  for (let i = 0; i < 50 && !audits.length; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(audits.at(-1)?.['targetId'], 'u-owner');
  assert.equal((audits.at(-1)?.['changes'] as Record<string, unknown>)['targetEmail'], 'owner@ex.com');

  await post('/api/v1/admin/backups/import/u1?mode=subfolder&confirmTarget=a%40b.test&force=true', Buffer.from('From x'));
  assert.equal(seen.at(-1)!.url, '/backup/admin/import/u1?mode=subfolder&confirmTarget=a%40b.test&force=true');
});

test('folder picker: GET /users/:userId/folders lists the mailbox folders', async () => {
  const r = await fetch(`${base}/api/v1/admin/backups/users/u1/folders`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), [{ id: 'f-inbox', name: 'INBOX', displayName: 'Inbox' }]);
});

test('import: folderId required + validated; size cap → 413', async () => {
  const n = seen.length;
  assert.equal((await post('/api/v1/admin/backups/import/u1', Buffer.from('From x'))).status, 400);
  assert.equal((await post('/api/v1/admin/backups/import/u1?folderId=..%2Fx', Buffer.from('From x'))).status, 400);
  assert.equal((await post('/api/v1/admin/backups/import/u1?folderId=f1', Buffer.alloc(5000, 1))).status, 413);
  assert.equal(seen.length, n, 'nothing forwarded');

  // chunked upload without Content-Length: the streaming counter enforces the cap
  const chunks = [Buffer.alloc(3000, 2), Buffer.alloc(3000, 3)];
  const stream = new ReadableStream<Uint8Array>({
    pull(c) { const next = chunks.shift(); if (next) c.enqueue(next); else c.close(); },
  });
  const r = await fetch(`${base}/api/v1/admin/backups/import/u1?folderId=f1`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
    body: stream,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
  assert.equal(r.status, 413);
});

test('9.1: casing variants of mailbox-data routes never reach a handler for SERVER_MANAGEMENT', async () => {
  const srv = core.signAccessToken({ sub: 'srv', email: 'srv@ex.com', role: 'SERVER_MANAGEMENT', domainId: 'd1', sessionId: 's-srv', mfaVerified: true });
  const start = seen.length;
  for (const [method, path] of [
    ['GET', '/DOWNLOAD/j1'], ['GET', '/Download/j1'], ['GET', '/ARCHIVE/download?key=x'], ['GET', '/archive/DOWNLOAD?key=x'],
    ['POST', '/MAILBOX/u1'], ['POST', '/Import/u1?folderId=f-inbox'],
  ] as const) {
    const r = await fetch(`${base}/api/v1/admin/backups${path}`, { method, headers: { Authorization: `Bearer ${srv}` } });
    assert.ok(r.status === 403 || r.status === 404, `${method} ${path} → ${r.status}`);
  }
  assert.equal(seen.length, start, 'nothing was forwarded to the backup-service');
  // the canonical spelling is still refused for SERVER_MANAGEMENT, and an upper-case
  // path is not routed even for ORGANIZATION_MANAGEMENT (case-sensitive router)
  assert.equal((await fetch(`${base}/api/v1/admin/backups/download/j1`, { headers: { Authorization: `Bearer ${srv}` } })).status, 403);
  assert.equal((await fetch(`${base}/api/v1/admin/backups/JOBS`, { headers: { Authorization: `Bearer ${token}` } })).status, 404);
  assert.equal(seen.length, start);
});

// ── 9.3: restore of stored archives, upload modes, recommended schedules ──────

const comp = core.signAccessToken({ sub: 'comp', email: 'comp@ex.com', role: 'COMPLIANCE_MANAGEMENT', domainId: 'd1', sessionId: 's-comp', mfaVerified: true });
const srvToken = core.signAccessToken({ sub: 'srv', email: 'srv@ex.com', role: 'SERVER_MANAGEMENT', domainId: 'd1', sessionId: 's-srv2', mfaVerified: true });
const postJson = (path: string, body: unknown, tok = token) => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('9.3 upload restore: ?mode=subfolder without folderId is forwarded; mode folder needs a folderId', async () => {
  const r = await post('/api/v1/admin/backups/import/u1?mode=subfolder', Buffer.from('PK\u0003\u0004zip'));
  assert.equal(r.status, 200);
  assert.equal(seen.at(-1)!.url, '/backup/admin/import/u1?mode=subfolder');
  const n = seen.length;
  assert.equal((await post('/api/v1/admin/backups/import/u1?mode=folder', Buffer.from('x'))).status, 400);
  assert.equal((await post('/api/v1/admin/backups/import/u1?mode=merge', Buffer.from('x'))).status, 400);
  assert.equal(seen.length, n);
});

test('9.3 POST /restore: forwards only the known fields; ORG + COMPLIANCE allowed, SERVER_MANAGEMENT refused', async () => {
  const r = await postJson('/api/v1/admin/backups/restore', { key: 'mailbox/u1/1.zip.enc', targetUserId: 'u2', mode: 'subfolder', evil: 'x' });
  assert.equal(r.status, 200);
  const got = seen.at(-1)!;
  assert.equal(got.url, '/backup/admin/restore');
  assert.equal(got.ct, 'application/json');
  assert.deepEqual(JSON.parse(got.body.toString()), { key: 'mailbox/u1/1.zip.enc', targetUserId: 'u2', mode: 'subfolder' });

  assert.equal((await postJson('/api/v1/admin/backups/restore', { jobId: 'j1' }, comp)).status, 200, 'COMPLIANCE_MANAGEMENT may restore mailbox data');
  const n = seen.length;
  assert.equal((await postJson('/api/v1/admin/backups/restore', { jobId: 'j1' }, srvToken)).status, 403, 'SERVER_MANAGEMENT has no mailbox-data right');
  assert.equal((await postJson('/api/v1/admin/backups/RESTORE', { jobId: 'j1' }, srvToken)).status, 403);
  assert.equal(seen.length, n);
});

test('9.3 recommended schedules: servers write (ORG / SERVER_MANAGEMENT), not COMPLIANCE', async () => {
  assert.equal((await postJson('/api/v1/admin/backups/schedules/recommended', {}, srvToken)).status, 200);
  assert.equal(seen.at(-1)!.url, '/backup/admin/schedules/recommended');
  const n = seen.length;
  assert.equal((await postJson('/api/v1/admin/backups/schedules/recommended', {}, comp)).status, 403);
  assert.equal(seen.length, n);
});

test('schedule create: the audit row carries the real outcome', async () => {
  audits.length = 0;
  assert.equal((await postJson('/api/v1/admin/backups/schedules', { name: 'nightly' }, srvToken)).status, 200);
  assert.equal((await postJson('/api/v1/admin/backups/schedules', { name: 'taken', secondCopy: true }, srvToken)).status, 409);
  for (let i = 0; i < 50 && audits.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(audits.map((a) => [a['action'], (a['changes'] as { name: string }).name, a['success'], a['errorMsg']]), [
    ['backup.schedule.create', 'nightly', true, undefined], ['backup.schedule.create', 'taken', false, 'HTTP 409'],
  ]);
});

test('check of the external storage: the audit row carries what the check found, not only that it was asked for', async () => {
  audits.length = 0;
  const check = (tok = token) => fetch(`${base}/api/v1/admin/backups/settings/copy-target/check`, { method: 'POST', headers: { authorization: `Bearer ${tok}` } });
  assert.deepEqual([(await check()).status, (await check()).status, (await check()).status], [200, 200, 429]);
  const rows = (): Array<Record<string, unknown>> => audits.filter((a) => a['action'] === 'backup.copy-target.check');
  for (let i = 0; i < 50 && rows().length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(rows().map((a) => [a['success'], a['errorMsg']]), [[true, undefined], [false, 'COPY_TARGET_NO_DELETE'], [false, 'HTTP 429']]);
});

test('external storage: a booked size sent as a JSON number goes on instead of being dropped', async () => {
  const r = await fetch(`${base}/api/v1/admin/backups/settings/copy-target`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 's3', bucket: 'b', sizeGb: 500 }) });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(seen.at(-1)!.body.toString()), { kind: 's3', bucket: 'b', sizeGb: '500' });
});

test('all backups on the external storage: start, stop and clean-up are audited with their result and the reason of a refusal', async () => {
  audits.length = 0;
  const call = (method: string, path: string, body?: unknown) => fetch(`${base}/api/v1/admin/backups/settings/store-move${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.deepEqual([
    (await call('POST', '', { to: 'target', secret: 'never forwarded' })).status,
    (await call('DELETE', '')).status, (await call('POST', '/cleanup', { confirm: 'yes' })).status, (await call('POST', '/cleanup', { confirm: true })).status,
    (await call('POST', '/leave', { confirm: 1, to: 'elsewhere' })).status, (await call('POST', '/leave', { confirm: true })).status,
  ], [200, 409, 400, 200, 400, 409]);
  const rows = (): Array<Record<string, unknown>> => audits.filter((a) => String(a['action']).startsWith('backup.store-move.'));
  for (let i = 0; i < 50 && rows().length < 6; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(rows().map((a) => [a['action'], a['success'], a['errorMsg']]), [
    ['backup.store-move.start', true, undefined],
    ['backup.store-move.cancel', false, 'HTTP 409: STORE_MOVE_LATE'], ['backup.store-move.cleanup', false, 'HTTP 400: STORE_MOVE_CONFIRM'], ['backup.store-move.cleanup', true, undefined],
    ['backup.store-move.leave', false, 'HTTP 400: STORE_MOVE_CONFIRM'], ['backup.store-move.leave', false, 'HTTP 409: STORE_MOVE_ANSWERS'],
  ]);
  assert.deepEqual(rows()[0]!['changes'], { to: 'target' });
  assert.ok(!seen.some((s) => s.body?.includes('never forwarded')));
});

test('external storage: a signature or a password inside an address never reaches the audit log, saved or refused', async () => {
  audits.length = 0;
  const put = (body: object) => fetch(`${base}/api/v1/admin/backups/settings/copy-target`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const sas = 'https://acc.blob.ex.test/copies?sv=2024-11-04&sp=rwdl&sig=S3CR3Tsig%3D#frag';
  assert.equal((await put({ kind: 'azure', containerUrl: sas })).status, 200);
  assert.equal(JSON.parse(seen.at(-1)!.body.toString()).containerUrl, sas); // the backup-service gets it whole
  assert.equal((await put({ kind: 's3', endpoint: 'https://user:p4ssw0rd@s3.ex.test/?x=1', bucket: 'b', accessKey: 'AK', secret: 's' })).status, 200);
  assert.equal((await put({ kind: 'azure', containerUrl: sas.replace('copies', 'refused') })).status, 422);
  const rows = (): Array<Record<string, unknown>> => audits.filter((a) => a['action'] === 'backup.copy-target.update');
  for (let i = 0; i < 50 && rows().length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50)); // a row of the refused save would have come by now
  assert.deepEqual(rows().map((a) => a['changes']), [
    { kind: 'azure', containerUrl: 'https://acc.blob.ex.test/copies', secretChanged: true },
    { kind: 's3', endpoint: 'https://s3.ex.test/', bucket: 'b', accessKey: 'AK', secretChanged: true },
  ]);
  assert.doesNotMatch(JSON.stringify(audits), /sig=|S3CR3T|p4ssw0rd|sp=rwdl/);
});

test('discarding the entries of a backup: the audit row says whether it happened, and why not', async () => {
  audits.length = 0;
  const del = (id: string) => fetch(`${base}/api/v1/admin/backups/jobs/${id}?discard=1`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  assert.equal((await del('j1')).status, 200);
  assert.equal((await del('gone')).status, 409); // refused by the backup-service: it lies on the current storage
  const rows = (): Array<Record<string, unknown>> => audits.filter((a) => a['action'] === 'backup.job.discard');
  for (let i = 0; i < 50 && rows().length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(rows().map((a) => [a['targetId'], a['success'], a['errorMsg']]), [
    ['j1', true, undefined], ['gone', false, 'HTTP 409: refused, the backup is pinned, in use, or not known to lie only on a former storage'],
  ]);
  assert.ok(seen.some((s) => s.url === '/backup/admin/jobs/gone?discard=1'));
});

test('backup lifecycle: runs, overview, pin, preview and manual retention per role; pin audited only when accepted', async () => {
  const view = core.signAccessToken({ sub: 'view', email: 'view@ex.com', role: 'VIEW_ONLY_ORG', domainId: 'd1', sessionId: 's-view', mfaVerified: true });
  const call = async (method: string, path: string, tok: string, body?: unknown) => (await fetch(`${base}/api/v1/admin/backups${path}`, {
    method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).status;
  for (const t of [token, srvToken, comp, view]) {
    assert.equal(await call('GET', '/runs?scheduleId=s1&day=2026-01-01&junk=1', t), 200);
    assert.equal(seen.at(-1)!.url, '/backup/admin/runs?scheduleId=s1&day=2026-01-01');
    assert.equal(await call('GET', '/overview?month=2026-01', t), 200);
    assert.equal(seen.at(-1)!.url, '/backup/admin/overview?month=2026-01');
  }
  const preview = '/schedules/s1/retention-preview';
  assert.deepEqual([await call('POST', preview, view, { keepDaily: 7 }), await call('POST', preview, srvToken, {}), await call('POST', preview, comp, {})], [200, 200, 403]);
  assert.equal(await call('PUT', '/schedules/s1', view, {}), 403, 'reading the preview is not writing the schedule');
  // collector: everyone who reads servers may see the dry run, only ORGANIZATION_MANAGEMENT may confirm a pass
  assert.deepEqual([await call('POST', '/store/gc', view), await call('POST', '/store/gc?dryRun=1&confirm=r1', view), await call('POST', '/store/gc', comp)], [200, 200, 403]);
  assert.equal(seen.at(-1)!.url, '/backup/admin/store/gc?dryRun=1&confirm=r1');
  const forwarded = seen.length;
  assert.deepEqual([await call('POST', '/store/gc?confirm=r1', view), await call('POST', '/store/gc?confirm=r1', srvToken), await call('POST', '/store/check', view), seen.length], [403, 403, 403, forwarded]);
  assert.equal(await call('POST', '/store/gc?confirm=r1&junk=1', token), 200);
  assert.equal(seen.at(-1)!.url, '/backup/admin/store/gc?confirm=r1');
  // import of old ZIP backups: the same rule; a dry run in any spelling never becomes a real one
  assert.deepEqual([await call('GET', '/store/import', view), await call('GET', '/store/import', comp), await call('POST', '/store/import?dryRun=1', view), await call('POST', '/store/import?dryRun=1', comp)], [200, 403, 200, 403]);
  assert.equal(await call('POST', '/store/import?dryRun=', token), 200);
  assert.equal(seen.at(-1)!.url, '/backup/admin/store/import?dryRun=1');
  const before = seen.length;
  for (const t of [view, srvToken, comp]) assert.deepEqual([await call('POST', '/store/import', t), await call('DELETE', '/store/import', t)], [403, 403]);
  assert.equal(seen.length, before);
  assert.deepEqual([await call('POST', '/store/import', token), await call('DELETE', '/store/import', token)], [200, 200]);
  assert.equal(seen.at(-1)!.url, '/backup/admin/store/import');
  assert.deepEqual([await call('GET', '/settings/storage', view), await call('PUT', '/settings/storage', view, {}), await call('GET', '/settings/storage', comp)], [200, 403, 403]);
  // asking the storage again: write on servers, never a reader or COMPLIANCE_MANAGEMENT
  const asked = seen.length;
  assert.deepEqual([await call('POST', '/settings/storage/detect', view, {}), await call('POST', '/settings/storage/detect', comp, {}), await call('POST', '/SETTINGS/storage/detect', token, {}), seen.length], [403, 403, 404, asked]);
  // external storage: readable like the other settings, changed only with write on servers
  assert.deepEqual([await call('GET', '/settings/copy-target', view), await call('PUT', '/settings/copy-target', view, {}), await call('DELETE', '/settings/copy-target', view), await call('GET', '/settings/copy-target', comp)], [200, 403, 403, 403]);

  assert.deepEqual([await call('PUT', '/jobs/j1/pin', view, {}), await call('DELETE', '/jobs/j1/pin', view), await call('PUT', '/settings/retention', comp, {})], [403, 403, 403]);

  audits.length = 0;
  assert.equal(await call('PUT', '/jobs/j1/pin', comp, { note: ' case 7 ', junk: 1 }), 200);
  assert.deepEqual(JSON.parse(seen.at(-1)!.body.toString()), { note: ' case 7 ' });
  assert.equal(await call('PUT', '/jobs/gone/pin', comp, {}), 409);
  assert.equal(await call('DELETE', '/jobs/j1/pin', srvToken), 200);
  assert.equal(await call('PUT', '/settings/retention', token, { manualRetentionDays: 90 }), 200);
  assert.equal(await call('PUT', '/settings/storage', token, { storageBudgetBytes: 5e11, junk: 1 }), 200);
  assert.deepEqual(JSON.parse(seen.at(-1)!.body.toString()), { storageBudgetBytes: 5e11 });
  // nothing of the request reaches the backup-service: what is asked comes from its configuration
  assert.equal(await call('POST', '/settings/storage/detect?url=http://other.test/&path=/etc', srvToken, { url: 'http://other.test/', path: '/etc' }), 200);
  assert.deepEqual([seen.at(-1)!.url, seen.at(-1)!.body.toString()], ['/backup/admin/settings/storage/detect', '']);
  // the secret goes on to the backup-service and never into the audit log; unknown fields go nowhere
  assert.equal(await call('PUT', '/settings/copy-target', token, { kind: 'sftp', host: 'nas.ex.test', user: 'backup', directory: '/copies', secret: 'hunter2', junk: 1, port: 22 }), 200);
  assert.deepEqual(JSON.parse(seen.at(-1)!.body.toString()), { kind: 'sftp', host: 'nas.ex.test', user: 'backup', directory: '/copies', secret: 'hunter2' });
  assert.equal(await call('DELETE', '/settings/copy-target', token), 200);
  for (let i = 0; i < 50 && audits.length < 7; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(audits.map((a) => [a['action'], a['targetId'], a['changes']]), [
    ['backup.pin', 'j1', { note: 'case 7' }], ['backup.unpin', 'j1', undefined], ['backup.retention.update', undefined, { manualRetentionDays: 90 }],
    ['backup.budget.update', undefined, { storageBudgetBytes: 5e11 }], ['backup.storage.detect', undefined, undefined],
    ['backup.copy-target.update', undefined, { kind: 'sftp', host: 'nas.ex.test', user: 'backup', directory: '/copies', secretChanged: true }], ['backup.copy-target.remove', undefined, undefined],
  ]);
});

test('messages of a backup: ORG + COMPLIANCE only, every casing; one browse row per admin, archive and hour', async () => {
  const P = '/api/v1/admin/backups';
  const start = seen.length;
  for (const tok of [srvToken, core.signAccessToken({ sub: 'view', email: 'view@ex.com', role: 'VIEW_ONLY_ORG', domainId: 'd1', sessionId: 's-view2', mfaVerified: true })]) {
    for (const [method, path] of [
      ['GET', '/restore-points'], ['GET', '/archives/browse/folders'], ['GET', '/archives/browse/messages'], ['HEAD', '/archives/browse/messages'],
      ['POST', '/restore-items'], ['POST', '/archives/download-items'], ['GET', '/RESTORE-points'], ['GET', '/Archives/Browse/Messages'],
      ['POST', '/Restore-Items'], ['POST', '/archives/DOWNLOAD-ITEMS'],
    ] as const) assert.equal((await fetch(`${base}${P}${path}`, { method, headers: { Authorization: `Bearer ${tok}` } })).status, 403, `${method} ${path}`);
  }
  assert.equal(seen.length, start, 'nothing forwarded');

  audits.length = 0;
  auditFails = true; // a row that could not be written must not hide the next hour
  assert.equal((await fetch(`${base}${P}/archives/browse/folders?job=j1`, { headers: { Authorization: `Bearer ${comp}` } })).status, 200);
  auditFails = false;
  const get = (path: string) => fetch(`${base}${P}${path}`, { headers: { Authorization: `Bearer ${comp}` } });
  assert.equal((await get('/restore-points?mailboxId=m1&junk=1')).status, 200);
  assert.equal(seen.at(-1)!.url, '/backup/admin/restore-points?mailboxId=m1');
  assert.equal((await get('/archives/browse/folders?job=old')).status, 202);
  assert.equal((await get('/archives/browse/folders?job=j1')).status, 200);
  assert.equal((await get('/archives/browse/messages?job=j1&folder=0&q=a%26b&from=2026-01-01&to=2026-01-02&cursor=100&junk=1')).status, 200);
  assert.equal(seen.at(-1)!.url, '/backup/admin/archives/browse/messages?job=j1&folder=0&q=a%26b&from=2026-01-01&to=2026-01-02&cursor=100');
  // the contacts of the backup are another look into it
  assert.equal((await get('/archives/browse/messages?job=j1&kind=contacts&q=a')).status, 200);
  assert.equal(seen.at(-1)!.url, '/backup/admin/archives/browse/messages?job=j1&kind=contacts&q=a');
  assert.equal((await get('/archives/browse/messages?job=j1&kind=contacts&cursor=100')).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(audits.map((a) => [a['action'], a['targetId'], a['changes']]), [
    ['backup.archive.browse', 'mailbox/u1/1.zip.enc', { jobId: 'j1', mailbox: 'owner@ex.com' }],
    ['backup.archive.browse', 'mailbox/u1/1.zip.enc', { jobId: 'j1', mailbox: 'owner@ex.com', kind: 'contacts' }],
  ]);
});

test('restore-items / download-items: known fields only, audited with backup, mailbox and count', async () => {
  const P = '/api/v1/admin/backups';
  const waitAudit = async (n: number) => { for (let i = 0; i < 50 && audits.length < n; i++) await new Promise((r) => setTimeout(r, 10)); };
  audits.length = 0;
  const r = await postJson(`${P}/restore-items`, { job: 'j1', paths: ['a', 'b'], target: 'original', force: true, evil: 1 }, comp);
  assert.equal(r.status, 202);
  assert.deepEqual(JSON.parse(seen.at(-1)!.body.toString()), { job: 'j1', paths: ['a', 'b'], target: 'original', force: true });
  await waitAudit(1);
  assert.deepEqual([audits[0]!['action'], audits[0]!['targetId'], audits[0]!['changes']], ['backup.restore.items', 'm1', {
    job: 'j1', selection: 'paths', target: 'original', force: true, status: 202, count: 2, bytes: 10, targetFolder: null, restoreJobId: 'rj2',
  }]);

  const dl = await postJson(`${P}/archives/download-items`, { key: 'mailbox/u1/1.zip.enc', paths: ['a'], evil: 1 }, comp);
  assert.deepEqual([dl.status, dl.headers.get('content-type'), dl.headers.get('content-disposition')], [200, 'message/rfc822', 'attachment; filename="a.eml"']);
  assert.equal(dl.headers.get('x-backup-owner'), null, 'internal headers stay inside');
  assert.equal(dl.headers.get('x-backup-skipped'), '2', 'unreadable messages are told to the browser');
  assert.equal(await dl.text(), 'raw \u00ff');
  await waitAudit(2);
  assert.deepEqual([audits[1]!['action'], audits[1]!['targetId'], audits[1]!['changes']], ['backup.download.items', 'mailbox/u1/1.zip.enc', {
    key: 'mailbox/u1/1.zip.enc', selection: 'paths', status: 200, mailbox: 'owner@ex.com', count: 1,
  }]);
  const refused = await postJson(`${P}/archives/download-items`, { job: 'gone', all: true }, comp);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code: string }).code, 'BACKUP_PREPARING');
  await waitAudit(3);
  assert.equal(audits[2]!['success'], false);

  assert.equal((await postJson(`${P}/restore-items`, { job: 'j1', kind: 'tasks', all: true, target: 'original' }, comp)).status, 202);
  assert.deepEqual(JSON.parse(seen.at(-1)!.body.toString()), { job: 'j1', kind: 'tasks', all: true, target: 'original' });
  await waitAudit(4);
  assert.deepEqual([(audits[3]!['changes'] as Record<string, unknown>)['kind'], (audits[3]!['changes'] as Record<string, unknown>)['count']], ['tasks', 2]);
  // the backup-service refuses a kind here; dropped, `all` would mean every message
  await postJson(`${P}/archives/download-items`, { job: 'j1', kind: 'tasks', all: true }, comp);
  assert.equal(JSON.parse(seen.at(-1)!.body.toString()).kind, 'tasks');
});

test('9.3 system dumps: archive download only for ORGANIZATION_MANAGEMENT', async () => {
  const n = seen.length;
  const r = await fetch(`${base}/api/v1/admin/backups/archive/download?key=${encodeURIComponent('system/2026-11-16/j1/coremail-db.dump.enc')}`, { headers: { Authorization: `Bearer ${comp}` } });
  assert.equal(r.status, 403);
  assert.equal(seen.length, n, 'not forwarded');
});

test('10.9.6 download: streamed with back-pressure; a client abort stops reading the backup-service', async () => {
  const url = new URL(`${base}/api/v1/admin/backups/download/j1`);
  await new Promise<void>((resolve, reject) => {
    const req = http.get(url, { headers: { Authorization: `Bearer ${token}` } }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-type'], 'application/octet-stream');
      res.once('data', () => { req.destroy(); resolve(); });
    });
    req.on('error', (e) => { if (!req.destroyed) reject(e); });
  });
  for (let i = 0; i < 200 && !downloadClosed; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(downloadClosed, true, 'upstream download cancelled after the client went away');
});

test('protection tab: encryption state passes through unchanged; area servers only', async () => {
  const get = (path: string, tok?: string) => fetch(`${base}/api/v1/admin/backups${path}`, { headers: tok ? { Authorization: `Bearer ${tok}` } : {} });
  const view = core.signAccessToken({ sub: 'view', email: 'view@ex.com', role: 'VIEW_ONLY_ORG', domainId: 'd1', sessionId: 's-view3', mfaVerified: true });
  for (const tok of [token, srvToken, view]) {
    const enc = await get('/encryption', tok);
    assert.equal(enc.status, 200);
    assert.deepEqual(await enc.json(), ENCRYPTION, 'exactly what the backup-service sent: key id and counts, nothing added');
  }
  // COMPLIANCE_MANAGEMENT reaches the mailbox-data routes only; no token reaches nothing
  assert.equal((await get('/encryption', comp)).status, 403);
  assert.equal((await get('/encryption')).status, 401);
});

test('12.0: the Object Lock routes are gone: 404, and nothing reaches the backup-service', async () => {
  const before = seen.length;
  for (const method of ['GET', 'PUT']) {
    const r = await fetch(`${base}/api/v1/admin/backups/object-lock`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(method === 'PUT' ? { body: '{"enabled":true}' } : {}),
    });
    assert.equal(r.status, 404, method);
  }
  assert.equal(seen.length, before);
});
