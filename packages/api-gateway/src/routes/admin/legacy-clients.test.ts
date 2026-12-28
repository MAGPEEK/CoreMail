/**
 * Legacy clients (w1): per-listener "Ältere Clients erlauben (TLS 1.0/1.1)",
 * the HTTPS proxy switch and the device relay configuration.
 *  - allowLegacyTls defaults to off, an absent field on PUT keeps it, every
 *    change is audited (settings.* → always audited) with before/after;
 *  - device relay: never an open relay by configuration (0.0.0.0/0, foreign
 *    sender domains, submission ports, enabling without lists → 400), audited,
 *    RBAC: only write roles of the servers area.
 * Prisma faked via globalThis.__prisma, loopback Express app.
 * Run: node --import tsx --test --test-force-exit src/routes/admin/legacy-clients.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();

type Row = Record<string, unknown>;
const listeners: Row[] = [
  { id: 'l25', service: 'SMTP_RECEIVE', address: '0.0.0.0', port: 25, ssl: false, active: true, allowLegacyTls: false },
  { id: 'l993', service: 'IMAP', address: '0.0.0.0', port: 993, ssl: true, active: true, allowLegacyTls: false },
];
const audits: Row[] = [];
const settings: Row = { id: 'singleton', requireMfaForAdmins: false, httpsAllowLegacyTls: false };
let relayRow: Row | null = null;
const smtpRow: Row = { id: 'singleton', maxMessageSizeMb: 25, smarthostPassword: '' };

installFakePrisma({
  user: {
    findUnique: (a) => {
      const id = String((a as { where: Row }).where['id']);
      return id.startsWith('actor-') ? { id, role: id.slice(6), active: true } : null;
    },
  },
  serverSettings: {
    findUnique: () => ({ ...settings }),
    upsert: (a) => { Object.assign(settings, (a as { update: Row }).update); return settings; },
  },
  smtpSettings: {
    upsert: (a) => { Object.assign(smtpRow, (a as { update: Row }).update); return { ...smtpRow }; },
  },
  serviceListener: {
    count: () => 1,
    findFirst: (a) => {
      const w = (a as { where: Row }).where;
      const services = (w['service'] as { in?: string[] }).in ?? [w['service']];
      return listeners.find((l) => services.includes(l['service'] as string) && ((w['port'] as { in?: unknown[] }).in ?? [w['port']]).includes(l['port'])
        && (w['active'] === undefined || l['active'] === w['active'])
        && l['id'] !== (w['NOT'] as Row | undefined)?.['id']) ?? null;
    },
    findUniqueOrThrow: (a) => ({ ...listeners.find((l) => l['id'] === (a as { where: Row }).where['id'])! }),
    findUnique: (a) => { const r = listeners.find((l) => l['id'] === (a as { where: Row }).where['id']); return r ? { ...r } : null; },
    create: (a) => { const r = { id: `new${listeners.length}`, active: true, ...(a as { data: Row }).data }; listeners.push(r); return r; },
    update: (a) => { const q = a as { where: Row; data: Row }; const r = listeners.find((l) => l['id'] === q.where['id'])!; Object.assign(r, q.data); return { ...r }; },
  },
  domain: { findMany: () => [{ name: 'example.com' }, { name: 'example.org' }] },
  deviceRelaySettings: {
    findUnique: () => relayRow,
    upsert: (a) => { relayRow = { ...(a as { create: Row }).create }; return relayRow; },
  },
  auditLog: { create: (a) => { audits.push((a as { data: Row }).data); return {}; } },
});

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { adminServicesRouter, legacyTlsAuditAction } = await import('./services.js');
const { adminSmtpConfigRouter } = await import('./smtp-config.js');
const { validateDeviceRelay, normaliseNetworks, containerNatWarnings } = await import('../../lib/device-relay.js');

const tok = (role: string) => core.signAccessToken({ sub: `actor-${role}`, email: `${role}@example.com`, role: role as Parameters<typeof core.signAccessToken>[0]['role'], domainId: 'd1', sessionId: 's', mfaVerified: true });

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/services', adminServicesRouter);
  app.use('/api/v1/admin/smtp-config', adminSmtpConfigRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

async function call(method: string, path: string, role: string, body?: unknown): Promise<{ status: number; json: Row }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok(role)}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json = {} as Row;
  try { json = JSON.parse(text) as Row; } catch { /* not JSON */ }
  return { status: r.status, json };
}

