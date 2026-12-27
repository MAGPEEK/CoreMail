/**
 * 10.13 Object Lock for stored backups (pure parts).
 * Run: node --import tsx --test src/upload/object-lock.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  objectLockParams, activeRetention, parseObjectLockInput, objectLockSettingsOf, BackupObjectLockedError, DEFAULT_OBJECT_LOCK,
  checkDeletable, BackupLockStateUnknownError, errorLabel, heldLock, lockCovers, lockPeriodDays, snapshotLocks, strongestLock,
} from './object-lock.js';

const now = new Date('2026-12-18T00:00:00Z');

test('retention is applied only when switched on AND the bucket has Object Lock', () => {
  const on = { enabled: true, mode: 'COMPLIANCE' as const, days: 10 };
  assert.deepEqual(objectLockParams(on, { available: true }, now), {
    ObjectLockMode: 'COMPLIANCE', ObjectLockRetainUntilDate: new Date('2026-12-28T00:00:00Z'),
  });
  assert.deepEqual(objectLockParams(on, { available: false, reason: 'not-enabled' }, now), {});
  assert.deepEqual(objectLockParams({ ...on, enabled: false }, { available: true }, now), {});
});

test('incremental backups: one date per lock period for objects, never before that of the run, capped, in whole seconds', () => {
  const DAY = 86_400_000;
  const s = { enabled: true, mode: 'GOVERNANCE' as const, days: 10 };
  const start = 30 * DAY * 700; // periods count from 1970
  const at = (ms: number, days = 10) => snapshotLocks({ ...s, days }, new Date(ms), 30);
  assert.deepEqual(at(start), { run: { mode: 'GOVERNANCE', until: new Date(start + 10 * DAY) }, objects: { mode: 'GOVERNANCE', until: new Date(start + 40 * DAY) } });
  assert.deepEqual(at(start + 30 * DAY - 1000).objects, at(start).objects, 'the same date until the last second of the period');
  assert.deepEqual(at(start + 30 * DAY).objects.until, new Date(start + 70 * DAY), 'the next period');
  assert.deepEqual(at(start + 1).run.until, new Date(start + 10 * DAY + 1000), 'rounded up');
  assert.deepEqual(at(start, 3650).objects.until, new Date(start + 3650 * DAY), 'capped');
  for (const days of [1, 10, 3640, 3650]) {
    for (const ms of [0, 1, 999, 15 * DAY, 30 * DAY - 1]) assert.ok(at(start + ms, days).objects.until >= at(start + ms, days).run.until, `${days} ${ms}`);
  }
  assert.deepEqual(['1', '365', '0', '366', '1.5', '', undefined].map((v) => lockPeriodDays({ BACKUP_LOCK_PERIOD_DAYS: v })), [1, 365, 30, 30, 30, 30, 30]);
});

test('incremental backups: a lock counts only when it is long and strict enough; two locks combine to the stronger of both', () => {
  const lock = (mode: 'GOVERNANCE' | 'COMPLIANCE', day: number) => ({ mode, until: new Date(Date.UTC(2027, 0, day)) });
  assert.equal(lockCovers(lock('GOVERNANCE', 5), lock('GOVERNANCE', 5)), true);
  assert.equal(lockCovers(lock('GOVERNANCE', 4), lock('GOVERNANCE', 5)), false);
  assert.equal(lockCovers(lock('GOVERNANCE', 9), lock('COMPLIANCE', 5)), false);
  assert.equal(lockCovers(lock('COMPLIANCE', 5), lock('GOVERNANCE', 5)), true);
  for (const none of [null, undefined, { mode: 'other' as never, until: new Date(Date.UTC(2030, 0, 1)) }, { mode: 'GOVERNANCE' as const, until: new Date('x') }]) assert.equal(lockCovers(none, lock('GOVERNANCE', 5)), false);
  assert.deepEqual(strongestLock(lock('GOVERNANCE', 9), lock('COMPLIANCE', 5)), lock('COMPLIANCE', 9));
  assert.deepEqual(strongestLock(lock('COMPLIANCE', 9), lock('GOVERNANCE', 5)), lock('COMPLIANCE', 9));
  assert.deepEqual([strongestLock(null, lock('GOVERNANCE', 1)), strongestLock(lock('GOVERNANCE', 1), null), strongestLock(null, null)], [lock('GOVERNANCE', 1), lock('GOVERNANCE', 1), null]);
  assert.equal(heldLock({ ObjectLockMode: 'GOVERNANCE', ObjectLockRetainUntilDate: new Date(0) }), null, 'an expired lock is none');
});

test('a delete is refused while the retention runs or a legal hold is set', () => {
  assert.deepEqual(activeRetention({ ObjectLockRetainUntilDate: new Date('2027-01-01T00:00:00Z'), ObjectLockMode: 'GOVERNANCE' }, now),
    { until: new Date('2027-01-01T00:00:00Z'), mode: 'GOVERNANCE' });
  assert.equal(activeRetention({ ObjectLockRetainUntilDate: new Date('2026-12-17T00:00:00Z') }, now), null, 'expired retention');
  assert.equal(activeRetention({}, now), null, 'never locked');
  assert.equal(activeRetention({ ObjectLockLegalHoldStatus: 'ON' }, now)?.mode, 'LEGAL_HOLD');
  const e = new BackupObjectLockedError('k', new Date('2027-01-01T00:00:00Z'), 'GOVERNANCE');
  assert.match(e.message, /bis 2027-01-01 per Objektsperre/);
  assert.match(new BackupObjectLockedError('k', new Date(), 'LEGAL_HOLD').message, /Legal Hold/);
});

test('delete check (10.13 review): fail-closed when the lock state or the object head cannot be read', async () => {
  const on = async () => ({ available: true as const });
  let heads = 0;
  const head = (h: Parameters<typeof activeRetention>[0] | 'gone' | Error) => async () => { heads++; if (h instanceof Error) throw h; return h; };
  // no Object Lock on the bucket: deletable without a head request
  await checkDeletable('k', async () => ({ available: false, reason: 'not-enabled' }), head({}), now);
  assert.equal(heads, 0);
  // storage unreachable / not configured → refused
  await assert.rejects(checkDeletable('k', async () => ({ available: false, reason: 'unreachable', detail: 'ECONNREFUSED' }), head({}), now),
    (e: unknown) => e instanceof BackupLockStateUnknownError && /ECONNREFUSED/.test(e.message));
  await assert.rejects(checkDeletable('k', async () => { throw new Error('boom'); }, head({}), now));
  // head error (not 404) → refused; gone / never locked / expired → deletable; locked → locked
  await assert.rejects(checkDeletable('k', on, head(new Error('503 Slow Down')), now), BackupLockStateUnknownError);
  await checkDeletable('k', on, head('gone'), now);
  await checkDeletable('k', on, head({ ObjectLockRetainUntilDate: new Date('2026-12-01T00:00:00Z') }), now);
  await assert.rejects(checkDeletable('k', on, head({ ObjectLockRetainUntilDate: new Date('2027-01-01T00:00:00Z'), ObjectLockMode: 'COMPLIANCE' }), now),
    BackupObjectLockedError);
});

test('settings: strict input, tolerant read', () => {
  assert.deepEqual(parseObjectLockInput({ enabled: true, mode: 'GOVERNANCE', days: 30 }), { ok: true, value: { enabled: true, mode: 'GOVERNANCE', days: 30 } });
  for (const bad of [{}, { enabled: 'yes', mode: 'GOVERNANCE', days: 1 }, { enabled: true, mode: 'X', days: 1 }, { enabled: true, mode: 'COMPLIANCE', days: 0 }, { enabled: true, mode: 'COMPLIANCE', days: 1.5 }, { enabled: true, mode: 'COMPLIANCE', days: 3651 }]) {
    assert.equal(parseObjectLockInput(bad).ok, false, JSON.stringify(bad));
  }
  assert.deepEqual(objectLockSettingsOf(null), DEFAULT_OBJECT_LOCK);
  assert.deepEqual(objectLockSettingsOf({ objectLockEnabled: true, objectLockMode: 'weird', objectLockDays: -1 }), { enabled: true, mode: 'GOVERNANCE', days: 30 });
});

test('storage errors reach the admin as name, code and status, never as their message', () => {
  const err = Object.assign(new Error('Custom endpoint `user://SECRETPW@bad host` was not a valid URI'), { name: 'AccessDenied', code: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  assert.equal(errorLabel(err), 'AccessDenied, HTTP 403');
  assert.equal(errorLabel(Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:9000'), { code: 'ECONNREFUSED' })), 'Error, ECONNREFUSED');
  assert.equal(errorLabel(Object.assign(new Error('x'), { name: 'http://user:pw@host/ odd name' })), 'Error', 'a name that is no plain word is dropped');
  assert.equal(errorLabel('user:pw@host'), 'Error');
  assert.equal(errorLabel(null), 'Error');
});
