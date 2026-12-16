/**
 * Audit: connection limits in createSmtpServer.
 *  - Port 25: the per-IP check runs before the global slot is taken, so a
 *    refused socket never holds a global slot.
 *  - Port 465: the per-IP limit is counted on the raw socket, before the TLS handshake.
 * Loopback is exempt from the limits, so each test socket gets a public
 * remoteAddress assigned before the factory sees it.
 * Run: node --import tsx --test src/core/connection-order.test.ts (in packages/smtp-server)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
process.env['LOG_LEVEL'] ??= 'error';
process.env['SMTP_MAX_CONNS_PER_IP'] = '1'; // submission per-IP limit (465 test)

const model = new Proxy({}, { get: () => async () => null });
(globalThis as Record<string, unknown>)['__prisma'] = new Proxy({}, {
  get: (_t, p) => (p === '$on' || p === '$connect' ? () => undefined : p === 'then' ? undefined : model),
});
const storage = await import('@coremail/storage');
(globalThis as Record<string, unknown>)['__mailAuthRedis'] = storage.createMemoryAuthRedis();
const { createSmtpServer } = await import('./factory.js');
const { openConnectionCount } = await import('./ip-limiter.js');
const { selfSignedTestCert } = await import('../test-cert.js');
type Config = import('./types.js').SmtpSessionConfig;
const CERT = selfSignedTestCert();

const config = (): Config => ({
  hostname: 'mx.example.test', maxSize: 1024 * 1024, maxRcpt: 10, requireAuth: false, tls: CERT,
  handlers: { onConnect: async () => true, onMailFrom: async () => null, onRcptTo: async () => null, onMessage: async () => undefined },
});

const guard = { isBlocked: () => false, lockedFor: async () => 0, refused: () => undefined };

const sockets: net.Socket[] = [];
const servers: net.Server[] = [];
after(() => { for (const s of sockets) s.destroy(); for (const s of servers) s.close(); });

/** Listens on loopback; every accepted socket gets the next address of `ips` as remoteAddress. */
async function listen(server: net.Server, ips: string[]): Promise<number> {
  servers.push(server);
  server.prependListener('connection', (s: net.Socket) => {
    Object.defineProperty(s, 'remoteAddress', { value: ips.shift() ?? '127.0.0.1' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as net.AddressInfo).port;
}

/** Plaintext connect; resolves with the first reply line (the socket stays open). */
function firstLine(port: number): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    sockets.push(s);
    let data = '';
    s.setEncoding('utf8');
    s.on('error', () => undefined);
    s.on('data', (c: string) => { data += c; if (data.includes('\r\n')) resolve(data.split('\r\n')[0]!); });
    s.on('close', () => resolve(data));
  });
}

test('port 25: a socket refused by the per-IP limit does not hold a global slot', async () => {
  const port = await listen(
    createSmtpServer({ ...config(), maxConnections: 2, maxConnectionsPerIp: 1 }, false, guard).server,
    ['203.0.113.1', '203.0.113.1', '203.0.113.2'],
  );
  assert.match(await firstLine(port), /^220 /, 'first connection from X');
  assert.match(await firstLine(port), /^421 4\.7\.1 /, 'second connection from X: per-IP limit');
  assert.equal(openConnectionCount(), 1, 'the refused socket holds no global slot');
  assert.match(await firstLine(port), /^220 /, 'Y still gets the second global slot');
});

/** Implicit-TLS connect; resolves with the first reply line, or on close. */
function tlsFirstLine(port: number): Promise<{ secure: boolean; line: string; socket: tls.TLSSocket }> {
  return new Promise((resolve) => {
    const s = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
    sockets.push(s);
    let secure = false;
    let data = '';
    s.setEncoding('utf8');
    s.on('error', () => undefined);
    s.on('secureConnect', () => { secure = true; });
    s.on('data', (c: string) => { data += c; if (data.includes('\r\n')) resolve({ secure, line: data.split('\r\n')[0]!, socket: s }); });
    s.on('close', () => resolve({ secure, line: data, socket: s }));
  });
}

test('port 465: the per-IP limit refuses before the TLS handshake and is released on close', async () => {
  const port = await listen(
    createSmtpServer({ ...config(), requireAuth: true }, true, guard).server,
    ['203.0.113.10', '203.0.113.10', '203.0.113.10'],
  );
  const first = await tlsFirstLine(port);
  assert.equal(first.secure, true);
  assert.match(first.line, /^220 /);
  const second = await tlsFirstLine(port);
  assert.equal(second.secure, false, 'over the limit: dropped before the handshake');
  assert.equal(second.line, '');
  await new Promise<void>((r) => { first.socket.once('close', () => r()); first.socket.destroy(); });
  await new Promise((r) => setTimeout(r, 100));
  const third = await tlsFirstLine(port);
  assert.equal(third.secure, true, 'the slot was released when the first session closed');
  assert.match(third.line, /^220 /);
});
