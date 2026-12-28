import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  changedEdits, parseRetention, parseWhole, retentionGroups, retentionLosses, saveRequests, validEmail, withStored,
  type PageForm, type Retention,
} from './globalSettings.ts';

const FORM: PageForm = {
  orgName: 'Mail', adminEmail: '', minPasswordLength: 8, inactivityTimeoutMinutes: 30, auditLogEnabled: true, mailboxAccessAuditEnabled: true,
};
const KEEP: Retention = {
  systemLogRetentionDays: 0, mailFlowRetentionDays: 0, dnsblHitRetentionDays: 0, auditLogRetentionDays: 0, mailboxAccessAuditRetentionDays: 180,
};

test('only changed fields are sent, each to its endpoint', () => {
  assert.deepEqual(changedEdits(FORM, { orgName: 'Mail', auditLogEnabled: false }), { auditLogEnabled: false });
  assert.deepEqual(saveRequests({}), []);
  assert.deepEqual(saveRequests({ minPasswordLength: 10, orgName: 'X' }), [
    { group: 'org', body: { orgName: 'X' } }, { group: 'security', body: { minPasswordLength: 10 } },
  ]);
});

test('withStored: a stored value outside the list is its own option, "never" stays last', () => {
  assert.deepEqual(withStored([8, 10, 12], 9), [8, 9, 10, 12]);
  assert.deepEqual(withStored([15, 30, 60, 0], 45), [15, 30, 45, 60, 0]);
  assert.deepEqual(withStored([15, 30, 60, 0], 0), [15, 30, 60, 0]);
});

test('parsing: whole numbers within the bounds; the audit log 0 or at least a year', () => {
  assert.equal(parseWhole('15', 1, 1440), 15);
  for (const bad of ['', '1.5', '-1', '0', '1441', 'x']) assert.equal(parseWhole(bad, 1, 1440), null, bad);
  assert.equal(parseRetention('auditLogRetentionDays', '364'), null);
  assert.equal(parseRetention('auditLogRetentionDays', '365'), 365);
  assert.equal(parseRetention('auditLogRetentionDays', '0'), 0);
  assert.equal(parseRetention('systemLogRetentionDays', '30'), 30);
  assert.equal(parseRetention('systemLogRetentionDays', '3651'), null);
});

test('retentionLosses: a new limit or a shorter one deletes, longer or unlimited does not', () => {
  assert.deepEqual(retentionLosses(KEEP, KEEP), []);
  assert.deepEqual(retentionLosses(KEEP, { ...KEEP, systemLogRetentionDays: 90, mailboxAccessAuditRetentionDays: 90 }),
    ['systemLogRetentionDays', 'mailboxAccessAuditRetentionDays']);
  assert.deepEqual(retentionLosses(KEEP, { ...KEEP, mailboxAccessAuditRetentionDays: 0 }), []);
  assert.deepEqual(retentionLosses(KEEP, { ...KEEP, mailboxAccessAuditRetentionDays: 365 }), []);
});

test('retentionGroups: equal periods together', () => {
  assert.deepEqual(retentionGroups(KEEP), [
    { days: 0, fields: ['systemLogRetentionDays', 'mailFlowRetentionDays', 'dnsblHitRetentionDays', 'auditLogRetentionDays'] },
    { days: 180, fields: ['mailboxAccessAuditRetentionDays'] },
  ]);
});

test('validEmail: empty is allowed', () => {
  assert.equal(validEmail(''), true);
  assert.equal(validEmail('admin@example.com'), true);
  for (const bad of ['admin', 'admin@host', 'a b@example.com']) assert.equal(validEmail(bad), false, bad);
});