const flush = () => new Promise((r) => setTimeout(r, 20));
const lastAudit = (action: string) => [...audits].reverse().find((a) => a['action'] === action);

test('legacyTlsAuditAction: only changes are audited, under the always-audited settings.* prefix', () => {
  assert.equal(legacyTlsAuditAction(false, false), null);
  assert.equal(legacyTlsAuditAction(true, true), null);
  assert.equal(legacyTlsAuditAction(false, true), 'settings.legacy-tls.enabled');
  assert.equal(legacyTlsAuditAction(true, false), 'settings.legacy-tls.disabled');
});

test('new listener: legacy TLS off unless requested; enabling it is audited', async () => {
  const plain = await call('POST', '/api/v1/admin/services/listeners/pop3', 'SERVER_MANAGEMENT', { address: '0.0.0.0', port: 1110 });
  assert.equal(plain.status, 201);
  assert.equal(plain.json['allowLegacyTls'], false);

  const legacy = await call('POST', '/api/v1/admin/services/listeners/pop3', 'SERVER_MANAGEMENT', { address: '0.0.0.0', port: 1995, ssl: true, allowLegacyTls: true });
  assert.equal(legacy.status, 201);
  assert.equal(legacy.json['allowLegacyTls'], true);
  await flush();
  const a = lastAudit('settings.legacy-tls.enabled');
  assert.ok(a, 'audited');
  assert.equal(a['targetName'], 'POP3 0.0.0.0:1995');
  assert.deepEqual(a['changes'], { allowLegacyTls: { from: false, to: true } });
});

test('edit listener: an absent flag keeps it, switching it off is audited', async () => {
  const l993 = listeners.find((l) => l['id'] === 'l993')!;
  l993['allowLegacyTls'] = true;
  const keep = await call('PUT', '/api/v1/admin/services/listeners/l993', 'SERVER_MANAGEMENT', { address: '0.0.0.0', port: 993, ssl: true, active: true });
  assert.equal(keep.status, 200);
  assert.equal(keep.json['allowLegacyTls'], true, 'older clients (CLI) that do not send the flag keep it');

  const off = await call('PUT', '/api/v1/admin/services/listeners/l993', 'SERVER_MANAGEMENT', { address: '0.0.0.0', port: 993, ssl: true, active: true, allowLegacyTls: false });
  assert.equal(off.json['allowLegacyTls'], false);
  await flush();
  assert.ok(lastAudit('settings.legacy-tls.disabled'));
});

test('12.5: a port is used once on the server, whatever the service', async () => {
  const add = (slug: string, port: number) => call('POST', `/api/v1/admin/services/listeners/${slug}`, 'SERVER_MANAGEMENT', { address: '0.0.0.0', port });
  assert.equal((await add('imap', 25)).status, 409, 'port of SMTP');
  assert.equal((await add('imap', 3005)).status, 409, 'port of an internal service');
  const move = await call('PUT', '/api/v1/admin/services/listeners/l993', 'SERVER_MANAGEMENT', { address: '0.0.0.0', port: 25, ssl: true });
  assert.equal(move.status, 409);
  assert.equal((await add('smtp-send', 25)).status, 201, 'sending rows never listen');
});

test('12.5: switching a port off twice leaves it off, an edit without active keeps the state', async () => {
  const url = '/api/v1/admin/services/listeners/l993';
  for (let i = 0; i < 2; i++) assert.equal((await call('PATCH', `${url}/toggle`, 'SERVER_MANAGEMENT', { active: false })).json['active'], false);
  assert.equal((await call('PUT', url, 'SERVER_MANAGEMENT', { address: '0.0.0.0', port: 993, ssl: true })).json['active'], false);
  assert.equal((await call('PATCH', `${url}/toggle`, 'SERVER_MANAGEMENT')).json['active'], true, 'without a body: the other state');
});

