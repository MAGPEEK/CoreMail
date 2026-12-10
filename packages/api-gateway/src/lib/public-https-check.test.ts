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
  checkPublicHttps, httpsTrustVerdict, httpsFixHint, checkableHostname, rowFingerprints, invalidReasonOf,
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
