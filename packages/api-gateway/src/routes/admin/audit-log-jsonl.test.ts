/**
 * 10.13: audit-log JSON Lines export (`since` cursor paging, ISO since, invalid
 * cursors, request id in the entries and in the export's own audit row, hmac addresses).
 * Run: node --import tsx --test --test-force-exit src/routes/admin/audit-log-jsonl.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, applySelect, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();
type Row = Record<string, unknown>;
const audits: Row[] = [];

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
});

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { mountAdminRoutes } = await import('./index.js');
const { parseSince, jsonlLimit, afterRowWhere } = await import('./audit-log.js');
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

async function call(method: string, path: string, role: string, extra: Record<string, string> = {}) {
  const r = await fetch(`${base}/api/v1/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${tok(role)}`, ...extra },
  });
  const text = await r.text();
  let json: Row = {};
  try { json = JSON.parse(text) as Row; } catch { /* JSON Lines */ }
  return { status: r.status, headers: r.headers, text, json };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

test('audit middleware: a change writes a row, the dry run of keep rules does not', async () => {
  const n = audits.length;
  await call('POST', '/backups/schedules/s1/retention-preview', 'USER');
  await tick();
  assert.equal(audits.length, n);
  await call('POST', '/backups/schedules/s1/run-now', 'USER');
  await tick();
  assert.equal(audits.length, n + 1);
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

test('jsonl export: the pull itself is audited with the request id', async () => {
  await tick();
  audits.length = 0;
  await call('GET', '/audit-log/export.jsonl?limit=1', 'COMPLIANCE_MANAGEMENT', { 'x-request-id': 'req-jl-0000001' });
  await tick();
  assert.deepEqual(audits.map((a) => [a['action'], a['requestId']]), [['audit-log.export.jsonl.get', 'req-jl-0000001']]);
});
