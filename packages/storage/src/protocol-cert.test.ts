/**
 * Protocol TLS cert loader: an uploaded certificate with a separate chain is
 * served as leaf + intermediates on SMTP/IMAP/POP3 (9.2.x fix).
 * Run: node --import tsx --test src/protocol-cert.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
const LEAF = '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----\n';
const INTER = '-----BEGIN CERTIFICATE-----\nINTER\n-----END CERTIFICATE-----\n';
const KEY = '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n';
let row: Record<string, unknown> | null = null;
let settings: Record<string, unknown> | null = null;
let certError: Error | null = null;
let settingsError: Error | null = null;
type Where = { NOT?: Record<string, unknown>; type?: unknown; acmeStaging?: unknown; certPem?: unknown };
/** Minimal matcher: the NOT clause and plain equality on type / acmeStaging / certPem (string). */
function matches(r: Record<string, unknown>, where: Where): boolean {
  if (where.NOT && Object.entries(where.NOT).every(([k, v]) => r[k] === v)) return false;
  for (const k of ['type', 'acmeStaging'] as const) if (k in where && r[k] !== where[k]) return false;
  if (typeof where.certPem === 'string' && r['certPem'] !== where.certPem) return false;
  return true;
}
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  certificate: {
    findFirst: async (a: { where: Where }) => {
      if (certError) throw certError;
      return row && matches(row, a.where) ? row : null;
    },
  },
  serverSettings: { findUnique: async () => { if (settingsError) throw settingsError; return settings; } },
};
const { loadProtocolCert, pemWithChain } = await import('./protocol-cert.js');
const { encryptPrivateKey, PrivateKeyDecryptError } = await import('./private-key-crypto.js');

test('pemWithChain appends missing chain certificates once', () => {
  assert.equal(pemWithChain(LEAF, null), LEAF);
  const full = pemWithChain(LEAF, INTER);
  assert.equal((full.match(/BEGIN CERTIFICATE/g) ?? []).length, 2);
  assert.ok(full.startsWith('-----BEGIN CERTIFICATE-----\nLEAF'));
  assert.equal(pemWithChain(full, INTER), full);
});

test('loadProtocolCert returns leaf + chain for the active protocol certificate', async () => {
  row = { id: 'c1', name: 'upload', certPem: LEAF, keyPem: KEY, chainPem: INTER };
  const cert = await loadProtocolCert('smtp');
  assert.equal(cert?.source, 'protocol-cert');
  assert.match(cert!.certPem, /LEAF[\s\S]*INTER/);
  assert.equal(cert!.keyPem, KEY, 'legacy plain PEM key accepted');
  row = null;
  assert.equal(await loadProtocolCert('imap'), null);
});

test('loadProtocolCert decrypts the stored key (certificate row and legacy server settings)', async () => {
  row = { id: 'c1', name: 'upload', certPem: LEAF, keyPem: encryptPrivateKey(KEY), chainPem: null };
  assert.equal((await loadProtocolCert('smtp'))?.keyPem, KEY);
  row = null;
  settings = { tlsCert: LEAF, tlsKey: encryptPrivateKey(KEY) };
  const legacy = await loadProtocolCert('pop3');
  assert.deepEqual([legacy?.source, legacy?.keyPem], ['legacy-server-settings', KEY]);
  // an undecryptable key is an error, never a silent switch to another certificate
  settings = null;
  row = { id: 'c1', name: 'upload', certPem: LEAF, keyPem: 'enc:v1:AAAA:BBBB:CCCC', chainPem: null };
  await assert.rejects(loadProtocolCert('imap'), PrivateKeyDecryptError);
  row = null;
});

test('9.2.x review: a Let\'s Encrypt staging certificate is never served on SMTP/IMAP/POP3', async () => {
  row = { id: 's1', name: 'staging', type: 'LETSENCRYPT', acmeStaging: true, certPem: LEAF, keyPem: KEY, chainPem: null };
  assert.equal(await loadProtocolCert('smtp'), null, 'active staging cert ignored');
  // legacy ServerSettings copy of the staging PEM is ignored as well
  settings = { tlsCert: LEAF, tlsKey: KEY };
  assert.equal(await loadProtocolCert('smtp'), null, 'legacy copy of a staging PEM ignored');
  // a production Let's Encrypt cert is served; a legacy copy of another PEM still works
  row = { id: 'p1', name: 'prod', type: 'LETSENCRYPT', acmeStaging: false, certPem: LEAF, keyPem: KEY, chainPem: null };
  assert.equal((await loadProtocolCert('smtp'))?.certId, 'p1');
  row = { id: 's1', name: 'staging', type: 'LETSENCRYPT', acmeStaging: true, certPem: INTER, keyPem: KEY, chainPem: null };
  assert.equal((await loadProtocolCert('imap'))?.source, 'legacy-server-settings');
  row = null; settings = null;
});

test('10.9.4: a database error is never "no certificate" (no legacy copy, no null)', async () => {
  const timeout = new Error('Timed out fetching a new connection from the connection pool');
  settings = { tlsCert: LEAF, tlsKey: KEY };
  certError = timeout;
  await assert.rejects(loadProtocolCert('imap'), (e) => e === timeout, 'certificate lookup fails: rejects, legacy copy not served');
  certError = null;
  settingsError = timeout;
  await assert.rejects(loadProtocolCert('imap'), (e) => e === timeout, 'legacy lookup fails: rejects, not null');
  settingsError = null;
  // no row (lookup succeeded) still falls through to the legacy copy, and to null without one
  assert.equal((await loadProtocolCert('imap'))?.source, 'legacy-server-settings');
  settings = null;
  assert.equal(await loadProtocolCert('imap'), null);
});

test('10.9.4: a failing staging check rejects instead of serving the legacy copy', async () => {
  settings = { tlsCert: LEAF, tlsKey: KEY };
  const mock = (globalThis as Record<string, unknown>)['__prisma'] as { certificate: { findFirst: (a: unknown) => Promise<unknown> } };
  const original = mock.certificate.findFirst;
  let calls = 0;
  mock.certificate.findFirst = async () => { if (++calls === 2) throw new Error('pool timeout'); return null; };
  try {
    await assert.rejects(loadProtocolCert('imap'), /pool timeout/);
  } finally {
    mock.certificate.findFirst = original;
    settings = null;
  }
});
