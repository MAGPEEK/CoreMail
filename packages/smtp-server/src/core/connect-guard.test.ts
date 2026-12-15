/**
 * 10.5 attack protection at SMTP connect: a block list entry gets
 * 554 5.7.1 on the plaintext listeners (25/587) and is dropped on the raw
 * socket before the TLS handshake on 465; everybody else gets the greeting.
 * Loopback sockets with an injected guard (loopback itself is never blocked).
 * Run: node --import tsx --test src/core/connect-guard.test.ts (in packages/smtp-server)
 */
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
process.env['LOG_LEVEL'] ??= 'error';

const model = new Proxy({}, { get: () => async () => null });
(globalThis as Record<string, unknown>)['__prisma'] = new Proxy({}, {
  get: (_t, p) => (p === '$on' || p === '$connect' ? () => undefined : p === 'then' ? undefined : model),
});
const storage = await import('@coremail/storage');
(globalThis as Record<string, unknown>)['__mailAuthRedis'] = storage.createMemoryAuthRedis();
const { createSmtpServer, refuseConnection, SMTP_BLOCKED_REPLY } = await import('./factory.js');
const { selfSignedTestCert } = await import('../test-cert.js');
type Config = import('./types.js').SmtpSessionConfig;
const CERT = selfSignedTestCert();

const config = (): Config => ({
  hostname: 'mx.example.test', maxSize: 1024 * 1024, maxRcpt: 10, requireAuth: false, tls: CERT,
  handlers: { onConnect: async () => true, onMailFrom: async () => null, onRcptTo: async () => null, onMessage: async () => undefined },
});

function guard(blocked: boolean) {
  const refused: string[] = [];
  return {
    refused,
    guard: {
      isBlocked: () => blocked,
      lockedFor: async () => 0,
      refused: (_ip: unknown, protocol: string, reason: string) => { refused.push(`${protocol}:${reason}`); },
    },
  };
}

const servers: net.Server[] = [];
after(() => { for (const s of servers) s.close(); });
async function listen(server: net.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as net.AddressInfo).port;
}

