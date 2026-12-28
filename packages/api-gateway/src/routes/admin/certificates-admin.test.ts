/**
 * BCP certificates review fixes:
 *  - self-signed: a real X.509 certificate (no "public key as certPem" fallback),
 *    matching key, unique serial per certificate;
 *  - upload: a private key that does not belong to the certificate is a 400;
 *  - services are SMTP/IMAP/POP3 only, domains are validated (400 with a readable error);
 *  - DELETE /:id/activate-https on an unknown id is a 404 (was a silent 200).
 *  - 10.9.6: DELETE /:id answers 404 only for a missing row, other errors are a 500.
 * Run: node --import tsx --test --test-force-exit src/routes/admin/certificates-admin.test.ts
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();

type Row = Record<string, unknown>;
const created: Row[] = [];
const updates: Row[] = [];
const listed: Row[] = [];
installFakePrisma({
  user: { findUnique: () => ({ role: 'ORGANIZATION_MANAGEMENT', active: true }) },
  certificate: {
    create: (a) => { const d = (a as { data: Row }).data; created.push(d); return { id: `c${created.length}`, ...d }; },
    findMany: () => listed,
    updateMany: () => ({ count: 0 }),
    update: (a) => {
      const { where, data } = a as { where: { id: string }; data: Row };
      updates.push(data);
      return { id: where.id, name: where.id, type: 'CUSTOM', services: [], isActiveHttps: false, ...data };
    },
    findUnique: (a) => {
      const id = (a as { where: { id: string } }).where.id;
      if (id === 'custom1') return { type: 'CUSTOM' };
      return id === 'gone' || id === 'broken' ? { isActiveHttps: false, isActiveProtocol: false, name: id, services: [] } : null;
    },
    // 10.9.6: 'gone' vanished between read and delete (P2025), 'broken' hits a database error
    delete: (a) => {
      if ((a as { where: { id: string } }).where.id === 'gone') throw Object.assign(new Error('not found'), { code: 'P2025' });
      throw new Error('connection lost');
    },
  },
});
// publishTlsReload swallows Redis errors (no Redis in the test → ECONNREFUSED log lines only)

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { requireAuth } = await import('../../middleware/auth.js');
const { adminCertificatesRouter, certGroupDomains, pemKeyMismatch, probeServername } = await import('./certificates.js');
const { mailNameCoverage } = await import('../../lib/client-mail-hosts.js');
const { decryptPrivateKey } = await import('@coremail/storage');
/** The plain PEMs of a created row (keyPem is stored encrypted at rest). */
const pems = (row: Row | undefined) => ({ certPem: String(row!['certPem']), keyPem: decryptPrivateKey(String(row!['keyPem'])) });

