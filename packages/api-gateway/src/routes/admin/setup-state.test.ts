/**
 * 10.4.2: /admin/setup-state — BCP dashboard card "Zertifikat einrichten".
 * Visibility rule (no trusted certificate covers the public host name, not
 * dismissed, only for roles that may manage certificates), RBAC (area servers:
 * read GET, write dismiss; USER and anonymous refused), "Später".
 * Run: node --import tsx --test --test-force-exit src/routes/admin/setup-state.test.ts
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import forge from 'node-forge';
import { installFakePrisma, applySelect, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();

type Row = Record<string, unknown>;
let settings: Row = {};
let certs: Row[] = [];

installFakePrisma({
  user: {
    findUnique: (a) => {
      const q = a as { where: Row; select?: Row };
      const id = String(q.where['id']);
      return applySelect({ id, email: `${id}@ex.com`, role: id.replace(/^actor-/, ''), active: true }, q.select);
    },
  },
  serverSettings: {
    findUnique: (a) => applySelect({ id: 'singleton', ...settings }, (a as { select?: Row }).select),
    update: (a) => { settings = { ...settings, ...(a as { data: Row }).data }; return settings; },
  },
  certificate: { findMany: () => certs },
  adminScope: { findMany: () => [] },
  auditLog: { create: () => ({}) },
});

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { requireAuth } = await import('../../middleware/auth.js');
const { adminSetupStateRouter } = await import('./setup-state.js');
const { certificateCardVisible, isIssuableHostname, isLocalSetupHostname } = await import('../../lib/setup-state.js');

const token = (role: string) => core.signAccessToken({
  sub: `actor-${role}`, email: `actor-${role}@ex.com`, role: role as never, domainId: 'd1', sessionId: `s-${role}`, mfaVerified: true,
});

/** A certificate for `cn`, issued by `issuer` (issuer = cn → self-issued). */
function certRow(id: string, cn: string, issuer: string, over: Row = {}, notBefore = new Date(Date.now() - 60_000)): Row {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = notBefore;
  cert.validity.notAfter = new Date(Date.now() + 30 * 86_400_000);
  cert.setSubject([{ name: 'commonName', value: cn }]);
  cert.setIssuer([{ name: 'commonName', value: issuer }]);
  cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: cn }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    id, name: cn, type: 'LETSENCRYPT', status: 'ACTIVE', acmeStaging: false, isActiveHttps: false, createdAt: new Date(),
    certPem: forge.pki.certificateToPem(cert), keyPem: forge.pki.privateKeyToPem(keys.privateKey), chainPem: null, domains: [cn],
    ...over,
  };
}

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/setup-state', requireAuth, adminSetupStateRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/admin/setup-state`;
});
after(() => server?.close());
beforeEach(() => { settings = { publicHostname: 'mail.example.com', adminEmail: 'certs@example.com' }; certs = []; });

