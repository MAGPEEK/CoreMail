/**
 * 9.1.x: BCP Health & Status — aggregation of the reachability checks.
 * Run: node --import tsx --test src/lib/service-health.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { collectHealth, hostPort, probeHost, tcpProbe, type HealthDeps } from './service-health.js';

const deps = (over: Partial<HealthDeps> = {}): HealthDeps => ({
  listenerPorts: async () => ({ SMTP_RECEIVE: [{ port: 25, address: '0.0.0.0' }, { port: 587, address: '0.0.0.0' }], IMAP: [{ port: 993, address: '10.0.0.5' }], POP3: [] }),
  probe: async (_h, port) => port !== 587,
  db: async () => undefined,
  redis: async () => { throw new Error('ECONNREFUSED'); },
  storage: () => ({ driver: 'filesystem', status: 'ok', blocking: false }),
  enabled: async () => true,
  scanners: async () => ({ rspamd: { state: 'available', reason: 'ok' }, clamav: { state: 'available', reason: 'ok' } }),
  scannerSwitches: async () => ({ rspamd: true, clamav: true }),
  publicHttps: async () => ({ outcome: 'valid', reason: null }),
  env: {},
  ...over,
});

test('protocol services: every active listener port is probed, a dead one marks the service down', async () => {
  const r = await collectHealth(deps());
  const smtp = r.services.find((s) => s.name === 'smtp-server')!;
  assert.equal(smtp.ports, '25/587');
  assert.equal(smtp.status, 'down');
  assert.match(smtp.detail ?? '', /587/);
  assert.equal(r.services.find((s) => s.name === 'pop3-server')!.status, 'unknown', 'no active listener');
  assert.equal(r.services.find((s) => s.name === 'imap-server')!.status, 'up');
});

test('a listener bound to a concrete IP is probed on that IP', async () => {
  const seen: string[] = [];
  await collectHealth(deps({ probe: async (h, p) => { seen.push(`${h}:${p}`); return true; } }));
  assert.ok(seen.includes('10.0.0.5:993'));
  assert.ok(seen.includes('127.0.0.1:25'));
  assert.equal(probeHost('::', 'x'), 'x');
});

test('internal services use their *_URL env; dependencies report db / redis / storage', async () => {
  const r = await collectHealth(deps({ env: { JMAP_SERVICE_URL: 'http://jmap.internal:4006' } }));
  assert.equal(r.services.find((s) => s.name === 'jmap-server')!.ports, '4006');
  const dep = Object.fromEntries(r.dependencies.map((d) => [d.name, d.status]));
  assert.deepEqual(dep, { PostgreSQL: 'up', Redis: 'down', 'Object storage': 'up' });
  const blocked = await collectHealth(deps({ storage: () => ({ driver: 's3', status: 'missing objects', blocking: true }) }));
  assert.equal(blocked.dependencies.find((d) => d.name === 'Object storage')!.status, 'down');
  assert.equal(blocked.dependencies.find((d) => d.name === 'Object storage')!.reason, 'missing objects');
});

test('listener lookup failure → unknown, never a fake "up"', async () => {
  const r = await collectHealth(deps({ listenerPorts: async () => { throw new Error('db down'); } }));
  assert.equal(r.services.find((s) => s.name === 'smtp-server')!.status, 'unknown');
});

test('hostPort + tcpProbe', async () => {
  assert.deepEqual(hostPort('https://x.example.com'), { host: 'x.example.com', port: 443 });
  assert.deepEqual(hostPort('http://[::1]:3003'), { host: '::1', port: 3003 });
  assert.equal(hostPort('not a url'), null);
  const srv = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  assert.equal(await tcpProbe('127.0.0.1', port), true);
  srv.close();
  await new Promise((r) => srv.once('close', r));
  assert.equal(await tcpProbe('127.0.0.1', port, 500), false);
});

const byName = async (over: Partial<HealthDeps>) => Object.fromEntries((await collectHealth(deps(over))).services.map((s) => [s.name, s]));

test('a switched-off protocol is marked "off", its probe result stays; a failed lookup never says off', async () => {
  const off = await byName({ enabled: async (p) => p !== 'mapi' && p !== 'dav' });
  assert.equal(off['mapi-server']!.state, 'off');
  assert.equal(off['mapi-server']!.status, 'up');
  assert.equal(off['caldav-server']!.state, 'off');
  assert.equal(off['jmap-server']!.state, undefined);
  assert.equal(off['pop3-server']!.state, 'off', 'no active listener');
  assert.equal(off['smtp-server']!.state, undefined);
  const failed = await byName({ enabled: async () => { throw new Error('db down'); } });
  assert.equal(failed['mapi-server']!.state, undefined);
});

test('a hanging dependency is cut off and does not fail the report', async () => {
  const hang = () => new Promise<never>(() => undefined);
  const r = await collectHealth(deps({ timeoutMs: 20, db: hang, redis: hang, listenerPorts: hang, enabled: hang, scanners: hang, scannerSwitches: hang, publicHttps: hang }));
  assert.equal(r.dependencies[0]!.status, 'down');
  for (const name of ['smtp-server', 'rspamd', 'clamav', 'public-https']) {
    assert.equal(r.services.find((s) => s.name === name)!.status, 'unknown', name);
  }
});

test('scanners: absent, switched off, unreachable, not checked', async () => {
  const caps = (state: 'absent' | 'unavailable' | 'available', reason: string) => async () => ({ rspamd: { state, reason }, clamav: { state, reason } });
  const pick = async (over: Partial<HealthDeps>) => { const s = (await byName(over))['clamav']!; return [s.status, s.state]; };
  assert.deepEqual(await pick({ scanners: caps('absent', 'disabled-by-config') }), ['unknown', 'absent']);
  assert.deepEqual(await pick({ scannerSwitches: async () => ({ rspamd: true, clamav: false }) }), ['unknown', 'off']);
  assert.deepEqual(await pick({ scanners: caps('unavailable', 'connect-failed') }), ['down', undefined]);
  assert.deepEqual(await pick({ scanners: caps('unavailable', 'not-checked') }), ['unknown', undefined]);
  assert.deepEqual(await pick({}), ['up', undefined]);
});

test('public HTTPS: invalid is down with its reason, unverifiable is no alarm, no host name is not set up', async () => {
  const pick = async (publicHttps: HealthDeps['publicHttps']) => { const s = (await byName({ publicHttps }))['public-https']!; return [s.status, s.state, s.reason]; };
  assert.deepEqual(await pick(async () => ({ outcome: 'invalid', reason: 'expired' })), ['down', undefined, 'expired']);
  assert.deepEqual(await pick(async () => ({ outcome: 'unverifiable', reason: 'timeout' })), ['unknown', undefined, undefined]);
  assert.deepEqual(await pick(async () => ({ outcome: 'unverifiable', reason: 'no-hostname' })), ['unknown', 'absent', undefined]);
  assert.deepEqual(await pick(async () => null), ['unknown', undefined, undefined]);
});
