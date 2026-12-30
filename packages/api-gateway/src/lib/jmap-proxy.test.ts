import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import express from 'express';
import { createJmapProxy } from './jmap-proxy.js';

const listen = async (s: http.Server): Promise<number> => {
  await new Promise<void>((r) => { s.listen(0, '127.0.0.1', r); });
  return (s.address() as AddressInfo).port;
};

test('after a JMAP request only the gateway handler decides about WebSocket upgrades', async () => {
  const reached: string[] = [];
  const upstream = http.createServer((_q, r) => { r.end('ok'); });
  upstream.on('upgrade', (q, s) => {
    reached.push(`${q.url} ${String(q.headers['x-test'])}`);
    s.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
  const proxy = createJmapProxy(`http://127.0.0.1:${await listen(upstream)}`, (p) => { p.setHeader('x-test', 'set'); }, () => undefined);
  const app = express();
  app.use('/jmap', proxy as express.RequestHandler);
  const gateway = http.createServer(app);
  let blocked = false;
  gateway.on('upgrade', (q, s, h) => {
    if (!blocked && q.url?.startsWith('/jmap/ws')) void proxy.upgrade(q, s as net.Socket, h); else s.destroy();
  });
  const port = await listen(gateway);
  const upgrade = (path: string) => new Promise<string>((resolve) => {
    let out = '';
    const c = net.connect(port, '127.0.0.1', () => {
      c.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: a\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    c.on('data', (d) => { out += String(d); });
    c.on('error', () => undefined);
    c.on('close', () => { setTimeout(() => { resolve(out); }, 50); });
  });
  try {
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/jmap/session`)).text(), 'ok');
    assert.equal(gateway.listenerCount('upgrade'), 1);
    assert.match(await upgrade('/jmap/ws'), /^HTTP\/1\.1 101/);
    await upgrade('/other');
    blocked = true;
    await upgrade('/jmap/ws');
    assert.deepEqual(reached, ['/jmap/ws set']);
  } finally {
    gateway.closeAllConnections(); upstream.closeAllConnections(); gateway.close(); upstream.close();
  }
});