test('12.5: old rows that share a port stay editable, defaults never take a foreign port', async () => {
  listeners.push({ id: 'old', service: 'POP3', address: '0.0.0.0', port: 143, ssl: false, active: true, allowLegacyTls: false },
    { id: 'old2', service: 'IMAP', address: '0.0.0.0', port: 143, ssl: false, active: true, allowLegacyTls: false });
  assert.equal((await call('PUT', '/api/v1/admin/services/listeners/old2', 'SERVER_MANAGEMENT', { address: '0.0.0.0', port: 143, ssl: true })).status, 200);
  assert.equal((await call('POST', '/api/v1/admin/services/listeners/imap/restore-defaults', 'SERVER_MANAGEMENT')).status, 409);
  listeners.splice(-2);
});

test('listener flag must be a boolean', async () => {
  const r = await call('POST', '/api/v1/admin/services/listeners/imap', 'SERVER_MANAGEMENT', { address: '0.0.0.0', port: 1993, allowLegacyTls: 'yes' });
  assert.equal(r.status, 400);
});

test('HTTPS proxy: GET/PUT the legacy switch; audited; read-only role refused', async () => {
  assert.deepEqual((await call('GET', '/api/v1/admin/services/https-tls', 'SERVER_MANAGEMENT')).json, { allowLegacyTls: false });
  const on = await call('PUT', '/api/v1/admin/services/https-tls', 'SERVER_MANAGEMENT', { allowLegacyTls: true });
  assert.equal(on.status, 200);
  assert.equal(settings['httpsAllowLegacyTls'], true);
  await flush();
  assert.equal(lastAudit('settings.legacy-tls.enabled')?.['targetName'], 'HTTPS');
  assert.equal((await call('PUT', '/api/v1/admin/services/https-tls', 'VIEW_ONLY_ORG', { allowLegacyTls: false })).status, 403);
  assert.equal((await call('PUT', '/api/v1/admin/services/https-tls', 'SERVER_MANAGEMENT', {})).status, 400);
});

test('10.24 IMAP: GET/PUT the shared-namespace dot switch; audited; read-only role refused', async () => {
  assert.deepEqual((await call('GET', '/api/v1/admin/services/imap-namespaces', 'SERVER_MANAGEMENT')).json, { sharedDotDelimiter: false });
  const on = await call('PUT', '/api/v1/admin/services/imap-namespaces', 'SERVER_MANAGEMENT', { sharedDotDelimiter: true });
  assert.equal(on.status, 200);
  assert.equal(settings['imapSharedDotDelimiter'], true);
  await flush();
  assert.deepEqual(lastAudit('settings.imap-shared-delimiter.update')?.['changes'], { sharedDotDelimiter: { from: false, to: true } });
  assert.deepEqual((await call('GET', '/api/v1/admin/services/imap-namespaces', 'SERVER_MANAGEMENT')).json, { sharedDotDelimiter: true });
  assert.equal((await call('PUT', '/api/v1/admin/services/imap-namespaces', 'VIEW_ONLY_ORG', { sharedDotDelimiter: false })).status, 403);
  assert.equal((await call('PUT', '/api/v1/admin/services/imap-namespaces', 'SERVER_MANAGEMENT', { sharedDotDelimiter: 'yes' })).status, 400);
});

// ── Device relay ──────────────────────────────────────────────────────────────

const relay = (over: Partial<Parameters<typeof validateDeviceRelay>[0]> = {}) => ({
  enabled: true, allowedNetworks: ['192.168.10.0/24'], senderDomains: ['example.com'], port: 25, maxMessagesPerMinute: 30, ...over,
});

test('validateDeviceRelay: whole-internet and invalid networks are refused', () => {
  // IPv4-mapped IPv6 ranges are the IPv4 ranges they denote: ::ffff:0:0/96 = 0.0.0.0/0
  for (const nets of [['0.0.0.0/0'], ['::/0'], ['10.0.0.0/7'], ['2001:db8::/31'], ['::ffff:0:0/96'], ['::ffff:0.0.0.0/100'], ['::ffff:a00:0/103']]) {
    const r = validateDeviceRelay(relay({ allowedNetworks: nets }), ['example.com']);
    assert.equal(r.ok, false, nets.join());
  }
  const mapped = validateDeviceRelay(relay({ allowedNetworks: ['::ffff:c0a8:a00/120'] }), ['example.com']);
  assert.ok(mapped.ok);
  assert.deepEqual(mapped.value.allowedNetworks, ['192.168.10.0/24'], 'stored in its IPv4 form');
  const bad = validateDeviceRelay(relay({ allowedNetworks: ['printer.local'] }), ['example.com']);
  assert.ok(!bad.ok && /printer\.local/.test(bad.error));
  assert.deepEqual(normaliseNetworks(['10.0.0.5', ' 10.0.0.5/32 ', '']).networks, ['10.0.0.5/32']);
});

