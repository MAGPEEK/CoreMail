/**
 * 10.9: PROXY protocol front of the integrated HTTPS server
 * (tls-proxy.ts createProxyProtocolFront) on a real local TLS server with a
 * throwaway self-signed certificate. 127.0.0.1 is the "reverse proxy" in the
 * trusted configuration and excluded in the others.
 * Run: node --import tsx --test --test-force-exit src/lib/proxy-protocol-front.test.ts
 */
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';
import forge from 'node-forge';
import { setTestEnv, installFakePrisma } from '../test-support/fake-prisma.js';

setTestEnv();
installFakePrisma();
const express = (await import('express')).default;
const { createProxyProtocolFront, attachHttpsListener, stopHttpsServer } = await import('../tls-proxy.js');
const { loadHttpHardeningConfig, createHttpConnectionGuard } = await import('./http-hardening.js');
const { isTrustedProxySource, loadProxyProtocolTrust } = await import('./proxy-protocol.js');
const { auditContext } = await import('./audit.js');

let certPem = '';
let keyPem = '';
const closers: Array<() => void> = [];
after(() => { for (const c of closers) c(); });

before(() => {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const c = forge.pki.createCertificate();
  c.publicKey = keys.publicKey;
  c.serialNumber = '01';
  c.validity.notBefore = new Date(Date.now() - 86_400_000);
  c.validity.notAfter = new Date(Date.now() + 86_400_000);
  const name = [{ name: 'commonName', value: 'proxy-protocol.test' }];
  c.setSubject(name);
  c.setIssuer(name);
  c.sign(keys.privateKey, forge.md.sha256.create());
  certPem = forge.pki.certificateToPem(c);
  keyPem = forge.pki.privateKeyToPem(keys.privateKey);
});

interface Seen { ip: string; socketAddress: string; family: string; port: number; auditIp: string }

/** HTTPS app behind the front; responds with what the app sees as the client. */
async function startFront(trusted: string, headerTimeoutMs?: number): Promise<{ port: number; admitted: Array<{ peer: string; trusted: boolean }> }> {
  const app = express();
  app.set('trust proxy', false);
  app.get('/', (req, res) => {
    const seen: Seen = {
      ip: req.ip ?? '',
      socketAddress: req.socket.remoteAddress ?? '',
      family: req.socket.remoteFamily ?? '',
      port: req.socket.remotePort ?? -1,
      auditIp: auditContext(req).ipAddress ?? '',
    };
    res.json(seen);
  });
  const server = https.createServer({ cert: certPem, key: keyPem }, app);
  const admitted: Array<{ peer: string; trusted: boolean }> = [];
  const front = createProxyProtocolFront(server, {
    isTrusted: (ip) => isTrustedProxySource(ip, trusted),
    enabled: trusted.trim() !== '',
    admit: (socket, trustedPeer) => { admitted.push({ peer: socket.remoteAddress ?? '', trusted: trustedPeer }); return true; },
    ...(headerTimeoutMs !== undefined ? { headerTimeoutMs } : {}),
  });
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  closers.push(() => { front.close(); server.close(); server.closeAllConnections(); });
  return { port: (front.address() as AddressInfo).port, admitted };
}

/** Connects, sends `preamble` (in `chunks` pieces), then speaks HTTPS; resolves with the app's view. */
async function request(port: number, preamble: Buffer = Buffer.alloc(0), pieces = 1): Promise<Seen> {
  const raw = net.connect(port, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { raw.once('connect', resolve); raw.once('error', reject); });
  const size = Math.ceil(preamble.length / pieces) || 1;
  for (let i = 0; i < preamble.length; i += size) {
    raw.write(preamble.subarray(i, i + size));
    if (pieces > 1) await new Promise((r) => setTimeout(r, 5));
  }
  return new Promise<Seen>((resolve, reject) => {
    const t = tls.connect({ socket: raw, rejectUnauthorized: false, servername: 'proxy-protocol.test' }, () => {
      t.write('GET / HTTP/1.1\r\nHost: proxy-protocol.test\r\nConnection: close\r\n\r\n');
    });
    let data = '';
    t.on('data', (d: Buffer) => { data += d.toString('utf8'); });
    t.on('error', reject);
    t.on('close', () => {
      const body = data.split('\r\n\r\n')[1];
      if (!body) { reject(new Error(`no HTTP response: ${JSON.stringify(data)}`)); return; }
      resolve(JSON.parse(body) as Seen);
    });
  });
}

