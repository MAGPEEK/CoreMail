/**
 * 10.13.0 owner action audit: row shape, forwarding, no secrets, toggle.
 * Run: node --import tsx --test src/owner-audit.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OwnerAuditDeps, OwnerAuditRow } from './owner-audit.js';
import type { LogEvent } from './log-forwarding/index.js';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const { recordOwnerAction, ruleAuditSummary, ruleForwardTargets } = await import('./owner-audit.js');
const { setLogEventSink } = await import('./log-forwarding/index.js');

function deps(enabled = true): OwnerAuditDeps & { rows: OwnerAuditRow[] } {
  const rows: OwnerAuditRow[] = [];
  return {
    rows,
    auditEnabled: async () => enabled,
    owner: async () => ({ email: 'anna@x.test', mailboxId: 'mb1' }),
    write: async (r) => { rows.push(r); },
  };
}

test('writes a row with actor = user, target = own mailbox, and emits an audit event', async () => {
  const events: LogEvent[] = [];
  setLogEventSink((e) => events.push(e));
  try {
    const d = deps();
    assert.equal(await recordOwnerAction({ userId: 'u1', action: 'mailbox.owner.purge', changes: { purged: 3 }, ipAddress: '10.0.0.1' }, d), true);
    const row = d.rows[0]!;
    assert.equal(row.actorId, 'u1');
    assert.equal(row.actorEmail, 'anna@x.test');
    assert.equal(row.targetType, 'mailbox');
    assert.equal(row.targetId, 'mb1');
    assert.deepEqual(row.changes, { purged: 3, mailboxId: 'mb1' });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.category, 'audit');
    assert.equal(events[0]!.action, 'mailbox.owner.purge');
    assert.deepEqual(events[0]!.fields['source'], { ip: '10.0.0.1' });
  } finally {
    setLogEventSink(null);
  }
});

test('mailbox.owner.* follows the audit toggle; credential events are always written', async () => {
  const off = deps(false);
  assert.equal(await recordOwnerAction({ userId: 'u1', action: 'mailbox.owner.rule.create' }, off), false);
  assert.equal(await recordOwnerAction({ userId: 'u1', action: 'user.app-password.create', changes: { name: 'Phone' } }, off), true);
  assert.equal(await recordOwnerAction({ userId: 'u1', action: 'user.mfa.totp.disable' }, off), true);
  assert.deepEqual(off.rows.map((r) => r.action), ['user.app-password.create', 'user.mfa.totp.disable']);
});

test('never throws when the write fails', async () => {
  const d = deps();
  d.write = async () => { throw new Error('db down'); };
  assert.equal(await recordOwnerAction({ userId: 'u1', action: 'mailbox.owner.delete-permanent' }, d), false);
});

test('rule summary carries forward targets and counts, never condition values', () => {
  const rule = {
    name: 'Fwd', enabled: true,
    conditions: [{ field: 'subject', operator: 'contains', value: 'secret-project' }],
    exceptions: [],
    actions: [{ type: 'forward', address: 'out@ext.test' }, { type: 'redirect', address: 'r@ext.test' }, { type: 'markRead' }],
  };
  const s = ruleAuditSummary(rule);
  assert.deepEqual(s, {
    name: 'Fwd', enabled: true, conditions: 1, exceptions: 0,
    actions: ['forward', 'redirect', 'markRead'], forwardTo: ['forward:out@ext.test', 'redirect:r@ext.test'],
  });
  assert.ok(!JSON.stringify(s).includes('secret-project'));
  assert.deepEqual(ruleForwardTargets([{ type: 'moveTo', folderId: 'f' }]), []);
  assert.deepEqual(ruleForwardTargets('nope'), []);
});
