/**
 * 9.3 — served-certificate probe against local TLS server fixtures:
 * implicit TLS, SMTP STARTTLS, IMAP STARTTLS, POP3 STLS; subject / issuer /
 * expiry / fingerprint / self-signed / host-name match; bounded timeouts; and
 * GET /api/v1/admin/certificates/served (listeners from the DB, certificate
 * matched by fingerprint, "Jetzt zuweisen" suggestion).
 * Run: node --import tsx --test --test-force-exit src/lib/served-cert.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import forge from 'node-forge';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();

type Row = Record<string, unknown>;
let listeners: Row[] = [];
let certRows: Row[] = [];
installFakePrisma({
  user: { findUnique: () => ({ role: 'ORGANIZATION_MANAGEMENT', active: true }) },
  serviceListener: { findMany: () => listeners },
  // unreadableInUseCertKeys asks for the protocol / HTTPS certificates only (where.OR)
  certificate: { findMany: (a: unknown) => ((a as { where?: Row } | undefined)?.where?.['OR'] ? certRows.filter((r) => r['isActiveProtocol'] || r['isActiveHttps']) : certRows) },
  serverSettings: { findUnique: () => ({ publicHostname: 'mail.example.com' }) },
  domain: { findMany: () => [{ name: 'example.com' }, { name: 'Example.COM' }, { name: 'not a domain' }] },
});

const {
  probeServedCert, describeCert, servedCertProblem, localProbeHost, httpsProbeTarget, judgeServedPort, pickMailSuggestion, altNamesCover,
} = await import('./served-cert.js');
const { pop3HostCandidates, protocolHostCandidates } = await import('./client-mail-hosts.js');
const { createSelfSignedPem } = await import('./protocol-cert-assign.js');

const good = await createSelfSignedPem(['mail.example.com']);
const other = await createSelfSignedPem(['mail.localhost']);
const imapOwn = await createSelfSignedPem(['imap.example.com']);
const ctx = (c: { certPem: string; keyPem: string }) => tls.createSecureContext({ cert: c.certPem, key: c.keyPem });

const servers: net.Server[] = [];
async function listen(s: net.Server): Promise<number> {
  servers.push(s);
  s.listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  return (s.address() as AddressInfo).port;
}

/** Plain server that speaks a minimal greeting/STARTTLS dialogue, then upgrades. */
function starttlsServer(kind: 'smtp' | 'imap' | 'pop3', cert: { certPem: string; keyPem: string }, opts: { offer?: boolean } = {}): net.Server {
  return net.createServer((sock) => {
    sock.on('error', () => undefined);
    const greet = kind === 'smtp' ? '220 test ESMTP\r\n' : kind === 'imap' ? '* OK test ready\r\n' : '+OK test ready\r\n';
    sock.write(greet);
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString('latin1');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const upgrade = (reply: string) => {
          sock.off('data', onData);
          sock.write(reply, () => {
            const t = new tls.TLSSocket(sock, { isServer: true, secureContext: ctx(cert) });
            t.on('error', () => undefined);
          });
        };
        if (kind === 'smtp' && /^EHLO/i.test(line)) sock.write(opts.offer === false ? '250 test\r\n' : '250-test\r\n250 STARTTLS\r\n');
        else if (kind === 'smtp' && /^STARTTLS/i.test(line)) upgrade('220 go ahead\r\n');
        else if (kind === 'imap' && /^cm1 STARTTLS/i.test(line)) upgrade('cm1 OK begin TLS\r\n');
        else if (kind === 'pop3' && /^STLS/i.test(line)) upgrade('+OK begin TLS\r\n');
      }
    };
    sock.on('data', onData);
  });
}

let ports: Record<string, number> = {};
before(async () => {
  ports = {
    implicit: await listen(tls.createServer({ cert: good.certPem, key: good.keyPem }, (s) => s.on('error', () => undefined))),
    smtp: await listen(starttlsServer('smtp', good)),
    imap: await listen(starttlsServer('imap', other)),
    pop3: await listen(starttlsServer('pop3', good)),
    smtpNoTls: await listen(starttlsServer('smtp', good, { offer: false })),
    silent: await listen(net.createServer((s) => s.on('error', () => undefined))),
    // 10.9.8: picks the certificate per SNI like the mail servers since 10.9.5
    sni: await listen(tls.createServer({ cert: good.certPem, key: good.keyPem,
      SNICallback: (name, cb) => cb(null, name === 'imap.example.com' ? ctx(imapOwn) : ctx(good)) }, (s) => s.on('error', () => undefined))),
  };
});
after(() => { for (const s of servers) s.close(); });

