import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
// No database in this test: a stub client before @coremail/storage loads.
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };
const { refuseConnection } = await import('./factory.js');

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
