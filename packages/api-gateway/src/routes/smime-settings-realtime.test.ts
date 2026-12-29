/**
 * 9.4 review: saving the S/MIME options reaches the user's other tabs and
 * devices live (`settings` / `security` user event); a refused save does not.
 * Prisma faked via globalThis.__prisma, realtime transport via __realtimeRedis.
 * Run: node --import tsx --test --test-force-exit src/routes/smime-settings-realtime.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();

type Row = Record<string, unknown>;
let userWhere: Row = {};
const directory: Row[] = [{ id: 'bob', email: 'bob@ex.com', domainId: 'd1' }, { id: 'eve', email: 'eve@other.com', domainId: 'd2' }];
const certs: Row[] = [];
const published: Array<{ channel: string; message: Row }> = [];
globalThis.__realtimeRedis = {
  publish: async (channel: string, message: string) => { published.push({ channel, message: JSON.parse(message) as Row }); },
};

installFakePrisma({
  user: {
    findUnique: () => ({ role: 'USER', active: true, domainId: 'd1' }),
    findFirst: (a) => { userWhere = (a as { where: Row }).where; return directory.find((u) => u['email'] === userWhere['email'] && u['domainId'] === userWhere['domainId']) ?? null; },
  },
  userCertificate: {
    findFirst: (a) => {
      const { where } = a as { where: { userId: string; fingerprint?: { equals: string; mode: 'insensitive' } } };
      if (!where.fingerprint) return { subject: `cert of ${where.userId}` };
      return certs.find((c) => c['userId'] === where.userId && String(c['fingerprint']).toLowerCase() === where.fingerprint!.equals) ?? null;
    },
    create: (a) => { const { data } = a as { data: Row }; certs.push(data); return { id: 'c1', fingerprint: data['fingerprint'] }; },
  },
  smimeSettings: {
    upsert: (a) => ({ autoSign: false, autoEncrypt: false, verifyIncoming: true, decryptIncoming: true, ...(a as { update: Row }).update }),
  },
});

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { GAL_VISIBLE_WHERE } = await import('@coremail/storage');
const { smimeRouter } = await import('./smime.js');

const token = core.signAccessToken({ sub: 'alice', email: 'alice@ex.com', role: 'USER', domainId: 'd1', sessionId: 's-alice', mfaVerified: true });

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/smime', smimeRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

const put = (body: Row) => fetch(`${base}/api/v1/smime/settings`, {
  method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
});

test('PUT /smime/settings announces a security settings event; a refused save announces nothing', async () => {
  const ok = await put({ verifyIncoming: false });
  assert.equal(ok.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  const mine = () => published.filter((p) => p.channel === core.userEventsChannel('alice')).map((p) => p.message);
  assert.deepEqual(mine(), [{ type: 'settings', action: 'update', section: 'security' }]);
  const refused = await put({ autoSign: true });   // 10.10.6: server-side signing is not available → 409
  assert.equal(refused.status, 409);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mine().length, 1);
});

test('10.10.6: auto-encrypt cannot be switched on, an old "on" can be switched off', async () => {
  const on = await put({ autoEncrypt: true });
  assert.equal(on.status, 409);
  assert.equal(((await on.json()) as Row)['code'], 'SMIME_SERVER_SIDE_UNAVAILABLE');
  const off = await put({ autoSign: false, autoEncrypt: false });
  assert.equal(off.status, 200);
});

test('10.10.7: decrypt-incoming cannot be switched on either; verification still can', async () => {
  const on = await put({ decryptIncoming: true });
  assert.equal(on.status, 409);
  assert.equal(((await on.json()) as Row)['code'], 'SMIME_SERVER_SIDE_UNAVAILABLE');
  assert.equal((await put({ decryptIncoming: false, verifyIncoming: true })).status, 200);
});

test('10.10.6: a certificate fingerprint that is not hex is refused (it becomes a storage path)', async () => {
  const r = await fetch(`${base}/api/v1/smime/certificates`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ fingerprint: '../bob/x', subject: 's', issuer: 'i', notBefore: '2026-01-01', notAfter: '2027-01-01' }),
  });
  assert.equal(r.status, 400);
});

test('12.8: a fingerprint of another user is not taken; the own one is', async () => {
  const fingerprint = 'ab'.repeat(32);
  certs.push({ userId: 'bob', fingerprint });
  const post = (fp = fingerprint) => fetch(`${base}/api/v1/smime/certificates`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ fingerprint: fp, subject: 's', issuer: 'i', notBefore: '2026-01-01', notAfter: '2027-01-01' }),
  });
  assert.equal((await post('AB:'.repeat(32).slice(0, -1))).status, 201);
  assert.equal(certs.at(-1)!['fingerprint'], fingerprint, 'stored in one spelling');
  assert.equal((await post()).status, 409);
  certs.push({ userId: 'alice', fingerprint: 'CD'.repeat(32) }); // stored before 12.8
  assert.equal((await post('cd'.repeat(32))).status, 409);
});

test('12.8: the certificate lookup answers only for the caller\'s domain, like the address list', async () => {
  const get = (email: string) => fetch(`${base}/api/v1/smime/public-key/${email}`, { headers: { authorization: `Bearer ${token}` } });
  const bob = await get('Bob@ex.com');
  assert.equal(bob.status, 200);
  assert.equal(((await bob.json()) as Row)['subject'], 'cert of bob');
  assert.equal(userWhere['active'], true);
  assert.deepEqual(userWhere['OR'], [{ id: 'alice' }, GAL_VISIBLE_WHERE], 'hidden mailboxes only for themselves');
  const [other, unknown] = await Promise.all([get('eve@other.com'), get('nobody@other.com')]);
  assert.deepEqual([other.status, await other.json()], [404, await unknown.json()], 'another domain answers like an unknown address');
});
