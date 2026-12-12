/** Per-request body limits of the gateway: /auth 64 KiB, anonymous 256 KiB, signed in 10 MB. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type Request, type Response, type NextFunction } from 'express';
import {
  bodyClassOf, bearerTokenState, createBodyParsers,
  AUTH_ROUTE_BODY_LIMIT, ANONYMOUS_BODY_LIMIT, SIGNED_IN_JSON_LIMIT,
} from './json-body.js';

test('bodyClassOf: /auth always small, otherwise by sign-in', () => {
  assert.equal(bodyClassOf('/auth', true), 'auth');
  assert.equal(bodyClassOf('/auth/login', false), 'auth');
  assert.equal(bodyClassOf('/auth/refresh', true), 'auth');
  assert.equal(bodyClassOf('/authority', false), 'anonymous');
  assert.equal(bodyClassOf('/api/v1/mail/send', false), 'anonymous');
  assert.equal(bodyClassOf('/api/v1/mail/send', true), 'signedIn');
});

async function withApp(run: (url: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(...createBodyParsers(bearerTokenState((t) => (t === 'valid' ? { sub: 'u1' } : null))));
  app.post('*', (req: Request, res: Response) => { res.json({ ok: true, keys: Object.keys(req.body ?? {}).length }); });
  app.use((err: { status?: number }, _req: Request, res: Response, _next: NextFunction) => { res.status(err.status ?? 500).end(); });
  const server: Server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

/** A JSON body of about `size` octets. */
const jsonOf = (size: number): string => JSON.stringify({ a: 'x'.repeat(Math.max(0, size - 8)) });
const post = (url: string, size: number, token?: string) => fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: jsonOf(size),
});

test('/auth: 64 KiB, even with a valid token', async () => {
  await withApp(async (base) => {
    assert.equal((await post(`${base}/auth/login`, 1024)).status, 200);
    assert.equal((await post(`${base}/auth/login`, AUTH_ROUTE_BODY_LIMIT + 1)).status, 413);
    assert.equal((await post(`${base}/auth/refresh`, AUTH_ROUTE_BODY_LIMIT + 1, 'valid')).status, 413);
  });
});

test('anonymous requests: 256 KiB; above it with an invalid/expired token: 401 like requireAuth', async () => {
  await withApp(async (base) => {
    assert.equal((await post(`${base}/api/v1/setup/complete`, ANONYMOUS_BODY_LIMIT)).status, 200);
    assert.equal((await post(`${base}/api/v1/mail/send`, ANONYMOUS_BODY_LIMIT + 1)).status, 413);
    const expired = await post(`${base}/api/v1/mail/send`, ANONYMOUS_BODY_LIMIT + 1, 'expired');
    assert.equal(expired.status, 401, 'the client refreshes its token and retries');
    assert.deepEqual(await expired.json(), { error: 'Invalid or expired token' });
    assert.equal((await post(`${base}/api/v1/mail/send`, 1024, 'expired')).status, 200, 'small bodies reach the route (its requireAuth answers)');
  });
});

test('signed-in requests: 10 MB JSON', async () => {
  await withApp(async (base) => {
    assert.equal((await post(`${base}/api/v1/mail/send`, 5 * 1024 * 1024, 'valid')).status, 200);
    assert.equal((await post(`${base}/api/v1/mail/send`, SIGNED_IN_JSON_LIMIT + 1, 'valid')).status, 413);
  });
});
