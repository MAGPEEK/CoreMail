/**
 * 10.9.3: the EMS cmdlet bridge (New-/Set-/Remove-Mailbox, Get-Mailbox) enforces
 * the same rules as /admin/mailboxes — password policy, one address namespace,
 * last-org-admin and self-delete guards, integer quota with level validation —
 * and a non-numeric resultSize no longer reaches Prisma as NaN.
 * Run: node --import tsx --test --test-force-exit src/routes/admin/ems-mailboxes.test.ts
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, applySelect, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();

type Row = Record<string, unknown>;
let users: Record<string, Row> = {};
const writes: Array<{ op: string; data?: Row; where?: Row }> = [];
let lastTake: unknown;

const findUser = (w: Row): Row | null => {
  const or = (w['OR'] as Row[] | undefined) ?? [w];
  return Object.values(users).find((u) => or.some((c) => (c['email'] !== undefined && u['email'] === c['email']) || (c['id'] !== undefined && u['id'] === c['id']))) ?? null;
};

installFakePrisma({
  user: {
    findUnique: (a) => {
      const q = a as { where: Row; select?: Row };
      const id = String(q.where['id'] ?? '');
      if (id.startsWith('actor-') && !users[id]) return applySelect({ id, role: id.slice(6), active: true }, q.select);
      return applySelect(findUser(q.where), q.select);
    },
    findFirst: (a) => findUser((a as { where: Row }).where),
    findMany: (a) => { lastTake = (a as { take?: unknown }).take; return []; },
    count: (a) => {
      const w = (a as { where: { role?: string; active?: boolean; id?: { not: string } } }).where;
      return Object.values(users).filter((u) =>
        (w.role === undefined || u['role'] === w.role)
        && (w.active === undefined || u['active'] === w.active)
        && (w.id?.not === undefined || u['id'] !== w.id.not)).length;
    },
    update: (a) => { const q = a as { where: Row; data: Row }; writes.push({ op: 'user.update', ...q }); return { ...users[String(q.where['id'])], ...q.data }; },
    delete: (a) => { const q = a as { where: Row }; writes.push({ op: 'user.delete', where: q.where }); return {}; },
    create: (a) => {
      const q = a as { data: Row }; writes.push({ op: 'user.create', data: q.data });
      return { id: 'new', role: 'USER', active: true, quotaBytes: 0n, usedBytes: 0n, ...q.data, domain: { name: 'ex.com' }, mailbox: null };
    },
  },
  domain: { findFirst: (a) => ((a as { where: Row }).where['name'] === 'ex.com' ? { id: 'd1', name: 'ex.com' } : null) },
  sharedMailbox: { findUnique: (a) => ((a as { where: Row }).where['email'] === 'team@ex.com' ? { id: 'sm1' } : null) },
  emailAlias: { findUnique: (a) => ((a as { where: Row }).where['address'] === 'sales@ex.com' ? { id: 'a1' } : null) },
  session: { findMany: () => [], deleteMany: () => ({ count: 0 }), updateMany: () => ({ count: 0 }) },
  appPassword: { findMany: () => [], deleteMany: () => ({ count: 0 }) },
  serverSettings: { findUnique: () => ({ id: 'singleton', minPasswordLength: 12, requireMfaForAdmins: false, auditLogEnabled: true }) },
  auditLog: { create: () => ({}) },
});

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { adminEmsRouter } = await import('./ems.js');

type TokenRole = Parameters<typeof core.signAccessToken>[0]['role'];
const ORG = 'actor-ORGANIZATION_MANAGEMENT';
const tok = (role: string, sub = `actor-${role}`) => core.signAccessToken({
  sub, email: `${role}@ex.com`, role: role as TokenRole, domainId: 'd1', sessionId: 's', mfaVerified: true,
});

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/ems', adminEmsRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());
beforeEach(() => {
  users = {
    [ORG]: { id: ORG, email: 'boss@ex.com', role: 'ORGANIZATION_MANAGEMENT', active: true, quotaBytes: 0n, photoKey: null, backgroundKey: null },
    u1: { id: 'u1', email: 'bob@ex.com', role: 'USER', active: true, quotaBytes: 1000n, quotaWarningBytes: null, quotaProhibitSendBytes: 800n, photoKey: null, backgroundKey: null },
  };
  writes.length = 0;
  lastTake = undefined;
});

async function call(method: string, path: string, body?: unknown, role = 'ORGANIZATION_MANAGEMENT'): Promise<{ status: number; json: Row }> {
  const r = await fetch(`${base}/api/v1/admin/ems${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok(role)}` },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json: Row = {};
  try { json = JSON.parse(text) as Row; } catch { /* empty */ }
  return { status: r.status, json };
}

