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
installFakePrisma({
  auditLog: { create: (a) => { audits.push((a as { data: Record<string, unknown> }).data); return {}; } },
  user: { findUnique: (a) => { const id = (a as { where: { id: string } }).where.id; return { role: id === 'srv' ? 'SERVER_MANAGEMENT' : id === 'comp' ? 'COMPLIANCE_MANAGEMENT' : id === 'view' ? 'VIEW_ONLY_ORG' : 'ORGANIZATION_MANAGEMENT', active: true }; } },
  folder: {
    findMany: (a) => {
      const userId = (a as { where: { mailbox: { userId: string } } }).where.mailbox.userId;
      return userId === 'u1' ? [{ id: 'f-inbox', name: 'INBOX', displayName: 'Inbox' }] : [];
    },
  },
});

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
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/backup/admin/jobs/gone')) { res.statusCode = 409; res.end('{}'); return; }
    if (req.url === '/backup/admin/restore') { res.end(JSON.stringify({ jobId: 'rj1', targetUserId: 'u-owner', targetEmail: 'owner@ex.com' })); return; }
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
  assert.deepEqual([await call('PUT', '/jobs/j1/pin', view, {}), await call('DELETE', '/jobs/j1/pin', view), await call('PUT', '/settings/retention', comp, {})], [403, 403, 403]);

  audits.length = 0;
  assert.equal(await call('PUT', '/jobs/j1/pin', comp, { note: ' case 7 ', junk: 1 }), 200);
  assert.deepEqual(JSON.parse(seen.at(-1)!.body.toString()), { note: ' case 7 ' });
  assert.equal(await call('PUT', '/jobs/gone/pin', comp, {}), 409);
  assert.equal(await call('DELETE', '/jobs/j1/pin', srvToken), 200);
  assert.equal(await call('PUT', '/settings/retention', token, { manualRetentionDays: 90 }), 200);
  for (let i = 0; i < 50 && audits.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(audits.map((a) => [a['action'], a['targetId'], a['changes']]), [
    ['backup.pin', 'j1', { note: 'case 7' }], ['backup.unpin', 'j1', undefined], ['backup.retention.update', undefined, { manualRetentionDays: 90 }],
  ]);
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