/** Sends `bytes` and waits for the server to close; returns the time and whatever came back. */
async function expectClosed(port: number, bytes: Buffer, limitMs = 3_000): Promise<{ ms: number; received: number }> {
  const raw = net.connect(port, '127.0.0.1');
  const start = Date.now();
  let received = 0;
  raw.on('data', (d: Buffer) => { received += d.length; });
  raw.on('error', () => undefined);
  raw.once('connect', () => { if (bytes.length > 0) raw.write(bytes); });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { raw.destroy(); reject(new Error('connection was not closed by the server')); }, limitMs);
    raw.once('close', () => { clearTimeout(timer); resolve(); });
  });
  return { ms: Date.now() - start, received };
}

const V2_SIG = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);

function v2Inet6(src: string, sport: number, tlv = Buffer.alloc(0)): Buffer {
  const body = Buffer.alloc(36);
  expandV6(src).forEach((g, i) => body.writeUInt16BE(g, i * 2));
  expandV6('::1').forEach((g, i) => body.writeUInt16BE(g, 16 + i * 2));
  body.writeUInt16BE(sport, 32);
  body.writeUInt16BE(443, 34);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(body.length + tlv.length);
  return Buffer.concat([V2_SIG, Buffer.from([0x21, 0x21]), len, body, tlv]);
}

/** `a:b::c` → 8 groups (test input only: no embedded IPv4). */
function expandV6(text: string): number[] {
  const [head, tail] = text.split('::') as [string, string | undefined];
  const h = head ? head.split(':').map((x) => parseInt(x, 16)) : [];
  const t = tail ? tail.split(':').map((x) => parseInt(x, 16)) : [];
  return [...h, ...Array<number>(8 - h.length - t.length).fill(0), ...t];
}

const V2_LOCAL = Buffer.concat([V2_SIG, Buffer.from([0x20, 0x00, 0x00, 0x00])]);

// ── Trusted proxy (127.0.0.1 listed) ─────────────────────────────────────────

test('(1) v1 from a trusted peer: handshake succeeds, client address = header source (req.ip, socket, audit)', async () => {
  const { port, admitted } = await startFront('127.0.0.1/32, 2001:db8::/32');
  const seen = await request(port, Buffer.from('PROXY TCP4 203.0.113.7 127.0.0.1 40001 443\r\n'));
  assert.deepEqual(seen, { ip: '203.0.113.7', socketAddress: '203.0.113.7', family: 'IPv4', port: 40001, auditIp: '203.0.113.7' });
  // admission ran on the raw socket of the proxy, flagged as trusted (per-IP cap exempt)
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0]!.trusted, true);
  assert.match(admitted[0]!.peer, /127\.0\.0\.1$/);
});

test('(1b) v1 header split over several TCP segments still works', async () => {
  const { port } = await startFront('127.0.0.1');
  const seen = await request(port, Buffer.from('PROXY TCP6 2001:db8::99 ::1 40002 443\r\n'), 6);
  assert.equal(seen.ip, '2001:db8::99');
  assert.equal(seen.family, 'IPv6');
});

test('(2) v2 (INET6 + TLVs) from a trusted peer: client address = header source', async () => {
  const { port } = await startFront('127.0.0.1');
  const tlv = Buffer.from([0x04, 0x00, 0x02, 0x00, 0x00]); // PP2_TYPE_NOOP
  const seen = await request(port, v2Inet6('2001:db8:5::7', 40003, tlv));
  assert.equal(seen.ip, '2001:db8:5::7');
  assert.equal(seen.socketAddress, '2001:db8:5::7');
  assert.equal(seen.port, 40003);
  assert.equal(seen.auditIp, '2001:db8:5::7');
});

