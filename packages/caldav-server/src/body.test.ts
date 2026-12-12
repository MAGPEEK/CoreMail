/**
 * /dav request bodies: read only after authentication; XML bodies are capped
 * at 1 MiB, iCalendar / vCard objects at 10 MiB.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Request, Response, NextFunction, RequestHandler } from 'express';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const express = (await import('express')).default;
const { davAuthMiddleware } = await import('./auth.js');
const { davBodyParsers, DAV_XML_BODY_LIMIT, DAV_OBJECT_BODY_LIMIT } = await import('./body.js');

async function withApp(auth: RequestHandler, run: (port: number) => Promise<void>): Promise<void> {
  const app = express();
  app.use('/dav', auth, ...davBodyParsers(), (req: Request, res: Response) => {
    res.json({ size: typeof req.body === 'string' ? req.body.length : -1 });
  });
  app.use((err: { status?: number }, _req: Request, res: Response, _next: NextFunction) => { res.status(err.status ?? 500).end(); });
  const server: Server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    await run((server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const authenticated: RequestHandler = (_req, _res, next) => next();
const put = (port: number, type: string, size: number) => fetch(`http://127.0.0.1:${port}/dav/x`, {
  method: 'PUT', headers: { 'Content-Type': type }, body: 'a'.repeat(size),
});

test('an unauthenticated PUT announcing 5 MB gets 401 without its body being read', async () => {
  await withApp(davAuthMiddleware as RequestHandler, async (port) => {
    const socket = net.connect(port, '127.0.0.1');
    let response = '';
    socket.setEncoding('utf8');
    socket.on('data', (c: string) => { response += c; });
    socket.on('error', () => undefined);
    // Below the 10 MiB cap: a parser running first would wait for all 5 MB.
    socket.write(`PUT /dav/x HTTP/1.1\r\nHost: x\r\nContent-Type: text/calendar\r\nContent-Length: ${5 * 1024 * 1024}\r\n\r\nBEGIN:VCALENDAR`);
    for (let i = 0; i < 200 && !response.includes('\r\n\r\n'); i++) await new Promise((r) => setTimeout(r, 10));
    socket.destroy();
    assert.match(response, /^HTTP\/1\.1 401 /);
  });
});

test('XML bodies are capped at 1 MiB, iCalendar / vCard bodies at 10 MiB', async () => {
  await withApp(authenticated, async (port) => {
    assert.equal((await put(port, 'application/xml', DAV_XML_BODY_LIMIT)).status, 200);
    assert.equal((await put(port, 'application/xml', DAV_XML_BODY_LIMIT + 1)).status, 413);
    assert.equal((await put(port, 'text/xml', DAV_XML_BODY_LIMIT + 1)).status, 413);
    const ics = await put(port, 'text/calendar', DAV_XML_BODY_LIMIT + 1);
    assert.equal(ics.status, 200);
    assert.deepEqual(await ics.json(), { size: DAV_XML_BODY_LIMIT + 1 });
    assert.equal((await put(port, 'text/vcard', DAV_OBJECT_BODY_LIMIT + 1)).status, 413);
  });
});
