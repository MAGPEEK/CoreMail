/**
 * 10.9 release fix (tls-proxy.ts reloadServer): a TLS reload of the integrated
 * HTTPS server swaps the certificates on the running listener
 * (server.setSecureContext + the SNI map) instead of closing it and listening
 * again. Before, every reload left a gap in which the port refused new
 * connections — a few milliseconds normally, up to 5 s (stopHttpsServer's
 * timeout) while a request was in flight (EAS Ping, SSE, MAPI
 * NotificationWait, an upload) — so an admin switching HTTPS off over HTTPS,
 * or any client connecting during a certificate change, was cut off.
 * Real local HTTPS server on a free port with throwaway certificates; Prisma
 * is the test fake.
 * Run: node --import tsx --test --test-force-exit src/lib/tls-proxy-reload.test.ts
 */
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';
import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import forge from 'node-forge';
import { setTestEnv, installFakePrisma } from '../test-support/fake-prisma.js';

const HOST = 'reload.test';

/** A free local port for HTTPS_PORT (read once when tls-proxy.ts is imported). */
async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const PORT = await freePort();
process.env['HTTPS_PORT'] = String(PORT);
setTestEnv();

interface Row {
  id: string; name: string; certPem: string; keyPem: string; chainPem: string | null; domains: string[];
  isActiveHttps: boolean; createdAt: Date; acmeStaging: boolean; type: string;
}
const rows: Row[] = [];
let legacyTls = false;
installFakePrisma({
  certificate: { findMany: () => rows.map((r) => ({ ...r })) },
  serverSettings: { findUnique: () => ({ httpsAllowLegacyTls: legacyTls, setupCertificateChoice: null }) },
});
const express = (await import('express')).default;
const { reloadServer, httpsServerState } = await import('../tls-proxy.js');

/** Self-signed certificate for HOST (RSA 2048, key from node:crypto — fast). */
function makeCert(serial: string): { certPem: string; keyPem: string; fp: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const c = forge.pki.createCertificate();
  c.publicKey = forge.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' }).toString());
  c.serialNumber = serial;
  c.validity.notBefore = new Date(Date.now() - 86_400_000);
  c.validity.notAfter = new Date(Date.now() + 86_400_000);
  const name = [{ name: 'commonName', value: HOST }];
  c.setSubject(name);
  c.setIssuer(name);
  c.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: HOST }] }]);
  c.sign(forge.pki.privateKeyFromPem(keyPem), forge.md.sha256.create());
  const certPem = forge.pki.certificateToPem(c);
  return { certPem, keyPem, fp: new X509Certificate(certPem).fingerprint256 };
}

function row(id: string, cert: { certPem: string; keyPem: string }, isActiveHttps: boolean): Row {
  return {
    id, name: id, certPem: cert.certPem, keyPem: cert.keyPem, chainPem: null, domains: [HOST],
    isActiveHttps, createdAt: new Date(), acmeStaging: false, type: 'CUSTOM',
  };
}

type Handshake = { ok: true; fp: string; version: string | null } | { ok: false; code: string };

/** One TLS handshake with the server (SNI = HOST unless `servername` is ''). */
function handshake(opts: tls.ConnectionOptions = {}): Promise<Handshake> {
  return new Promise((resolve) => {
    const s = tls.connect({ host: '127.0.0.1', port: PORT, servername: HOST, rejectUnauthorized: false, ...opts }, () => {
      const peer = s.getPeerCertificate();
      const out: Handshake = { ok: true, fp: new X509Certificate(peer.raw).fingerprint256, version: s.getProtocol() };
      s.destroy();
      resolve(out);
    });
    s.once('error', (e: NodeJS.ErrnoException) => resolve({ ok: false, code: e.code ?? e.message }));
    s.setTimeout(5_000, () => { s.destroy(); resolve({ ok: false, code: 'timeout' }); });
  });
}

const app = express();
app.get('/', (_req, res) => { res.send('ok'); });
let certA: ReturnType<typeof makeCert>;
let certB: ReturnType<typeof makeCert>;
const held: tls.TLSSocket[] = [];