test('(2b) v2 LOCAL and a loopback header source keep the socket address', async () => {
  const { port } = await startFront('127.0.0.1');
  assert.match((await request(port, V2_LOCAL)).ip, /127\.0\.0\.1$/);
  assert.match((await request(port, Buffer.from('PROXY TCP4 127.0.0.5 127.0.0.1 1 443\r\n'))).ip, /127\.0\.0\.1$/);
  assert.match((await request(port, Buffer.from('PROXY UNKNOWN\r\n'))).ip, /127\.0\.0\.1$/);
});

test('(4) trusted peer without a header: normal TLS, client address = socket address', async () => {
  const { port } = await startFront('127.0.0.1');
  const seen = await request(port);
  assert.match(seen.ip, /127\.0\.0\.1$/);
  assert.match(seen.socketAddress, /127\.0\.0\.1$/);
});

test('trusted peer: malformed or oversized header → connection closed', async () => {
  const { port } = await startFront('127.0.0.1');
  assert.equal((await expectClosed(port, Buffer.from('PROXY TCP4 999.0.0.1 127.0.0.1 1 443\r\n'))).received, 0);
  assert.equal((await expectClosed(port, Buffer.from(`PROXY UNKNOWN ${'x'.repeat(200)}`))).received, 0);
  assert.equal((await expectClosed(port, Buffer.concat([V2_SIG, Buffer.from([0x21, 0x11, 0xff, 0xff])]))).received, 0);
});

// ── Untrusted peer / feature off ─────────────────────────────────────────────

test('(3) header from an untrusted peer → connection destroyed (v1 and v2); plain TLS still works', async () => {
  const { port, admitted } = await startFront('10.0.0.0/8, 2001:db8::/32');
  assert.equal((await expectClosed(port, Buffer.from('PROXY TCP4 203.0.113.7 127.0.0.1 40004 443\r\n'))).received, 0);
  assert.equal((await expectClosed(port, v2Inet6('2001:db8::7', 1))).received, 0);
  assert.equal(admitted.every((a) => !a.trusted), true, 'untrusted peers keep the per-IP cap');
  const seen = await request(port);
  assert.match(seen.ip, /127\.0\.0\.1$/);
});

test('(5) feature off + header → connection destroyed; plain TLS unchanged', async () => {
  const { port } = await startFront('');
  assert.equal((await expectClosed(port, Buffer.from('PROXY TCP4 203.0.113.7 127.0.0.1 40005 443\r\n'))).received, 0);
  assert.equal((await expectClosed(port, V2_LOCAL)).received, 0);
  assert.match((await request(port)).ip, /127\.0\.0\.1$/);
});

test('(5b) neither TLS nor PROXY (plain HTTP on the HTTPS port) is handed to TLS as before and fails there', async () => {
  const { port } = await startFront('127.0.0.1');
  const r = await expectClosed(port, Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
  assert.ok(r.ms < 3_000);
});

// ── Slow header ──────────────────────────────────────────────────────────────

test('(6) slow header (partial PROXY line, or nothing at all) → closed after the header timeout', async () => {
  const { port } = await startFront('127.0.0.1', 200);
  const partial = await expectClosed(port, Buffer.from('PROXY TCP4 203.0.'));
  assert.ok(partial.ms >= 150 && partial.ms < 2_000, `closed after ${partial.ms} ms`);
  const signature = await expectClosed(port, Buffer.from('PRO'));
  assert.ok(signature.ms >= 150 && signature.ms < 2_000, `closed after ${signature.ms} ms`);
  const silent = await expectClosed(port, Buffer.alloc(0));
  assert.ok(silent.ms >= 150 && silent.ms < 2_000, `closed after ${silent.ms} ms`);
});

test('admission refused → nothing is read, connection closed', async () => {
  const server = https.createServer({ cert: certPem, key: keyPem }, (_req, res) => res.end('x'));
  const front = createProxyProtocolFront(server, {
    isTrusted: () => true,
    enabled: true,
    admit: (socket) => { socket.destroy(); return false; },
  });
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  closers.push(() => { front.close(); server.close(); });
  const r = await expectClosed((front.address() as AddressInfo).port, Buffer.from('PROXY UNKNOWN\r\n'));
  assert.equal(r.received, 0);
});

// ── Standalone vs. front mode (attachHttpsListener) and graceful stop ─────────

/** The hardening bundle httpHardening() would build (without its logging / interval). */
function testHardening(): Parameters<typeof attachHttpsListener>[2] {
  const { config } = loadHttpHardeningConfig({});
  return { config, guard: createHttpConnectionGuard(config).guard, stallWatcher: undefined };
}

/** HTTPS app with `/` (immediate) and `/slow` (answers after `slowMs`). */
function slowApp(slowMs: number): https.Server {
  return https.createServer({ cert: certPem, key: keyPem }, (req, res) => {
    if (req.url === '/slow') setTimeout(() => res.end('slow-done'), slowMs);
    else res.end('ok');
  });
}

/** One HTTPS request on a fresh connection (keep-alive unless `close`); resolves with the TLS socket and the response text. */
async function httpsGet(port: number, path: string, close: boolean): Promise<{ socket: tls.TLSSocket; response: Promise<string> }> {
  const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false, servername: 'proxy-protocol.test' });
  socket.on('error', () => undefined);
  await new Promise<void>((resolve) => socket.once('secureConnect', () => resolve()));
  socket.write(`GET ${path} HTTP/1.1\r\nHost: proxy-protocol.test\r\nConnection: ${close ? 'close' : 'keep-alive'}\r\n\r\n`);
  const response = new Promise<string>((resolve) => {
    let data = '';
    socket.on('data', (d: Buffer) => {
      data += d.toString('utf8');
      if (/\r\n\r\n[\s\S]*(ok|slow-done)$/.test(data)) resolve(data);
    });
    socket.on('close', () => resolve(data));
  });
  return { socket, response };
}