const tok = core.signAccessToken({ sub: 'admin', email: 'admin@example.com', role: 'ORGANIZATION_MANAGEMENT', domainId: 'd1', sessionId: 's', mfaVerified: true });
let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1/admin/certificates', requireAuth, adminCertificatesRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());
beforeEach(() => { created.length = 0; });

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: Row }> {
  const r = await fetch(`${base}/api/v1/admin/certificates${path}`, {
    method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json: Row = {};
  try { json = JSON.parse(text) as Row; } catch { /* empty */ }
  return { status: r.status, json };
}

test('self-signed: a real certificate for the key, unique serials, normalised domains', async () => {
  const a = await call('POST', '/self-signed', { name: 'a', domains: ['Mail.Example.com', 'localhost'], services: ['SMTP', 'SMTP'] });
  const b = await call('POST', '/self-signed', { name: 'b', domains: ['mail.example.com'] });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  const [ca, cb] = created as Array<{ certPem: string; keyPem: string; domains: string[]; services: string[] }>;
  const xa = new X509Certificate(ca!.certPem);
  assert.match(ca!.keyPem, /^enc:v1:/, 'private key stored encrypted');
  assert.equal(pemKeyMismatch(ca!.certPem, decryptPrivateKey(ca!.keyPem)), null);
  assert.match(xa.subjectAltName ?? '', /DNS:mail\.example\.com/);
  assert.deepEqual(ca!.domains, ['mail.example.com', 'localhost']);
  // 10.9: created without protocols — the requested ones (deduplicated, each on its own)
  // are switched by assignProtocolCert afterwards (protocol-cert-assign.test.ts)
  assert.deepEqual(ca!.services, []);
  assert.notEqual(xa.serialNumber, new X509Certificate(cb!.certPem).serialNumber);
  assert.equal('keyPem' in a.json, false, 'private key never returned');
});

test('upload: a key that does not belong to the certificate is refused', async () => {
  await call('POST', '/self-signed', { name: 'src', domains: ['mail.example.com'] });
  const { certPem, keyPem } = pems(created[0]);
  created.length = 0;
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const bad = await call('POST', '/upload', { name: 'x', domains: ['mail.example.com'], certPem, keyPem: other });
  assert.equal(bad.status, 400);
  assert.match(String(bad.json['error']), /private key/i);
  assert.equal(created.length, 0);
  const ok = await call('POST', '/upload', { name: 'x', domains: ['mail.example.com'], certPem, keyPem });
  assert.equal(ok.status, 201);
  assert.equal(decryptPrivateKey(String(created[0]!['keyPem'])), keyPem, 'uploaded key stored encrypted, round trip');
  assert.match(String(created[0]!['keyPem']), /^enc:v1:/);
  assert.equal('keyPem' in ok.json, false, 'private key never returned');
});

test('services and domains are validated with a readable error', async () => {
  const s = await call('POST', '/self-signed', { name: 'x', domains: ['mail.example.com'], services: ['DAV'] });
  assert.equal(s.status, 400);
  const d = await call('POST', '/self-signed', { name: 'x', domains: ['bad domain'] });
  assert.equal(d.status, 400);
  assert.equal(d.json['error'], 'Invalid domain name');
  const w = await call('POST', '/letsencrypt', { name: 'x', domains: ['*.example.com'], email: 'a@example.com' });
  assert.equal(w.status, 400);
  assert.match(String(w.json['error']), /Wildcard/);
  assert.equal(created.length, 0);
});

test('deactivating HTTPS on an unknown certificate is a 404', async () => {
  assert.equal((await call('DELETE', '/nope/activate-https')).status, 404);
});

// ── 9.2.x: Let's Encrypt fixes ───────────────────────────────────────────────

test('upload: a domain the certificate does not name is refused (no name-mismatch on the HTTPS proxy)', async () => {
  await call('POST', '/self-signed', { name: 'src', domains: ['mail.example.com'] });
  const { certPem, keyPem } = pems(created[0]);
  created.length = 0;
  const bad = await call('POST', '/upload', { name: 'x', domains: ['mail.example.com', 'autodiscover.example.com'], certPem, keyPem });
  assert.equal(bad.status, 400);
  assert.match(String(bad.json['error']), /does not cover: autodiscover\.example\.com/);
  assert.equal(created.length, 0);
});

test('PUT acmeStaging: only for Let\'s Encrypt certificates', async () => {
  const r = await call('PUT', '/custom1', { acmeStaging: false });
  assert.equal(r.status, 400);
  assert.match(String(r.json['error']), /staging/);
  assert.equal((await call('PUT', '/unknown', { acmeStaging: true })).status, 404);
});

test('POST /preflight: validates input and returns per-domain checks (fake DNS + serving, no external test)', async () => {
  assert.equal((await call('POST', '/preflight', { domains: ['*.example.com'] })).status, 400);
  assert.equal((await call('POST', '/preflight', { domains: [] })).status, 400);
  const g = globalThis as Record<string, unknown>;
  const served = new Map<string, string>();
  g['__acmeResolver'] = {
    resolve4: async () => ['203.0.113.10'],
    resolve6: async () => { throw Object.assign(new Error('x'), { code: 'ENODATA' }); },
    resolveCaa: async () => { throw Object.assign(new Error('x'), { code: 'ENODATA' }); },
  };
  g['__acmeChallengeServing'] = {
    store: async (t: string, k: string) => { served.set(t, k); },
    remove: async (t: string) => { served.delete(t); },
    checkLocal: async (_d: string, t: string) => ({ status: 200, body: served.get(t) ?? '' }),
    checkPublic: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); },
  };
  try {
    const r = await call('POST', '/preflight', { domains: ['Mail.Example.com'], external: false });
    assert.equal(r.status, 200);
    const report = r.json as { ok: boolean; domains: Array<{ domain: string; checks: Array<{ id: string; status: string }> }>; external: { status: string } };
    assert.equal(report.ok, true);
    assert.equal(report.domains[0]!.domain, 'mail.example.com');
    assert.deepEqual(report.domains[0]!.checks.map(c => `${c.id}:${c.status}`), ['dns:ok', 'caa:ok', 'local:ok', 'public:warn']);
    assert.equal(report.external.status, 'skip');
    assert.equal(served.size, 0);
  } finally {
    delete g['__acmeResolver'];
    delete g['__acmeChallengeServing'];
  }
});

