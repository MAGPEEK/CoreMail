/**
 * 10.8.2: the public HTTPS check — a real TLS handshake per outcome against local TLS
 * servers: a valid chain from a throwaway CA (injected into the check's trust list),
 * self-signed, wrong name, expired, incomplete chain, unreachable, timeout — plus the
 * verdict / hint rules that feed the BCP banner, the card and the MAPI warning.
 * Run: node --import tsx --test --test-force-exit src/lib/public-https-check.test.ts
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import tls from 'node:tls';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import forge from 'node-forge';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();
installFakePrisma();
const {
  checkPublicHttps, httpsTrustVerdict, httpsFixHint, checkableHostname, rowFingerprints, invalidReasonOf, httpsCheckNames,
} = await import('./public-https-check.js');

const HOST = 'mail.example.test';
const DAY = 86_400_000;
const key = () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  return { pem: privateKey, forge: forge.pki.privateKeyFromPem(privateKey) as forge.pki.rsa.PrivateKey };
};
let serial = 1;
function cert(o: { cn: string; names?: string[]; issuer?: { cn: string; key: forge.pki.rsa.PrivateKey }; key: forge.pki.rsa.PrivateKey; ca?: boolean; from?: number; to?: number }): string {
  const c = forge.pki.createCertificate();
  c.publicKey = forge.pki.setRsaPublicKey(o.key.n, o.key.e);
  c.serialNumber = (serial++).toString(16).padStart(4, '0');
  c.validity.notBefore = new Date(Date.now() + (o.from ?? -1) * DAY);
  c.validity.notAfter = new Date(Date.now() + (o.to ?? 90) * DAY);
  c.setSubject([{ name: 'commonName', value: o.cn }]);
  c.setIssuer([{ name: 'commonName', value: o.issuer?.cn ?? o.cn }]);
  c.setExtensions(o.ca
    ? [{ name: 'basicConstraints', cA: true, critical: true }, { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }]
    : [{ name: 'basicConstraints', cA: false }, { name: 'subjectAltName', altNames: (o.names ?? [o.cn]).map((value) => ({ type: 2, value })) }]);
  c.sign(o.issuer?.key ?? o.key, forge.md.sha256.create());
  return forge.pki.certificateToPem(c);
}

const servers: Array<net.Server> = [];
async function tlsServer(certPem: string, keyPem: string): Promise<number> {
  const s = tls.createServer({ cert: certPem, key: keyPem }, (sock) => sock.end());
  s.on('tlsClientError', () => undefined);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return (s.address() as AddressInfo).port;
}

let rootPem = '';
const ports: Record<string, number> = {};
let leafFingerprint = '';
before(async () => {
  const rootKey = key(); const interKey = key();
  rootPem = cert({ cn: 'Throwaway Test Root', key: rootKey.forge, ca: true, from: -10, to: 3650 });
  const interPem = cert({ cn: 'Throwaway Test Intermediate', key: interKey.forge, ca: true, issuer: { cn: 'Throwaway Test Root', key: rootKey.forge }, from: -10, to: 1000 });
  const leafKey = key();
  const leaf = cert({ cn: HOST, key: leafKey.forge, issuer: { cn: 'Throwaway Test Intermediate', key: interKey.forge } });
  leafFingerprint = new X509Certificate(leaf).fingerprint256;
  ports['valid'] = await tlsServer(`${leaf}${interPem}`, leafKey.pem);
  ports['incomplete'] = await tlsServer(leaf, leafKey.pem); // intermediate not sent
  const otherKey = key();
  ports['wrongName'] = await tlsServer(`${cert({ cn: 'other.example.test', key: otherKey.forge, issuer: { cn: 'Throwaway Test Intermediate', key: interKey.forge } })}${interPem}`, otherKey.pem);
  const expKey = key();
  ports['expired'] = await tlsServer(`${cert({ cn: HOST, key: expKey.forge, issuer: { cn: 'Throwaway Test Intermediate', key: interKey.forge }, from: -100, to: -1 })}${interPem}`, expKey.pem);
  const ssKey = key();
  ports['selfSigned'] = await tlsServer(cert({ cn: HOST, key: ssKey.forge }), ssKey.pem);
  // accepts TCP, never answers the TLS handshake
  const silent = net.createServer(() => undefined);
  servers.push(silent);
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
  ports['silent'] = (silent.address() as AddressInfo).port;
  // a free port: connection refused
  const tmp = net.createServer();
  await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
  ports['closed'] = (tmp.address() as AddressInfo).port;
  await new Promise<void>((r) => tmp.close(() => r()));
});
after(() => { for (const s of servers) s.close(); });

const check = (port: number, extra: Partial<Parameters<typeof checkPublicHttps>[0]> = {}) =>
  checkPublicHttps({ hostname: HOST, port, connectHost: '127.0.0.1', ca: [rootPem], timeoutMs: 1_500, ...extra });

describe('outcomes of a real handshake', () => {
  test('valid chain from the (injected) CA → valid; servedBy from the row fingerprints', async () => {
    const r = await check(ports['valid']!, { knownCerts: new Map([[leafFingerprint, { id: 'c1', name: HOST }]]) });
    assert.equal(r.outcome, 'valid', JSON.stringify(r));
    assert.equal(r.reason, null);
    assert.equal(r.peer?.commonName, HOST);
    assert.match(r.peer?.issuer ?? '', /Throwaway Test Intermediate/);
    assert.equal(r.servedBy, 'coremail');
    assert.equal(r.certId, 'c1');
    const upstream = await check(ports['valid']!);
    assert.equal(upstream.servedBy, 'upstream', 'not one of the rows → TLS terminated in front of CoreMail');
  });

  test('the same certificate without the injected CA is not trusted (default trust store only)', async () => {
    const r = await checkPublicHttps({ hostname: HOST, port: ports['valid']!, connectHost: '127.0.0.1', timeoutMs: 1_500 });
    assert.equal(r.outcome, 'invalid');
    assert.ok(r.reason === 'incomplete-chain' || r.reason === 'untrusted-chain', String(r.reason));
  });

  test('self-signed → invalid / self-signed', async () => {
    const r = await check(ports['selfSigned']!);
    assert.equal(r.outcome, 'invalid');
    assert.equal(r.reason, 'self-signed');
    assert.equal(r.peer?.selfSigned, true);
  });

  test('another name → invalid / wrong-name', async () => {
    const r = await check(ports['wrongName']!);
    assert.equal(r.outcome, 'invalid');
    assert.equal(r.reason, 'wrong-name', JSON.stringify(r.detail));
    assert.equal(r.peer?.commonName, 'other.example.test');
    // 10.9.6: the chain itself is trusted — only the name is wrong
    assert.equal(r.peer?.chainTrusted, true);
    assert.equal(r.detail, 'ERR_TLS_CERT_ALTNAME_INVALID');
  });

  test('expired → invalid / expired', async () => {
    const r = await check(ports['expired']!);
    assert.equal(r.outcome, 'invalid');
    assert.equal(r.reason, 'expired');
  });

  test('intermediate not sent → invalid / incomplete-chain', async () => {
    const r = await check(ports['incomplete']!);
    assert.equal(r.outcome, 'invalid');
    assert.equal(r.reason, 'incomplete-chain', String(r.detail));
  });

  test('refused, timeout and DNS failures are unverifiable (no alarm)', async () => {
    const refused = await check(ports['closed']!);
    assert.equal(refused.outcome, 'unverifiable');
    assert.equal(refused.reason, 'refused');
    const slow = await check(ports['silent']!, { timeoutMs: 1_000 });
    assert.equal(slow.outcome, 'unverifiable');
    assert.equal(slow.reason, 'timeout');
    const dns = await checkPublicHttps({ hostname: 'name-that-does-not-exist.invalid', port: 443, timeoutMs: 3_000 });
    assert.equal(dns.outcome, 'unverifiable');
    assert.ok(dns.reason === 'dns' || dns.reason === 'timeout', String(dns.reason));
    assert.equal(dns.peer, null);
  });
});

describe('rules', () => {
  test('only a configured, non-default host name is checked', () => {
    assert.equal(checkableHostname('Mail.Example.Test.'), 'mail.example.test');
    for (const h of ['', 'localhost', 'mail.local', 'mail.localhost', null]) assert.equal(checkableHostname(h), null, String(h));
  });

  test('verdict: the public check decides; unverifiable falls back to the integrated server only when it is the public endpoint', () => {
    const inProc = { listening: true, trusted: false };
    assert.equal(httpsTrustVerdict({ outcome: 'valid' }, false, inProc), 'ok', 'ingress serves a valid certificate — the self-signed pod certificate does not matter');
    assert.equal(httpsTrustVerdict({ outcome: 'invalid' }, false, { listening: true, trusted: true }), 'problem');
    assert.equal(httpsTrustVerdict({ outcome: 'unverifiable' }, false, inProc), 'unknown', 'hairpin NAT / split DNS: no alarm');
    assert.equal(httpsTrustVerdict(null, false, inProc), 'problem', 'not checked yet: the integrated server\'s view, as before');
    assert.equal(httpsTrustVerdict(null, false, { listening: true, trusted: true }), 'ok');
    assert.equal(httpsTrustVerdict({ outcome: 'unverifiable' }, true, inProc), 'problem', 'the integrated server was seen as the public endpoint before');
    assert.equal(httpsTrustVerdict({ outcome: 'unverifiable' }, true, { listening: true, trusted: true }), 'ok');
  });

  test('hint: never "switch on" for a switched-on certificate or when a proxy in front serves', () => {
    assert.equal(httpsFixHint('upstream', { id: 'a', isActiveHttps: false }), 'upstream');
    assert.equal(httpsFixHint('coremail', { id: 'a', isActiveHttps: false }), 'switch-on');
    assert.equal(httpsFixHint('coremail', { id: 'a', isActiveHttps: true }), 'not-served-yet');
    assert.equal(httpsFixHint('coremail', { id: 'a', isActiveHttps: true }, 'self'), 'not-served-yet', 'another (self-signed) row is presented');
    assert.equal(httpsFixHint('coremail', { id: 'a', isActiveHttps: true }, 'a'), 'replace', 'it IS presented and still invalid: the certificate itself');
    assert.equal(httpsFixHint('coremail', null), 'order');
    assert.equal(httpsFixHint(null, { id: 'a', isActiveHttps: true }), 'not-served-yet');
  });

  test('reason precedence and fingerprints', () => {
    const peer = { selfSigned: false, expired: false, validFrom: new Date(Date.now() - DAY).toISOString(), hostnameMatch: true } as never;
    assert.equal(invalidReasonOf('UNABLE_TO_GET_ISSUER_CERT_LOCALLY', peer), 'incomplete-chain');
    assert.equal(invalidReasonOf('CERT_REVOKED', peer), 'untrusted-chain');
    assert.equal(rowFingerprints([{ id: 'x', name: 'x', certPem: 'garbage' }, { id: 'y', name: 'y', certPem: null }]).size, 0);
  });
});

// ── 10.9: front mode ─────────────────────────────────────────────────────────

const front = await import('./public-https-check.js');
const COREMAIL_CSP = "default-src 'self';frame-ancestors 'none'";

/** A TLS server that answers one HTTP request with `answer` (proxy terminating TLS). */
async function httpsAnswerServer(certPem: string, keyPem: string, answer: string): Promise<number> {
  const s = tls.createServer({ cert: certPem, key: keyPem }, (sock) => {
    sock.once('data', () => { sock.end(answer); });
    sock.on('error', () => undefined);
  });
  s.on('tlsClientError', () => undefined);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return (s.address() as AddressInfo).port;
}

