/**
 * 10.8.2: a Let's Encrypt order for the names of an existing certificate creates no
 * second row (the installation ended up with two active certificates for the same
 * host name after the dashboard card offered the order again).
 * Run: node --import tsx --test --test-force-exit src/lib/acme-duplicate-order.test.ts
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import forge from 'node-forge';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();

type Row = { id: string; name: string; domains: string[]; status: string; acmeStaging: boolean; certPem: string | null; type: string };
const rows: Row[] = [];
let creates = 0;
installFakePrisma({
  certificate: {
    findMany: () => rows.filter((r) => r.type === 'LETSENCRYPT'),
    create: async (a) => {
      // slow create: a concurrent second request would pass a plain find-then-create check
      await new Promise((r) => setTimeout(r, 30));
      const d = (a as { data: Omit<Row, 'id' | 'certPem'> }).data;
      creates++;
      const row: Row = { id: `c${creates}`, certPem: null, ...d } as Row;
      rows.push(row);
      return row;
    },
    // startIssuance → startRenewal finds nothing (no issuance in this test); the ERROR
    // update is ignored so the row stays PENDING like a running order
    findUnique: () => null,
    update: () => ({}),
  },
});

// Shared Redis of all replicas — in-memory SET NX PX / compare-and-delete.
const lockKv = new Map<string, string>();
(globalThis as Record<string, unknown>)['__certRenewRedis'] = {
  async set(k: string, v: string, _px: 'PX', _ttl: number, nx?: 'NX') {
    if (nx === 'NX' && lockKv.has(k)) return null;
    lockKv.set(k, v); return 'OK' as const;
  },
  async eval(_s: string, _n: number, k: string, token: string) {
    if (lockKv.get(k) === token) { lockKv.delete(k); return 1; }
    return 0;
  },
};

const { duplicateLetsEncryptOrder, requestLetsEncryptCertificate, ORDER_LOCK_PREFIX } = await import('./acme-order.js');

const DAY = 86_400_000;
const NOW = new Date('2026-12-10T12:00:00Z');
function pem(days: number, from = -1): string {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const c = forge.pki.createCertificate();
  c.publicKey = keys.publicKey;
  c.serialNumber = '01';
  c.validity.notBefore = new Date(NOW.getTime() + from * DAY);
  c.validity.notAfter = new Date(NOW.getTime() + days * DAY);
  const attrs = [{ name: 'commonName', value: 'mail.example.test' }];
  c.setSubject(attrs); c.setIssuer(attrs);
  c.sign(keys.privateKey, forge.md.sha256.create());
  return forge.pki.certificateToPem(c);
}
const row = (over: Partial<Row>): Row => ({
  id: 'x', name: 'mail.example.test', domains: ['mail.example.test', 'autodiscover.example.test'],
  status: 'ACTIVE', acmeStaging: false, certPem: pem(89), type: 'LETSENCRYPT', ...over,
});
const NAMES = ['autodiscover.example.test', 'Mail.Example.Test'];

test('duplicate rule: running order / valid certificate block, failed / expiring / other names / staging do not', () => {
  assert.deepEqual(duplicateLetsEncryptOrder([row({ id: 'a' })], NAMES, false, NOW), { code: 'CERTIFICATE_EXISTS', id: 'a', name: 'mail.example.test' });
  assert.equal(duplicateLetsEncryptOrder([row({ id: 'p', status: 'PENDING', certPem: null })], NAMES, false, NOW)?.code, 'ORDER_IN_PROGRESS');
  assert.equal(duplicateLetsEncryptOrder([row({ id: 'r', status: 'RENEWING' })], NAMES, false, NOW)?.code, 'ORDER_IN_PROGRESS');
  // a running order wins over a valid one (the card waits for it)
  assert.equal(duplicateLetsEncryptOrder([row({ id: 'a' }), row({ id: 'p', status: 'PENDING' })], NAMES, false, NOW)?.id, 'p');

  assert.equal(duplicateLetsEncryptOrder([row({ status: 'ERROR', certPem: null })], NAMES, false, NOW), null, 'failed order: a new one is allowed');
  assert.equal(duplicateLetsEncryptOrder([row({ certPem: pem(20) })], NAMES, false, NOW), null, 'renewal window (≤ 30 days): allowed');
  assert.equal(duplicateLetsEncryptOrder([row({ status: 'EXPIRED', certPem: pem(-1, -90) })], NAMES, false, NOW), null);
  assert.equal(duplicateLetsEncryptOrder([row({})], ['mail.example.test'], false, NOW), null, 'other name set: allowed');
  assert.equal(duplicateLetsEncryptOrder([row({ acmeStaging: true })], NAMES, false, NOW), null, 'staging test next to it: allowed');
  assert.equal(duplicateLetsEncryptOrder([row({})], NAMES, true, NOW), null, 'staging test of a trusted name: allowed');
});

beforeEach(() => { rows.length = 0; creates = 0; lockKv.clear(); });

test('an existing valid certificate: no new row, the existing one is named', async () => {
  rows.push(row({ id: 'old', certPem: pem(80) }));
  const r = await requestLetsEncryptCertificate({ name: 'mail.example.test', domains: NAMES, email: 'admin@example.test', services: [], autoRenew: true, staging: false });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.duplicate?.code, 'CERTIFICATE_EXISTS');
  assert.equal(!r.ok && r.duplicate?.id, 'old');
  assert.equal(creates, 0);
});

test('two concurrent orders (double click, second tab, client retry): one row', async () => {
  const req = () => requestLetsEncryptCertificate({ name: 'mail.example.test', domains: NAMES, email: 'admin@example.test', services: [], autoRenew: true, staging: false });
  const [a, b] = await Promise.all([req(), req()]);
  assert.equal(creates, 1, 'exactly one certificate row');
  const refused = [a, b].find((x) => !x.ok && x.duplicate);
  assert.ok(refused && !refused.ok, 'the second request is refused');
  assert.equal(!refused.ok && refused.duplicate?.code, 'ORDER_IN_PROGRESS');
  assert.equal(!refused.ok && refused.duplicate?.id, 'c1', 'and named the first order');
});

test('10.9.6: an order another replica is creating right now waits for it and finds its row', async () => {
  // the other replica holds the cluster-wide lock and creates its PENDING row
  const lockKey = `${ORDER_LOCK_PREFIX}production:autodiscover.example.test,mail.example.test`;
  lockKv.set(lockKey, 'other-replica');
  setTimeout(() => {
    rows.push(row({ id: 'theirs', status: 'PENDING', certPem: null }));
    lockKv.delete(lockKey);
  }, 150);
  const r = await requestLetsEncryptCertificate({ name: 'mail.example.test', domains: NAMES, email: 'admin@example.test', services: [], autoRenew: true, staging: false });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.duplicate?.code, 'ORDER_IN_PROGRESS');
  assert.equal(creates, 0, 'no second row');
  assert.equal(lockKv.size, 0, 'lock released');
});