const fp = (pem: string) => new X509Certificate(pem).fingerprint256;

test('implicit TLS: subject, issuer, self-signed, host name match, fingerprint', async () => {
  const r = await probeServedCert({ protocol: 'imap', port: ports['implicit']!, implicitTls: true }, 'mail.example.com');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.mode, 'tls');
  assert.equal(r.cert!.commonName, 'mail.example.com');
  assert.equal(r.cert!.selfSigned, true);
  assert.equal(r.cert!.hostnameMatch, true);
  assert.equal(r.cert!.trusted, false);
  assert.equal(r.cert!.fingerprint256, fp(good.certPem));
  assert.equal(servedCertProblem(r), 'self-signed');

  const mismatch = await probeServedCert({ protocol: 'imap', port: ports['implicit']!, implicitTls: true }, 'mail.other.org');
  assert.equal(mismatch.cert!.hostnameMatch, false);
});

test('chainTrusted: a trusted chain for another name is chain-trusted, not trusted (10.9.4)', async () => {
  const r = await probeServedCert({ protocol: 'imap', port: ports['implicit']!, implicitTls: true }, 'mail.other.org', { ca: good.certPem });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.cert!.hostnameMatch, false);
  assert.equal(r.cert!.chainTrusted, true);
  assert.equal(r.cert!.trusted, false);
  assert.equal(r.cert!.trustError, 'ERR_TLS_CERT_ALTNAME_INVALID');
  const own = await probeServedCert({ protocol: 'imap', port: ports['implicit']!, implicitTls: true }, 'mail.example.com', { ca: good.certPem });
  assert.deepEqual([own.cert!.trusted, own.cert!.chainTrusted, own.cert!.trustError], [true, true, null]);
});

test('judgeServedPort: chain-trusted certificate for imap.<domain> probed with the public name → note (10.9.4)', () => {
  const j = judgeServedPort(served('imap', ['imap.x.example'], { trusted: false, chainTrusted: true, trustError: 'ERR_TLS_CERT_ALTNAME_INVALID' }), HOSTS);
  assert.deepEqual([j.problem, j.note], [null, 'public-hostname-not-covered']);
  const bad = judgeServedPort(served('imap', ['imap.x.example'], { trusted: false, chainTrusted: false, trustError: 'UNABLE_TO_GET_ISSUER_CERT' }), HOSTS);
  assert.deepEqual([bad.problem, bad.note], ['hostname-mismatch', null]);
});

test('STARTTLS dialogues: SMTP EHLO/STARTTLS, IMAP STARTTLS, POP3 STLS', async () => {
  const smtp = await probeServedCert({ protocol: 'smtp', port: ports['smtp']!, implicitTls: false }, 'mail.example.com');
  assert.equal(smtp.ok, true, smtp.error);
  assert.equal(smtp.mode, 'starttls');
  assert.equal(smtp.cert!.fingerprint256, fp(good.certPem));

  const imap = await probeServedCert({ protocol: 'imap', port: ports['imap']!, implicitTls: false }, 'mail.example.com');
  assert.equal(imap.ok, true, imap.error);
  assert.equal(imap.cert!.commonName, 'mail.localhost');
  assert.equal(imap.cert!.hostnameMatch, false);

  const pop3 = await probeServedCert({ protocol: 'pop3', port: ports['pop3']!, implicitTls: false }, 'mail.example.com');
  assert.equal(pop3.ok, true, pop3.error);
  assert.equal(pop3.cert!.fingerprint256, fp(good.certPem));
});

test('HTTPS server: probed with implicit TLS only, and only while it listens', async () => {
  const r = await probeServedCert({ protocol: 'https', port: ports['implicit']!, implicitTls: true }, 'mail.example.com');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.cert!.fingerprint256, fp(good.certPem));
  const upgrade = await probeServedCert({ protocol: 'https', port: ports['silent']!, implicitTls: false }, 'mail.example.com', { timeoutMs: 400 });
  assert.equal(upgrade.ok, false);
  assert.match(upgrade.error!, /no STARTTLS/);

  assert.deepEqual(httpsProbeTarget({ active: true, port: 443 }), { protocol: 'https', port: 443, implicitTls: true });
  assert.equal(httpsProbeTarget({ active: false, port: 443 }), null, 'TLS terminated elsewhere / no HTTPS certificate');
  assert.equal(httpsProbeTarget({ active: true, port: Number.NaN }), null);
  assert.equal(httpsProbeTarget({ active: true, port: 70_000 }), null);
});

