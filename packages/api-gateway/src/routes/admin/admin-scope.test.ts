/**
 * 9.5 admin management scopes — route tests over the real admin routers
 * (mountAdminRoutes + /admin/me) with an in-memory Prisma
 * (test-support/memory-model.ts). Two domains: a.example (dA) and b.example
 * (dB); the scoped admins are limited to dA. Per router family: lists are
 * filtered, objects of dB answer 404 exactly like unknown ids, creates in dB
 * are 403 OUT_OF_SCOPE, server-wide routes 403. Plus: GET /me/permissions,
 * scope assignment (ORGANIZATION_MANAGEMENT only, audited, sessions revoked,
 * role cache dropped) and the escalation guards.
 * Run: node --import tsx --test --test-force-exit src/routes/admin/admin-scope.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../../test-support/fake-prisma.js';
import { memoryModel, type Row } from '../../test-support/memory-model.js';

setTestEnv();
process.env['BACKUP_SERVICE_URL'] = 'http://127.0.0.1:1';

const dA = { id: 'dA', name: 'a.example', active: true, primary: true, dkimSelector: 'coremail', dkimPrivateKey: 'k', createdAt: new Date() };
const dB = { id: 'dB', name: 'b.example', active: true, primary: false, dkimSelector: 'coremail', dkimPrivateKey: 'k', createdAt: new Date() };
const user = (id: string, role: string, domain: typeof dA, extra: Row = {}): Row => ({
  id, email: `${id}@${domain.name}`, displayName: id, role, active: true, domainId: domain.id,
  quotaBytes: 1000n, usedBytes: 0n, quotaWarningBytes: null, quotaProhibitSendBytes: null,
  createdAt: new Date(), lastLoginAt: null, mailbox: { id: `mb-${id}` }, ...extra,
});

const db: Record<string, Row[]> = {
  domain: [dA, dB],
  user: [
    user('org', 'ORGANIZATION_MANAGEMENT', dA),
    user('rmOrg', 'RECIPIENT_MANAGEMENT', dB), // unscoped
    user('hdA', 'HELP_DESK', dA),
    user('rmA', 'RECIPIENT_MANAGEMENT', dA),
    user('hyA', 'HYGIENE_MANAGEMENT', dA),
    user('coA', 'COMPLIANCE_MANAGEMENT', dA),
    user('voA', 'VIEW_ONLY_ORG', dA),
    user('adminA', 'SERVER_MANAGEMENT', dA), // an organisation-wide admin account inside dA
    user('ua1', 'USER', dA, { aliases: [] }),
    user('ub1', 'USER', dB),
  ],
  adminScope: ['hdA', 'rmA', 'hyA', 'coA', 'voA'].map((u) => ({ id: `sc-${u}`, userId: u, domainId: 'dA', domain: { id: 'dA', name: 'a.example' } })),
  sharedMailbox: [
    { id: 'smA', email: 'team@a.example', displayName: 'Team A', domainId: 'dA', active: true, quotaBytes: 1n, quotaWarningBytes: null, quotaProhibitSendBytes: null, permissions: [], mailbox: { id: 'mb-smA' } },
    { id: 'smB', email: 'team@b.example', displayName: 'Team B', domainId: 'dB', active: true, quotaBytes: 1n, quotaWarningBytes: null, quotaProhibitSendBytes: null, permissions: [], mailbox: { id: 'mb-smB' } },
  ],
  emailAlias: [
    { id: 'alA', address: 'x@a.example', domainId: 'dA', targetUserId: 'ua1', targetUser: { domainId: 'dA' }, targetShared: null },
    { id: 'alB', address: 'x@b.example', domainId: 'dB', targetUserId: 'ub1', targetUser: { domainId: 'dB' }, targetShared: null },
    { id: 'alMix', address: 'y@a.example', domainId: 'dA', targetUserId: 'ub1', targetUser: { domainId: 'dB' }, targetShared: null },
    // an alias of the organisation-wide admin account inside dA
    { id: 'alAdm', address: 'boss@a.example', domainId: 'dA', targetUserId: 'adminA', targetUser: { domainId: 'dA', role: 'SERVER_MANAGEMENT' }, targetShared: null },
  ],
  activeSyncDevice: [
    { id: 'devA', deviceId: 'A', status: 'OK', userId: 'ua1', user: { id: 'ua1', domainId: 'dA', role: 'USER' } },
    { id: 'devB', deviceId: 'B', status: 'OK', userId: 'ub1', user: { id: 'ub1', domainId: 'dB', role: 'USER' } },
    // the phone of the organisation-wide admin account inside dA
    { id: 'devAdm', deviceId: 'C', status: 'OK', userId: 'adminA', user: { id: 'adminA', domainId: 'dA', role: 'SERVER_MANAGEMENT' } },
  ],
  blacklist: [
    { id: 'gl', scope: 'GLOBAL', scopeId: null, listType: 'BLOCK', patternType: 'EXACT', pattern: 'g@spam.test', comment: '', active: true, createdAt: new Date() },
    { id: 'dmA', scope: 'DOMAIN', scopeId: 'dA', listType: 'BLOCK', patternType: 'EXACT', pattern: 'a@spam.test', comment: '', active: true, createdAt: new Date() },
    { id: 'dmB', scope: 'DOMAIN', scopeId: 'dB', listType: 'BLOCK', patternType: 'EXACT', pattern: 'b@spam.test', comment: '', active: true, createdAt: new Date() },
    { id: 'usA', scope: 'USER', scopeId: 'ua1', listType: 'ALLOW', patternType: 'EXACT', pattern: 'ua@friend.test', comment: '', active: true, createdAt: new Date() },
    { id: 'usB', scope: 'USER', scopeId: 'ub1', listType: 'ALLOW', patternType: 'EXACT', pattern: 'ub@friend.test', comment: '', active: true, createdAt: new Date() },
  ],
  quarantine: [
    { id: 'qA', fromAddr: 's@spam.test', toAddr: 'ua1@a.example', subject: 'A', reason: 'SPAM', released: false, rawPath: 'q/qA', details: { envelope: { from: 's@spam.test', recipients: ['ua1@a.example'] } }, createdAt: new Date() },
    { id: 'qB', fromAddr: 's@spam.test', toAddr: 'ub1@b.example', subject: 'B', reason: 'SPAM', released: false, rawPath: 'q/qB', details: { envelope: { from: 's@spam.test', recipients: ['ub1@b.example'] } }, createdAt: new Date() },
    { id: 'qMix', fromAddr: 's@spam.test', toAddr: 'ua1@a.example', subject: 'M', reason: 'SPAM', released: false, rawPath: 'q/qM', details: { envelope: { from: 's@spam.test', recipients: ['ua1@a.example', 'ub1@b.example'] } }, createdAt: new Date() },
  ],
  auditLog: [
    { id: 'au1', timestamp: new Date(), actorId: 'org', action: 'mailboxes.put', targetType: 'mailboxes', targetId: 'ua1', targetName: null, success: true },
    { id: 'au2', timestamp: new Date(), actorId: 'org', action: 'mailboxes.put', targetType: 'mailboxes', targetId: 'ub1', targetName: null, success: true },
    { id: 'au3', timestamp: new Date(), actorId: 'org', action: 'quarantine.release', targetType: 'quarantine', targetId: 'q9', targetName: 'z@a.example', success: true },
    { id: 'au4', timestamp: new Date(), actorId: 'org', action: 'mailbox.foreign.open', targetType: 'mailbox', targetId: 'mb-ub1', targetName: null, success: true },
  ],
  systemLog: [
    { id: 'lA', category: 'MAIL_FLOW', timestamp: new Date(), level: 'INFO', message: 'm', metadata: { sender: 'ext@other.test', recipient: 'ua1@a.example', status: 'DELIVERED' } },
    { id: 'lB', category: 'MAIL_FLOW', timestamp: new Date(), level: 'INFO', message: 'm', metadata: { sender: 'ext@other.test', recipient: 'ub1@b.example', status: 'DELIVERED' } },
  ],
  session: [],
  mailboxDelegate: [],
  sharedMailboxPerm: [],
  folderPermission: [],
  calendarShare: [],
  taskListShare: [],
  notebookShare: [],
};
const settings = { id: 'singleton', requireMfaForAdmins: false, auditLogEnabled: true, timezone: 'UTC' };

const models: Record<string, Record<string, (...a: unknown[]) => unknown>> = Object.fromEntries(
  Object.entries(db).map(([name, rows]) => [name, memoryModel(rows)]),
);
models['serverSettings'] = { findUnique: () => ({ ...settings }) };
models['message'] = { aggregate: () => ({ _sum: { rawSize: 0 } }) };
// 10.5 review: per-mailbox mail flow (send rate cap of scoped admins)
const flowPolicies = new Map<string, Row>();
models['mailFlowPolicy'] = {
  findUnique: (a) => flowPolicies.get(String((a as { where: Row }).where['userId'])) ?? null,
  upsert: (a) => {
    const q = a as { where: Row; create: Row };
    flowPolicies.set(String(q.where['userId']), q.create);
    return q.create;
  },
};
models['mailbox'] = { findUnique: (a) => ({ id: `mb-${String((a as { where: Row }).where['userId'])}` }) };
models['mailboxDelegate']!['upsert'] = (a) => ({ id: 'del', ...(a as { create: Row }).create });
// AdminScope rows embed their domain and account (the memory model has no relations)
const userRow = (id: unknown): Row => db['user']!.find((u) => u['id'] === id)!;
for (const s of db['adminScope']!) s['user'] = userRow(s['userId']);
models['adminScope']!['createMany'] = (a) => {
  const data = (a as { data: Row[] }).data;
  for (const d of data) {
    const dom = db['domain']!.find((x) => x['id'] === d['domainId'])!;
    db['adminScope']!.push({ id: `sc-${Math.random()}`, ...d, domain: { id: dom['id'], name: dom['name'] }, user: userRow(d['userId']) });
  }
  return { count: data.length };
};
const userFindMany = models['user']!['findMany']!;
models['user']!['findMany'] = (a) => (userFindMany(a) as Row[]).map((u) => (
  (a as { select?: Row } | undefined)?.select?.['adminScopes']
    ? { ...u, adminScopes: db['adminScope']!.filter((s) => s['userId'] === u['id']).map((s) => ({ domain: s['domain'] })) }
    : u));
installFakePrisma(models);

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { mountAdminRoutes } = await import('./index.js');
const { adminMeRouter } = await import('./me.js');
const { dashboardSections, messageStats, MESSAGE_STATS_TTL_MS } = await import('./dashboard.js');

const roleOf = (id: string): string => String(db['user']!.find((u) => u['id'] === id)?.['role']);
const tok = (id: string) => core.signAccessToken({
  sub: id, email: `${id}@a.example`, role: roleOf(id) as Parameters<typeof core.signAccessToken>[0]['role'],
  domainId: 'dA', sessionId: `${id}-s`, mfaVerified: true,
});

const events: Array<{ userId: string; reason: string }> = [];
core.onAuthInvalidation((e) => { events.push({ userId: e.userId, reason: String(e.reason) }); });

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/me', adminMeRouter);
  mountAdminRoutes(app);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

async function call(actor: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Row & Row[] }> {
  const r = await fetch(`${base}/api/v1/admin${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok(actor)}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json: unknown = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json: json as Row & Row[] };
}
const ids = (list: unknown): string[] => (list as Row[]).map((r) => String(r['id'])).sort();
const NOT_FOUND = { error: 'Not found' };
const OUT_OF_SCOPE = 'OUT_OF_SCOPE';

test('GET /me/permissions: scope, areas without the server-wide ones', async () => {
  const hd = await call('hdA', 'GET', '/me/permissions');
  assert.equal(hd.status, 200);
  assert.deepEqual(hd.json['scope'], { kind: 'domains', domains: [{ id: 'dA', name: 'a.example' }] });
  assert.deepEqual(hd.json['areas'], { dashboard: 'read', recipients: 'read' });
  const vo = await call('voA', 'GET', '/me/permissions');
  assert.equal((vo.json['areas'] as Row)['servers'], undefined, 'VIEW_ONLY_ORG scoped loses the servers area');
  assert.equal((vo.json['areas'] as Row)['organisation'], undefined);
  assert.equal((vo.json['areas'] as Row)['domains'], 'read');
  const co = await call('coA', 'GET', '/me/permissions');
  assert.deepEqual(co.json['actions'], {}, 'no per-mailbox backups for scoped compliance admins');
  const o = await call('org', 'GET', '/me/permissions');
  assert.deepEqual(o.json['scope'], { kind: 'organisation' });
});

test('mailboxes: list filtered, other domain = 404 like an unknown id, create only in scope', async () => {
  assert.deepEqual(ids((await call('hdA', 'GET', '/mailboxes')).json), ['adminA', 'coA', 'hdA', 'hyA', 'org', 'rmA', 'ua1', 'voA']);
  assert.equal(ids((await call('rmOrg', 'GET', '/mailboxes')).json).length, 10, 'unscoped admins see everything');
  for (const [m, p, b] of [
    ['GET', '/mailboxes/ub1', undefined], ['PUT', '/mailboxes/ub1', { active: false }],
    ['POST', '/mailboxes/ub1/revoke-sessions', {}], ['GET', '/mailboxes/ub1/mail-flow', undefined],
    ['GET', '/mailboxes/ub1/delegates', undefined],
  ] as const) {
    const out = await call('hdA', m, p, b);
    const unknown = await call('hdA', m, p.replace('ub1', 'nope'), b);
    assert.deepEqual([out.status, out.json], [404, NOT_FOUND], `${m} ${p}`);
    assert.deepEqual([unknown.status, unknown.json], [out.status, out.json], `${m} ${p}: no existence oracle`);
  }
  assert.equal((await call('hdA', 'PUT', '/mailboxes/ua1', { active: true })).status, 200, 'HELP_DESK action inside the scope');
  const outside = await call('rmA', 'POST', '/mailboxes', { email: 'n@b.example', displayName: 'N', password: 'x'.repeat(16), domainId: 'dB' });
  assert.deepEqual([outside.status, outside.json['code']], [403, OUT_OF_SCOPE]);
  const delegate = await call('rmA', 'POST', '/mailboxes/ua1/delegates', { granteeId: 'ub1', permission: 'READ_ONLY' });
  assert.deepEqual([delegate.status, delegate.json['error']], [404, 'Grantee not found'], 'grantee outside the scope');
  for (const p of ['/mailboxes/quota-defaults', '/mailboxes/recalculate-all-quotas', '/mailboxes/bulk-provision']) {
    const r = await call('rmA', p.endsWith('defaults') ? 'PUT' : 'POST', p, p.endsWith('defaults') ? { quotaWarningPercent: 50 } : {});
    assert.deepEqual([r.status, r.json['code']], [403, 'SCOPE_ORG_ONLY'], p);
  }
});

test('10.5 review: a scoped admin cannot raise a mailbox send rate above the global value; organisation-wide admins can', async () => {
  // global values: the defaults 200 messages / 1000 recipients per hour
  const over = await call('rmA', 'PUT', '/mailboxes/ua1/mail-flow', { maxMessagesPerHour: 500 });
  assert.equal(over.status, 400);
  assert.equal(over.json['code'], 'SEND_RATE_ABOVE_GLOBAL');
  assert.match(String(over.json['error']), /200 Nachrichten pro Stunde/);
  const overR = await call('rmA', 'PUT', '/mailboxes/ua1/mail-flow', { maxRecipientsPerHour: 5000 });
  assert.equal(overR.status, 400);
  assert.match(String(overR.json['error']), /1000 Empfänger pro Stunde/);
  assert.equal(flowPolicies.has('ua1'), false, 'nothing stored');
  // at or below the global value, or back to the global one (null): allowed
  const ok = await call('rmA', 'PUT', '/mailboxes/ua1/mail-flow', { maxMessagesPerHour: 200, maxRecipientsPerHour: null });
  assert.equal(ok.status, 200);
  assert.equal(ok.json['maxMessagesPerHour'], 200);
  // Organization Management may raise it
  const org = await call('org', 'PUT', '/mailboxes/ua1/mail-flow', { maxMessagesPerHour: 500, maxRecipientsPerHour: 5000 });
  assert.equal(org.status, 200);
  assert.equal(org.json['maxMessagesPerHour'], 500);
  // a scoped admin editing something else keeps the raised value (only values the patch sets are capped)
  assert.equal((await call('rmA', 'PUT', '/mailboxes/ua1/mail-flow', { hiddenFromGal: true })).status, 200);
  assert.equal(flowPolicies.get('ua1')?.['maxMessagesPerHour'], 500);
});

test('mailboxes: scoped admins cannot edit organisation-wide admin accounts or assign roles', async () => {
  const r = await call('rmA', 'PUT', '/mailboxes/adminA', { displayName: 'X' });
  assert.deepEqual([r.status, r.json['code']], [403, 'FORBIDDEN_ROLE']);
  const c = await call('rmA', 'POST', '/mailboxes', { email: 'n2@a.example', displayName: 'N', password: 'x'.repeat(16), domainId: 'dA', role: 'HELP_DESK' });
  assert.deepEqual([c.status, c.json['code']], [403, 'FORBIDDEN_ROLE']);
});

test('mailboxes: a scoped admin cannot manage a user holding grants on another domain; in-scope grants are fine', async () => {
  // grants embed their mailbox / calendar owner (the memory model has no relations)
  const foreign = {
    folderPermission: { id: 'fpB', granteeId: 'ua1', mailbox: { user: { domainId: 'dB', role: 'USER' }, sharedBox: null } },
    sharedMailboxPerm: { id: 'spB', userId: 'ua1', sharedMailbox: { domainId: 'dB' } },
    mailboxDelegate: { id: 'mdB', granteeId: 'ua1', mailbox: { user: { domainId: 'dB', role: 'USER' }, sharedBox: null } },
    calendarShare: { id: 'csB', granteeId: 'ua1', calendar: { user: { domainId: 'dB', role: 'USER' } } },
    // 10.23: list / notebook shares name their owner (a user row) instead of embedding it
    taskListShare: { id: 'tlB', granteeId: 'ua1', ownerId: 'ub1' },
    notebookShare: { id: 'nbB', granteeId: 'ua1', ownerId: 'ub1' },
  };
  const local = {
    folderPermission: { id: 'fpA', granteeId: 'ua1', mailbox: { user: null, sharedBox: { domainId: 'dA' } } },
    sharedMailboxPerm: { id: 'spA', userId: 'ua1', sharedMailbox: { domainId: 'dA' } },
    mailboxDelegate: { id: 'mdA', granteeId: 'ua1', mailbox: { user: { domainId: 'dA', role: 'USER' }, sharedBox: null } },
    calendarShare: { id: 'csA', granteeId: 'ua1', calendar: { user: { domainId: 'dA', role: 'USER' } } },
    taskListShare: { id: 'tlA', granteeId: 'ua1', ownerId: 'ua1' },
    notebookShare: { id: 'nbA', granteeId: 'ua1', ownerId: 'ua1' },
  };
  const remove = (id: string) => { for (const rows of Object.values(db)) { const i = rows.findIndex((r) => r['id'] === id); if (i >= 0) rows.splice(i, 1); } };
  try {
    for (const [model, row] of Object.entries(local)) db[model]!.push(row);
    assert.notEqual((await call('rmA', 'PUT', '/mailboxes/ua1', { active: true })).status, 403, 'grants inside the scope only');
    for (const [model, row] of Object.entries(foreign)) {
      db[model]!.push(row);
      const put = await call('rmA', 'PUT', '/mailboxes/ua1', { active: true });
      assert.deepEqual([put.status, put.json['code']], [403, 'OUT_OF_SCOPE_ACCESS_HOLDER'], model);
      const del = await call('rmA', 'DELETE', '/mailboxes/ua1');
      assert.deepEqual([del.status, del.json['code']], [403, 'OUT_OF_SCOPE_ACCESS_HOLDER'], `${model} delete`);
      // organisation-wide admins keep today's behaviour
      assert.notEqual((await call('rmOrg', 'PUT', '/mailboxes/ua1', { active: true })).status, 403, `${model} unscoped`);
      remove(String(row['id']));
    }
  } finally {
    for (const row of [...Object.values(foreign), ...Object.values(local)]) remove(String(row['id']));
  }
});

test('domains: only the scope, other domains 404', async () => {
  const list = await call('rmA', 'GET', '/domains');
  assert.deepEqual(ids((list.json as Row)['domains']), ['dA']);
  assert.equal((list.json as Row)['total'], 1);
  assert.equal((await call('rmA', 'GET', '/domains/dA')).status, 200);
  assert.deepEqual((await call('rmA', 'GET', '/domains/dB')).json, NOT_FOUND);
  assert.deepEqual((await call('rmA', 'GET', '/domains/dB/dns-check')).json, NOT_FOUND);
});

test('shared mailboxes: list, 404, create and grantee in scope', async () => {
  assert.deepEqual(ids((await call('hdA', 'GET', '/shared-mailboxes')).json['items']), ['smA']);
  assert.deepEqual((await call('hdA', 'GET', '/shared-mailboxes/smB')).json, NOT_FOUND);
  const c = await call('rmA', 'POST', '/shared-mailboxes', { email: 'x@b.example', displayName: 'X', domainId: 'dB' });
  assert.deepEqual([c.status, c.json['code']], [403, OUT_OF_SCOPE]);
  const g = await call('rmA', 'POST', '/shared-mailboxes/smA/permissions', { userId: 'ub1', permissions: ['FULL_ACCESS'] });
  assert.deepEqual([g.status, g.json['error']], [404, 'User not found']);
});

test('10.0: the room/equipment admin API is gone', async () => {
  for (const [method, path] of [['GET', '/resources'], ['POST', '/resources'], ['GET', '/ems/resource-mailboxes']] as const) {
    assert.equal((await call('org', method, path, method === 'POST' ? {} : undefined)).status, 404, `${method} ${path}`);
  }
});

test('11.0: the log forwarding admin API is gone — answers like an unknown admin path', async () => {
  for (const [method, path] of [['GET', ''], ['PUT', ''], ['POST', '/test']] as const) {
    const body = method === 'GET' ? undefined : {};
    const gone = await call('org', method, `/compliance/log-forwarding${path}`, body);
    const unknown = await call('org', method, `/compliance/no-such-route${path}`, body);
    assert.deepEqual([gone.status, unknown.status], [404, 404], `${method} ${path}`);
  }
});

test('aliases: alias domain and target must be in scope', async () => {
  assert.deepEqual(ids((await call('hdA', 'GET', '/aliases')).json), ['alA', 'alAdm']);
  assert.deepEqual((await call('rmA', 'PATCH', '/aliases/alB', { active: false })).json, NOT_FOUND);
  assert.deepEqual((await call('rmA', 'DELETE', '/aliases/alMix')).json, NOT_FOUND, 'target mailbox in another domain');
  assert.deepEqual((await call('rmA', 'GET', '/mailboxes/ub1/aliases')).json, NOT_FOUND);
  const c = await call('rmA', 'POST', '/mailboxes/ua1/aliases', { address: 'z@b.example' });
  assert.deepEqual([c.status, c.json['code']], [403, OUT_OF_SCOPE]);
});

test('mobile devices: list and 404', async () => {
  assert.deepEqual(ids((await call('hdA', 'GET', '/mobile/devices')).json['items']), ['devA', 'devAdm']);
  assert.deepEqual((await call('rmA', 'PATCH', '/mobile/devices/devB/status', { status: 'BLOCKED' })).json, NOT_FOUND);
});

// ── review fixes (9.5 review) ────────────────────────────────────────────────

test('review: devices and aliases of admin accounts are ORGANIZATION_MANAGEMENT-only', async () => {
  for (const [m, p, b] of [
    ['POST', '/mobile/devices/devAdm/wipe', {}], ['PATCH', '/mobile/devices/devAdm/status', { status: 'BLOCKED' }],
    ['DELETE', '/mobile/devices/devAdm', undefined],
    ['DELETE', '/aliases/alAdm', undefined], ['PATCH', '/aliases/alAdm', { active: false }],
    ['POST', '/mailboxes/adminA/aliases', { localPart: 'boss2' }],
  ] as const) {
    const r = await call('rmA', m, p, b);
    assert.deepEqual([r.status, r.json['code']], [403, 'FORBIDDEN_ROLE'], `${m} ${p}`);
  }
  assert.equal((await call('rmOrg', 'POST', '/mobile/devices/devAdm/wipe', {})).status, 403, 'also for unscoped recipient admins');
  assert.equal((await call('rmA', 'PATCH', '/mobile/devices/devA/status', { status: 'OK' })).status, 200, 'USER devices stay manageable');
  assert.equal((await call('org', 'PATCH', '/mobile/devices/devAdm/status', { status: 'OK' })).status, 200);
});

test('10.10.11: wipe and block end the owner\'s waiting ActiveSync Ping (device-access-change), OK does not', async () => {
  events.length = 0;
  assert.equal((await call('rmA', 'PATCH', '/mobile/devices/devA/status', { status: 'OK' })).status, 200);
  assert.deepEqual(events, [], 're-admitting a device ends nothing');
  assert.equal((await call('rmA', 'PATCH', '/mobile/devices/devA/status', { status: 'BLOCKED' })).status, 200);
  assert.deepEqual(events, [{ userId: 'ua1', reason: 'device-access-change' }]);
  events.length = 0;
  assert.equal((await call('rmA', 'POST', '/mobile/devices/devA/wipe', {})).status, 200);
  assert.deepEqual(events, [{ userId: 'ua1', reason: 'device-access-change' }]);
  await call('rmA', 'PATCH', '/mobile/devices/devA/status', { status: 'OK' });
});

test('review: shared-mailbox permissions — no self-grant except ORGANIZATION_MANAGEMENT', async () => {
  const self = await call('rmA', 'POST', '/shared-mailboxes/smA/permissions', { userId: 'rmA', permissions: ['FULL_ACCESS'] });
  assert.deepEqual([self.status, self.json['code']], [403, 'FORBIDDEN_ROLE'], 'scoped recipient admin, grantee itself (in scope)');
  const selfOrg = await call('rmOrg', 'POST', '/shared-mailboxes/smB/permissions', { userId: 'rmOrg', permissions: ['READ_ONLY'] });
  assert.deepEqual([selfOrg.status, selfOrg.json['code']], [403, 'FORBIDDEN_ROLE'], 'unscoped recipient admin as well');
  const hd = await call('hdA', 'POST', '/shared-mailboxes/smA/permissions', { userId: 'ua1', permissions: ['READ_ONLY'] });
  assert.equal(hd.status, 403, 'HELP_DESK has no recipients write');
  const other = await call('rmA', 'POST', '/shared-mailboxes/smA/permissions', { userId: 'ua1', permissions: ['READ_ONLY'] });
  assert.equal(other.status, 201, 'in-scope recipient admin grants an in-scope user');
  const org = await call('org', 'POST', '/shared-mailboxes/smA/permissions', { userId: 'org', permissions: ['READ_ONLY'] });
  assert.equal(org.status, 201, 'ORGANIZATION_MANAGEMENT may grant itself');
  const selfDelegate = await call('rmA', 'POST', '/mailboxes/ua1/delegates', { granteeId: 'rmA', permission: 'FULL_ACCESS' });
  assert.deepEqual([selfDelegate.status, selfDelegate.json['code']], [403, 'FORBIDDEN_ROLE'], 'delegations: same rule');
});

test('review: no existence oracle for addresses of other domains', async () => {
  // mailbox create: an existing and an unknown address of another domain answer alike
  const taken = await call('rmA', 'POST', '/mailboxes', { email: 'ub1@b.example', displayName: 'N', password: 'x'.repeat(16), domainId: 'dB' });
  const free = await call('rmA', 'POST', '/mailboxes', { email: 'free@b.example', displayName: 'N', password: 'x'.repeat(16), domainId: 'dB' });
  assert.deepEqual([taken.status, taken.json], [free.status, free.json]);
  assert.equal(taken.json['code'], OUT_OF_SCOPE);
  // sender lists: a USER target of another domain is refused before the lookup
  const entry = (target: string) => ({ listType: 'BLOCK', scope: 'USER', target, patternType: 'EXACT', pattern: 'o@spam.test' });
  const known = await call('hyA', 'POST', '/security/sender-lists', entry('ub1@b.example'));
  const unknown = await call('hyA', 'POST', '/security/sender-lists', entry('nobody@b.example'));
  assert.deepEqual([known.status, known.json], [unknown.status, unknown.json]);
  assert.equal(known.json['code'], OUT_OF_SCOPE);
  const imp = await call('hyA', 'POST', '/security/sender-lists/import', {
    csv: 'listType,scope,target,patternType,pattern,comment,active\nBLOCK,USER,ub1@b.example,EXACT,i@spam.test,,true\nBLOCK,USER,nobody@b.example,EXACT,i@spam.test,,true\n',
  });
  const rowErrors = ((imp.json as Row)['errors'] as Row[]).map((e) => e['error']);
  assert.deepEqual(rowErrors, [rowErrors[0], rowErrors[0]], 'both import rows fail alike');
  assert.match(String(rowErrors[0]), /management scope/);
});

test('review: targetNamedInScope (pure)', async () => {
  const { targetNamedInScope } = await import('./security-sender-lists.js');
  const scope = { kind: 'domains' as const, domains: [{ id: 'dA', name: 'a.example' }] };
  assert.equal(targetNamedInScope(scope, 'GLOBAL', ''), false);
  assert.equal(targetNamedInScope(scope, 'DOMAIN', 'A.Example'), true);
  assert.equal(targetNamedInScope(scope, 'DOMAIN', 'b.example'), false);
  assert.equal(targetNamedInScope(scope, 'USER', 'u@a.example'), true);
  assert.equal(targetNamedInScope(scope, 'USER', 'u@sub.a.example'), false);
  assert.equal(targetNamedInScope({ kind: 'organisation' }, 'GLOBAL', ''), true);
});

test('sender lists: DOMAIN / USER entries of the scope only; GLOBAL and other domains refused', async () => {
  assert.deepEqual(ids((await call('hyA', 'GET', '/security/sender-lists')).json), ['dmA', 'usA']);
  const glob = await call('hyA', 'POST', '/security/sender-lists', { listType: 'BLOCK', scope: 'GLOBAL', target: '', patternType: 'EXACT', pattern: 'n@spam.test' });
  assert.deepEqual([glob.status, glob.json['code']], [403, OUT_OF_SCOPE]);
  const other = await call('hyA', 'POST', '/security/sender-lists', { listType: 'BLOCK', scope: 'DOMAIN', target: 'b.example', patternType: 'EXACT', pattern: 'n@spam.test' });
  assert.deepEqual([other.status, other.json['code']], [403, OUT_OF_SCOPE]);
  const own = await call('hyA', 'POST', '/security/sender-lists', { listType: 'BLOCK', scope: 'DOMAIN', target: 'a.example', patternType: 'EXACT', pattern: 'n@spam.test' });
  assert.equal(own.status, 201);
  assert.deepEqual((await call('hyA', 'DELETE', '/security/sender-lists/dmB')).json, NOT_FOUND);
  assert.deepEqual((await call('hyA', 'PATCH', '/security/sender-lists/gl', { active: false })).json, NOT_FOUND);
  const imp = await call('hyA', 'POST', '/security/sender-lists/import', { csv: 'listType,scope,target,patternType,pattern,comment,active\nBLOCK,DOMAIN,b.example,EXACT,i@spam.test,,true\n' });
  assert.equal(imp.status, 400, 'import rows outside the scope are row errors');
  assert.match(JSON.stringify(imp.json), /management scope/);
});

test('hygiene: everything but sender lists and quarantine is organisation-wide only', async () => {
  for (const p of ['/security/settings', '/security/capabilities', '/security/spoofing', '/security/attacks', '/transport-rules', '/security/dnsbl', '/security/protection/rules', '/security/protection/locks']) {
    const r = await call('hyA', 'GET', p);
    assert.deepEqual([r.status, r.json['code']], [403, 'SCOPE_ORG_ONLY'], p);
  }
});

test('quarantine: visible by first recipient, actions need every recipient in scope', async () => {
  assert.deepEqual(ids((await call('hyA', 'GET', '/quarantine')).json['items']), ['qA', 'qMix']);
  assert.equal((await call('hyA', 'GET', '/quarantine/stats')).json['total'], 2);
  assert.deepEqual((await call('hyA', 'GET', '/quarantine/qB')).json, NOT_FOUND);
  const mix = await call('hyA', 'DELETE', '/quarantine/qMix');
  assert.deepEqual([mix.status, mix.json['code']], [403, OUT_OF_SCOPE]);
  assert.equal((await call('hyA', 'DELETE', '/quarantine/qA')).status, 204);
  const bulk = await call('hyA', 'DELETE', '/quarantine', {});
  assert.deepEqual([bulk.status, bulk.json['code']], [403, 'SCOPE_ORG_ONLY']);
});

test('audit log: entries about targets in scope only; stats / anomalies organisation-wide only', async () => {
  const list = await call('coA', 'GET', '/audit-log');
  const got = ((list.json as Row)['entries'] as Row[]).map((e) => e['id']).filter((x) => String(x).startsWith('au')).sort();
  assert.deepEqual(got, ['au1', 'au3'], 'user of dA by id, address of dA by name — not dB');
  const json = await call('coA', 'GET', '/audit-log/export.json');
  assert.ok(!JSON.stringify(json.json).includes('"ub1"'), 'exports follow the scope');
  for (const p of ['/audit-log/stats', '/audit-log/anomalies']) {
    assert.deepEqual((await call('coA', 'GET', p)).json['code'], 'SCOPE_ORG_ONLY', p);
  }
  assert.equal((await call('org', 'GET', '/audit-log')).json['total'] as number >= 4, true);
});

test('message trace (mail-flow log): only flows of the scope; retention organisation-wide only', async () => {
  const r = await call('coA', 'GET', '/message-trace');
  assert.deepEqual(ids(r.json['items']), ['lA']);
  assert.equal(r.json['total'], 1);
  assert.deepEqual((await call('coA', 'GET', '/compliance/retention')).json['code'], 'SCOPE_ORG_ONLY');
});

test('server-wide areas are closed to scoped admins (also through narrow actions)', async () => {
  for (const [actor, p] of [['voA', '/servers/settings'], ['voA', '/logs'], ['voA', '/certificates'], ['voA', '/settings'],
    ['voA', '/ldap'], ['coA', '/backups/jobs'], ['coA', '/backups/runs'], ['coA', '/backups/archives/browse/messages?job=j1&kind=contacts'], ['voA', '/backups/overview'], ['voA', '/protocol-access'], ['voA', '/organisation/role-assignments'], ['rmA', '/ems/mailboxes']] as const) {
    const r = await call(actor, 'GET', p);
    assert.equal(r.status, 403, `${actor} GET ${p}`);
  }
});

test('protocol access / webmail policies: user and domain level inside the scope only', async () => {
  assert.equal((await call('rmA', 'GET', '/protocol-access/users/ua1')).status, 200);
  assert.deepEqual((await call('rmA', 'GET', '/protocol-access/users/ub1')).json, NOT_FOUND);
  assert.equal((await call('rmA', 'GET', '/protocol-access/domains/dA')).status, 200);
  assert.deepEqual((await call('rmA', 'GET', '/protocol-access/domains/dB')).json, NOT_FOUND);
  assert.deepEqual((await call('rmA', 'GET', '/webmail-policies/users/ub1')).json, NOT_FOUND);
  assert.deepEqual((await call('rmA', 'GET', '/webmail-policies/domains/dB')).json, NOT_FOUND);
});

test('dashboard: organisation-wide widgets are off for scoped admins', () => {
  // (the route itself needs the outbound queue; its domain filters use the helpers tested in lib/admin-scope.test.ts)
  assert.equal(dashboardSections('COMPLIANCE_MANAGEMENT').audit, true);
  const scoped = dashboardSections('COMPLIANCE_MANAGEMENT', true);
  assert.deepEqual([scoped.audit, scoped.logins, scoped.mailFlowErrors], [false, false, false]);
  assert.equal(dashboardSections('VIEW_ONLY_ORG', true).errors, false, 'servers area');
  assert.equal(dashboardSections('HYGIENE_MANAGEMENT', true).attacks, false);
  assert.equal(dashboardSections('HELP_DESK', true).storageUsers, true, 'recipients of the own domains');
});

test('scope assignment: ORGANIZATION_MANAGEMENT only — no escalation', async () => {
  const rm = await call('rmOrg', 'PUT', '/organisation/role-assignments/rmA/scope', { domainIds: [] });
  assert.equal(rm.status, 403, 'an unscoped RECIPIENT_MANAGEMENT cannot widen a scope');
  const self = await call('hdA', 'PUT', '/organisation/role-assignments/hdA/scope', { domainIds: ['dA', 'dB'] });
  assert.equal(self.status, 403, 'nobody widens its own scope');
  const notScopable = await call('org', 'PUT', '/organisation/role-assignments/adminA/scope', { domainIds: ['dA'] });
  assert.deepEqual([notScopable.status, notScopable.json['code']], [400, 'ROLE_NOT_SCOPABLE']);
  const orgTarget = await call('org', 'PUT', '/organisation/role-assignments/org/scope', { domainIds: ['dA'] });
  assert.deepEqual([orgTarget.status, orgTarget.json['code']], [400, 'ROLE_NOT_SCOPABLE'], 'ORGANIZATION_MANAGEMENT stays organisation-wide');
  const unknown = await call('org', 'PUT', '/organisation/role-assignments/hdA/scope', { domainIds: ['nope'] });
  assert.deepEqual([unknown.status, unknown.json['code']], [400, 'UNKNOWN_DOMAIN']);
});

test('scope assignment: audited, sessions revoked, the admin sees the new scope at once', async () => {
  assert.deepEqual(ids((await call('hdA', 'GET', '/shared-mailboxes')).json['items']), ['smA']); // cached scope dA
  events.length = 0;
  const r = await call('org', 'PUT', '/organisation/role-assignments/hdA/scope', { domainIds: ['dA', 'dB'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json['scope'], { kind: 'domains', domains: [{ id: 'dA', name: 'a.example' }, { id: 'dB', name: 'b.example' }] });
  const entry = db['auditLog']!.find((e) => e['action'] === 'user.role.scope' && e['targetId'] === 'hdA');
  assert.ok(entry, 'audited');
  assert.deepEqual((entry['changes'] as Row)['after'], { domains: ['a.example', 'b.example'] });
  assert.ok(events.some((e) => e.userId === 'hdA' && e.reason === 'scope-change'), 'publishUserAuthChange via revokeAllSessions');
  assert.deepEqual(ids((await call('hdA', 'GET', '/shared-mailboxes')).json['items']), ['smA', 'smB'], 'role/scope cache dropped');
  const list = await call('org', 'GET', '/organisation/role-assignments');
  assert.deepEqual((list.json.find((u) => u['id'] === 'hdA') as Row)['scope'], r.json['scope']);
  // back to dA only; clearing to [] would make the account organisation-wide
  assert.equal((await call('org', 'PUT', '/organisation/role-assignments/hdA/scope', { domainIds: ['dA'] })).status, 200);
  // review: narrowing takes effect at once as well (the open session sees dB disappear)
  assert.deepEqual(ids((await call('hdA', 'GET', '/shared-mailboxes')).json['items']), ['smA']);
  assert.deepEqual((await call('hdA', 'GET', '/shared-mailboxes/smB')).json, NOT_FOUND);
});

const RA = '/organisation/role-assignments';
const scopeRowsOf = (id: string): Row[] => db['adminScope']!.filter((s) => s['userId'] === id);
const audited = (action: string, id: string): Row[] => db['auditLog']!.filter((e) => e['action'] === action && e['targetId'] === id);

test('role + scope in one request: rules, audit, sessions ended once', async () => {
  for (const [actor, id, body, status, code] of [
    ['rmOrg', 'ua1', { role: 'HELP_DESK', domainIds: [] }, 403, undefined],
    ['org', 'nope', { role: 'HELP_DESK', domainIds: [] }, 404, undefined],
    ['org', 'ua1', { role: 'HELP_DESK' }, 400, undefined], // a missing area is never "organisation-wide"
    ['org', 'ua1', { role: 'SERVER_MANAGEMENT', domainIds: ['dA'] }, 400, 'ROLE_NOT_SCOPABLE'],
    ['org', 'ua1', { role: 'HELP_DESK', domainIds: ['nope'] }, 400, 'UNKNOWN_DOMAIN'],
    ['org', 'org', { role: 'USER', domainIds: [] }, 409, 'LAST_ORG_ADMIN'],
  ] as const) {
    const r = await call(actor, 'PUT', `${RA}/${id}`, body);
    assert.equal(r.status, status, JSON.stringify(body));
    if (code) assert.equal(r.json['code'], code);
  }
  assert.equal(roleOf('ua1'), 'USER');
  assert.equal(roleOf('org'), 'ORGANIZATION_MANAGEMENT');

  events.length = 0;
  const add = await call('org', 'PUT', `${RA}/ua1`, { role: 'HELP_DESK', domainIds: ['dB'] });
  assert.deepEqual([add.status, add.json['role'], add.json['changed']], [200, 'HELP_DESK', true]);
  assert.deepEqual(add.json['scope'], { kind: 'domains', domains: [{ id: 'dB', name: 'b.example' }] });
  assert.equal(audited('user.role.change', 'ua1').length, 1);
  assert.equal(audited('user.role.scope', 'ua1').length, 1);
  assert.deepEqual(events.filter((e) => e.userId === 'ua1').map((e) => e.reason), ['role-change']);

  events.length = 0;
  assert.equal((await call('org', 'PUT', `${RA}/ua1`, { role: 'HELP_DESK', domainIds: ['dB'] })).json['changed'], false);
  assert.deepEqual(events, [], 'nothing changed: sessions stay');

  const revoke = await call('org', 'PUT', `${RA}/ua1`, { role: 'USER', domainIds: [] });
  assert.equal(revoke.status, 200);
  assert.deepEqual(scopeRowsOf('ua1'), [], 'no invisible rows left');
});

test('PUT /mailboxes/:id { role }: scope rows never survive invisibly and never vanish silently', async () => {
  const set = (role: string) => call('org', 'PUT', '/mailboxes/ua1', { role });
  await call('org', 'PUT', `${RA}/ua1`, { role: 'HELP_DESK', domainIds: ['dA'] });
  assert.equal((await set('RECIPIENT_MANAGEMENT')).status, 200);
  assert.equal(scopeRowsOf('ua1').length, 1, 'still limited');
  assert.equal((await set('SERVER_MANAGEMENT')).status, 200);
  assert.equal(scopeRowsOf('ua1').length, 1, 'not widened without a choice of domains');
  assert.equal((await set('USER')).status, 200);
  assert.equal(scopeRowsOf('ua1').length, 0);
  await call('org', 'PUT', `${RA}/ua1`, { role: 'HELP_DESK', domainIds: ['dA'] });
  assert.equal((await set('ORGANIZATION_MANAGEMENT')).status, 200);
  assert.equal(scopeRowsOf('ua1').length, 0);
  assert.equal((await set('USER')).status, 200);
});

test('two organisation admins demoting each other at the same time: one stays', async () => {
  const body = { role: 'USER', domainIds: [] };
  const count = models['user']!['count']!;
  // a slow count: without the lock both requests count before either writes
  models['user']!['count'] = async (a) => { const n = count(a); await new Promise((r) => setTimeout(r, 100)); return n; };
  for (const path of [RA, '/mailboxes']) {
    db['user']!.push(user('org2', 'ORGANIZATION_MANAGEMENT', dA));
    const statements: string[] = [];
    models['$raw'] = { queryRaw: (s) => { statements.push((s as string[]).join('?')); return []; } };
    const both = await Promise.all([
      call('org', 'PUT', `${path}/org2`, path === RA ? body : { role: 'USER' }),
      call('org2', 'PUT', `${path}/org`, path === RA ? body : { role: 'USER' }),
    ]);
    delete models['$raw'];
    assert.equal(db['user']!.filter((u) => u['role'] === 'ORGANIZATION_MANAGEMENT').length, 1, path);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], path);
    assert.match(statements[0] ?? '', /'ORGANIZATION_MANAGEMENT'.*FOR NO KEY UPDATE/, 'the accounts are locked');
    userRow('org')['role'] = 'ORGANIZATION_MANAGEMENT';
    db['user']!.splice(db['user']!.findIndex((u) => u['id'] === 'org2'), 1);
    core.dispatchAuthInvalidation({ userId: 'org', reason: 'role-change' });
  }
  models['user']!['count'] = count;
});

test('deleting or disabling the other organisation admin at the same time: one stays', async () => {
  const count = models['user']!['count']!;
  models['user']!['count'] = async (a) => { const n = count(a); await new Promise((r) => setTimeout(r, 100)); return n; };
  const active = () => db['user']!.filter((u) => u['role'] === 'ORGANIZATION_MANAGEMENT' && u['active'] !== false).length;
  for (const [method, path, body] of [['DELETE', '/mailboxes', undefined], ['PUT', '/ems/mailboxes', { IsEnabled: false }]] as const) {
    const users = db['user']!.slice();
    db['user']!.push(user('org2', 'ORGANIZATION_MANAGEMENT', dA));
    const both = await Promise.all([call('org', method, `${path}/org2`, body), call('org2', method, `${path}/org`, body)]);
    assert.equal(active(), 1, path);
    assert.equal(both.filter((r) => r.status === 409).length, 1, JSON.stringify(both));
    db['user']!.splice(0, db['user']!.length, ...users);
    userRow('org')['active'] = true;
    core.dispatchAuthInvalidation({ userId: 'org', reason: 'role-change' });
  }
  models['user']!['count'] = count;
});

test('secondFactor: admin accounts only, ORGANIZATION_MANAGEMENT readers only, unknown for an external provider', async () => {
  let queries = 0;
  models['userMfa'] = { findMany: () => { queries++; return [{ userId: 'hyA', totpEnabled: true }]; } };
  models['webAuthnCredential'] = { findMany: () => { queries++; return [{ userId: 'coA', kind: 'PASSKEY', backupState: false, credentialId: 'c' }]; } };
  userRow('voA')['authSource'] = 'OIDC';
  const list = (await call('org', 'GET', RA)).json;
  const of = (id: string): Row => list.find((u) => u['id'] === id) as Row;
  assert.deepEqual(['hyA', 'coA', 'hdA', 'voA'].map((id) => of(id)['secondFactor']), [true, true, false, null]);
  assert.equal('secondFactor' in of('ub1'), false);
  assert.equal('authSource' in of('voA'), false);
  assert.equal(queries, 2, 'no query per account');
  const other = (await call('adminA', 'GET', RA)).json;
  assert.equal(other.some((u) => 'secondFactor' in u), false, 'a server admin does not learn which admin is weak');
  delete models['userMfa']; delete models['webAuthnCredential'];
});

test('event stream: scoped admins never join the organisation-wide admin feed (security:attack)', async () => {
  const { EventEmitter } = await import('node:events');
  const { createSseHandler } = await import('../../sse.js');
  const joined: Array<{ userId: string; isAdmin: boolean }> = [];
  const handler = createSseHandler({
    start: () => undefined,
    addClient: (c) => { joined.push({ userId: c.userId, isAdmin: c.isAdmin }); return () => undefined; },
    register: () => () => undefined,
    heartbeatMs: 60_000,
  });
  // review: voA with a token claiming ORGANIZATION_MANAGEMENT (issued before a demotion) — the
  // database role and scope decide, as on every admin route
  const reqs = [['org', roleOf('org')], ['hyA', roleOf('hyA')], ['ua1', roleOf('ua1')], ['voA', 'ORGANIZATION_MANAGEMENT']].map(([id, role]) => {
    const req = Object.assign(new EventEmitter(), { apiUser: { userId: id, email: `${id}@a.example`, role } });
    const res = { setHeader: () => undefined, flushHeaders: () => undefined, write: () => true, end: () => undefined };
    void handler(req as never, res as never);
    return req;
  });
  await new Promise((r) => setTimeout(r, 50));
  for (const r of reqs) r.emit('close');
  assert.deepEqual(joined.filter((j) => j.isAdmin).map((j) => j.userId), ['org']);
});

test('a domain that still scopes an admin cannot be deleted', async () => {
  const r = await call('org', 'DELETE', '/domains/dB');
  // dB has mailboxes too; drop them from the check by asking for a domain only an admin scope references
  db['domain']!.push({ id: 'dC', name: 'c.example', active: true, primary: false, dkimSelector: 'coremail', dkimPrivateKey: 'k', createdAt: new Date() });
  db['adminScope']!.push({ id: 'sc-x', userId: 'voA', domainId: 'dC', domain: { id: 'dC', name: 'c.example' }, user: userRow('voA') });
  const c = await call('org', 'DELETE', '/domains/dC');
  assert.deepEqual([c.status, c.json['code']], [409, 'DOMAIN_SCOPES_ADMINS']);
  assert.equal(r.status, 409);
  // rows left over from an earlier role limit nobody: they go with the domain
  scopeRowsOf('voA').filter((s) => s['domainId'] === 'dC').forEach((s) => { s['userId'] = 'ua1'; s['user'] = userRow('ua1'); });
  assert.equal((await call('org', 'DELETE', '/domains/dC')).status, 200);
  assert.equal(db['adminScope']!.some((s) => s['domainId'] === 'dC'), false);
  assert.equal(scopeRowsOf('voA').length, 1, 'other domains untouched');
});

test('10.9.6 dashboard: the message-table statistics are cached for 5 minutes', async () => {
  let counts = 0;
  models['message']!['count'] = () => { counts++; return 7; };
  // 23:30 UTC is already the next day in Berlin
  const t0 = new Date('2026-12-01T23:30:00Z');
  settings.timezone = 'Europe/Berlin';
  const zones: unknown[] = [];
  models['$raw'] = { queryRaw: (_s, zone) => { zones.push(zone); return [{ day: '2026-12-01', count: 5n }, { day: '2026-12-02', count: 2n }]; } };
  const first = await messageStats(t0);
  assert.deepEqual([first.total, first.week, first.day], [7, 7, 2]);
  assert.deepEqual(first.chart.map((d) => `${d.day}:${d.count}`), ['11-26:0', '11-27:0', '11-28:0', '11-29:0', '11-30:0', '12-01:5', '12-02:2']);
  assert.equal(counts, 2);
  await messageStats(new Date(t0.getTime() + MESSAGE_STATS_TTL_MS - 1));
  assert.equal(counts, 2, 'served from the cache');
  settings.timezone = 'Nowhere/Unknown';
  const later = await messageStats(new Date(t0.getTime() + MESSAGE_STATS_TTL_MS));
  assert.equal(counts, 4, 'recounted after 5 minutes');
  assert.equal(later.day, 5, 'an unknown zone counts in UTC');
  assert.deepEqual(zones, ['Europe/Berlin', 'UTC']);
  delete models['$raw'];
  settings.timezone = 'UTC';
});