test('standalone (HTTPS_PROXY_PROTOCOL_FROM empty): no front, hardenHttpServer admission, server listens itself', async () => {
  for (const env of [{}, { HTTPS_PROXY_PROTOCOL_FROM: '' }, { HTTPS_PROXY_PROTOCOL_FROM: 'not-an-ip, 10.0.0.0/99' }]) {
    const server = slowApp(0);
    const before = server.listenerCount('connection');
    assert.equal(attachHttpsListener(server, loadProxyProtocolTrust(env), testHardening()), null, JSON.stringify(env));
    assert.equal(server.listenerCount('connection'), before + 1, 'hardenHttpServer admission on the HTTPS server');
    server.close();
  }

  const server = slowApp(0);
  assert.equal(attachHttpsListener(server, loadProxyProtocolTrust({}), testHardening()), null);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => { server.close(); server.closeAllConnections(); });
  const port = (server.address() as AddressInfo).port;
  const { response } = await httpsGet(port, '/', true);
  assert.match(await response, /\r\n\r\nok$/);
  // a PROXY header is not parsed: it fails the TLS handshake as before 10.9
  assert.ok((await expectClosed(port, Buffer.from('PROXY TCP4 203.0.113.7 127.0.0.1 1 443\r\n'))).ms < 3_000);
});

test('front mode (one trusted entry): a front is returned, the HTTPS server gets no admission listener', () => {
  const server = slowApp(0);
  const before = server.listenerCount('connection');
  const front = attachHttpsListener(server, loadProxyProtocolTrust({ HTTPS_PROXY_PROTOCOL_FROM: '127.0.0.1, junk' }), testHardening());
  assert.ok(front instanceof net.Server);
  assert.notEqual(front, server);
  assert.equal(server.listenerCount('connection'), before);
  server.close();
});

for (const mode of ['standalone', 'front'] as const) {
  test(`stopHttpsServer (${mode}): waits for a busy request, closes idle keep-alive connections at once`, async () => {
    const server = slowApp(400);
    const trust = loadProxyProtocolTrust(mode === 'front' ? { HTTPS_PROXY_PROTOCOL_FROM: '127.0.0.1' } : {});
    const front = attachHttpsListener(server, trust, testHardening());
    const listener: net.Server = front ?? server;
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    closers.push(() => { listener.close(); server.close(); server.closeAllConnections(); });
    const port = (listener.address() as AddressInfo).port;

    // idle keep-alive connection only → stop returns quickly
    const idle = await httpsGet(port, '/', false);
    assert.match(await idle.response, /keep-alive/i);
    // busy request (Connection: close) → stop waits until it is done and its connection is closed
    const busy = await httpsGet(port, '/slow', true);
    await new Promise((r) => setTimeout(r, 50));
    const start = Date.now();
    await stopHttpsServer(server, front, 3_000);
    const ms = Date.now() - start;
    assert.match(await busy.response, /slow-done$/);
    assert.ok(ms >= 250 && ms < 2_500, `stop took ${ms} ms`);
    assert.equal(idle.socket.destroyed || idle.socket.readableEnded, true, 'idle keep-alive connection closed');

    // nothing open → immediate
    const server2 = slowApp(0);
    const front2 = attachHttpsListener(server2, trust, testHardening());
    const listener2: net.Server = front2 ?? server2;
    await new Promise<void>((resolve) => listener2.listen(0, '127.0.0.1', resolve));
    const t2 = Date.now();
    await stopHttpsServer(server2, front2, 3_000);
    assert.ok(Date.now() - t2 < 500);
  });
}

