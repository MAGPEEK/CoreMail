/**
 * 10.5 attack protection at IMAP connect: block list entries and IPs locked by
 * the shared lockout are refused on the raw socket — plaintext listener with a
 * BYE, implicit TLS (993) before the handshake; everybody else gets the greeting.
 * Loopback sockets with an injected guard (loopback itself is never blocked).
 * Run: node --import tsx --test src/server/connect-guard.test.ts (in packages/imap-server)
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
process.env['REDIS_URL'] = 'redis://127.0.0.1:1';
process.env['LOG_LEVEL'] ??= 'error';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const noop = () => undefined;
const core = await import('@coremail/core');
const redisClient = core.getRedisClient();
redisClient.disconnect(); // no reconnect loop in tests
(redisClient as unknown as Record<string, unknown>)['duplicate'] = () => ({ subscribe: async () => 1, on: noop });

const { createImapServer, IMAP_BLOCKED_BYE, IMAP_LOCKED_BYE } = await import('./index.js');
const { selfSignedTestCert } = await import('../test-cert.js');
const CERT = selfSignedTestCert();

type Verdict = { blocked?: boolean; lockedSec?: number };
function guard(v: Verdict) {
  const refused: Array<{ protocol: string; reason: string }> = [];
  return {
    refused,
    guard: {
      isBlocked: () => v.blocked === true,
      lockedFor: async () => v.lockedSec ?? 0,
      refused: (_ip: unknown, protocol: string, reason: 'blocked' | 'locked') => { refused.push({ protocol, reason }); },
    },
  };
}

async function listen(t: TestContext, server: net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return (server.address() as net.AddressInfo).port;
}

/** Connects and collects everything until the server closes or `ms` passes. */
function collect(port: number, implicit = false, ms = 1500): Promise<{ data: string; closed: boolean; secure: boolean }> {
  return new Promise((resolve) => {
    const socket = implicit ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }) : net.connect(port, '127.0.0.1');
    let data = '';
    let secure = false;
    socket.setEncoding('utf8');
    socket.on('secureConnect', () => { secure = true; });
    socket.on('data', (c: string) => { data += c; });
    socket.on('error', () => undefined);
    const t = setTimeout(() => { socket.destroy(); resolve({ data, closed: false, secure }); }, ms);
    socket.on('close', () => { clearTimeout(t); resolve({ data, closed: true, secure }); });
  });
}

test('plaintext: a blocked IP gets BYE Access denied and the connection closes', async (t) => {
  const g = guard({ blocked: true });
  const port = await listen(t, createImapServer(undefined, { connectGuard: g.guard }));
  const r = await collect(port);
  assert.equal(r.data, IMAP_BLOCKED_BYE);
  assert.equal(r.closed, true);
  assert.deepEqual(g.refused, [{ protocol: 'imap', reason: 'blocked' }]);
});

test('plaintext: an IP locked by the shared lockout gets BYE before any greeting', async (t) => {
  const g = guard({ lockedSec: 600 });
  const port = await listen(t, createImapServer(undefined, { connectGuard: g.guard }));
  const r = await collect(port);
  assert.equal(r.data, IMAP_LOCKED_BYE);
  assert.ok(!r.data.includes('* OK'), 'no greeting');
  assert.equal(r.closed, true);
  assert.deepEqual(g.refused, [{ protocol: 'imap', reason: 'locked' }]);
});

test('plaintext: other clients get the greeting', async (t) => {
  const g = guard({});
  const port = await listen(t, createImapServer(undefined, { connectGuard: g.guard }));
  const r = await collect(port, false, 400);
  assert.match(r.data, /^\* OK \[CAPABILITY /);
  assert.deepEqual(g.refused, []);
});

test('implicit TLS (993): blocked and locked IPs are dropped on the raw socket, no handshake', async (t) => {
  for (const v of [{ blocked: true }, { lockedSec: 60 }] as Verdict[]) {
    const g = guard(v);
    const port = await listen(t, createImapServer({ cert: CERT.cert, key: CERT.key }, { connectGuard: g.guard }));
    const r = await collect(port, true);
    assert.equal(r.closed, true, JSON.stringify(v));
    assert.equal(r.data, '');
    assert.equal(g.refused.length, 1);
    if (v.blocked) assert.equal(r.secure, false, 'blocked before the TLS handshake');
  }
  const ok = guard({});
  const port = await listen(t, createImapServer({ cert: CERT.cert, key: CERT.key }, { connectGuard: ok.guard }));
  const r = await collect(port, true, 800);
  assert.equal(r.secure, true);
  assert.match(r.data, /^\* OK /);
});

// ── peer resets, graceful close, lock-check timeout ─────────────────────────

test('a peer that answers the BYE with a TCP RST does not crash the process (blocked, over the limit)', async (t) => {
  const caught: unknown[] = [];
  const onErr = (err: unknown) => { caught.push(err); };
  process.on('uncaughtException', onErr);
  t.after(() => process.off('uncaughtException', onErr));
  for (const blocked of [true, false]) {
    const limiter = new core.ConnectionLimiter({ maxPerIp: 1, maxTotal: 100 });
    const port = await listen(t, createImapServer(undefined, { connectGuard: guard({ blocked }).guard, limiter }));
    const first = blocked ? null : net.connect(port, '127.0.0.1'); // holds the only slot
    if (first) { t.after(() => first.destroy()); await new Promise((r) => first.once('data', r)); }
    // allowHalfOpen: the client does not answer the server's FIN, so the RST reaches a live socket
    const c = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    c.on('error', noop);
    const bye = await new Promise<string>((r) => c.once('data', (d) => r(String(d))));
    assert.match(bye, /^\* BYE/);
    c.resetAndDestroy();
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.deepEqual(caught, []);
});

test('LOGOUT and an overlong line destroy the connection even if the peer never closes its side', async (t) => {
  const server = createImapServer(undefined, { connectGuard: guard({}).guard });
  let serverSide!: Promise<void>;
  server.on('connection', (s: net.Socket) => { serverSide = new Promise((r) => s.once('close', () => r())); });
  const port = await listen(t, server);
  for (const input of ['a LOGOUT\r\n', 'x'.repeat(9000)]) {
    // allowHalfOpen: the client never answers the server's FIN, only a destroy ends the server socket
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    t.after(() => socket.destroy());
    socket.on('error', noop);
    await new Promise((r) => socket.once('data', r));
    socket.write(input);
    await Promise.race([serverSide, new Promise((_r, rej) => setTimeout(() => rej(new Error(`still open after ${input.slice(0, 8)}`)), 3500))]);
  }
});

test('the connect-time lock check fails open after 30 s when the guard never answers', { timeout: 10_000 }, async (t) => {
  let asked = false;
  const g = { isBlocked: () => false, lockedFor: () => { asked = true; return new Promise<number>(noop); }, refused: noop };
  const port = await listen(t, createImapServer(undefined, { connectGuard: g }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const c = net.connect(port, '127.0.0.1');
  t.after(() => c.destroy());
  let data = '';
  c.on('data', (d) => { data += String(d); });
  const until = async (cond: () => boolean): Promise<void> => { while (!cond()) await new Promise((r) => setImmediate(r)); };
  await until(() => asked);
  t.mock.timers.tick(29_999);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(data, '', 'no greeting before the timeout');
  t.mock.timers.tick(1);
  await until(() => data.includes('\r\n'));
  assert.match(data, /^\* OK \[CAPABILITY /);
});
