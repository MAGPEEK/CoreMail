/**
 * BCP review (monitoring/compliance pages): dashboard sections per role, log
 * viewer filters, audit-log query validation, message-trace paging, global
 * settings partial updates.
 * Run: node --import tsx --test --test-force-exit src/routes/admin/bcp-monitoring.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, applySelect, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();
type Row = Record<string, unknown>;
const upserts: Row[] = [];
const logQueries: Row[] = [];
const auditToggle = { on: true };
const rawCalls: unknown[][] = [];
installFakePrisma({
  $raw: { queryRawUnsafe: (...a: unknown[]) => { rawCalls.push(a); return [{ day: '2026-12-27', reason: 'connect-block', count: 38n, first: new Date(0), last: new Date(1), ips: 3n, ip: '192.0.2.1', reply: '421' }]; } },
  user: {
    findUnique: (a) => {
      const q = a as { where: Row; select?: Row };
      const id = String(q.where['id']);
      return applySelect(id.startsWith('actor-') ? { id, role: id.slice(6), active: true } : null, q.select);
    },
  },
  serverSettings: {
    findUnique: () => ({ id: 'singleton', requireMfaForAdmins: false, auditLogEnabled: auditToggle.on }),
    upsert: (a) => { upserts.push(a as Row); return { id: 'singleton', ...((a as { update: Row }).update) }; },
  },
  systemLog: {
    findMany: (a) => { logQueries.push(a as Row); return []; },
    findFirst: (a) => logStore.find((r) => logMatches(r, (a as { where: Row }).where)) ?? null,
    updateMany: (a) => {
      const { where, data } = a as { where: Row; data: Row };
      const hit = logStore.filter((r) => logMatches(r, where));
      for (const r of hit) Object.assign(r, data);
      return { count: hit.length };
    },
  },
  auditLog: { create: (a) => { audits.push((a as { data: Row }).data); return {}; } },
});

// 10.12 acknowledge: an in-memory system log honouring the where shapes the routes use
const logStore: Row[] = [];
const audits: Row[] = [];
function logMatches(r: Row, where: Row): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = r[k];
    if (cond === null) return v === null;
    if (typeof cond !== 'object') return v === cond;
    const c = cond as Row;
    if ('in' in c) return (c['in'] as unknown[]).includes(v);
    if ('notIn' in c) return !(c['notIn'] as unknown[]).includes(v);
    if ('not' in c) return v !== c['not'];
    if ('lte' in c) return (v as Date).getTime() <= (c['lte'] as Date).getTime();
    throw new Error(`unsupported condition ${k}`);
  });
}
function seedLogs(): void {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min));
  logStore.length = 0;
  logStore.push(
    { id: 'e1', level: 'ERROR', category: 'SYSTEM', timestamp: at(1), acknowledgedAt: null, acknowledgedById: null },
    { id: 'e2', level: 'WARN', category: 'SYSTEM', timestamp: at(2), acknowledgedAt: null, acknowledgedById: null },
    { id: 'e3', level: 'ERROR', category: 'SYSTEM', timestamp: at(30), acknowledgedAt: null, acknowledgedById: null },
    { id: 'mf', level: 'ERROR', category: 'MAIL_FLOW', timestamp: at(3), acknowledgedAt: null, acknowledgedById: null },
    { id: 'i1', level: 'INFO', category: 'SYSTEM', timestamp: at(4), acknowledgedAt: null, acknowledgedById: null },
  );
  audits.length = 0;
}
const byId = (id: string) => logStore.find((r) => r['id'] === id)!;
const tick = () => new Promise((r) => setTimeout(r, 20));
const ackAudits = () => audits.filter((a) => a['action'] === 'logs.acknowledge');

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { mountAdminRoutes } = await import('./index.js');
const { dashboardSections } = await import('./dashboard.js');
const { buildLogsWhere, LogsQuerySchema, wantsGroups } = await import('./logs.js');
const { auditFilterError, auditPage } = await import('./audit-log.js');
const { pageFiltered, tracePage, traceWhere } = await import('./message-trace.js');
const { ALWAYS_AUDIT, auditNow, buildAction, invalidateAuditCache } = await import('../../lib/audit.js');

const tok = (role: string) => core.signAccessToken({
  sub: `actor-${role}`, email: `${role}@ex.com`, role: role as Parameters<typeof core.signAccessToken>[0]['role'],
  domainId: 'd1', sessionId: 's', mfaVerified: true,
});

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  mountAdminRoutes(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

async function call(method: string, path: string, role: string, body?: unknown) {
  const r = await fetch(`${base}/api/v1/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${tok(role)}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) as Row };
}

test('dashboard: widgets with data of other areas follow the role', () => {
  const help = dashboardSections('HELP_DESK');
  assert.deepEqual(help, { errors: false, storageUsers: true, audit: false, logins: false, mailFlowErrors: false, attacks: false });
  const view = dashboardSections('VIEW_ONLY_ORG');
  assert.equal(view.errors, true);
  assert.equal(view.audit, false, 'VIEW_ONLY_ORG has no compliance access (personal data)');
  assert.equal(view.mailFlowErrors, false);
  assert.equal(dashboardSections('COMPLIANCE_MANAGEMENT').logins, true);
  assert.ok(Object.values(dashboardSections('ORGANIZATION_MANAGEMENT')).every(Boolean));
});

test('logs: MAIL_FLOW entries only with compliance access; free-text service filter', () => {
  const q = LogsQuerySchema.parse({ service: 'smtp' });
  assert.deepEqual(buildLogsWhere(q, false), { service: { contains: 'smtp', mode: 'insensitive' }, category: { notIn: ['MAIL_FLOW', 'SMTP_REJECT'] } });
  assert.deepEqual(buildLogsWhere(q, true), { service: { contains: 'smtp', mode: 'insensitive' } });
  assert.deepEqual(buildLogsWhere(LogsQuerySchema.parse({ category: 'MAIL_FLOW' }), false)['category'], { in: [] });
  // 10.13: pre-queue rejection rows name senders and recipients too
  assert.deepEqual(buildLogsWhere(LogsQuerySchema.parse({ category: 'SMTP_REJECT' }), false)['category'], { in: [] });
  assert.equal(buildLogsWhere(LogsQuerySchema.parse({ category: 'SMTP_REJECT' }), true)['category'], 'SMTP_REJECT');
  assert.equal(buildLogsWhere(LogsQuerySchema.parse({ category: 'SYSTEM' }), false)['category'], 'SYSTEM');
  assert.equal(LogsQuerySchema.safeParse({ from: 'yesterday-ish' }).success, false);
  assert.equal(LogsQuerySchema.safeParse({ limit: '0' }).success, false);
  assert.equal(LogsQuerySchema.safeParse({ offset: '-5' }).success, false);
});

test('12.2 logs: views, reason, search in the client address', () => {
  const where = (q: Row, mail = true) => buildLogsWhere(LogsQuerySchema.parse(q), mail);
  assert.deepEqual(where({ view: 'problems' }), { level: { in: ['ERROR', 'WARN'] } });
  assert.deepEqual(where({ view: 'problems' }, false)['category'], { notIn: ['MAIL_FLOW', 'SMTP_REJECT'] });
  assert.deepEqual(where({ view: 'rejected' })['category'], { in: ['SMTP_REJECT'] });
  for (const view of ['rejected', 'mail']) assert.deepEqual(where({ view }, false)['category'], { in: [] }, 'mail data stays hidden');
  assert.deepEqual(where({ view: 'security' }, false)['category'], { in: ['SECURITY', 'AUTODISCOVER_AUTH'] });
  assert.deepEqual(where({ reason: 'quota' })['metadata'], { path: ['reason'], equals: 'quota' });
  assert.equal((where({ q: '192.0.2.1' })['OR'] as Row[]).length, 3);
  assert.equal(LogsQuerySchema.safeParse({ groupTz: "UTC'; drop" }).success, false);
  assert.equal(wantsGroups(LogsQuerySchema.parse({ groupTz: 'Europe/Berlin' }), true), true);
  assert.equal(wantsGroups(LogsQuerySchema.parse({ groupTz: 'Europe/Berlin' }), false), false);
  assert.equal(wantsGroups(LogsQuerySchema.parse({ groupTz: 'Europe/Berlin', q: 'x' }), true), false);
});

test('12.2 logs route: rejections as groups only with compliance access', async () => {
  rawCalls.length = 0; logQueries.length = 0;
  const org = await call('GET', '/logs?groupTz=Europe/Berlin', 'ORGANIZATION_MANAGEMENT');
  assert.equal((org.json['rejections'] as Row[])[0]!['count'], 38);
  assert.deepEqual((logQueries[0]!['where'] as Row)['category'], { not: 'SMTP_REJECT' });
  const view = await call('GET', '/logs?groupTz=Europe/Berlin', 'VIEW_ONLY_ORG');
  assert.equal(view.status, 200);
  assert.equal('rejections' in view.json, false);
  assert.equal(rawCalls.length, 1);
});

test('logs route: invalid date → 400 (not a Prisma 500); VIEW_ONLY_ORG query hides MAIL_FLOW', async () => {
  assert.equal((await call('GET', '/logs?from=nope', 'SERVER_MANAGEMENT')).status, 400);
  logQueries.length = 0;
  assert.equal((await call('GET', '/logs', 'VIEW_ONLY_ORG')).status, 200);
  assert.deepEqual((logQueries[0]!['where'] as Row)['category'], { notIn: ['MAIL_FLOW', 'SMTP_REJECT'] });
  assert.equal((await call('DELETE', '/logs/purge?before=garbage', 'SERVER_MANAGEMENT')).status, 400);
});

test('audit-log: filter validation and paging clamps', async () => {
  assert.equal(auditFilterError({ from: '2026-01-01T00:00:00.000Z' }), null);
  assert.match(auditFilterError({ to: 'not-a-date' }) ?? '', /to/);
  assert.ok(auditFilterError({ success: 'yes' }));
  assert.deepEqual(auditPage('abc', '-3'), { limit: 100, offset: 0 });
  assert.deepEqual(auditPage('9999', '200'), { limit: 500, offset: 200 });
  assert.deepEqual(auditPage('0', undefined), { limit: 1, offset: 0 });
  assert.equal((await call('GET', '/audit-log?from=garbage', 'COMPLIANCE_MANAGEMENT')).status, 400);
  assert.equal((await call('GET', '/audit-log/export.csv?to=garbage', 'COMPLIANCE_MANAGEMENT')).status, 400);
  assert.equal((await call('GET', '/audit-log?limit=abc', 'COMPLIANCE_MANAGEMENT')).status, 200);
});

test('ALWAYS_AUDIT covers the action names the middleware really writes', () => {
  for (const a of ['mailboxes.delete', 'domains.delete', 'settings.security.put', 'audit.disabled', 'audit-log.export.csv.get', 'backup.copy-target.update', 'backup.copy-target.remove', 'backup.copy-target.check', 'backup.store-move.start', 'backup.store-move.cancel', 'backup.store-move.cleanup']) {
    assert.ok(ALWAYS_AUDIT.test(a), a);
  }
  assert.equal(ALWAYS_AUDIT.test('mailboxes.put'), false);
  // 10.6 review: MFA overrides and remembered-device revocations are always audited
  for (const a of ['mfa.policy.override', 'mfa.trusted-devices.revoke', 'user.mfa.trusted-device.revoke', 'user.mfa.trusted-devices.revoke']) {
    assert.ok(ALWAYS_AUDIT.test(a), a);
  }
  assert.equal(ALWAYS_AUDIT.test('usermfa.x'), false, 'escaped dots');
  for (const a of ['smime.key.export', 'smime.keys.export.post', 'smime.ca.delete']) assert.ok(ALWAYS_AUDIT.test(a), a); // 12.8
  assert.ok(ALWAYS_AUDIT.test('passkey.admin_recovery_issue') && ALWAYS_AUDIT.test('mailbox.mfa.reset'), 'existing alternatives kept');
});

test('10.12.1 review: restores and LDAP connection changes / syncs are always audited', () => {
  const id = 'c' + 'd'.repeat(24);
  const routes: Array<[string, string, string]> = [
    ['POST', '/backups/restore', 'backups.restore.post'],
    ['POST', `/backups/import/${id}`, 'backups.import.post'],
    ['PUT', `/ldap/${id}`, 'ldap.put'],
    ['DELETE', `/ldap/${id}`, 'ldap.delete'],
    ['POST', `/ldap/${id}/sync`, 'ldap.sync.post'],
  ];
  for (const [method, path, expected] of routes) {
    assert.equal(buildAction(method, path).action, expected, `${method} ${path}`);
    assert.ok(ALWAYS_AUDIT.test(expected), expected);
  }
  for (const a of ['backup.restore', 'backup.restore.items', 'backup.archive.browse', 'backup.download.items', 'backup.store.gc', 'backups.store.gc.post', 'backup.import.start', 'backup.import.stop', 'backup.import.archive', 'backups.store.import.post', 'backups.store.import.delete', 'backup.budget.update', 'backup.store.moved.reset', 'backup.mbox.import', 'ldap.sync.force']) assert.ok(ALWAYS_AUDIT.test(a), a);
  for (const a of ['backups.full.post', 'backups.mailbox.post', 'backup.importer', 'ldapx.put']) assert.equal(ALWAYS_AUDIT.test(a), false, a);
});

test('10.12.1: retention policy / tag / assignment changes and backup deletions are audited with the toggle off', async () => {
  const id = 'c' + 'a'.repeat(24);
  const id2 = 'c' + 'b'.repeat(24);
  // the routes of routes/admin/retention.ts and the deletions of routes/admin/backups.ts, as the middleware sees them
  const routes: Array<[string, string, string]> = [
    ['POST', '/compliance/retention/tags', 'compliance.retention.tags.post'],
    ['PUT', `/compliance/retention/tags/${id}`, 'compliance.retention.tags.put'],
    ['DELETE', `/compliance/retention/tags/${id}`, 'compliance.retention.tags.delete'],
    ['POST', `/compliance/retention/${id}/tags/${id2}`, 'compliance.retention.tags.post'],
    ['DELETE', `/compliance/retention/${id}/tags/${id2}`, 'compliance.retention.tags.delete'],
    ['POST', '/compliance/retention', 'compliance.retention.post'],
    ['PUT', `/compliance/retention/${id}`, 'compliance.retention.put'],
    ['DELETE', `/compliance/retention/${id}`, 'compliance.retention.delete'],
    ['POST', `/compliance/retention/${id}/toggle`, 'compliance.retention.toggle.post'],
    ['POST', `/compliance/retention/${id}/assignments`, 'compliance.retention.assignments.post'],
    ['DELETE', `/compliance/retention/${id}/assignments/${id2}`, 'compliance.retention.assignments.delete'],
    ['POST', '/compliance/retention/run', 'compliance.retention.run.post'],
    ['DELETE', `/backups/jobs/${id}`, 'backups.jobs.delete'],
    ['DELETE', '/backups/archive', 'backups.archive.delete'],
    ['DELETE', `/backups/schedules/${id}`, 'backups.schedules.delete'],
  ];
  // the explicit audit() calls of routes/admin/backups.ts
  const explicit = ['backup.job.delete', 'backup.job.discard', 'backup.archive.delete', 'backup.schedule.delete',
    'backup.pin', 'backup.unpin', 'backup.expire', 'backup.retention.update'];
  const actions = [...routes.map(([method, path, expected]) => {
    assert.equal(buildAction(method, path).action, expected, `${method} ${path}`);
    return expected;
  }), ...explicit];
  for (const a of actions) assert.ok(ALWAYS_AUDIT.test(a), a);
  for (const a of ['backups.full.post', 'backups.schedules.put', 'backup.schedule.update', 'compliance.journaling.post']) {
    assert.equal(ALWAYS_AUDIT.test(a), false, a);
  }
  auditToggle.on = false;
  invalidateAuditCache();
  try {
    audits.length = 0;
    for (const action of [...actions, 'backups.schedules.put']) await auditNow({ action });
    assert.deepEqual(audits.map((r) => r['action']), actions, 'all of them written, the ordinary update skipped');
  } finally {
    auditToggle.on = true;
    invalidateAuditCache();
  }
});

test('message trace: filtered paging is consistent; dates validated', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: String(i), metadata: { sender: i % 3 === 0 ? 'a@x.de' : 'b@x.de', status: 'DELIVERED' } }));
  const p1 = pageFiltered(rows, { sender: 'A@X' }, 1, 4);
  assert.equal(p1.total, 10);
  assert.deepEqual(p1.items.map((r) => r.id), ['0', '3', '6', '9']);
  assert.deepEqual(pageFiltered(rows, { sender: 'a@x' }, 3, 4).items.map((r) => r.id), ['24', '27']);
  assert.deepEqual(tracePage('0', 'x'), { page: 1, limit: 100 });
  assert.deepEqual(tracePage('2', '1000'), { page: 2, limit: 500 });
  assert.ok('error' in traceWhere('garbage', ''));
  const ok = traceWhere('2026-11-01T00:00:00.000Z', '');
  assert.ok('where' in ok && (ok.where['timestamp'] as Row)['gte'] instanceof Date);
});

test('global settings: partial update keeps omitted fields; field errors are named', async () => {
  upserts.length = 0;
  const r = await call('PUT', '/settings/security', 'ORGANIZATION_MANAGEMENT', { requireMfaForAdmins: true });
  assert.equal(r.status, 200);
  // 10.6: the legacy switch also writes the new policy column (+ the activation time of the admin grace)
  const { mfaAdminEnforcementSince, ...rest } = upserts[0]!['update'] as Row;
  assert.deepEqual(rest, { requireMfaForAdmins: true, mfaAdminPolicy: 'REQUIRED' }, 'no defaults written for omitted fields');
  assert.ok(mfaAdminEnforcementSince instanceof Date);
  const bad = await call('PUT', '/settings/security', 'ORGANIZATION_MANAGEMENT', { minPasswordLength: 4 });
  assert.equal(bad.status, 400);
  assert.match(String(bad.json['error']), /minPasswordLength/);
  assert.equal((await call('PUT', '/settings/org', 'SERVER_MANAGEMENT', { orgName: 'x' })).status, 403, 'organisation is read-only for SERVER_MANAGEMENT');
});

test('logs acknowledge: one entry; second call keeps the first acknowledger; audit with count', async () => {
  seedLogs();
  const r = await call('POST', '/logs/e1/acknowledge', 'SERVER_MANAGEMENT');
  assert.equal(r.status, 200);
  assert.equal(r.json['acknowledged'], 1);
  assert.equal(byId('e1')['acknowledgedById'], 'actor-SERVER_MANAGEMENT');
  const first = byId('e1')['acknowledgedAt'];
  assert.ok(first instanceof Date);
  const again = await call('POST', '/logs/e1/acknowledge', 'ORGANIZATION_MANAGEMENT');
  assert.equal(again.status, 200, 'idempotent');
  assert.equal(again.json['acknowledged'], 0);
  assert.equal(byId('e1')['acknowledgedById'], 'actor-SERVER_MANAGEMENT', 'first acknowledger stays');
  assert.equal(byId('e1')['acknowledgedAt'], first);
  await tick();
  assert.deepEqual(ackAudits().map((a) => [a['targetId'], (a['changes'] as Row)['count']]), [['e1', 1], ['e1', 0]]);
  assert.equal((await call('POST', '/logs/nope/acknowledge', 'SERVER_MANAGEMENT')).status, 404);
  assert.equal((await call('POST', '/logs/i1/acknowledge', 'SERVER_MANAGEMENT')).status, 404, 'only ERROR/WARN');
});

test('logs acknowledge: MAIL_FLOW entries only with compliance access', async () => {
  seedLogs();
  assert.equal((await call('POST', '/logs/mf/acknowledge', 'SERVER_MANAGEMENT')).status, 404, 'invisible → like unknown');
  const many = await call('POST', '/logs/acknowledge', 'SERVER_MANAGEMENT', { ids: ['mf', 'e2'] });
  assert.equal(many.json['acknowledged'], 1);
  assert.equal(byId('mf')['acknowledgedAt'], null, 'bulk skips the invisible entry');
  const all = await call('POST', '/logs/acknowledge', 'SERVER_MANAGEMENT', { all: true, before: '2026-12-01T10:05:00.000Z' });
  assert.equal(all.json['acknowledged'], 1, 'e1 only — mf hidden, e2 done, i1 INFO, e3 later');
  assert.equal(byId('mf')['acknowledgedAt'], null);
  const org = await call('POST', '/logs/mf/acknowledge', 'ORGANIZATION_MANAGEMENT');
  assert.equal(org.status, 200);
  assert.equal(byId('mf')['acknowledgedById'], 'actor-ORGANIZATION_MANAGEMENT');
});

test('logs acknowledge: many, all-before, validation, read-only roles refused', async () => {
  seedLogs();
  const many = await call('POST', '/logs/acknowledge', 'ORGANIZATION_MANAGEMENT', { ids: ['e1', 'e2', 'i1', 'missing'] });
  assert.equal(many.status, 200);
  assert.equal(many.json['acknowledged'], 2);
  assert.equal(byId('i1')['acknowledgedAt'], null);
  const all = await call('POST', '/logs/acknowledge', 'ORGANIZATION_MANAGEMENT', { all: true, before: '2026-12-01T10:03:00.000Z' });
  assert.equal(all.json['acknowledged'], 1, 'mf (compliance) up to the time; e3 is later');
  assert.equal(byId('e3')['acknowledgedAt'], null);
  await tick();
  const last = ackAudits().at(-1)!;
  assert.deepEqual(last['changes'], { count: 1, before: '2026-12-01T10:03:00.000Z' });
  assert.equal(last['actorEmail'], 'ORGANIZATION_MANAGEMENT@ex.com');
  for (const body of [{}, { ids: [] }, { ids: Array.from({ length: 101 }, (_, i) => `x${i}`) }, { all: true }, { all: false, before: '2026-12-01' }, { all: true, before: 'soon' }, { ids: ['e3'], all: true }]) {
    assert.equal((await call('POST', '/logs/acknowledge', 'ORGANIZATION_MANAGEMENT', body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await call('POST', '/logs/e3/acknowledge', 'VIEW_ONLY_ORG')).status, 403, 'servers read-only');
  assert.equal((await call('POST', '/logs/acknowledge', 'HELP_DESK', { ids: ['e3'] })).status, 403);
  assert.equal(byId('e3')['acknowledgedAt'], null);
});

test('logs: ack filter open / acknowledged / all', () => {
  assert.equal(buildLogsWhere(LogsQuerySchema.parse({ ack: 'open' }), true)['acknowledgedAt'], null);
  assert.deepEqual(buildLogsWhere(LogsQuerySchema.parse({ ack: 'acknowledged' }), true)['acknowledgedAt'], { not: null });
  assert.equal('acknowledgedAt' in buildLogsWhere(LogsQuerySchema.parse({}), true), false, 'default all');
  assert.equal(LogsQuerySchema.safeParse({ ack: 'maybe' }).success, false);
});