test('failures are reported, never thrown: STARTTLS not offered, timeout, refused', async () => {
  const noTls = await probeServedCert({ protocol: 'smtp', port: ports['smtpNoTls']!, implicitTls: false }, 'mail.example.com');
  assert.equal(noTls.ok, false);
  assert.match(noTls.error!, /STARTTLS not offered/);

  const t0 = Date.now();
  const silent = await probeServedCert({ protocol: 'imap', port: ports['silent']!, implicitTls: false }, 'mail.example.com', { timeoutMs: 400 });
  assert.equal(silent.ok, false);
  assert.match(silent.error!, /timeout/);
  assert.ok(Date.now() - t0 < 2_000, 'bounded');

  const refused = await probeServedCert({ protocol: 'pop3', port: 1, implicitTls: true }, 'mail.example.com', { timeoutMs: 1_000 });
  assert.equal(refused.ok, false);
});

test('describeCert: trusted chain via a CA, expiry flag', () => {
  const d = describeCert(new X509Certificate(good.certPem).raw, 'mail.example.com', true, null, new Date(Date.now() + 20 * 365 * 86_400_000));
  assert.equal(d.trusted, true);
  assert.equal(d.expired, true);
  assert.equal(servedCertProblem({ protocol: 'imap', port: 1, implicitTls: true, mode: 'tls', ok: true, cert: d }), 'expired');
});

test('describeCert: an IP-literal host matches the certificate\'s IP SAN (10.9.6)', () => {
  const ip = forge.pki.createCertificate();
  const keys = forge.pki.rsa.generateKeyPair(1024);
  ip.publicKey = keys.publicKey;
  ip.serialNumber = '01';
  ip.validity.notBefore = new Date(Date.now() - 86_400_000);
  ip.validity.notAfter = new Date(Date.now() + 86_400_000);
  ip.setSubject([{ name: 'commonName', value: 'mail.example.com' }]);
  ip.setIssuer([{ name: 'commonName', value: 'mail.example.com' }]);
  ip.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: 'mail.example.com' }, { type: 7, ip: '192.0.2.10' }] }]);
  ip.sign(keys.privateKey, forge.md.sha256.create());
  const raw = new X509Certificate(forge.pki.certificateToPem(ip)).raw;
  const d = describeCert(raw, '192.0.2.10', true, null);
  assert.deepEqual([d.hostnameMatch, d.trusted, d.trustError], [true, true, null]);
  assert.equal(describeCert(raw, '192.0.2.11', true, null).hostnameMatch, false);
});

// ── GET /served ──────────────────────────────────────────────────────────────

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { requireAuth } = await import('../middleware/auth.js');
const { adminCertificatesRouter } = await import('../routes/admin/certificates.js');
const tok = core.signAccessToken({ sub: 'admin', email: 'admin@example.com', role: 'ORGANIZATION_MANAGEMENT', domainId: 'd1', sessionId: 's', mfaVerified: true });

test('localProbeHost: wildcard/loopback/own interfaces only — never a foreign host (no SSRF via listener rows)', () => {
  const own = new Set(['10.0.0.5', 'fe80::1']);
  assert.equal(localProbeHost('0.0.0.0', own), '127.0.0.1');
  assert.equal(localProbeHost('::', own), '127.0.0.1');
  assert.equal(localProbeHost('', own), '127.0.0.1');
  assert.equal(localProbeHost('localhost', own), '127.0.0.1');
  assert.equal(localProbeHost('127.0.0.2', own), '127.0.0.2');
  assert.equal(localProbeHost('[::1]', own), '::1');
  assert.equal(localProbeHost('10.0.0.5', own), '10.0.0.5', 'own interface address');
  assert.equal(localProbeHost('fe80::1%eth0', own), 'fe80::1');
  assert.equal(localProbeHost('10.0.0.6', own), null, 'other host in the LAN');
  assert.equal(localProbeHost('169.254.169.254', own), null, 'cloud metadata');
  assert.equal(localProbeHost('internal.example.com', own), null, 'host names are never resolved');
});

test('probeServedCert refuses a non-local listener address without connecting', async () => {
  const started = Date.now();
  const r = await probeServedCert({ protocol: 'imap', port: 993, implicitTls: true, host: '203.0.113.7' }, 'mail.example.com', { timeoutMs: 3_000 });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /not a local address/);
  assert.ok(Date.now() - started < 500, 'no connection attempt (would wait for the timeout)');
});

