/**
 * SMTP ip-limiter: CIDR-exact private ranges and pruning of the
 * new-connection sliding window.
 * Run: node --import tsx --test src/core/ip-limiter.test.ts (in packages/smtp-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };
process.env['MAIL_CONN_EXEMPT_CIDRS'] = '198.18.0.0/24, not-an-ip';

const { isPrivateIp, checkAndTrackConnection, releaseConnection, pruneConnTimestamps, trackedConnRateIps, invalidExemptEntries } =
  await import('./ip-limiter.js');

test('172.16.0.0/12 is private, public 172.x addresses are not (old startsWith("172.2") bug)', () => {
  assert.equal(isPrivateIp('172.20.1.1'), true);
  assert.equal(isPrivateIp('172.31.255.255'), true);
  assert.equal(isPrivateIp('::ffff:172.16.0.1'), true);
  assert.equal(isPrivateIp('172.2.3.4'), false);
  assert.equal(isPrivateIp('172.200.1.1'), false);
  assert.equal(isPrivateIp('172.32.0.1'), false);
  assert.equal(isPrivateIp('203.0.113.5'), false);
});

test('public 172.200.x addresses are subject to the connection rate limit', () => {
  const ip = '172.200.9.9';
  const t0 = 10_000_000;
  let allowed = 0;
  for (let i = 0; i < 40; i++) {
    if (checkAndTrackConnection(ip, t0 + i)) { allowed++; releaseConnection(ip); }
  }
  assert.ok(allowed < 40, `all ${allowed} connections were allowed`);
});

test('the new-connection window is pruned for idle IPs', () => {
  const t0 = 50_000_000;
  for (let i = 0; i < 20; i++) {
    const ip = `198.51.100.${i}`;
    checkAndTrackConnection(ip, t0);
    releaseConnection(ip);
  }
  assert.ok(trackedConnRateIps() >= 20);
  pruneConnTimestamps(t0 + 61_000);
  assert.equal(trackedConnRateIps(), 0);
});

// Audit: refused connects were recorded too, so a flooding IP grew its list
// without bound and kept itself locked out with every refused attempt.
test('refused connects are not recorded: the window ends 60 s after the last allowed connect', () => {
  const ip = '198.51.100.200';
  const t0 = 70_000_000;
  let allowed = 0;
  for (let i = 0; i < 30; i++) if (checkAndTrackConnection(ip, t0, 1000)) allowed++;
  assert.equal(allowed, 30, 'the rate limit (30/min) is unchanged');
  for (let i = 0; i < 100; i++) assert.equal(checkAndTrackConnection(ip, t0 + 30_000, 1000), false);
  assert.equal(checkAndTrackConnection(ip, t0 + 60_001, 1000), true, 'allowed once the recorded connects left the window');
  for (let i = 0; i < 31; i++) releaseConnection(ip);
});

// Behind the Docker userland proxy (IPv6 clients) every client arrives as the bridge
// gateway: private sources are counted; only loopback + MAIL_CONN_EXEMPT_CIDRS are exempt.
test('private sources are capped per IP; loopback and MAIL_CONN_EXEMPT_CIDRS are exempt', () => {
  const t0 = 80_000_000;
  assert.equal(checkAndTrackConnection('172.18.0.1', t0, 2), true);
  assert.equal(checkAndTrackConnection('172.18.0.1', t0 + 1, 2), true);
  assert.equal(checkAndTrackConnection('172.18.0.1', t0 + 2, 2), false, 'docker gateway address is capped');
  releaseConnection('172.18.0.1');
  releaseConnection('172.18.0.1');
  for (const ip of ['127.0.0.1', '::1', '198.18.0.42', '::ffff:198.18.0.7']) {
    for (let i = 0; i < 5; i++) assert.equal(checkAndTrackConnection(ip, t0 + 10 + i, 1), true, ip);
  }
  assert.deepEqual(invalidExemptEntries, ['not-an-ip']);
});

test('IPv6 sources are counted per exact address (one /64 of a large sender is not one budget)', () => {
  const t0 = 85_000_000;
  assert.equal(checkAndTrackConnection('2001:db8:1:2::a', t0, 1), true);
  assert.equal(checkAndTrackConnection('2001:db8:1:2::b', t0 + 1, 1), true, 'another host of the same /64 has its own budget');
  assert.equal(checkAndTrackConnection('2001:db8:1:2::a', t0 + 2, 1), false, 'the same address is capped');
  releaseConnection('2001:db8:1:2::a');
  assert.equal(checkAndTrackConnection('2001:db8:1:2::a', t0 + 3, 1), true, 'release frees the slot');
  for (const ip of ['2001:db8:1:2::a', '2001:db8:1:2::b']) releaseConnection(ip);
});
