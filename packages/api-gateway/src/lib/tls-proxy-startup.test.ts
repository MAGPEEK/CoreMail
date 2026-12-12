/**
 * 10.9 review (tls-proxy.ts):
 *  - HTTP → HTTPS redirect decision (redirectsToHttps + the marker
 *    httpsAutoFallbackCertId, lib/https-auto-fallback.ts): only the certificate
 *    the marker names (the self-signed default CoreMail assigned automatically)
 *    gets no redirect; any other HTTPS certificate keeps it, self-signed
 *    included; no marker (installs from before 10.9) → redirect.
 *  - startSerialReloads: a failed initial load is reported to the caller
 *    (server.ts logs "TLS proxy startup failed") after the Redis subscription
 *    is set up; later reload failures are only logged.
 * Run: node --import tsx --test --test-force-exit src/lib/tls-proxy-startup.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv, installFakePrisma } from '../test-support/fake-prisma.js';

setTestEnv();
installFakePrisma();
const { redirectsToHttps, startSerialReloads } = await import('../tls-proxy.js');
const { decodeHttpsAutoFallback, encodeHttpsAutoFallback } = await import('./https-auto-fallback.js');

// ── Redirect decision (S3) ────────────────────────────────────────────────────

test('redirectsToHttps: opt-in by isActiveHttps; the certificate named by the marker gets no redirect', () => {
  assert.equal(redirectsToHttps([], null), false, 'no certificate');
  assert.equal(redirectsToHttps([], 'ss1'), false);
  assert.equal(redirectsToHttps([{ id: 'le', isActiveHttps: false }], null), false, 'none marked for HTTPS');
  assert.equal(redirectsToHttps([{ id: 'ss1', isActiveHttps: true }], 'ss1'), false, 'HTTPS switched off → automatic self-signed default');
  assert.equal(redirectsToHttps([{ id: 'le', isActiveHttps: true }], null), true);
});

test('redirectsToHttps: any other HTTPS certificate keeps the redirect — no marker (before 10.9) or a stale one', () => {
  assert.equal(redirectsToHttps([{ id: 'ss1', isActiveHttps: true }], null), true, 'no marker: whatever certificate the admin chose');
  assert.equal(redirectsToHttps([{ id: 'ss2', isActiveHttps: true }], 'ss1'), true, 'marker names another certificate');
  // the marked certificate only serves other names here; the HTTPS certificate decides
  assert.equal(redirectsToHttps([
    { id: 'ss1', isActiveHttps: false },
    { id: 'custom', isActiveHttps: true },
  ], 'ss1'), true);
});

test('https-auto-fallback: stored value round trip; legacy setupCertificateChoice values read as no marker', () => {
  assert.equal(decodeHttpsAutoFallback(encodeHttpsAutoFallback('cert123')), 'cert123');
  assert.equal(encodeHttpsAutoFallback(null), null);
  for (const legacy of ['letsencrypt', 'proxy', 'later', '', null, undefined, 'httpsAutoFallbackCertId=']) {
    assert.equal(decodeHttpsAutoFallback(legacy), null, String(legacy));
  }
});

// ── Startup (N4) ──────────────────────────────────────────────────────────────

test('startSerialReloads: a failed initial load rejects after the subscription is set up; a later reload recovers', async () => {
  const boom = new Error('EACCES: port 443');
  let calls = 0;
  const load = async (): Promise<void> => { calls++; if (calls === 1) throw boom; };
  const logged: unknown[] = [];
  let reload: (() => Promise<void>) | null = null;
  await assert.rejects(
    startSerialReloads(load, (e) => logged.push(e), (r) => { reload = r; }),
    (err) => err === boom,
  );
  assert.equal(calls, 1);
  assert.ok(reload, 'subscription set up despite the failed initial load');
  assert.deepEqual(logged, [], 'the initial failure is reported to the caller, not logged as a reload failure');
  await (reload as unknown as () => Promise<void>)();
  assert.equal(calls, 2, 'a later reload runs (and can recover)');
  assert.deepEqual(logged, []);
});

test('startSerialReloads: a successful initial load resolves; later reload failures are only logged', async () => {
  let fail = false;
  let calls = 0;
  const later = new Error('reload failed');
  const logged: unknown[] = [];
  let reload: (() => Promise<void>) | null = null;
  await startSerialReloads(async () => { calls++; if (fail) throw later; }, (e) => logged.push(e), (r) => { reload = r; });
  assert.equal(calls, 1);
  fail = true;
  await (reload as unknown as () => Promise<void>)(); // never rejects
  assert.deepEqual(logged, [later]);
  fail = false;
  await (reload as unknown as () => Promise<void>)();
  assert.equal(calls, 3);
  assert.deepEqual(logged, [later]);
});

test('startSerialReloads: subscribe runs only after the initial load finished; a throwing subscribe rejects', async () => {
  const order: string[] = [];
  await startSerialReloads(
    async () => { order.push('load-start'); await new Promise((r) => setTimeout(r, 10)); order.push('load-end'); },
    () => undefined,
    () => { order.push('subscribe'); },
  );
  assert.deepEqual(order, ['load-start', 'load-end', 'subscribe']);
  const redisDown = new Error('redis');
  await assert.rejects(startSerialReloads(async () => undefined, () => undefined, () => { throw redisDown; }), (e) => e === redisDown);
});