test('GET /served probes the configured listeners, matches the cert row and suggests a trusted one', async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use('/api/v1/admin/certificates', requireAuth, adminCertificatesRouter);
  const srv: Server = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    listeners = [
      { service: 'IMAP', address: '0.0.0.0', port: ports['imap'], ssl: false },
      { service: 'SMTP_RECEIVE', address: '127.0.0.1', port: ports['implicit'], ssl: true },
    ];
    const trusted = await createSelfSignedPem(['mail.example.com']);
    certRows = [
      { id: 'self', name: 'mail.localhost', type: 'SELF_SIGNED', status: 'ACTIVE', acmeStaging: false, certPem: other.certPem, keyPem: 'k', isActiveProtocol: true, isActiveHttps: false, services: ['SMTP', 'IMAP', 'POP3'] },
      { id: 'le', name: 'mail.example.com (LE)', type: 'LETSENCRYPT', status: 'ACTIVE', acmeStaging: false, certPem: trusted.certPem, keyPem: 'k', isActiveProtocol: false },
      { id: 'stg', name: 'staging', type: 'LETSENCRYPT', status: 'ACTIVE', acmeStaging: true, certPem: trusted.certPem, keyPem: 'k', isActiveProtocol: false },
    ];
    const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1/admin/certificates/served`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(r.status, 200);
    const body = await r.json() as { hostname: string; problem: boolean; ports: Row[]; suggestedCert: Row | null; unreadableKeys: Row[]; https: Row | null };
    assert.equal(body.https, null, 'the integrated HTTPS server is not running in this test');
    assert.equal(body.hostname, 'mail.example.com');
    assert.equal(body.problem, true);
    assert.equal(body.ports.length, 2);
    assert.equal(body.ports[0]!['port'], ports['implicit'], 'implicit TLS listeners first');
    const imap = body.ports.find((p) => p['port'] === ports['imap'])!;
    assert.equal(imap['certId'], 'self', 'served cert matched to its row by fingerprint');
    assert.equal(imap['problem'], 'self-signed');
    // 10.9.2 (additive): the names clients may use — public host name + imap.<mail domain>
    assert.deepEqual(imap['names'], ['mail.example.com', 'imap.example.com']);
    assert.deepEqual(imap['coveredNames'], []);
    assert.deepEqual(imap['uncoveredNames'], ['mail.example.com', 'imap.example.com']);
    assert.equal(imap['note'], null);
    const smtp = body.ports.find((p) => p['port'] === ports['implicit'])!;
    assert.deepEqual(smtp['names'], ['mail.example.com', 'smtp.example.com']);
    assert.deepEqual(smtp['coveredNames'], ['mail.example.com']);
    assert.deepEqual(body.suggestedCert, { id: 'le', name: 'mail.example.com (LE)' });
    // w1: the protocol certificate's stored key ('k') is unreadable → reported by name, no key data
    assert.deepEqual(body.unreadableKeys, [{ id: 'self', name: 'mail.localhost', services: ['SMTP', 'IMAP', 'POP3'], https: false }]);
  } finally {
    srv.close();
  }
});

test('10.9.8: GET /served — IMAP with its own imap.<domain> certificate is reported as served, without a problem or note', async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use('/api/v1/admin/certificates', requireAuth, adminCertificatesRouter);
  const srv: Server = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    listeners = [{ service: 'IMAP', address: '127.0.0.1', port: ports['sni'], ssl: true }];
    certRows = [
      { id: 'mail', name: 'mail.example.com', type: 'UPLOADED', status: 'ACTIVE', acmeStaging: false, certPem: good.certPem, keyPem: good.keyPem, isActiveProtocol: true, isActiveHttps: false, services: ['POP3'] },
      { id: 'imap', name: 'imap.example.com', type: 'UPLOADED', status: 'ACTIVE', acmeStaging: false, certPem: imapOwn.certPem, keyPem: imapOwn.keyPem, isActiveProtocol: true, isActiveHttps: false, services: ['IMAP'] },
    ];
    const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1/admin/certificates/served`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    const body = await r.json() as { ports: Row[] };
    const imap = body.ports[0]!;
    assert.equal(imap['certId'], 'imap', 'the IMAP certificate is what IMAP clients get (SNI imap.example.com)');
    assert.equal(imap['note'], null, 'clients of the public host name get the mail certificate — no "certificate error" note');
    assert.deepEqual(imap['coveredNames'], ['mail.example.com']);
  } finally {
    srv.close();
  }
});