test('validateDeviceRelay: only hosted sender domains, no submission port, enabling needs both lists', () => {
  const foreign = validateDeviceRelay(relay({ senderDomains: ['example.com', 'bank.example.net'] }), ['example.com']);
  assert.ok(!foreign.ok && /bank\.example\.net/.test(foreign.error));
  assert.equal(validateDeviceRelay(relay({ port: 587 }), ['example.com']).ok, false);
  assert.equal(validateDeviceRelay(relay({ port: 465 }), ['example.com']).ok, false);
  assert.equal(validateDeviceRelay(relay({ allowedNetworks: [] }), ['example.com']).ok, false);
  assert.equal(validateDeviceRelay(relay({ senderDomains: [] }), ['example.com']).ok, false);
  assert.equal(validateDeviceRelay(relay({ enabled: false, allowedNetworks: [], senderDomains: [] }), []).ok, true, 'off = empty is fine');
  const ok = validateDeviceRelay(relay({ senderDomains: ['Example.COM.', 'example.com'], port: 2525 }), ['example.com']);
  assert.ok(ok.ok);
  assert.deepEqual(ok.value.senderDomains, ['example.com']);
});

test('device relay API: default off, save is validated + audited, listener state reported', async () => {
  const initial = await call('GET', '/api/v1/admin/smtp-config/device-relay', 'SERVER_MANAGEMENT');
  assert.equal(initial.status, 200);
  assert.equal(initial.json['enabled'], false);
  assert.deepEqual(initial.json['allowedNetworks'], []);

  const open = await call('PUT', '/api/v1/admin/smtp-config/device-relay', 'SERVER_MANAGEMENT', relay({ allowedNetworks: ['0.0.0.0/0'] }));
  assert.equal(open.status, 400);
  assert.equal(relayRow, null, 'nothing stored');

  const saved = await call('PUT', '/api/v1/admin/smtp-config/device-relay', 'SERVER_MANAGEMENT', relay());
  assert.equal(saved.status, 200);
  assert.equal(saved.json['enabled'], true);
  assert.equal(saved.json['listenerActive'], true, 'port 25 has an active inbound listener');
  await flush();
  const a = lastAudit('settings.device-relay.updated');
  assert.ok(a);
  assert.deepEqual((a['changes'] as Row)['after'], { enabled: true, allowedNetworks: ['192.168.10.0/24'], senderDomains: ['example.com'], port: 25, maxMessagesPerMinute: 30 });

  const dedicated = await call('PUT', '/api/v1/admin/smtp-config/device-relay', 'SERVER_MANAGEMENT', relay({ port: 2525 }));
  assert.equal(dedicated.json['listenerActive'], false, 'no listener on 2525 yet — the BCP shows a hint');
});

test('containerNatWarnings: Docker/Kubernetes/CGNAT/ULA ranges warn, ordinary LAN ranges do not', () => {
  assert.deepEqual(containerNatWarnings(['192.168.10.0/24', '198.51.100.7/32', '2001:db8::/48']), []);
  assert.deepEqual(containerNatWarnings([]), []);
  const cases: [string, RegExp][] = [
    ['172.17.0.0/16', /Docker-Standard-Bridge 172\.17\.0\.0\/16/],
    ['172.20.5.0/24', /Docker-Netzpool 172\.16\.0\.0\/12/],
    ['172.0.0.0/8', /Docker-Standard-Bridge/], // contains the bridge → overlaps
    ['10.0.0.25', /Kubernetes-Pod-\/Service-Netz 10\.0\.0\.0\/8/],
    ['100.64.1.0/24', /Carrier-Grade-NAT/],
    ['fd12:3456::/48', /IPv6-ULA/],
  ];
  for (const [net, label] of cases) {
    const w = containerNatWarnings([net]);
    assert.equal(w.length, 1, net);
    assert.match(w[0]!, label, net);
    assert.match(w[0]!, /Gateway-Adresse/);
    assert.match(w[0]!, /externalTrafficPolicy: Local/);
    assert.doesNotMatch(w[0]!, /PROXY-Protokoll/, "SMTP has no PROXY protocol support — do not recommend it");
    assert.match(w[0]!, /Host-Netzwerk/);
  }
  const both = containerNatWarnings(['10.1.0.0/16', '192.168.1.0/24', '172.17.0.2']);
  assert.equal(both.length, 1, 'one warning naming every affected network');
  assert.match(both[0]!, /10\.1\.0\.0\/16 .*172\.17\.0\.2\/32/);
  assert.doesNotMatch(both[0]!, /192\.168/);
});

