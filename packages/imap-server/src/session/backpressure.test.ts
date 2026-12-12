/**
 * Output back-pressure: a client that pipelines FETCH BODY[] without reading
 * its responses keeps the server's queued output near OUTPUT_HIGH_WATER
 * (waitForOutputRoom after every response / command), over plain TCP and
 * through COMPRESS=DEFLATE. Loopback sockets.
 * Run: node --import tsx --test src/session/backpressure.test.ts (in packages/imap-server)
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const { createSession, waitForOutputRoom, OUTPUT_HIGH_WATER } = await import('./state.js');
const { CompressedSocket } = await import('../server/compress.js');

const CHUNK = 256 * 1024;
const RESPONSES = 200; // 50 MiB if everything were buffered

async function pair(t: TestContext): Promise<{ server: net.Socket; client: net.Socket }> {
  const listener = net.createServer();
  await new Promise<void>((r) => listener.listen(0, '127.0.0.1', r));
  t.after(() => listener.close());
  const accepted = new Promise<net.Socket>((r) => listener.once('connection', r));
  const client = net.connect((listener.address() as net.AddressInfo).port, '127.0.0.1');
  client.pause(); // the client does not read
  const server = await accepted;
  server.on('error', () => undefined); // writes after a client reset (like the IMAP server's handler)
  t.after(() => { client.destroy(); server.destroy(); });
  return { server, client };
}

/** Writes RESPONSES chunks like a FETCH loop; returns how many were written and the largest backlog seen. */
function writer(session: ReturnType<typeof createSession>, backlog: () => number) {
  const state = { written: 0, maxBacklog: 0, done: false };
  void (async () => {
    for (let i = 0; i < RESPONSES; i++) {
      session.socket.write(crypto.randomBytes(CHUNK)); // incompressible
      state.written++;
      state.maxBacklog = Math.max(state.maxBacklog, backlog());
      await waitForOutputRoom(session);
    }
    state.done = true;
  })();
  return state;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function drainClient(client: net.Socket, state: { done: boolean }): Promise<void> {
  client.on('data', () => undefined);
  client.resume();
  for (let i = 0; i < 500 && !state.done; i++) await sleep(10);
}

test('plain TCP: queued output stays bounded while the client does not read', async (t) => {
  const { server, client } = await pair(t);
  const session = createSession(server, false);
  const state = writer(session, () => server.writableLength);
  await sleep(300);
  assert.ok(state.written < RESPONSES, `writer stalls (${state.written} of ${RESPONSES})`);
  assert.ok(state.maxBacklog <= OUTPUT_HIGH_WATER + CHUNK, `backlog ${state.maxBacklog} ≤ high water + one response`);
  await drainClient(client, state);
  assert.equal(state.done, true, 'all responses go out once the client reads');
});

test('COMPRESS=DEFLATE: the same bound applies through the deflate stream', async (t) => {
  const { server, client } = await pair(t);
  const session = createSession(server, false);
  const compressed = new CompressedSocket(server, () => undefined, () => undefined);
  session.socket = compressed;
  const state = writer(session, () => compressed.writableLength);
  await sleep(300);
  assert.ok(state.written < RESPONSES, `writer stalls (${state.written} of ${RESPONSES})`);
  assert.ok(state.maxBacklog <= OUTPUT_HIGH_WATER + 2 * CHUNK, `backlog ${state.maxBacklog} stays near the high water mark`);
  await drainClient(client, state);
  assert.equal(state.done, true);
});

test('a closed connection ends the wait', async (t) => {
  const { server, client } = await pair(t);
  const session = createSession(server, false);
  const state = writer(session, () => server.writableLength);
  await sleep(100);
  client.destroy();
  for (let i = 0; i < 200 && !state.done; i++) await sleep(10);
  assert.equal(state.done, true);
});
