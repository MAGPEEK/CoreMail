/**
 * 10.13 Object Lock for stored backups (pure parts).
 * Run: node --import tsx --test src/upload/object-lock.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  objectLockParams, activeRetention, parseObjectLockInput, objectLockSettingsOf, BackupObjectLockedError, DEFAULT_OBJECT_LOCK,
  checkDeletable, BackupLockStateUnknownError,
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