function peerOf(cn: string, issuer: string): Parameters<typeof front.frontOf>[0]['peer'] {
  return {
    subject: `CN=${cn}`, issuer, commonName: cn, altNames: [cn], validFrom: '2026-01-01T00:00:00.000Z', validTo: '2027-03-01T00:00:00.000Z',
    fingerprint256: 'AA', selfSigned: false, hostnameMatch: true, trusted: true, chainTrusted: true, trustError: null, expired: false,
  };
}
const core = (servedBy: 'coremail' | 'upstream' | null, outcome: 'valid' | 'invalid' | 'unverifiable', peer = peerOf(HOST, 'C=US, O=Let\'s Encrypt, CN=R11')) => ({
  hostname: HOST, port: 443, checkedAt: new Date().toISOString(), outcome, reason: null, detail: null,
  peer: outcome === 'unverifiable' ? null : peer, servedBy: outcome === 'unverifiable' ? null : servedBy, certId: null, certName: null,
});

describe('10.9 front mode', () => {
  test('frontOf: coremail → standalone / passthrough (HTTPS_PROXY_PROTOCOL_FROM), upstream → terminated, else unknown', () => {
    const o = { deployment: 'kubernetes' as const, proxyProtocolFrom: '' };
    const standalone = front.frontOf(core('coremail', 'valid'), o);
    assert.deepEqual(standalone, { mode: 'standalone', proxy: null, deployment: 'kubernetes', hint: { key: 'front.standalone', params: {} }, evidence: null });
    const pass = front.frontOf(core('coremail', 'invalid'), { ...o, proxyProtocolFrom: '10.42.0.0/16' });
    assert.equal(pass.mode, 'passthrough');
    assert.deepEqual(pass.hint, { key: 'front.passthrough', params: {} });
    const term = front.frontOf(core('upstream', 'valid'), o);
    assert.equal(term.mode, 'terminated');
    assert.equal(term.proxy, 'unknown', 'a trusted certificate alone names no proxy');
    assert.deepEqual(term.hint, { key: 'front.terminated', params: { proxy: 'unknown', issuer: 'R11', expiresAt: '2027-03-01T00:00:00.000Z', hosts: [HOST] } });
    const traefik = front.frontOf(core('upstream', 'invalid', peerOf('TRAEFIK DEFAULT CERT', 'CN=TRAEFIK DEFAULT CERT')), o);
    assert.equal(traefik.proxy, 'traefik');
    assert.equal(traefik.evidence?.certCn, 'TRAEFIK DEFAULT CERT');
    const viaHeader = front.frontOf(core('upstream', 'valid'), { ...o, httpEvidence: { port: 443, status: 200, server: 'Caddy' } });
    assert.equal(viaHeader.proxy, 'caddy');
    assert.equal(viaHeader.hint?.params['server'], 'Caddy');
    assert.equal(front.frontOf(core(null, 'unverifiable'), o).mode, 'unknown');
    assert.equal(front.frontOf(core('upstream', 'unverifiable'), o).hint, null);
    assert.equal(front.frontOf({ ...core('upstream', 'valid'), peer: null }, o).mode, 'unknown', 'never terminated without a presented certificate');
  });

  test('httpEvidenceOfRaw: status, headers, chunked body', () => {
    const ev = front.httpEvidenceOfRaw(Buffer.from('HTTP/1.1 404 Not Found\r\nServer: nginx/1.27.0\r\nTransfer-Encoding: chunked\r\nLocation: http://10.0.0.1/\r\n\r\n12\r\n404 page not found\r\n0\r\n\r\n', 'latin1'));
    assert.deepEqual([ev?.status, ev?.server, ev?.coremail], [404, 'nginx/1.27.0', false]);
    assert.match(ev?.bodySnippet ?? '', /^404 page not found/);
    assert.doesNotMatch(JSON.stringify(ev), /10\.0\.0\.1/);
    assert.equal(front.httpEvidenceOfRaw(Buffer.from('garbage')), null);
  });

  test('real handshake + GET over the connection: Traefik default certificate / Caddy header; CoreMail behind → unknown proxy', async () => {
    const k = key();
    const traefikPort = await httpsAnswerServer(cert({ cn: 'TRAEFIK DEFAULT CERT', key: k.forge }), k.pem,
      'HTTP/1.1 404 Not Found\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 19\r\nConnection: close\r\n\r\n404 page not found\n');
    const t = await check(traefikPort, { httpProbe: true, deployment: 'kubernetes', proxyProtocolFrom: '' });
    assert.equal(t.outcome, 'invalid');
    assert.equal(t.servedBy, 'upstream');
    assert.deepEqual([t.front.mode, t.front.proxy, t.front.evidence?.status, t.front.evidence?.bodySnippet], ['terminated', 'traefik', 404, '404 page not found']);

    const k2 = key();
    const caddyPort = await httpsAnswerServer(cert({ cn: HOST, key: k2.forge }), k2.pem,
      `HTTP/1.1 200 OK\r\nServer: Caddy\r\nContent-Security-Policy: ${COREMAIL_CSP}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`);
    const c = await check(caddyPort, { httpProbe: true, deployment: 'docker', proxyProtocolFrom: '' });
    assert.deepEqual([c.front.mode, c.front.proxy, c.front.hint?.key], ['terminated', 'caddy', 'front.terminated']);

    const k3 = key();
    const plainPort = await httpsAnswerServer(cert({ cn: HOST, key: k3.forge }), k3.pem,
      `HTTP/1.1 200 OK\r\nContent-Security-Policy: ${COREMAIL_CSP}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`);
    const p = await check(plainPort, { httpProbe: true, deployment: 'bare', proxyProtocolFrom: '' });
    assert.deepEqual([p.front.mode, p.front.proxy], ['terminated', 'unknown']);

    // no probe: handshake only (servers that never answer HTTP do not slow the check)
    const noProbe = await check(ports['selfSigned']!, { deployment: 'bare', proxyProtocolFrom: '' });
    assert.deepEqual([noProbe.front.mode, noProbe.front.evidence?.status], ['terminated', undefined]);
    const silentProbe = await check(ports['selfSigned']!, { httpProbe: true, deployment: 'bare', proxyProtocolFrom: '' });
    assert.equal(silentProbe.outcome, 'invalid', 'a probe without answer keeps the handshake result');
    assert.equal(silentProbe.front.mode, 'terminated');

    // CoreMail's own certificate → standalone, no GET sent
    const own = await check(ports['valid']!, { httpProbe: true, knownCerts: new Map([[leafFingerprint, { id: 'c1', name: HOST }]]), deployment: 'bare', proxyProtocolFrom: '' });
    assert.deepEqual([own.front.mode, own.front.hint?.key], ['standalone', 'front.standalone']);
    const closed = await check(ports['closed']!, { httpProbe: true, deployment: 'bare' });
    assert.equal(closed.front.mode, 'unknown');
  });

  test('httpsTerminatedByProxy / httpsProvidedBy: terminated only (valid or invalid handshake); never standalone / passthrough / unknown', () => {
    try {
      front.resetPublicHttpsCache();
      assert.equal(front.httpsTerminatedByProxy(), false, 'not checked yet');
      assert.equal(front.publicHttpsFront(), null);
      for (const outcome of ['valid', 'invalid'] as const) {
        front.setPublicHttpsResultForTests({ ...core('upstream', outcome, peerOf('TRAEFIK DEFAULT CERT', 'CN=TRAEFIK DEFAULT CERT')) });
        assert.equal(front.httpsTerminatedByProxy(), true, outcome);
        assert.deepEqual(front.httpsProvidedBy(), { proxy: 'traefik', issuer: 'TRAEFIK DEFAULT CERT', expiresAt: '2027-03-01T00:00:00.000Z' });
      }
      front.setPublicHttpsResultForTests(core('coremail', 'valid'));
      assert.equal(front.httpsTerminatedByProxy(), false, 'standalone');
      const c = core('coremail', 'valid');
      front.setPublicHttpsResultForTests({ ...c, front: front.frontOf(c, { proxyProtocolFrom: '10.0.0.0/8' }) });
      assert.equal(front.publicHttpsFront()?.mode, 'passthrough');
      assert.equal(front.httpsTerminatedByProxy(), false, 'passthrough');
      assert.equal(front.httpsProvidedBy(), null);
      front.setPublicHttpsResultForTests(core(null, 'unverifiable'));
      assert.equal(front.httpsTerminatedByProxy(), false, 'unknown');
    } finally {
      front.resetPublicHttpsCache();
    }
  });
});

test('10.9.9: HTTPS names per mail domain — autodiscover plus concrete names of certificates served on HTTPS', () => {
  const k = key();
  const certs = [
    { certPem: cert({ cn: 'webmail.b.test', names: ['webmail.b.test', 'x.other.test'], key: k.forge }), isActiveHttps: false },
    { certPem: cert({ cn: '*.c.test', names: ['*.c.test'], key: k.forge }), isActiveHttps: false },
    { certPem: cert({ cn: 'imap.b.test', names: ['imap.b.test'], key: k.forge }), isActiveHttps: false, sniDisabled: ['HTTPS'] },
    { certPem: cert({ cn: 'mail.a.test', names: ['mail.a.test'], key: k.forge }), isActiveHttps: true, sniDisabled: ['HTTPS'] },
  ];
  assert.deepEqual(httpsCheckNames(['a.test', 'B.test', 'c.test'], certs, 'mail.a.test'),
    ['autodiscover.a.test', 'autodiscover.b.test', 'autodiscover.c.test', 'webmail.b.test']);
});
