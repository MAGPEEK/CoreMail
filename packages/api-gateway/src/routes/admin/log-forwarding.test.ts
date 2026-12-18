/**
 * 10.13: log forwarding admin route (settings, secret write-only, audit diff,
 * RBAC) and the audit-log JSON Lines export (`since` cursor paging, ISO since,
 * invalid cursors, request id in the entries, hmac addresses).
 * Run: node --import tsx --test --test-force-exit src/routes/admin/log-forwarding.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, applySelect, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();
// rate-limit counters per scope + user (window number ignored, see drafts.test.ts)
const rlCounters = new Map<string, number>();
(globalThis as Record<string, unknown>)['__rateLimitRedis'] = {
  incr: async (key: string) => { const k = key.replace(/:\d+$/, ''); const n = (rlCounters.get(k) ?? 0) + 1; rlCounters.set(k, n); return n; },
  expire: async () => 1,
};
type Row = Record<string, unknown>;
const audits: Row[] = [];
let fwdRow: Row | null = null;

// in-memory audit log honouring the where shapes of the JSONL export
const at = (s: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, s));
const auditRows: Row[] = [
  { id: 'c01', timestamp: at(1), action: 'a1', actorEmail: 'admin@example.org', requestId: 'req-00000001', success: true },
  { id: 'c03', timestamp: at(2), action: 'a2', actorEmail: null, requestId: null, success: true },
  { id: 'c02', timestamp: at(2), action: 'a3', actorEmail: null, requestId: null, success: false },
  { id: 'c04', timestamp: at(3), action: 'a4', actorEmail: null, requestId: null, success: true },
  { id: 'c05', timestamp: at(4), action: 'a5', actorEmail: 'bob@example.org', requestId: null, success: true },
].map((r) => ({ actorId: null, targetType: null, targetId: null, targetName: null, ipAddress: null, userAgent: null, changes: null, errorMsg: null, ...r }));

const cmp = (v: unknown, c: unknown): boolean => {
  if (c instanceof Date) return (v as Date).getTime() === c.getTime();
  if (c !== null && typeof c === 'object') {
    const o = c as Row;
    const n = (x: unknown) => (x instanceof Date ? x.getTime() : x as string);
    if ('gt' in o) return n(v) > n(o['gt']);
    if ('gte' in o) return n(v) >= n(o['gte']);
    throw new Error(`unsupported condition ${JSON.stringify(c)}`);
  }
  return v === c;
};
function matches(r: Row, where: Row): boolean {
  return Object.entries(where).every(([k, c]) => {
    if (k === 'AND') return (c as Row[]).every((w) => matches(r, w));
    if (k === 'OR') return (c as Row[]).some((w) => matches(r, w));
    return cmp(r[k], c);
  });
}

installFakePrisma({
  user: {
    findUnique: (a) => {
      const q = a as { where: Row; select?: Row };
      const id = String(q.where['id']);
      return applySelect(id.startsWith('actor-') ? { id, role: id.slice(6), active: true } : null, q.select);
    },
  },
  serverSettings: { findUnique: () => ({ id: 'singleton', requireMfaForAdmins: false, auditLogEnabled: true }) },
  auditLog: {
    create: (a) => { audits.push((a as { data: Row }).data); return {}; },
    findFirst: (a) => {
      const q = a as { where: Row };
      return auditRows.find((r) => matches(r, q.where)) ?? null;
    },
    findMany: (a) => {
      const q = a as { where: Row; take: number };
      return auditRows.filter((r) => matches(r, q.where))
        .sort((x, y) => (x['timestamp'] as Date).getTime() - (y['timestamp'] as Date).getTime() || String(x['id']).localeCompare(String(y['id'])))
        .slice(0, q.take);
    },
  },
  logForwardingSettings: {
    findUnique: () => fwdRow,
    upsert: (a) => {
      const q = a as { create: Row; update: Row };
      fwdRow = fwdRow ? { ...fwdRow, ...q.update, updatedAt: new Date() } : {
        syslogEnabled: false, syslogHost: '', syslogPort: 6514, syslogTls: true, syslogAllowInsecure: false, syslogCaPem: null,
        syslogFacility: 13, syslogAppName: 'coremail', syslogCategories: ['audit', 'security', 'authentication', 'mailflow'],
        webhookEnabled: false, webhookUrl: '', webhookAuthHeader: null, webhookSecret: null,
        webhookCategories: ['audit', 'security', 'authentication', 'mailflow'], redactAddresses: 'clear', forwardSubject: false,
        ...q.create, updatedAt: new Date(),
      };
      return fwdRow;
    },
  },
});

const express = (await import('express')).default;
const core = await import('@coremail/core');
const storage = await import('@coremail/storage');
const { mountAdminRoutes } = await import('./index.js');
const { parseSince, jsonlLimit, afterRowWhere } = await import('./audit-log.js');
const { viewDiff } = await import('./log-forwarding.js');
const { requestId } = await import('../../middleware/security.js');
const { auditMiddleware } = await import('../../lib/audit.js');

const tok = (role: string) => core.signAccessToken({
  sub: `actor-${role}`, email: `${role}@ex.com`, role: role as Parameters<typeof core.signAccessToken>[0]['role'],
  domainId: 'd1', sessionId: 's', mfaVerified: true,
});

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(requestId);
  app.use(express.json());
  app.use('/api/v1/admin', auditMiddleware); // as in server.ts
  mountAdminRoutes(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

async function call(method: string, path: string, role: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await fetch(`${base}/api/v1/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${tok(role)}`, 'content-type': 'application/json', ...extra },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json: Row = {};
  try { json = JSON.parse(text) as Row; } catch { /* JSON Lines */ }
  return { status: r.status, headers: r.headers, text, json };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