before(() => {
  certA = makeCert('0a');
  certB = makeCert('0b');
});

after(async () => {
  for (const s of held) s.destroy();
  rows.length = 0;
  await reloadServer(app); // no certificate left → the server stops
});

test('a reload swaps the certificate on the running listener — no gap, also with a request in flight', async () => {
  rows.splice(0, rows.length, row('a', certA, true));
  await reloadServer(app);
  assert.equal(httpsServerState().listening, true);
  const first = await handshake();
  assert.ok(first.ok && first.fp === certA.fp, `certificate A served: ${JSON.stringify(first)}`);

  // A request in flight (headers not complete yet) — the old reload closed the
  // listener and waited up to 5 s for this connection before listening again.
  const inFlight = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const s = tls.connect({ host: '127.0.0.1', port: PORT, servername: HOST, rejectUnauthorized: false }, () => {
      s.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n`);
      resolve(s);
    });
    s.once('error', reject);
  });
  inFlight.on('error', () => undefined);
  held.push(inFlight);

  rows.splice(0, rows.length, row('a', certA, false), row('b', certB, true));
  const started = Date.now();
  let done = false;
  const reload = reloadServer(app).finally(() => { done = true; });
  const during: Handshake[] = [];
  while (!done && Date.now() - started < 8_000) {
    during.push(await handshake());
    await new Promise((r) => setTimeout(r, 2));
  }
  await reload;
  const took = Date.now() - started;

  const refused = during.filter((h): h is Extract<Handshake, { ok: false }> => !h.ok);
  assert.equal(refused.length, 0,
    `${refused.length} of ${during.length} connections refused while the reload ran (${[...new Set(refused.map((h) => h.code))].join(', ')})`);
  assert.ok(took < 2_000, `the reload took ${took} ms (waited for the in-flight request)`);
  assert.equal(httpsServerState().listening, true);
  const swapped = await handshake();
  assert.ok(swapped.ok && swapped.fp === certB.fp, `certificate B served after the reload: ${JSON.stringify(swapped)}`);
  const noSni = await handshake({ servername: '' });
  assert.ok(noSni.ok && noSni.fp === certB.fp, `no SNI → the HTTPS certificate (default context): ${JSON.stringify(noSni)}`);
  assert.equal(inFlight.destroyed, false, 'the in-flight connection is left alone');
  inFlight.destroy(); // stopping the server (last test) would wait for it
});

test('reloads apply the HTTPS legacy-TLS setting on the running listener (TLS 1.2+ by default)', async () => {
  // TLS 1.0/1.1 needs the client's security level 0 as well
  const legacyClient: tls.ConnectionOptions = { minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT:@SECLEVEL=0' };
  rows.splice(0, rows.length, row('b', certB, true));
  legacyTls = false;
  await reloadServer(app);
  const modern = await handshake();
  assert.ok(modern.ok, `TLS 1.2+ client: ${JSON.stringify(modern)}`);
  const refusedOld = await handshake(legacyClient);
  assert.equal(refusedOld.ok, false, 'TLS 1.1 refused while legacy TLS is off');

  legacyTls = true;
  await reloadServer(app);
  const old = await handshake(legacyClient);
  assert.ok(old.ok && /^TLSv1(\.1)?$/.test(old.version ?? ''), `TLS 1.0/1.1 accepted once legacy TLS is on: ${JSON.stringify(old)}`);

  legacyTls = false;
  await reloadServer(app);
  const again = await handshake(legacyClient);
  assert.equal(again.ok, false, 'TLS 1.1 refused again after legacy TLS is switched off');
  assert.ok((await handshake()).ok);
});

test('no certificate left → the listener stops; a later certificate starts it again', async () => {
  rows.length = 0;
  await reloadServer(app);
  assert.equal(httpsServerState().listening, false);
  const none = await handshake();
  assert.equal(none.ok, false, 'nothing listens');

  rows.splice(0, rows.length, row('a', certA, true));
  await reloadServer(app);
  assert.equal(httpsServerState().listening, true);
  const back = await handshake();
  assert.ok(back.ok && back.fp === certA.fp, JSON.stringify(back));
});