test('Let\'s Encrypt endpoints accept public names only (no localhost / intranet name / IP)', async () => {
  for (const d of ['localhost', 'intranet', '10.0.0.1']) {
    const p = await call('POST', '/preflight', { domains: [d], external: false });
    assert.equal(p.status, 400, d);
    assert.match(String(p.json['error']), /public domain names/);
    const l = await call('POST', '/letsencrypt', { name: 'x', domains: [d], email: 'a@example.com' });
    assert.equal(l.status, 400, d);
  }
  assert.equal(created.length, 0);
});

test('10.9.6 DELETE /:id: 404 only for a missing certificate, any other failure is a 500', async () => {
  assert.equal((await call('DELETE', '/nope')).status, 404);
  assert.equal((await call('DELETE', '/gone')).status, 404);
  const broken = await call('DELETE', '/broken');
  assert.equal(broken.status, 500);
  assert.doesNotMatch(String(broken.json['error']), /connection lost/, 'no raw error text');
});

test('10.9.8: a mail port is probed with the name of the certificate assigned to its protocol', () => {
  const imap = core.generateSelfSignedCert('imap.example.test').certPem;
  const mail = core.generateSelfSignedCert('mail.example.test').certPem;
  const row = (certPem: string, services: string[]) => ({ certPem, services, isActiveProtocol: true, status: 'ACTIVE', type: 'LETSENCRYPT', acmeStaging: false });
  const certs = [row(imap, ['IMAP']), row(mail, ['POP3'])];
  assert.equal(probeServername('imap', certs, 'mail.example.test'), 'imap.example.test', 'own protocol certificate → its name');
  assert.equal(probeServername('pop3', certs, 'mail.example.test'), null, 'covers the public host name: one probe is enough');
  assert.equal(probeServername('smtp', certs, 'mail.example.test'), null, 'nothing assigned');
  assert.equal(probeServername('imap', [{ ...certs[0]!, acmeStaging: true }], 'mail.example.test'), null, 'staging is never served');
});

test('10.9.8: every mail domain is judged on its own certificate, by what the mail servers load and their SNI rule', async () => {
  const forge = (await import('node-forge')).default;
  const caKeys = forge.pki.rsa.generateKeyPair(1024);
  const ca = forge.pki.createCertificate();
  ca.publicKey = caKeys.publicKey; ca.serialNumber = '01';
  ca.validity.notBefore = new Date(Date.now() - 86_400_000); ca.validity.notAfter = new Date(Date.now() + 86_400_000);
  ca.setSubject([{ name: 'commonName', value: 'Test CA' }]); ca.setIssuer([{ name: 'commonName', value: 'Test CA' }]);
  ca.sign(caKeys.privateKey, forge.md.sha256.create());
  let serial = 2;
  /** CA-issued leaf for `name`; `expired` = validity in the past. */
  const leaf = (name: string, expired = false) => {
    const keys = forge.pki.rsa.generateKeyPair(1024);
    const c = forge.pki.createCertificate();
    c.publicKey = keys.publicKey; c.serialNumber = String(serial++).padStart(2, '0');
    c.validity.notBefore = new Date(Date.now() - (expired ? 3 : 1) * 86_400_000);
    c.validity.notAfter = new Date(Date.now() + (expired ? -1 : 1) * 86_400_000);
    c.setSubject([{ name: 'commonName', value: name }]); c.setIssuer(ca.subject.attributes);
    c.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: name }] }]);
    c.sign(caKeys.privateKey, forge.md.sha256.create());
    return forge.pki.certificateToPem(c);
  };
  const candidates = [
    { id: 'b', certPem: leaf('imap.beta.test') },                                // another domain's own certificate
    { id: 'w', certPem: leaf('*.alpha.test') },                                  // wildcard that also covers the default's name
    { id: 's', certPem: core.generateSelfSignedCert('imap.gamma.test').certPem }, // self-signed
  ];
  const covered = mailNameCoverage(leaf('imap.alpha.test'), candidates);
  assert.equal(covered('imap.alpha.test'), true, 'the default (assigned) certificate');
  assert.equal(covered('imap.beta.test'), true, 'own certificate of another domain (SNI)');
  assert.equal(covered('pop.alpha.test'), true, 'wildcard candidate');
  assert.equal(covered('imap.gamma.test'), false, 'served, but self-signed');
  assert.equal(covered('imap.epsilon.test'), false, 'no certificate for that domain');
  // review B1: an EXPIRED assigned certificate is still the default — it wins over a valid wildcard
  assert.equal(mailNameCoverage(leaf('imap.alpha.test', true), candidates)('imap.alpha.test'), false, 'expired default');
  // a self-signed default covering the name wins too (the server serves it)
  assert.equal(mailNameCoverage(core.generateSelfSignedCert('imap.alpha.test').certPem, candidates)('imap.alpha.test'), false, 'self-signed default');
  // nothing loaded as default: only the candidates
  assert.equal(mailNameCoverage(null, candidates)('imap.beta.test'), true);
});