// ─── settings route ──────────────────────────────────────────────────────────

test('log forwarding: compliance area only; GET never returns the secret', async () => {
  assert.equal((await call('GET', '/compliance/log-forwarding', 'VIEW_ONLY_ORG')).status, 403);
  assert.equal((await call('GET', '/compliance/log-forwarding', 'SERVER_MANAGEMENT')).status, 403);
  const r = await call('GET', '/compliance/log-forwarding', 'COMPLIANCE_MANAGEMENT');
  assert.equal(r.status, 200);
  const s = r.json['settings'] as { webhook: Row; syslog: Row };
  assert.equal(s.syslog['tls'], true);
  assert.equal(s.webhook['hasSecret'], false);
  assert.equal('secret' in s.webhook, false);
});

test('log forwarding: validation errors name the field; secret stored encrypted, audited only as secretChanged', async () => {
  const badHttp = await call('PUT', '/compliance/log-forwarding', 'COMPLIANCE_MANAGEMENT', { webhook: { enabled: true, url: 'http://siem.example.org/in' } });
  assert.equal(badHttp.status, 400);
  assert.equal(badHttp.json['field'], 'webhook.url');
  const plain = await call('PUT', '/compliance/log-forwarding', 'COMPLIANCE_MANAGEMENT', { syslog: { tls: false } });
  assert.equal(plain.json['field'], 'syslog.allowInsecure');
  assert.equal(fwdRow, null, 'nothing stored');

  audits.length = 0;
  const ok = await call('PUT', '/compliance/log-forwarding', 'COMPLIANCE_MANAGEMENT', {
    webhook: { enabled: true, url: 'https://siem.example.org/in', authHeader: 'X-Api-Key', secret: 'top-secret-value' },
    redaction: { addresses: 'hmac' },
  }, { 'x-request-id': 'req-lf-0000001' });
  assert.equal(ok.status, 200, ok.text);
  assert.ok(String(fwdRow!['webhookSecret']).startsWith('enc:v1:'));
  assert.equal(ok.text.includes('top-secret-value'), false);
  assert.equal((ok.json['settings'] as { webhook: Row }).webhook['hasSecret'], true);
  await tick();
  // explicit row + the audit middleware's own row: neither carries the secret, both the request id
  assert.equal(audits.length >= 2, true, JSON.stringify(audits.map((x) => x['action'])));
  assert.equal(JSON.stringify(audits).includes('top-secret-value'), false);
  assert.ok(audits.every((x) => x['requestId'] === 'req-lf-0000001'));
  const a = audits.find((x) => x['action'] === 'settings.log-forwarding.update')!;
  assert.ok(a, 'audited');
  const changes = a['changes'] as Row;
  assert.equal(changes['secretChanged'], true);
  assert.deepEqual(changes['webhook.url'], { from: '', to: 'https://siem.example.org/in' });
  assert.deepEqual(changes['redaction.addresses'], { from: 'clear', to: 'hmac' });

  // a change without `secret` keeps it
  await call('PUT', '/compliance/log-forwarding', 'COMPLIANCE_MANAGEMENT', { webhook: { categories: ['audit'] } });
  assert.ok(String(fwdRow!['webhookSecret']).startsWith('enc:v1:'));
  assert.equal(storage.decryptPrivateKey(String(fwdRow!['webhookSecret'])), 'top-secret-value');
});

