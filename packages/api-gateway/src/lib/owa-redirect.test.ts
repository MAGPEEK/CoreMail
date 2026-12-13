/**
 * 10.9.3: the legacy /owa/* redirect stays on the own origin — no
 * protocol-relative Location (`//host`, `/\host`) = no open redirect.
 * Run: node --import tsx --test --test-force-exit src/lib/owa-redirect.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { owaRedirect, owaRedirectTarget } from './owa-redirect.js';

let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.get('/owa', owaRedirect);
  app.get('/owa/*', owaRedirect);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

async function location(path: string): Promise<[number, string | null]> {
  const r = await fetch(`${base}${path}`, { redirect: 'manual' });
  return [r.status, r.headers.get('location')];
}

test('target helper: always one leading slash, query kept', () => {
  assert.equal(owaRedirectTarget('/owa//evil.example/x'), '/evil.example/x');
  assert.equal(owaRedirectTarget('/owa/\\evil.example'), '/evil.example');
  assert.equal(owaRedirectTarget('/owa/\\/\\//evil.example?a=1'), '/evil.example?a=1');
  assert.equal(owaRedirectTarget('/OWA//evil.example'), '/evil.example');
  assert.equal(owaRedirectTarget('/owa/foo?x=1'), '/foo?x=1');
  assert.equal(owaRedirectTarget('/owa/foo?next=//evil.example'), '/foo?next=//evil.example');
  assert.equal(owaRedirectTarget('/owa'), '/');
  assert.equal(owaRedirectTarget('/owa/'), '/');
});

test('route: //host and /\\host become same-origin paths', async () => {
  // an encoded %5C stays a path segment (browsers do not decode it in Location)
  for (const path of ['/owa//evil.example/x', '/owa/%5Cevil.example', '/owa///evil.example']) {
    const [status, loc] = await location(path);
    assert.equal(status, 301, path);
    assert.ok(loc && loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith('/\\'), `${path} → ${loc}`);
  }
  assert.deepEqual(await location('/owa//evil.example/x'), [301, '/evil.example/x']);
});

test('route: raw backslash in the request line', async () => {
  // fetch normalises "\" to "/"; send it raw like a browser-crafted link would arrive
  const net = await import('node:net');
  const { port } = server.address() as AddressInfo;
  const raw = await new Promise<string>((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.end('GET /owa/\\evil.example HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let buf = '';
    s.on('data', (d) => { buf += d.toString(); });
    s.on('end', () => resolve(buf));
    s.on('error', reject);
  });
  const loc = /^location: (.*)$/im.exec(raw)?.[1]?.trim();
  assert.equal(loc, '/evil.example');
});

test('route: normal paths and the bare /owa', async () => {
  assert.deepEqual(await location('/owa/foo?x=1'), [301, '/foo?x=1']);
  assert.deepEqual(await location('/owa'), [301, '/']);
});
