/**
 * 10.10.7 DKIM key rotation: regenerate puts a new key under a NEW selector into
 * the pending fields and keeps signing with the current key; activate switches.
 * Keys are stored encrypted (enc:v1), legacy plain PEM keeps working.
 * Run: node --import tsx --test --test-force-exit src/routes/admin/domains-dkim-rotation.test.ts
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();

type Row = { id: string; name: string; dkimSelector: string; dkimPrivateKey: string; dkimPendingSelector: string | null; dkimPendingPrivateKey: string | null };
let row: Row;
installFakePrisma({
  user: { findUnique: () => ({ role: 'ORGANIZATION_MANAGEMENT', active: true }) },
  domain: {
    findUnique: () => ({ ...row }),
    update: (a: unknown) => { Object.assign(row, (a as { data: Partial<Row> }).data); return { ...row }; },
  },
});
// after installFakePrisma: lib/dkim.ts loads @coremail/storage (and its prisma client)
const { generateDkimPrivateKey, dkimDnsRecord, rotationSelector } = await import('../../lib/dkim.js');
const { decryptPrivateKey, isEncryptedPrivateKey } = await import('@coremail/storage');
const LEGACY_PEM = generateDkimPrivateKey();

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { requireAuth } = await import('../../middleware/auth.js');
const { adminDomainsRouter } = await import('./domains.js');

const tok = core.signAccessToken({ sub: 'admin', email: 'admin@example.com', role: 'ORGANIZATION_MANAGEMENT', domainId: 'd1', sessionId: 's-admin', mfaVerified: true });
let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/domains', requireAuth, adminDomainsRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server?.close(); });
beforeEach(() => {
  row = { id: 'd1', name: 'example.com', dkimSelector: 'coremail', dkimPrivateKey: LEGACY_PEM, dkimPendingSelector: null, dkimPendingPrivateKey: null };
});

type Rec = { selector: string; dnsName: string; dnsValue: string; pending?: { selector: string; dnsName: string; dnsValue: string } };
async function call(method: string, path: string): Promise<{ status: number; body: Rec & { code?: string } }> {
  const r = await fetch(`${base}/api/v1/admin/domains/d1${path}`, { method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
  return { status: r.status, body: await r.json() as never };
}

test('rotationSelector: coremail-YYYYMM, never the selector in use', () => {
  const now = new Date('2026-12-14T00:00:00Z');
  assert.equal(rotationSelector('coremail', now), 'coremail-202612');
  assert.match(rotationSelector('coremail-202612', now), /^coremail-202612-[0-9a-f]{4}$/);
});

test('regenerate keeps the current key active and returns the new record to publish; activate switches', async () => {
  const active = dkimDnsRecord(LEGACY_PEM, 'coremail', 'example.com');

  const regen = await call('POST', '/regenerate-dkim');
  assert.equal(regen.status, 200);
  assert.equal(row.dkimSelector, 'coremail', 'current selector untouched');
  assert.equal(row.dkimPrivateKey, LEGACY_PEM, 'current key untouched (still signs)');
  assert.deepEqual({ selector: regen.body.selector, dnsName: regen.body.dnsName, dnsValue: regen.body.dnsValue }, active);
  assert.notEqual(regen.body.pending?.selector, 'coremail');
  assert.equal(regen.body.pending?.dnsName, `${row.dkimPendingSelector}._domainkey.example.com`);
  assert.ok(isEncryptedPrivateKey(row.dkimPendingPrivateKey!), 'pending key stored encrypted');
  assert.notEqual(regen.body.pending?.dnsValue, active.dnsValue);

  // GET shows both while the rotation is pending
  assert.deepEqual((await call('GET', '/dkim-record')).body.pending, regen.body.pending);

  const pendingKey = row.dkimPendingPrivateKey!;
  const act = await call('POST', '/activate-dkim');
  assert.equal(act.status, 200);
  assert.equal(row.dkimSelector, regen.body.pending!.selector);
  assert.equal(row.dkimPrivateKey, pendingKey);
  assert.equal(row.dkimPendingSelector, null);
  assert.equal(row.dkimPendingPrivateKey, null);
  assert.equal(act.body.dnsValue, regen.body.pending!.dnsValue);
  assert.equal(act.body.pending, undefined);
  assert.match(decryptPrivateKey(row.dkimPrivateKey), /BEGIN PRIVATE KEY/);
});

test('activate without a pending key is a 409', async () => {
  const r = await call('POST', '/activate-dkim');
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'DKIM_NO_PENDING_KEY');
  assert.equal(row.dkimPrivateKey, LEGACY_PEM);
});