async function call(method: string, path: string, role?: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(role ? { authorization: `Bearer ${token(role)}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, json: await r.json().catch(() => null) as Row | null };
}

test('visibility rule (pure)', () => {
  const on = { publicHostname: 'mail.example.com', servedTrusted: false, dismissedAt: null, canManageCertificates: true };
  assert.equal(certificateCardVisible(on), true);
  assert.equal(certificateCardVisible({ ...on, servedTrusted: true }), false, 'a trusted certificate covers the host');
  assert.equal(certificateCardVisible({ ...on, dismissedAt: new Date() }), false, '"Später"');
  assert.equal(certificateCardVisible({ ...on, canManageCertificates: false }), false, 'read-only role');
  for (const h of [null, '', 'mail.local', 'mail.localhost', 'localhost']) {
    assert.equal(certificateCardVisible({ ...on, publicHostname: h }), false, String(h));
  }
  // 10.5: local / private names show the card ("Eigene Domain hinzufügen"), never as issuable
  for (const h of ['mail.example.local', 'box.localhost', 'nodot', 'mail.box.lan', '192.168.1.5']) {
    assert.equal(certificateCardVisible({ ...on, publicHostname: h }), true, h);
    assert.equal(certificateCardVisible({ ...on, publicHostname: h, dismissedAt: new Date() }), false, h);
    assert.equal(isIssuableHostname(h), false, h);
    assert.equal(isLocalSetupHostname(h), true, h);
  }
  assert.equal(isIssuableHostname('Mail.Example.com'), true);
  assert.equal(isLocalSetupHostname('mail.example.com'), false);
});

test('anonymous 401, non-server roles 403, VIEW_ONLY_ORG may read (never sees the card) but not dismiss', async () => {
  assert.equal((await call('GET', '/')).status, 401);
  assert.equal((await call('POST', '/certificate-hint/dismiss')).status, 401);
  for (const role of ['USER', 'HELP_DESK', 'RECIPIENT_MANAGEMENT']) {
    assert.equal((await call('GET', '/', role)).status, 403, role);
    assert.equal((await call('POST', '/certificate-hint/dismiss', role)).status, 403, role);
  }
  const ro = await call('GET', '/', 'VIEW_ONLY_ORG');
  assert.equal(ro.status, 200);
  assert.deepEqual(ro.json, { certificateCard: false, publicHostname: 'mail.example.com', hostname: 'mail.example.com', acmeEmail: 'certs@example.com', httpsProvidedBy: null });
  assert.equal((await call('POST', '/certificate-hint/dismiss', 'VIEW_ONLY_ORG')).status, 403);
  assert.equal(settings['setupCertificateHintDismissedAt'], undefined, 'nothing written');
});

test('no certificate, or only self-signed / staging / other names → card shows', async () => {
  assert.deepEqual((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json, { certificateCard: true, publicHostname: 'mail.example.com', hostname: 'mail.example.com', acmeEmail: 'certs@example.com', httpsProvidedBy: null });
  certs = [
    certRow('self', 'mail.example.com', 'mail.example.com', { type: 'SELF_SIGNED' }),
    certRow('stage', 'mail.example.com', 'Staging CA', { acmeStaging: true }),
    certRow('other', 'other.example.com', 'Test CA', { isActiveHttps: true }),
  ];
  assert.deepEqual((await call('GET', '/', 'SERVER_MANAGEMENT')).json, { certificateCard: true, publicHostname: 'mail.example.com', hostname: 'mail.example.com', acmeEmail: 'certs@example.com', httpsProvidedBy: null });
});

test('a trusted certificate for the public host name hides the card', async () => {
  certs = [certRow('le', 'mail.example.com', 'Test CA')];
  assert.deepEqual((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json, { certificateCard: false, publicHostname: 'mail.example.com', hostname: 'mail.example.com', acmeEmail: 'certs@example.com', httpsProvidedBy: null });
});

test('10.8.2: a trusted certificate that is not served still hides the card (no second order)', async () => {
  certs = [
    certRow('self', 'mail.example.com', 'mail.example.com', { type: 'SELF_SIGNED', isActiveHttps: true }),
    certRow('le', 'mail.example.com', 'Test CA'),
  ];
  assert.equal((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json?.['certificateCard'], false);
});

test('10.8.2: reported constellation — LE row (HTTPS lock + SMTP/IMAP/POP3), duplicate LE row, newer self-signed setup row → no card', async () => {
  // Let's Encrypt backdates notBefore by one hour; the setup's self-signed certificate
  // (notBefore = setup time − 60 s) used to win the host name in the HTTPS server's
  // selection, so the card offered a second order although a valid LE row was active.
  const hourAgo = new Date(Date.now() - 3_600_000);
  const le = certRow('le1', 'mail.example.com', 'Test CA', { isActiveHttps: true, isActiveProtocol: true, services: ['SMTP', 'IMAP', 'POP3'] }, hourAgo);
  const dup = certRow('le2', 'mail.example.com', 'Test CA', { services: [] }, hourAgo);
  const self = certRow('self', 'mail.example.com', 'mail.example.com', { type: 'SELF_SIGNED', services: [] });
  for (const order of [[le, dup, self], [self, dup, le], [dup, self, le]]) {
    certs = order;
    const r = await call('GET', '/', 'ORGANIZATION_MANAGEMENT');
    assert.equal(r.json?.['certificateCard'], false, order.map((c) => c['id']).join(','));
  }
  // not only because of the corrected selection: a valid CA-issued row alone keeps the card away
  assert.equal(certificateCardVisible({ publicHostname: 'mail.example.com', servedTrusted: false, trustedAvailable: true, dismissedAt: null, canManageCertificates: true }), false);
  // the card only returns when no CA-issued row is usable any more (expired / only self-signed)
  certs = [self];
  assert.equal((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json?.['certificateCard'], true);
});

test('10.8.2: the public endpoint presents a valid certificate (ingress / proxy in front) → no card', async () => {
  certs = [certRow('self', 'mail.example.com', 'mail.example.com', { type: 'SELF_SIGNED' })];
  const { setPublicHttpsResultForTests, resetPublicHttpsCache } = await import('../../lib/public-https-check.js');
  setPublicHttpsResultForTests({
    hostname: 'mail.example.com', port: 443, checkedAt: new Date().toISOString(), outcome: 'valid', reason: null, detail: null,
    peer: null, servedBy: 'upstream', certId: null, certName: null,
  });
  try {
    assert.equal((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json?.['certificateCard'], false);
  } finally {
    resetPublicHttpsCache();
  }
  assert.equal((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json?.['certificateCard'], true, 'without that result the card shows again');
  assert.equal(certificateCardVisible({ publicHostname: 'mail.example.com', servedTrusted: false, dismissedAt: null, canManageCertificates: true, publicHttpsValid: true }), false);
  assert.equal(certificateCardVisible({ publicHostname: 'mail.example.com', servedTrusted: false, dismissedAt: null, canManageCertificates: true, trustedAvailable: true }), false);
});

test('10.9 front modes: terminated → no card + httpsProvidedBy; standalone / passthrough / unknown → card as before', async () => {
  certs = [certRow('self', 'mail.example.com', 'mail.example.com', { type: 'SELF_SIGNED' })];
  const check = await import('../../lib/public-https-check.js');
  const peer = (cn: string, issuer: string) => ({
    subject: `CN=${cn}`, issuer, commonName: cn, altNames: [], validFrom: '2026-01-01T00:00:00.000Z', validTo: '2027-01-01T00:00:00.000Z',
    fingerprint256: 'AA', selfSigned: cn === issuer.replace(/^CN=/, ''), hostnameMatch: false, trusted: false, chainTrusted: false, trustError: 'DEPTH_ZERO_SELF_SIGNED_CERT', expired: false,
  });
  const result = (servedBy: 'coremail' | 'upstream' | null, outcome: 'invalid' | 'unverifiable') => ({
    hostname: 'mail.example.com', port: 443, checkedAt: new Date().toISOString(), outcome, reason: null, detail: null,
    peer: outcome === 'unverifiable' ? null : peer('TRAEFIK DEFAULT CERT', 'CN=TRAEFIK DEFAULT CERT'), servedBy, certId: null, certName: null,
  });
  try {
    // terminated: Traefik presents its default certificate — CoreMail's own HTTPS certificate would never reach a client
    check.setPublicHttpsResultForTests(result('upstream', 'invalid'));
    assert.deepEqual((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json, {
      certificateCard: false, publicHostname: 'mail.example.com', hostname: 'mail.example.com', acmeEmail: 'certs@example.com',
      httpsProvidedBy: { proxy: 'traefik', issuer: 'TRAEFIK DEFAULT CERT', expiresAt: '2027-01-01T00:00:00.000Z' },
    });
    // standalone: CoreMail presents its own (self-signed) certificate → card
    check.setPublicHttpsResultForTests(result('coremail', 'invalid'));
    assert.equal((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json?.['certificateCard'], true, 'standalone');
    // passthrough: same, CoreMail's certificate reaches the clients → card
    const pass = result('coremail', 'invalid');
    check.setPublicHttpsResultForTests({ ...pass, front: check.frontOf(pass, { proxyProtocolFrom: '10.42.0.0/16' }) });
    const p = (await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json;
    assert.deepEqual([p?.['certificateCard'], p?.['httpsProvidedBy']], [true, null], 'passthrough');
    // unknown (not verifiable from the server) → card as before
    check.setPublicHttpsResultForTests(result(null, 'unverifiable'));
    assert.equal((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json?.['certificateCard'], true, 'unknown');
  } finally {
    check.resetPublicHttpsCache();
  }
});

test('placeholder host name → no card, publicHostname null', async () => {
  settings = { publicHostname: 'mail.local' };
  assert.deepEqual((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json, { certificateCard: false, publicHostname: null, hostname: null, acmeEmail: 'actor-ORGANIZATION_MANAGEMENT@ex.com', httpsProvidedBy: null }, 'no adminEmail → the own address');
});

test('10.5: local setup host name (mail.example.local) → card without a Let\'s Encrypt name', async () => {
  settings = { publicHostname: 'mail.example.local', adminEmail: 'admin@example.local' };
  certs = [certRow('self', 'mail.example.local', 'mail.example.local', { type: 'SELF_SIGNED', isActiveHttps: false })];
  assert.deepEqual((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json, {
    certificateCard: true, publicHostname: null, hostname: 'mail.example.local', acmeEmail: 'admin@example.local', httpsProvidedBy: null,
  });
  assert.equal((await call('GET', '/', 'VIEW_ONLY_ORG')).json?.['certificateCard'], false, 'read-only role');
  const r = await call('POST', '/certificate-hint/dismiss', 'SERVER_MANAGEMENT');
  assert.equal(r.json?.['certificateCard'], false, '"Später" hides the local hint as well');
});

test('"Später" hides the card for everyone', async () => {
  const r = await call('POST', '/certificate-hint/dismiss', 'SERVER_MANAGEMENT');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { certificateCard: false, publicHostname: 'mail.example.com', hostname: 'mail.example.com', acmeEmail: 'certs@example.com', httpsProvidedBy: null });
  assert.ok(settings['setupCertificateHintDismissedAt'] instanceof Date);
  assert.equal((await call('GET', '/', 'ORGANIZATION_MANAGEMENT')).json?.['certificateCard'], false);
});

test('the certificate choice of 10.4 is gone', async () => {
  assert.equal((await call('PUT', '/certificate-choice', 'ORGANIZATION_MANAGEMENT', { choice: 'later' })).status, 404);
});