test('front mode keeps the HTTP headersTimeout check (slowloris): incomplete headers → 408 and close', async () => {
  const server = https.createServer({ cert: certPem, key: keyPem, connectionsCheckingInterval: 50 }, (_req, res) => res.end('ok'));
  const front = attachHttpsListener(server, loadProxyProtocolTrust({ HTTPS_PROXY_PROTOCOL_FROM: '127.0.0.1' }), testHardening());
  assert.ok(front);
  server.headersTimeout = 300; // after attachHttpsListener (it applies the configured timeouts)
  server.requestTimeout = 300;
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  closers.push(() => { front.close(); server.close(); server.closeAllConnections(); });
  const socket = tls.connect({ port: (front.address() as AddressInfo).port, host: '127.0.0.1', rejectUnauthorized: false, servername: 'proxy-protocol.test' });
  socket.on('error', () => undefined);
  await new Promise<void>((resolve) => socket.once('secureConnect', () => resolve()));
  const start = Date.now();
  socket.write('GET / HTTP/1.1\r\nHost: proxy-protocol.test\r\n'); // never finished
  let data = '';
  socket.on('data', (d: Buffer) => { data += d.toString('utf8'); });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('slow headers were not cut')), 3_000);
    socket.once('close', () => { clearTimeout(timer); resolve(); });
  });
  assert.match(data, /^HTTP\/1\.1 408/);
  assert.ok(Date.now() - start < 2_000);
});

// ── 10.9 review: large TLV blocks (N3) ────────────────────────────────────────

test('v2 with ~1.5 KiB of TLVs (send-proxy-v2-ssl-cn, cloud LB) passes the front; over 216 + 2048 bytes → closed', async () => {
  const { port } = await startFront('127.0.0.1');
  const value = Buffer.alloc(1_500, 0x61);
  const tlv = Buffer.concat([Buffer.from([0xe0, value.length >> 8, value.length & 0xff]), value]); // custom TLV
  const seen = await request(port, v2Inet6('2001:db8:5::8', 40006, tlv), 3);
  assert.equal(seen.ip, '2001:db8:5::8');
  assert.equal(seen.port, 40006);
  // address block (36) + TLV = 2265 > 2264
  const big = Buffer.alloc(2_264 - 36 + 1 - 3, 0x62);
  const over = Buffer.concat([Buffer.from([0xe0, big.length >> 8, big.length & 0xff]), big]);
  assert.equal((await expectClosed(port, v2Inet6('2001:db8:5::8', 40007, over))).received, 0);
});

// ── 10.9 review: per-IP cap per PROXY client (S5) ─────────────────────────────

/** Opens a TLS connection after `preamble` and keeps it open; null when the server closed it first. */
async function openVia(port: number, preamble: Buffer): Promise<tls.TLSSocket | null> {
  const raw = net.connect(port, '127.0.0.1');
  raw.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => { raw.once('connect', resolve); raw.once('error', reject); });
  raw.write(preamble);
  return new Promise((resolve) => {
    const t = tls.connect({ socket: raw, rejectUnauthorized: false, servername: 'proxy-protocol.test' });
    t.on('error', () => undefined);
    t.once('secureConnect', () => resolve(t));
    t.once('close', () => resolve(null));
  });
}