test('device relay API: GET and PUT return the NAT warnings (additive field), the save still succeeds', async () => {
  const saved = await call('PUT', '/api/v1/admin/smtp-config/device-relay', 'SERVER_MANAGEMENT', relay({ allowedNetworks: ['10.0.0.0/24'] }));
  assert.equal(saved.status, 200);
  assert.equal((saved.json['warnings'] as string[]).length, 1);
  const read = await call('GET', '/api/v1/admin/smtp-config/device-relay', 'VIEW_ONLY_ORG');
  assert.match((read.json['warnings'] as string[])[0]!, /10\.0\.0\.0\/24/);
  const lan = await call('PUT', '/api/v1/admin/smtp-config/device-relay', 'SERVER_MANAGEMENT', relay());
  assert.deepEqual(lan.json['warnings'], []);
});

test('device relay API: read-only roles cannot change it', async () => {
  assert.equal((await call('PUT', '/api/v1/admin/smtp-config/device-relay', 'VIEW_ONLY_ORG', relay())).status, 403);
  assert.equal((await call('GET', '/api/v1/admin/smtp-config/device-relay', 'VIEW_ONLY_ORG')).status, 200);
});

test('10.5 send limit API: defaults 200 / 1000 / on / no block; partial PUT, bounds, audit, RBAC', async () => {
  const initial = await call('GET', '/api/v1/admin/smtp-config/send-rate', 'VIEW_ONLY_ORG');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json, { enabled: true, messagesPerHour: 200, recipientsPerHour: 1000, blockOnExceed: false });

  const saved = await call('PUT', '/api/v1/admin/smtp-config/send-rate', 'SERVER_MANAGEMENT', { messagesPerHour: 50, blockOnExceed: true });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { enabled: true, messagesPerHour: 50, recipientsPerHour: 1000, blockOnExceed: true }, 'absent fields keep their value');
  assert.equal(settings['sendRateMessagesPerHour'], 50);
  await flush();
  const a = lastAudit('settings.send-rate.updated');
  assert.ok(a, 'audited under settings.* (always audited)');
  assert.deepEqual((a!['changes'] as Row)['after'], saved.json);

  for (const bad of [{ messagesPerHour: 0 }, { recipientsPerHour: 1_000_001 }, { messagesPerHour: 1.5 }, { unknown: true }]) {
    assert.equal((await call('PUT', '/api/v1/admin/smtp-config/send-rate', 'SERVER_MANAGEMENT', bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call('PUT', '/api/v1/admin/smtp-config/send-rate', 'VIEW_ONLY_ORG', { enabled: false })).status, 403);
  assert.equal(settings['sendRateLimitEnabled'], undefined, 'read-only role changed nothing');
});

test('maximum message size: the SMTP editor writes SmtpSettings and ServerSettings together (10.12)', async () => {
  settings['maxMessageSizeMb'] = 10;
  const before = await call('GET', '/api/v1/admin/smtp-config/settings', 'SERVER_MANAGEMENT');
  assert.equal(before.status, 200);
  assert.equal(before.json['serverMaxMessageSizeMb'], 10, 'GET reports the ServerSettings copy');
  const saved = await call('PUT', '/api/v1/admin/smtp-config/settings', 'SERVER_MANAGEMENT', { maxMessageSizeMb: 40 });
  assert.equal(saved.status, 200);
  assert.equal(smtpRow['maxMessageSizeMb'], 40);
  assert.equal(settings['maxMessageSizeMb'], 40, 'IMAP / client limit follows');
  settings['maxMessageSizeMb'] = 40;
  await call('PUT', '/api/v1/admin/smtp-config/settings', 'SERVER_MANAGEMENT', { maxRecipients: 50 });
  assert.equal(settings['maxMessageSizeMb'], 40, 'a save without the size leaves both alone');
});