function collect(port: number, implicit: boolean, ms = 1500): Promise<{ data: string; closed: boolean; secure: boolean }> {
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

test('plaintext listener: a blocked IP gets 554 5.7.1 and the connection closes', async () => {
  const g = guard(true);
  const port = await listen(createSmtpServer(config(), false, g.guard).server);
  const r = await collect(port, false);
  assert.equal(r.data, SMTP_BLOCKED_REPLY);
  assert.equal(r.closed, true);
  assert.deepEqual(g.refused, ['smtp:blocked']);
});

test('plaintext listener: other clients get the 220 greeting', async () => {
  const g = guard(false);
  const port = await listen(createSmtpServer(config(), false, g.guard).server);
  const r = await collect(port, false, 500);
  assert.match(r.data, /^220 mx\.example\.test/);
  assert.deepEqual(g.refused, []);
});

test('implicit TLS (465): a blocked IP is dropped on the raw socket, before the handshake', async () => {
  const g = guard(true);
  const port = await listen(createSmtpServer(config(), true, g.guard).server);
  const r = await collect(port, true);
  assert.equal(r.closed, true);
  assert.equal(r.secure, false);
  assert.equal(r.data, '');
  assert.deepEqual(g.refused, ['smtp:blocked']);
  const ok = guard(false);
  const port2 = await listen(createSmtpServer(config(), true, ok.guard).server);
  const r2 = await collect(port2, true, 800);
  assert.equal(r2.secure, true);
  assert.match(r2.data, /^220 /);
});

test('10.5 review: port 25 asks for the mx surface (manual entries only), submission for the client surface', async () => {
  const surfaces: string[] = [];
  // blocked only on client surfaces — like an automatic repeat-offender entry
  const autoOnly = {
    isBlocked: (_ip: unknown, surface?: string) => { surfaces.push(surface ?? 'client'); return surface !== 'mx'; },
    lockedFor: async () => 0,
    refused: () => undefined,
  };
  const mx = await listen(createSmtpServer(config(), false, autoOnly).server);
  const r = await collect(mx, false, 500);
  assert.match(r.data, /^220 mx\.example\.test/, 'inbound mail is not refused by an automatic entry');
  const sub = await listen(createSmtpServer({ ...config(), requireAuth: true }, false, autoOnly).server);
  const r2 = await collect(sub, false);
  assert.equal(r2.data, SMTP_BLOCKED_REPLY, 'submission (587) refuses the auto-blocked IP');
  assert.deepEqual(surfaces, ['mx', 'client']);
});

// 10.10.8: a session that closes (here: unterminated line over the hard cap) must
// release the socket even when the peer never answers our FIN.
test('session close: an overlong line closes the socket even if the peer stays silent', async () => {
  const server = createSmtpServer(config(), false, guard(false).guard).server;
  const port = await listen(server);
  const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  client.on('error', () => undefined);
  let data = '';
  client.setEncoding('utf8').on('data', (c: string) => { data += c; });
  await new Promise((r) => setTimeout(r, 300));
  assert.match(data, /^220 /);
  client.write('X'.repeat(70 * 1024));
  await new Promise((r) => setTimeout(r, 2800));
  assert.match(data, /500 5\.5\.6 Line too long/);
  const open = await new Promise<number>((r) => server.getConnections((_e, n) => r(n)));
  assert.equal(open, 0, 'server must destroy the socket after the grace period');
  client.destroy();
});

// 10.10.8: a refused pre-session socket must close even when the peer never
// answers our FIN (on Linux a peer reset went unnoticed and the fd plus its
// connection-limit slots leaked until restart).
test('refuseConnection closes the socket even if the peer never closes its side', async () => {
  let closed = false;
  const server = net.createServer((s) => {
    s.once('close', () => { closed = true; });
    s.on('error', () => {});
    refuseConnection(s, '421 4.3.2 Too many connections, try again later\r\n', 150);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  // allowHalfOpen: the peer keeps its write side open and never ends — like a stalled scanner.
  const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  client.on('error', () => {});
  let reply = '';
  client.setEncoding('utf8').on('data', (d: string) => { reply += d; });
  await new Promise((r) => setTimeout(r, 600));
  assert.match(reply, /^421 4\.3\.2/);
  assert.equal(closed, true, 'server socket must be destroyed after the grace period');
  client.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

// 10.10.8: a hanging pre-session check (here: onConnect never answers) is refused
// after 30 s, and an answer that arrives later must not start a session.
test('pre-session check: a hanging onConnect is refused after 30 s; a late answer starts no session', async () => {
  let answer: (allowed: boolean) => void = () => undefined;
  const cfg = config();
  cfg.handlers = { ...cfg.handlers, onConnect: () => new Promise<boolean>((r) => { answer = r; }) };
  const server = createSmtpServer(cfg, false, guard(false).guard).server;
  const port = await listen(server);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    client.on('error', () => undefined);
    let data = '';
    client.setEncoding('utf8').on('data', (c: string) => { data += c; });
    // real time for the connect and the auth-ban lookup; onConnect then hangs
    await new Promise<void>((r) => { const t = Date.now(); const spin = (): void => { if (Date.now() - t > 300) r(); else setImmediate(spin); }; spin(); });
    assert.equal(data, '', 'no greeting while the connection check is pending');
    mock.timers.tick(29_999);
    await new Promise((r) => setImmediate(r));
    assert.equal(data, '', 'not refused before 30 s');
    mock.timers.tick(1);
    await new Promise<void>((r) => { const t = Date.now(); const spin = (): void => { if (data || Date.now() - t > 1000) r(); else setImmediate(spin); }; spin(); });
    assert.match(data, /^421 4\.4\.2 /);
    mock.timers.tick(2_000); // grace period of refuseConnection
    await new Promise<void>((r) => { const t = Date.now(); const spin = (): void => { if (Date.now() - t > 200) r(); else setImmediate(spin); }; spin(); });
    const open = await new Promise<number>((r) => server.getConnections((_e, n) => r(n)));
    assert.equal(open, 0, 'the refused socket is destroyed');
    answer(true); // the late answer
    await new Promise<void>((r) => { const t = Date.now(); const spin = (): void => { if (Date.now() - t > 200) r(); else setImmediate(spin); }; spin(); });
    assert.doesNotMatch(data, /220 /, 'a late answer must not start a session');
    client.destroy();
  } finally {
    mock.timers.reset();
  }
});