// ── 10.9.2: per-port judgement against the public host name + protocol host names ──

type Probe = Parameters<typeof judgeServedPort>[0];
const served = (protocol: Probe['protocol'], altNames: string[], over: Partial<NonNullable<Probe['cert']>> = {}, port = 993): Probe => ({
  protocol, port, implicitTls: true, mode: 'tls', ok: true,
  cert: {
    subject: `CN=${altNames[0]}`, issuer: 'CN=R11', commonName: altNames[0] ?? null, altNames, validFrom: '', validTo: '',
    fingerprint256: altNames.join('|'), selfSigned: false,
    hostnameMatch: altNamesCover(altNames, 'mail.x.example'), trusted: true, chainTrusted: true, trustError: null, expired: false, ...over,
  },
});
const HOSTS = {
  publicHostname: 'mail.x.example',
  protocolHosts: {
    imap: protocolHostCandidates('imap', ['x.example']), smtp: protocolHostCandidates('smtp', ['x.example']),
    pop3: pop3HostCandidates(['x.example']),
  },
};

test('pop3HostCandidates (10.9.2): pop.<domain> and pop3.<domain> per mail domain, for the check only', () => {
  assert.deepEqual(pop3HostCandidates(['B.example', 'b.example.', null, 'localhost']), ['pop.b.example', 'pop3.b.example']);
});

test('judgeServedPort (10.9.2): a trusted certificate for pop.<domain> or pop3.<domain> on 995 → note, no problem', () => {
  for (const name of ['pop.x.example', 'pop3.x.example']) {
    const j = judgeServedPort(served('pop3', [name], {}, 995), HOSTS);
    assert.deepEqual([j.problem, j.note, j.coveredNames], [null, 'public-hostname-not-covered', [name]], name);
  }
  assert.deepEqual(judgeServedPort(served('pop3', ['pop.x.example'], {}, 995), HOSTS).names,
    ['mail.x.example', 'pop.x.example', 'pop3.x.example']);
  // self-signed stays a warning; pop.<domain> on the IMAP port does not count
  assert.equal(judgeServedPort(served('pop3', ['pop.x.example'], { selfSigned: true, trusted: false, chainTrusted: false }, 995), HOSTS).problem, 'self-signed');
  assert.equal(judgeServedPort(served('imap', ['pop.x.example']), HOSTS).problem, 'hostname-mismatch');
});

test('protocolHostCandidates: <protocol>.<domain> per mail domain, normalised, sorted, without duplicates', () => {
  assert.deepEqual(protocolHostCandidates('imap', ['B.example', 'a.example.', 'b.example', null, 'no domain', 'localhost']),
    ['imap.a.example', 'imap.b.example']);
});

test('altNamesCover: exact or a wildcard for exactly the leftmost label', () => {
  assert.equal(altNamesCover(['imap.x.example'], 'IMAP.x.example'), true);
  assert.equal(altNamesCover(['*.x.example'], 'imap.x.example'), true);
  assert.equal(altNamesCover(['*.x.example'], 'a.imap.x.example'), false);
  assert.equal(altNamesCover(['*.x.example'], 'x.example'), false);
  assert.equal(altNamesCover(['*.example'], 'x.example'), false, 'no wildcard over a single-label suffix');
  assert.equal(altNamesCover(['mail.x.example'], 'imap.x.example'), false);
});

test('judgeServedPort: a trusted certificate for imap.<domain> only on 993 → note, no problem', () => {
  const j = judgeServedPort(served('imap', ['imap.x.example']), HOSTS);
  assert.equal(j.problem, null);
  assert.equal(j.note, 'public-hostname-not-covered');
  assert.deepEqual(j.names, ['mail.x.example', 'imap.x.example']);
  assert.deepEqual(j.coveredNames, ['imap.x.example']);
  assert.deepEqual(j.uncoveredNames, ['mail.x.example']);
});

test('judgeServedPort: a certificate covering both names → OK without note', () => {
  const j = judgeServedPort(served('imap', ['mail.x.example', 'imap.x.example']), HOSTS);
  assert.equal(j.problem, null);
  assert.equal(j.note, null);
  assert.deepEqual(j.coveredNames, ['mail.x.example', 'imap.x.example']);
  assert.deepEqual(j.uncoveredNames, []);
  const pub = judgeServedPort(served('imap', ['mail.x.example']), HOSTS);
  assert.deepEqual([pub.problem, pub.note, pub.uncoveredNames], [null, null, ['imap.x.example']], 'public host name only: OK as before');
});