// ── 10.9.9: per-protocol switches for serving by name (SNI) ───────────────────

test('10.9.9: a new certificate is pre-selected from its names; an explicit choice wins', async () => {
  const imap = await call('POST', '/self-signed', { name: 'imap', domains: ['imap.example.com'] });
  assert.equal(imap.status, 201);
  assert.deepEqual(created[0]!['sniDisabled'], ['SMTP', 'POP3', 'HTTPS']);
  assert.deepEqual(imap.json['sniProtocols'], ['IMAP']);
  assert.equal(imap.json['sniDisabled'], undefined, 'internal field not exposed');
  const mail = await call('POST', '/self-signed', { name: 'mail', domains: ['mail.example.com'] });
  assert.deepEqual(mail.json['sniProtocols'], ['SMTP', 'IMAP', 'POP3', 'HTTPS']);
  const own = await call('POST', '/self-signed', { name: 'own', domains: ['imap.example.com'], sniProtocols: ['HTTPS'] });
  assert.deepEqual(own.json['sniProtocols'], ['HTTPS']);
});

test('10.9.9: PUT sniProtocols stores the switched-off protocols and answers the switched-on ones', async () => {
  updates.length = 0;
  const r = await call('PUT', '/custom1', { sniProtocols: ['IMAP', 'HTTPS', 'IMAP'] });
  assert.equal(r.status, 200);
  assert.deepEqual(updates[0]!['sniDisabled'], ['SMTP', 'POP3']);
  assert.deepEqual(r.json['sniProtocols'], ['IMAP', 'HTTPS']);
  assert.equal((await call('PUT', '/custom1', { sniProtocols: ['FTP'] })).status, 400);
});

test('12.4 certificate list: grouped by the Organizational Domain of each name (Public Suffix List)', async () => {
  assert.deepEqual(certGroupDomains('c', ['a.b.example.co.uk', 'mail.example.co.uk']), ['example.co.uk']);
  assert.deepEqual(certGroupDomains('c', ['*.example.org', 'shop.example.net']), ['example.org', 'example.net']);
  assert.deepEqual(certGroupDomains('c', ['mail.localhost']), ['mail.localhost']);
  assert.deepEqual(certGroupDomains('c', ['localhost', '192.0.2.1']), ['localhost', '192.0.2.1']);
  assert.deepEqual(certGroupDomains('Upload', []), ['Upload']);
  listed.push({ id: 'l1', name: 'x', domains: ['mail.example.com'], services: [], status: 'PENDING', expiresAt: null, isActiveHttps: false, sniDisabled: [] });
  const r = await call('GET', '');
  listed.length = 0;
  assert.deepEqual((r.json as unknown as Row[])[0]!['groupDomains'], ['example.com']);
});