test('New-Mailbox: configured password policy applies (min 12 here), same 400 shape as /admin/mailboxes', async () => {
  const r = await call('POST', '/mailboxes', { Name: 'New', Password: 'abcdefgh9', PrimarySmtpAddress: 'new@ex.com' });
  assert.equal(r.status, 400);
  assert.match(String(r.json['error']), /at least 12 characters/);
  assert.equal(writes.filter((w) => w.op === 'user.create').length, 0);
  const ok = await call('POST', '/mailboxes', { Name: 'New', Password: 'correct-horse-9', PrimarySmtpAddress: 'New@ex.com' });
  assert.equal(ok.status, 201);
});

test('New-Mailbox: address collides with users, shared mailboxes and aliases (409)', async () => {
  for (const addr of ['bob@ex.com', 'team@ex.com', 'sales@ex.com']) {
    const r = await call('POST', '/mailboxes', { Name: 'X', Password: 'correct-horse-9', PrimarySmtpAddress: addr });
    assert.equal(r.status, 409, addr);
  }
  assert.equal(writes.filter((w) => w.op === 'user.create').length, 0);
});

test('Remove-Mailbox / Set-Mailbox: last active org admin and self-delete are refused', async () => {
  users['o2'] = { id: 'o2', email: 'o2@ex.com', role: 'ORGANIZATION_MANAGEMENT', active: true, photoKey: null, backgroundKey: null };
  const self = await call('DELETE', `/mailboxes/${ORG}`);
  assert.deepEqual([self.status, self.json['code']], [409, 'SELF_DELETE']);
  users[ORG]!['active'] = false;
  const last = await call('DELETE', '/mailboxes/o2@ex.com');
  assert.deepEqual([last.status, last.json['code']], [409, 'LAST_ORG_ADMIN']);
  const deact = await call('PUT', '/mailboxes/o2', { IsEnabled: false });
  assert.deepEqual([deact.status, deact.json['code']], [409, 'LAST_ORG_ADMIN']);
  assert.equal(writes.length, 0);
  users[ORG]!['active'] = true;
  assert.equal((await call('DELETE', '/mailboxes/o2')).status, 204);
});

test('Set-Mailbox: ProhibitSendQuota must be a non-negative integer and fit the stored levels', async () => {
  assert.equal((await call('PUT', '/mailboxes/u1', { ProhibitSendQuota: 1.5 })).status, 400);
  assert.equal((await call('PUT', '/mailboxes/u1', { ProhibitSendQuota: -1 })).status, 400);
  // stored prohibit-send level 800 > new quota 500
  const lvl = await call('PUT', '/mailboxes/u1', { ProhibitSendQuota: 500 });
  assert.equal(lvl.status, 400);
  assert.match(String(lvl.json['error']), /must not exceed quotaBytes/);
  assert.equal(writes.length, 0);
  assert.equal((await call('PUT', '/mailboxes/u1', { ProhibitSendQuota: 2000 })).status, 200);
});

test('Get-Mailbox: resultSize non-numeric / non-positive → default 100, capped at 1000', async () => {
  for (const [q, take] of [['abc', 100], ['0', 100], ['-5', 100], ['50', 50], ['5000', 1000]] as const) {
    const r = await call('GET', `/mailboxes?resultSize=${q}`);
    assert.equal(r.status, 200, q);
    assert.equal(lastTake, take, q);
  }
});