test('judgeServedPort: covering none of the names → hostname-mismatch; another protocol\'s name does not count', () => {
  assert.equal(judgeServedPort(served('imap', ['www.other.example']), HOSTS).problem, 'hostname-mismatch');
  const smtpName = judgeServedPort(served('imap', ['smtp.x.example']), HOSTS);
  assert.deepEqual([smtpName.problem, smtpName.note], ['hostname-mismatch', null], 'smtp.<domain> on the IMAP port');
  const pop3 = judgeServedPort(served('pop3', ['imap.x.example'], {}, 995), HOSTS);
  assert.deepEqual([pop3.problem, pop3.names], ['hostname-mismatch', ['mail.x.example', 'pop.x.example', 'pop3.x.example']],
    'imap.<domain> on the POP3 port');
  const smtp = judgeServedPort(served('smtp', ['smtp.x.example'], {}, 465), HOSTS);
  assert.deepEqual([smtp.problem, smtp.note], [null, 'public-hostname-not-covered']);
});

test('judgeServedPort: self-signed / expired / untrusted protocol certificates keep their warning', () => {
  assert.equal(judgeServedPort(served('imap', ['imap.x.example'], { selfSigned: true, trusted: false, chainTrusted: false }), HOSTS).problem, 'self-signed');
  assert.equal(judgeServedPort(served('imap', ['mail.x.example'], { selfSigned: true, trusted: false, chainTrusted: false }), HOSTS).problem, 'self-signed');
  assert.equal(judgeServedPort(served('imap', ['imap.x.example'], { expired: true }), HOSTS).problem, 'expired');
  const untrusted = judgeServedPort(served('imap', ['imap.x.example'], { trusted: false, chainTrusted: false, trustError: 'UNABLE_TO_GET_ISSUER_CERT' }), HOSTS);
  assert.deepEqual([untrusted.problem, untrusted.note], ['hostname-mismatch', null]);
  const down = judgeServedPort({ protocol: 'imap', port: 993, implicitTls: true, mode: 'tls', ok: false, error: 'refused' }, HOSTS);
  assert.deepEqual([down.problem, down.note, down.coveredNames, down.uncoveredNames], [null, null, [], []]);
});

const cand = (id: string, names: string[], validTo: number) => ({ id, name: id, validTo, covers: (h: string) => altNamesCover(names, h) });
const mailOnly = cand('mail', ['mail.x.example'], 2_000);
const both = cand('both', ['mail.x.example', 'imap.x.example'], 1_000);

test('pickMailSuggestion: never offered when it would replace a port in the note case', () => {
  const imapNote = judgeServedPort(served('imap', ['imap.x.example']), HOSTS);
  const smtpOk = judgeServedPort(served('smtp', ['mail.x.example'], {}, 465), HOSTS);
  assert.equal(pickMailSuggestion([mailOnly], [imapNote, smtpOk], HOSTS.publicHostname), null);
  // another port warns: still only a certificate that keeps imap.x.example
  const smtpSelf = judgeServedPort(served('smtp', ['mail.localhost'], { selfSigned: true, trusted: false, chainTrusted: false }, 465), HOSTS);
  assert.equal(pickMailSuggestion([mailOnly], [imapNote, smtpSelf], HOSTS.publicHostname), null);
  assert.equal(pickMailSuggestion([mailOnly, both], [imapNote, smtpSelf], HOSTS.publicHostname)?.id, 'both');
});

test('pickMailSuggestion: prefers a certificate for both names over a later-expiring public-only one; else the old rule', () => {
  const expiredImap = judgeServedPort(served('imap', ['imap.x.example'], { expired: true }), HOSTS);
  assert.equal(expiredImap.problem, 'expired');
  assert.equal(pickMailSuggestion([mailOnly, both], [expiredImap], HOSTS.publicHostname)?.id, 'both');
  assert.equal(pickMailSuggestion([mailOnly], [expiredImap], HOSTS.publicHostname)?.id, 'mail', 'no both-names certificate: old rule');
  const selfSigned = judgeServedPort(served('imap', ['mail.localhost'], { selfSigned: true, trusted: false, chainTrusted: false }), HOSTS);
  assert.equal(pickMailSuggestion([both, mailOnly], [selfSigned], HOSTS.publicHostname)?.id, 'mail', 'old rule: latest expiry');
  assert.equal(pickMailSuggestion([cand('imap', ['imap.x.example'], 3_000)], [selfSigned], HOSTS.publicHostname), null,
    'must cover the public host name');
});
