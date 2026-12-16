/**
 * 9.4 mailbox management in the api-gateway: mail flow admin API (validation,
 * audit diff, admin-mailbox guard, shared mailboxes without send limits),
 * auto-mapping in the folder pane, sent-copy switches + autoMap on grants, the
 * owner's access log, the audit category "mailbox-access" and the webmail
 * send-size estimate.
 * Run: node --import tsx --test --test-force-exit src/routes/mailbox-mgmt.test.ts  (in packages/api-gateway)
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, applySelect, setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();

type Row = Record<string, unknown>;
let users: Record<string, Row> = {};
let policies: Record<string, Row> = {};
let sharedRows: Record<string, Row> = {};
const auditRows: Row[] = [];
const sharedUpdates: Row[] = [];
const permCreates: Row[] = [];
// 10.10.16 review: forward targets are resolved like delivery (aliases, postmaster, shared-mailbox grants)
let aliasRows: Array<{ address: string; targetUserId?: string; targetSharedId?: string }> = [];
let permRows: Array<{ sharedMailboxId: string; userId: string }> = [];
let postmasterAdmin: string | null = null;
const ACTOR_ROLES = ['RECIPIENT_MANAGEMENT', 'ORGANIZATION_MANAGEMENT', 'HELP_DESK'];
const inList = (w: unknown, value: string): boolean => (typeof w === 'string' ? w === value : ((w as { in?: string[] } | undefined)?.in ?? []).includes(value));
// resolvePostmaster asks for active mailboxes only
const activeOk = (w: Row, x: Row): boolean => w['active'] === undefined || (x['active'] ?? true) === w['active'];

installFakePrisma({
  user: {
    findUnique: (a) => {
      const q = a as { where: Row; select?: Row };
      const id = String(q.where['id']);
      if (id.startsWith('actor-')) {
        return { id, role: id.slice(6), active: true, email: `${id.slice(6)}@ex.com`, ...(q.select?.['aliases'] ? { aliases: [{ address: 'Me-Alias@ex.com' }] } : {}) };
      }
      const u = users[id];
      return u ? { ...applySelect(u, q.select), ...(q.select?.['aliases'] ? { aliases: [] } : {}) } : null;
    },
    findFirst: (a) => {
      const w = (a as { where: Row }).where;
      if (w['role']) return postmasterAdmin ? { email: postmasterAdmin } : null;
      const actor = ACTOR_ROLES.find((r) => inList(w['email'], `${r.toLowerCase()}@ex.com`));
      if (actor) return { id: `actor-${actor}` };
      const u = Object.values(users).find((x) => inList(w['email'], String(x['email'])) && activeOk(w, x));
      return u ? { id: u['id'] } : null;
    },
  },
  emailAlias: {
    findFirst: (a) => {
      const w = (a as { where: Row }).where;
      return aliasRows.find((x) => inList(w['address'], x.address)) ?? null;
    },
  },
  domain: { findFirst: (a) => (inList((a as { where: Row }).where['name'], 'ex.com') ? { id: 'd1' } : null) },
  sharedMailbox: {
    findUnique: (a) => {
      const q = a as { where: Row; select?: Row };
      const s = sharedRows[String(q.where['id'])];
      return s ? { ...applySelect(s, q.select), ...(q.select?.['aliases'] ? { aliases: [{ address: 'info@ex.com' }] } : {}) } : null;
    },
    update: (a) => { const q = a as { data: Row }; sharedUpdates.push(q.data); return { id: 'sm1', ...q.data }; },
    findFirst: (a) => {
      const w = (a as { where: Row }).where;
      const s = Object.values(sharedRows).find((x) => inList(w['email'], String(x['email'])) && activeOk(w, x));
      return s ? { id: s['id'] } : null;
    },
  },
  mailFlowPolicy: {
    findUnique: (a) => policies[JSON.stringify((a as { where: Row }).where)] ?? null,
    upsert: (a) => {
      const q = a as { where: Row; update: Row };
      const key = JSON.stringify(q.where);
      policies[key] = { ...(policies[key] ?? {}), ...q.update };
      return policies[key];
    },
  },
  sharedMailboxPerm: {
    deleteMany: () => ({ count: 0 }),
    createMany: (a) => { permCreates.push(...((a as { data: Row[] }).data)); return { count: 1 }; },
    findMany: () => [],
    findFirst: (a) => {
      const w = (a as { where: Row }).where;
      return permRows.find((x) => x.sharedMailboxId === w['sharedMailboxId'] && x.userId === w['userId']) ?? null;
    },
  },
  serverSettings: { findUnique: () => ({ id: 'singleton', auditLogEnabled: true, requireMfaForAdmins: false }) },
  auditLog: { create: (a) => { auditRows.push((a as { data: Row }).data); return {}; } },
});

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { adminMailboxesRouter } = await import('./admin/mailboxes.js');
const { adminSharedMailboxesRouter } = await import('./admin/shared-mailboxes.js');
const { parseMailFlowPatch, mailFlowDiff, mailFlowView } = await import('../lib/mail-flow-admin.js');
const { folderPaneHidden, nextFolderPaneLists, ownerAccessEntry } = await import('./user.js');
const { auditCategoryWhere } = await import('./admin/audit-log.js');
const { estimatedSendSize, sentCopyMailOptions, buildRawMime } = await import('./mail.js');
const storage = await import('@coremail/storage');

type TokenRole = Parameters<typeof core.signAccessToken>[0]['role'];
const tok = (role: string) => core.signAccessToken({
  sub: `actor-${role}`, email: `${role}@ex.com`, role: role as TokenRole, domainId: 'd1', sessionId: 's', mfaVerified: true,
});

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/mailboxes', adminMailboxesRouter);
  app.use('/api/v1/admin/shared-mailboxes', adminSharedMailboxesRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());
beforeEach(() => {
  users = {
    u1: { id: 'u1', email: 'bob@ex.com', role: 'USER', active: true },
    adm: { id: 'adm', email: 'root@ex.com', role: 'ORGANIZATION_MANAGEMENT', active: true },
  };
  sharedRows = { sm1: { id: 'sm1', email: 'team@ex.com' } };
  aliasRows = [{ address: 'me-alias@ex.com', targetUserId: 'actor-RECIPIENT_MANAGEMENT' }];
  permRows = [];
  postmasterAdmin = null;
  policies = {};
  auditRows.length = 0;
  sharedUpdates.length = 0;
  permCreates.length = 0;
});

async function call(method: string, path: string, body?: unknown, role = 'ORGANIZATION_MANAGEMENT'): Promise<{ status: number; json: Row }> {
  const r = await fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok(role)}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) as Row : {} };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

test('mail flow validation: lists normalised, self-forward and junk refused, send limits for user mailboxes only', () => {
  const ok = parseMailFlowPatch({ forwardTo: 'Boss@Partner.example', acceptFrom: ['@Partner.example', 'a@x.test'], maxRecipients: 5 }, 'user', ['bob@ex.com']);
  assert.deepEqual(ok, { ok: true, patch: { forwardTo: 'boss@partner.example', acceptFrom: ['partner.example', 'a@x.test'], maxRecipients: 5 } });
  assert.equal(parseMailFlowPatch({ forwardTo: 'BOB@ex.com' }, 'user', ['bob@ex.com']).ok, false, 'no forward to itself');
  assert.equal(parseMailFlowPatch({ forwardTo: 'not an address' }, 'user', []).ok, false);
  assert.equal(parseMailFlowPatch({ rejectFrom: ['ok.test', 'bad'] }, 'user', []).ok, false);
  assert.equal(parseMailFlowPatch({ maxSendSizeMb: 5 }, 'shared', []).ok, false, 'no send limits on shared mailboxes');
  assert.equal(parseMailFlowPatch({ maxReceiveSizeMb: 0 }, 'user', []).ok, false);
  assert.equal(parseMailFlowPatch({ unknown: 1 }, 'user', []).ok, false, 'strict body');
  assert.deepEqual(parseMailFlowPatch({ forwardTo: '' }, 'user', []), { ok: true, patch: { forwardTo: null } }, '"" clears forwarding');
  const before = storage.mailFlowFromRow(null);
  assert.deepEqual(mailFlowDiff(before, { ...before, hiddenFromGal: true }), { hiddenFromGal: { from: false, to: true } });
  assert.equal('maxSendSizeMb' in mailFlowView(before, 'shared'), false);
});

test('10.5: per-mailbox hourly send rate — user mailboxes only, positive or null', () => {
  assert.deepEqual(parseMailFlowPatch({ maxMessagesPerHour: 50, maxRecipientsPerHour: null }, 'user', []),
    { ok: true, patch: { maxMessagesPerHour: 50, maxRecipientsPerHour: null } });
  assert.equal(parseMailFlowPatch({ maxMessagesPerHour: 0 }, 'user', []).ok, false);
  assert.equal(parseMailFlowPatch({ maxRecipientsPerHour: 1.5 }, 'user', []).ok, false);
  assert.equal(parseMailFlowPatch({ maxMessagesPerHour: 5 }, 'shared', []).ok, false, 'send as a shared mailbox counts against the user');
  const policy = storage.mailFlowFromRow({ maxMessagesPerHour: 5 });
  assert.equal(policy.maxMessagesPerHour, 5);
  assert.equal('maxMessagesPerHour' in mailFlowView(policy, 'shared'), false);
  assert.equal(mailFlowView(policy, 'user').maxMessagesPerHour, 5);
});

test('PUT /admin/mailboxes/:id/mail-flow merges, stores and audits the diff; GET returns it', async () => {
  const r = await call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { hiddenFromGal: true, rejectFrom: ['spam.test'] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json['hiddenFromGal'], true);
  assert.deepEqual(r.json['rejectFrom'], ['spam.test']);
  const r2 = await call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { forwardTo: 'out@partner.example', forwardKeepCopy: false });
  assert.equal(r2.json['hiddenFromGal'], true, 'absent fields unchanged');
  assert.equal(r2.json['forwardKeepCopy'], false);
  await tick();
  const rows = auditRows.filter((a) => a['action'] === 'mailbox.mailflow.update');
  assert.equal(rows.length, 2);
  assert.deepEqual(Object.keys(rows[1]!['changes'] as Row).sort(), ['forwardKeepCopy', 'forwardTo']);
  assert.equal(rows[0]!['targetName'], 'bob@ex.com');
  const g = await call('GET', '/api/v1/admin/mailboxes/u1/mail-flow');
  assert.equal(g.json['forwardTo'], 'out@partner.example');
  assert.equal((await call('GET', '/api/v1/admin/mailboxes/nope/mail-flow')).status, 404);
});

test('mail flow of admin mailboxes is Organization Management only; HELP_DESK has no access', async () => {
  assert.equal((await call('PUT', '/api/v1/admin/mailboxes/adm/mail-flow', { hiddenFromGal: true }, 'RECIPIENT_MANAGEMENT')).status, 403);
  assert.equal((await call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { hiddenFromGal: true }, 'HELP_DESK')).status, 403);
  assert.equal((await call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { hiddenFromGal: true }, 'RECIPIENT_MANAGEMENT')).status, 200);
});

test('forwarding a mailbox to the acting admin\'s own address or alias is Organization Management only', async () => {
  for (const forwardTo of ['RECIPIENT_MANAGEMENT@ex.com', 'me-alias@ex.com']) {
    const r = await call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { forwardTo }, 'RECIPIENT_MANAGEMENT');
    assert.deepEqual([r.status, r.json['code']], [403, 'FORWARD_TO_SELF'], forwardTo);
    const s = await call('PUT', '/api/v1/admin/shared-mailboxes/sm1/mail-flow', { forwardTo }, 'RECIPIENT_MANAGEMENT');
    assert.equal(s.json['code'], 'FORWARD_TO_SELF', `shared: ${forwardTo}`);
  }
  assert.deepEqual(policies, {}, 'nothing stored');
  assert.equal((await call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { forwardTo: 'out@partner.example' }, 'RECIPIENT_MANAGEMENT')).status, 200);
  assert.equal((await call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { forwardTo: 'ORGANIZATION_MANAGEMENT@ex.com' })).status, 200, 'ORG may');
});

test('forward-to-self: postmaster@<local domain> without a mailbox resolves to the admin delivery picks', async () => {
  const put = (forwardTo: string) => call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { forwardTo }, 'RECIPIENT_MANAGEMENT');
  postmasterAdmin = 'root@ex.com';
  assert.equal((await put('postmaster@ex.com')).status, 200, 'postmaster reaches another admin');
  postmasterAdmin = 'recipient_management@ex.com';
  assert.equal((await put('PostMaster@ex.com')).json['code'], 'FORWARD_TO_SELF', 'postmaster reaches the acting admin');
  assert.equal((await put('postmaster@partner.example')).status, 200, 'not a local domain: external');
  users['pm'] = { id: 'pm', email: 'postmaster@ex.com', role: 'USER', active: true };
  assert.equal((await put('postmaster@ex.com')).status, 200, 'an own postmaster mailbox is delivered as is');
  users['pm']!['active'] = false;
  assert.equal((await put('postmaster@ex.com')).json['code'], 'FORWARD_TO_SELF', 'an inactive one does not shadow the admin delivery picks meanwhile');
});

test('forward-to-self: a shared mailbox the acting admin holds any permission on is refused, also via its alias', async () => {
  sharedRows['sm2'] = { id: 'sm2', email: 'ops@ex.com' };
  aliasRows.push({ address: 'ops-alias@ex.com', targetSharedId: 'sm2' });
  const put = (forwardTo: string) => call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { forwardTo }, 'RECIPIENT_MANAGEMENT');
  assert.equal((await put('ops@ex.com')).status, 200, 'no permission: allowed');
  permRows.push({ sharedMailboxId: 'sm2', userId: 'actor-RECIPIENT_MANAGEMENT' });
  aliasRows.push({ address: 'ops@bücher.example', targetSharedId: 'sm2' }); // stored as U-label, forwarded to as A-label
  for (const forwardTo of ['OPS@ex.com', 'ops-alias@ex.com', 'ops@XN--bcher-kva.example']) {
    const r = await put(forwardTo);
    assert.deepEqual([r.status, r.json['code']], [403, 'FORWARD_TO_SELF'], forwardTo);
  }
  assert.equal((await call('PUT', '/api/v1/admin/mailboxes/u1/mail-flow', { forwardTo: 'ops@ex.com' })).status, 200, 'ORG may');
});

test('shared mailboxes: mail flow without send limits, forward to an own alias refused, sent-copy switches, autoMap on grants', async () => {
  const r = await call('PUT', '/api/v1/admin/shared-mailboxes/sm1/mail-flow', { maxReceiveSizeMb: 10, acceptFrom: ['ex.com'] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal('maxRecipients' in r.json, false);
  assert.equal((await call('PUT', '/api/v1/admin/shared-mailboxes/sm1/mail-flow', { forwardTo: 'info@ex.com' })).status, 400);
  assert.equal((await call('PUT', '/api/v1/admin/shared-mailboxes/sm1/mail-flow', { maxRecipients: 3 })).status, 400);

  sharedRows['sm1'] = { id: 'sm1', email: 'team@ex.com', quotaBytes: 0n, quotaWarningBytes: null, quotaProhibitSendBytes: null };
  const u = await call('PUT', '/api/v1/admin/shared-mailboxes/sm1', { sentCopySendAs: true, sentCopySendOnBehalf: false });
  assert.equal(u.status, 200, JSON.stringify(u.json));
  assert.deepEqual([sharedUpdates[0]!['sentCopySendAs'], sharedUpdates[0]!['sentCopySendOnBehalf']], [true, false]);

  users['u1'] = { id: 'u1', email: 'bob@ex.com', role: 'USER', active: true };
  const g = await call('POST', '/api/v1/admin/shared-mailboxes/sm1/permissions', { userId: 'u1', permissions: ['FULL_ACCESS', 'SEND_AS'], autoMap: false });
  assert.equal(g.status, 201, JSON.stringify(g.json));
  assert.deepEqual(permCreates.map((p) => p['autoMap']), [false, false]);
  permCreates.length = 0;
  await call('POST', '/api/v1/admin/shared-mailboxes/sm1/permissions', { userId: 'u1', permissions: ['READ_ONLY'] });
  assert.deepEqual(permCreates.map((p) => p['autoMap']), [true], 'auto-mapping is the default');
});

test('folder pane: a grant without auto-mapping is hidden until added; hide/show keep both lists consistent', () => {
  assert.equal(folderPaneHidden('shared:s1', true, new Set(), new Set()), false);
  assert.equal(folderPaneHidden('shared:s1', false, new Set(), new Set()), true, 'not added yet');
  assert.equal(folderPaneHidden('shared:s1', false, new Set(), new Set(['shared:s1'])), false);
  assert.equal(folderPaneHidden('shared:s1', true, new Set(['shared:s1']), new Set()), true, 'hidden by the user');

  const current = new Set(['shared:s1', 'shared:s2']);
  const shown = nextFolderPaneLists({ hidden: ['shared:s1', 'shared:gone'], added: [] }, current, 'shared:s1', false, false, 500);
  assert.deepEqual(shown, { hidden: [], added: ['shared:s1'] }, 'showing a non-auto-mapped box adds it; stale refs pruned');
  const hidden = nextFolderPaneLists(shown, current, 'shared:s1', true, false, 500);
  assert.deepEqual(hidden, { hidden: ['shared:s1'], added: [] });
  assert.deepEqual(nextFolderPaneLists({ hidden: [], added: [] }, current, 'shared:s2', false, true, 500), { hidden: [], added: [] }, 'auto-mapped: nothing to remember');
});

test('owner access log entries: short action, client and counts, never the IP', () => {
  const e = ownerAccessEntry({
    id: 'a1', timestamp: new Date('2026-11-17T08:00:00Z'), actorEmail: 'deputy@ex.com', action: 'mailbox.foreign.message.delete',
    changes: { mailboxId: 'mb1', source: 'imap', count: 3, folder: 'INBOX' },
  });
  assert.deepEqual(e, { id: 'a1', at: '2026-11-17T08:00:00.000Z', actor: 'deputy@ex.com', action: 'message.delete', source: 'imap', count: 3, folder: 'INBOX' });
});

test('audit category "mailbox-access" filters the mailbox access audit; unknown categories are ignored', () => {
  assert.deepEqual(auditCategoryWhere('mailbox-access'), { action: { startsWith: 'mailbox.foreign.' } });
  assert.equal(auditCategoryWhere('nope'), null);
  assert.equal(auditCategoryWhere(undefined), null);
});

test('webmail send size estimate: bodies in bytes plus attachment sizes', () => {
  assert.equal(estimatedSendSize('<p>ä</p>', 'ä', [{ size: 10 }, { size: 5 }]), 9 + 2 + 15);
});

/** Header block of a raw message, unfolded (CRLF or LF line ends). */
function headersOf(raw: Buffer): Record<string, string> {
  const head = (raw.toString('utf8').split(/\r?\n\r?\n/)[0] ?? '').replace(/\r?\n[ \t]+/g, ' ');
  const out: Record<string, string> = {};
  for (const line of head.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

const outgoing = {
  from: 'team@ex.com', fromName: 'Team', to: ['a@ext.example'], cc: [], bcc: ['hidden@ext.example'],
  subject: 'Hello', html: '', text: 'Hi', messageId: '<m1@ex.com>', date: '2026-11-20T08:00:00.000Z',
};

test('own Sent copy of a send as: From is the Shared Mailbox (as sent), Bcc kept, scheduled Date as sent', async () => {
  const h = headersOf(await buildRawMime(sentCopyMailOptions(outgoing)));
  assert.match(h['from'] ?? '', /Team <team@ex\.com>/);
  assert.equal(h['sender'], undefined);
  assert.match(h['bcc'] ?? '', /hidden@ext\.example/, 'the sender copy keeps Bcc');
  assert.equal(h['message-id'], '<m1@ex.com>');
  assert.equal(new Date(h['date'] ?? '').toISOString(), '2026-11-20T08:00:00.000Z');
});

test('9.4: own Sent copy carries the Sensitivity header as sent (none for normal)', async () => {
  assert.equal(headersOf(await buildRawMime(sentCopyMailOptions({ ...outgoing, sensitivity: 'personal' })))['sensitivity'], 'Personal');
  assert.equal(headersOf(await buildRawMime(sentCopyMailOptions(outgoing)))['sensitivity'], undefined);
});

test('own Sent copy of a send on behalf: From = Shared Mailbox, Sender = the user; reply fields as the worker sets them', async () => {
  const h = headersOf(await buildRawMime(sentCopyMailOptions({
    ...outgoing, bcc: [], sender: '"Bob" <bob@ex.com>', inReplyTo: '<p1@ext.example>',
  })));
  assert.match(h['from'] ?? '', /team@ex\.com/);
  assert.doesNotMatch(h['from'] ?? '', /bob@ex\.com/);
  assert.match(h['sender'] ?? '', /bob@ex\.com/);
  assert.equal(h['in-reply-to'], '<p1@ext.example>');
  assert.equal(h['references'], '<p1@ext.example>');
  assert.equal(h['bcc'], undefined);
});