async function waitFor(cond: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('front mode: the per-IP cap applies to the PROXY header client, the global count stays one per connection', async () => {
  const { config } = loadHttpHardeningConfig({ HTTP_MAX_CONNS_PER_IP: '2', HTTP_MAX_CONNS: '50' });
  const refusals: Array<{ ip: string; reason: string }> = [];
  const guard = createHttpConnectionGuard(config, { onRefused: (i) => refusals.push({ ip: i.ip, reason: i.reason }) }).guard;
  const server = slowApp(0);
  const front = attachHttpsListener(server, loadProxyProtocolTrust({ HTTPS_PROXY_PROTOCOL_FROM: '127.0.0.1' }), { config, guard, stallWatcher: undefined });
  assert.ok(front);
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  closers.push(() => { front.close(); server.close(); server.closeAllConnections(); });
  const port = (front.address() as AddressInfo).port;
  const via = (src: string, sport: number) => Buffer.from(`PROXY TCP4 ${src} 127.0.0.1 ${sport} 443\r\n`);

  const open: tls.TLSSocket[] = [];
  for (let i = 0; i < 2; i++) {
    const s = await openVia(port, via('203.0.113.7', 41000 + i));
    assert.ok(s, `connection ${i + 1} of 203.0.113.7 admitted`);
    open.push(s);
  }
  assert.equal(guard.count('203.0.113.7'), 2);
  // N+1 from the same client (same trusted proxy) → refused before the handshake
  assert.equal(await openVia(port, via('203.0.113.7', 41002)), null);
  assert.deepEqual(refusals, [{ ip: '203.0.113.7', reason: 'per_ip' }]);
  // other clients behind the same proxy are not affected
  for (const src of ['203.0.113.8', '198.51.100.20']) {
    const s = await openVia(port, via(src, 41003));
    assert.ok(s, `${src} admitted`);
    open.push(s);
  }
  // a connection without a header (or with a loopback source) stays on the proxy's exempt slot
  const plain = await openVia(port, Buffer.alloc(0));
  assert.ok(plain);
  open.push(plain);
  await waitFor(() => guard.count() === 5);
  assert.equal(guard.count('203.0.113.7'), 2);
  assert.equal(guard.count('203.0.113.8'), 1);
  assert.equal(guard.count('127.0.0.1'), 1, 'only the header-less connection counts for the proxy');

  for (const s of open) s.destroy();
  await waitFor(() => guard.count() === 0);
  for (const ip of ['203.0.113.7', '203.0.113.8', '198.51.100.20', '127.0.0.1']) assert.equal(guard.count(ip), 0, ip);
  // the client's budget is free again
  const again = await openVia(port, via('203.0.113.7', 41010));
  assert.ok(again);
  again.destroy();
  await waitFor(() => guard.count() === 0);
});

test('front mode: a v2 header client is counted under its IPv6 /64 and the /48 prefix cap', async () => {
  const { config } = loadHttpHardeningConfig({ HTTP_MAX_CONNS_PER_IP: '50', HTTP_MAX_CONNS_PER_V6_48: '2', HTTP_MAX_CONNS_PER_V6_56: '0' });
  const refusals: string[] = [];
  const guard = createHttpConnectionGuard(config, { onRefused: (i) => refusals.push(i.reason) }).guard;
  const server = slowApp(0);
  const front = attachHttpsListener(server, loadProxyProtocolTrust({ HTTPS_PROXY_PROTOCOL_FROM: '127.0.0.1' }), { config, guard, stallWatcher: undefined });
  assert.ok(front);
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  closers.push(() => { front.close(); server.close(); server.closeAllConnections(); });
  const port = (front.address() as AddressInfo).port;

  const a = await openVia(port, v2Inet6('2001:db8:7:1::1', 1));
  const b = await openVia(port, v2Inet6('2001:db8:7:2::1', 2));
  assert.ok(a && b);
  assert.equal(await openVia(port, v2Inet6('2001:db8:7:3::1', 3)), null, 'third /64 of the same /48 refused');
  assert.deepEqual(refusals, ['per_prefix']);
  assert.equal(guard.prefixCount('2001:db8:7::/48'), 2);
  a.destroy();
  b.destroy();
  await waitFor(() => guard.count() === 0);
  assert.equal(guard.prefixCount('2001:db8:7::/48'), 0);
});