test('log forwarding: test send needs an enabled target', async () => {
  fwdRow = null;
  const r = await call('POST', '/compliance/log-forwarding/test', 'COMPLIANCE_MANAGEMENT');
  assert.equal(r.status, 409);
  assert.equal(r.json['code'], 'NO_TARGET');
});

test('log forwarding (10.13 review): test send is limited to 5 per admin per minute', async () => {
  fwdRow = null;
  rlCounters.clear();
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/compliance/log-forwarding/test', 'COMPLIANCE_MANAGEMENT')).status, 409);
  const limited = await call('POST', '/compliance/log-forwarding/test', 'COMPLIANCE_MANAGEMENT');
  assert.equal(limited.status, 429);
  assert.equal(limited.json['code'], 'RATE_LIMITED');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  // per admin: another admin is not affected
  assert.equal((await call('POST', '/compliance/log-forwarding/test', 'ORGANIZATION_MANAGEMENT')).status, 409);
});

test('viewDiff: the CA PEM only as set / not set', () => {
  const v = storage.viewOf(storage.DEFAULT_LOG_FORWARDING, { updatedAt: null, updatedBy: null });
  const w = structuredClone(v);
  w.syslog.caPem = '-----BEGIN CERTIFICATE-----…';
  assert.deepEqual(viewDiff(v, w), { 'syslog.caPem': { from: null, to: 'set' } });
});

// ─── JSON Lines export ───────────────────────────────────────────────────────

test('jsonl helpers: since parsing, limit clamps, strict after-row condition', () => {
  assert.equal(parseSince(undefined), null);
  assert.deepEqual(parseSince('2026-12-18T10:00:00Z'), { at: new Date('2026-12-18T10:00:00Z') });
  assert.equal(parseSince('2026-13-45'), 'invalid');
  assert.deepEqual(parseSince('cabc123'), { afterId: 'cabc123' });
  assert.equal(parseSince('a b'), 'invalid');
  assert.equal(jsonlLimit(undefined), 1000);
  assert.equal(jsonlLimit('0'), 1);
  assert.equal(jsonlLimit('99999'), 10_000);
  const t = at(2);
  assert.deepEqual(afterRowWhere({ timestamp: t, id: 'c02' }), { OR: [{ timestamp: { gt: t } }, { timestamp: t, id: { gt: 'c02' } }] });
});

test('jsonl export: cursor pages cover every entry once, in (timestamp, id) order', async () => {
  const seen: string[] = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const r = await call('GET', `/audit-log/export.jsonl?limit=2${cursor ? `&since=${cursor}` : ''}`, 'COMPLIANCE_MANAGEMENT');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /application\/x-ndjson/);
    assert.match(r.headers.get('x-coremail-signature') ?? '', /^hmac-sha256=/);
    const lines = r.text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row);
    seen.push(...lines.map((l) => String(l['id'])));
    if (r.headers.get('x-coremail-export-has-more') !== 'true') break;
    cursor = r.headers.get('x-coremail-export-next-cursor')!;
  }
  assert.deepEqual(seen, ['c01', 'c02', 'c03', 'c04', 'c05']);
});

test('jsonl export: ISO since is inclusive; request id and hmac addresses; bad cursors 400', async () => {
  const r = await call('GET', '/audit-log/export.jsonl?since=2026-12-18T10:00:03Z', 'COMPLIANCE_MANAGEMENT');
  assert.deepEqual(r.text.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Row)['id']), ['c04', 'c05']);
  const first = await call('GET', '/audit-log/export.jsonl?limit=1', 'COMPLIANCE_MANAGEMENT');
  assert.equal((JSON.parse(first.text) as Row)['requestId'], 'req-00000001');
  const hm = await call('GET', '/audit-log/export.jsonl?limit=1&addresses=hmac', 'COMPLIANCE_MANAGEMENT');
  assert.match(String((JSON.parse(hm.text) as Row)['actorEmail']), /^hmac:[0-9a-f]{32}$/);
  assert.equal((await call('GET', '/audit-log/export.jsonl?since=unknown-id', 'COMPLIANCE_MANAGEMENT')).json['code'], 'INVALID_CURSOR');
  assert.equal((await call('GET', '/audit-log/export.jsonl?since=2026-99-99', 'COMPLIANCE_MANAGEMENT')).status, 400);
  assert.equal((await call('GET', '/audit-log/export.jsonl?addresses=plain', 'COMPLIANCE_MANAGEMENT')).status, 400);
  assert.equal((await call('GET', '/audit-log/export.jsonl', 'VIEW_ONLY_ORG')).status, 403);
});
