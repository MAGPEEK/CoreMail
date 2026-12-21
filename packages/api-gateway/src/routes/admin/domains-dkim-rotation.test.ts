/**
 * 10.10.7 DKIM key rotation: regenerate puts a new key under a NEW selector into
 * the pending fields and keeps signing with the current key; activate switches.
 * Keys are stored encrypted (enc:v1), legacy plain PEM keeps working.
 * Run: node --import tsx --test --test-force-exit src/routes/admin/domains-dkim-rotation.test.ts
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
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
const domainsMod = await import('./domains.js');
const { adminDomainsRouter } = domainsMod;

// DNS: the TXT records "published" by the test (setDnsResolverForTests)
let zone: Record<string, string[][]> = {};
const nx = () => Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
domainsMod.setDnsResolverForTests({
  resolve4: nx, resolveMx: nx, resolveCname: nx, resolveSrv: nx, reverse: nx,
  resolveTxt: (n: string) => (zone[n] ? Promise.resolve(zone[n]!) : nx()),
} as never);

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
after(() => { domainsMod.setDnsResolverForTests(null); server?.close(); });
beforeEach(() => {
  zone = {};
  row = { id: 'd1', name: 'example.com', dkimSelector: 'coremail', dkimPrivateKey: LEGACY_PEM, dkimPendingSelector: null, dkimPendingPrivateKey: null };
});

type Rec = { selector: string; dnsName: string; dnsValue: string; keyUnreadable?: true; pending?: { selector: string; dnsName: string; dnsValue: string } };
async function call(method: string, path: string, body: unknown = {}): Promise<{ status: number; body: Rec & { code?: string; found?: string | null } }> {
  const r = await fetch(`${base}/api/v1/admin/domains/d1${path}`, { method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() as never };
}

test('rotationSelector: coremail-YYYYMM, never the selector in use', () => {
  const now = new Date('2026-12-14T00:00:00Z');
  assert.equal(rotationSelector(['coremail', null], now), 'coremail-202612');
  assert.match(rotationSelector(['coremail-202612'], now), /^coremail-202612-[0-9a-f]{4}$/);
  assert.match(rotationSelector(['coremail', 'coremail-202612'], now), /^coremail-202612-[0-9a-f]{4}$/, 'pending selector avoided too');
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
  zone[regen.body.pending!.dnsName] = [[regen.body.pending!.dnsValue.slice(0, 200), regen.body.pending!.dnsValue.slice(200)]];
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

test('a second regenerate in the same month gets a new selector (the first record may be published)', async () => {
  const first = await call('POST', '/regenerate-dkim');
  const second = await call('POST', '/regenerate-dkim');
  assert.equal(second.status, 200);
  assert.notEqual(second.body.pending!.selector, first.body.pending!.selector);
  assert.notEqual(second.body.pending!.selector, 'coremail');
  assert.equal(row.dkimPendingSelector, second.body.pending!.selector);
});

test('activate checks DNS: missing or stale record → 409 DKIM_DNS_NOT_PUBLISHED, force:true activates anyway', async () => {
  const regen = await call('POST', '/regenerate-dkim');
  const { dnsName } = regen.body.pending!;
  const missing = await call('POST', '/activate-dkim');
  assert.equal(missing.status, 409);
  assert.equal(missing.body.code, 'DKIM_DNS_NOT_PUBLISHED');
  assert.equal(missing.body.found, null);
  zone[dnsName] = [['v=DKIM1; k=rsa; p=OLDKEY']];
  const stale = await call('POST', '/activate-dkim');
  assert.equal(stale.status, 409);
  assert.equal(stale.body.found, 'v=DKIM1; k=rsa; p=OLDKEY');
  // the right key in the old PKCS#1 form is refused too (10.23.2)
  const spki = Buffer.from(/p=([A-Za-z0-9+/=]+)/.exec(regen.body.pending!.dnsValue)![1]!, 'base64');
  const pkcs1 = createPublicKey({ key: spki, format: 'der', type: 'spki' }).export({ type: 'pkcs1', format: 'der' }).toString('base64');
  zone[dnsName] = [[`v=DKIM1; k=rsa; p=${pkcs1}`]];
  const legacy = await call('POST', '/activate-dkim');
  assert.equal(legacy.status, 409);
  assert.match(String((legacy.body as { error?: string }).error), /older key format/);
  assert.equal(row.dkimSelector, 'coremail', 'nothing activated');
  const forced = await call('POST', '/activate-dkim', { force: true });
  assert.equal(forced.status, 200);
  assert.equal(row.dkimSelector, regen.body.pending!.selector);
});

test('recovery from an unreadable current key: GET reports it, regenerate and activate work', async () => {
  row.dkimPrivateKey = 'enc:v1:AAAA:BBBB:CCCC';   // e.g. written with a lost MFA_ENCRYPTION_KEY
  const get = await call('GET', '/dkim-record');
  assert.equal(get.status, 200);
  assert.equal(get.body.keyUnreadable, true);
  assert.equal(get.body.dnsValue, '');
  const regen = await call('POST', '/regenerate-dkim');
  assert.equal(regen.status, 200);
  assert.equal(regen.body.keyUnreadable, true);
  assert.match(regen.body.pending!.dnsValue, /^v=DKIM1; k=rsa; p=/);
  const act = await call('POST', '/activate-dkim', { force: true });
  assert.equal(act.status, 200);
  assert.equal(act.body.keyUnreadable, undefined);
  assert.match(decryptPrivateKey(row.dkimPrivateKey), /BEGIN PRIVATE KEY/);
});
