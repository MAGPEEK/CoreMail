import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupsDe, backupsEn } from '../i18n/ux/backups.ts';
import {
  encryptedPercent, encryptionView, lockDaysValid, lockRisks, lockView, type ObjectLockSettings, type ObjectLockState,
} from './backupProtection.ts';

test('encryption: "Aktiviert" only with a key of its own; the derived key and a missing key say so', () => {
  const own = encryptionView({ encrypted: true, keySource: 'env', keyId: 'ab' });
  assert.deepEqual([own.state, own.tone, own.pill, own.advice], ['own', 'ok', 'bpr_enc_pill_own', 'bpr_enc_advice_own']);
  const fallback = encryptionView({ encrypted: true, keySource: 'derived', keyId: 'ab' });
  assert.deepEqual([fallback.state, fallback.tone, fallback.pill, fallback.advice], ['fallback', 'warn', 'bpr_enc_pill_fallback', 'bpr_enc_advice_fallback']);
  assert.notEqual(fallback.pill, own.pill);
  const off = encryptionView({ encrypted: false, keySource: null, error: 'x' });
  assert.deepEqual([off.state, off.tone, off.source, off.advice], ['off', 'error', null, null]);
});

test('encrypted share: real figure, rounded down, left out when nothing is counted', () => {
  assert.equal(encryptedPercent(undefined), null);
  assert.equal(encryptedPercent({ total: 0, unencrypted: 0, newestUnencryptedAt: null }), null);
  assert.equal(encryptedPercent({ total: 12, unencrypted: 0, newestUnencryptedAt: null }), 100);
  assert.equal(encryptedPercent({ total: 1000, unencrypted: 1, newestUnencryptedAt: '2026-01-01T00:00:00Z' }), 99, 'never 100 % while one is unencrypted');
  assert.equal(encryptedPercent({ total: 4, unencrypted: 4, newestUnencryptedAt: '2026-01-01T00:00:00Z' }), 0);
});

const lock = (enabled: boolean, bucket: ObjectLockState['bucket'], mode: ObjectLockSettings['mode'] = 'GOVERNANCE'): ObjectLockState => ({ settings: { enabled, mode, days: 30 }, bucket });
const NONE = { available: false, reason: 'not-enabled' } as const;
const DOWN = { available: false, reason: 'unreachable', detail: 'AccessDenied' } as const;
const UNREADABLE = { available: false, reason: 'not-enabled', unreadable: true } as const;

test('object lock: every state of bucket and setting has its pill, notice and form state', () => {
  const row = (s: ObjectLockState, canWrite = true) => { const v = lockView(s, canWrite); return [v.state, v.pill.key, v.notice?.key ?? null, v.disabled, v.disabledReason]; };
  assert.deepEqual(row(lock(false, NONE)), ['none', 'bpr_lock_pill_none', 'bpr_lock_none', true, 'bpr_lock_disabled_none']);
  assert.deepEqual(row(lock(false, UNREADABLE)), ['unreadable', 'bpr_lock_pill_unreadable', 'bpr_lock_unreadable', true, 'bpr_lock_disabled_unreadable']);
  assert.deepEqual(row(lock(false, DOWN)), ['unreadable', 'bpr_lock_pill_unreadable', 'bpr_lock_unreadable', true, 'bpr_lock_disabled_unreadable']);
  assert.deepEqual(row(lock(false, { available: true })), ['off', 'bpr_lock_pill_off', null, false, null]);
  assert.deepEqual(row(lock(true, { available: true })), ['on', 'bpr_lock_pill_on_governance', null, false, null]);
  assert.deepEqual(row(lock(true, { available: true }, 'COMPLIANCE')), ['on', 'bpr_lock_pill_on_compliance', null, false, null]);
  // switched on, but the bucket cannot lock or does not answer: backups fail; switching it off stays possible
  assert.deepEqual(row(lock(true, DOWN)), ['broken', 'bpr_lock_pill_broken', 'bpr_lock_broken_unreadable', false, null]);
  assert.deepEqual(row(lock(true, NONE)), ['broken', 'bpr_lock_pill_broken', 'bpr_lock_broken_none', false, null]);
});

test('object lock: without the right to change it the form is disabled in every state and says why', () => {
  for (const s of [lock(false, NONE), lock(false, { available: true }), lock(true, { available: true }), lock(true, DOWN)]) {
    const v = lockView(s, false);
    assert.equal(v.disabled, true);
    assert.equal(v.disabledReason, 'rte_lock_readonly');
  }
});

test('object lock: switching on, a longer period and the stricter mode ask first; loosening does not', () => {
  const s = (enabled: boolean, mode: ObjectLockSettings['mode'], days: number): ObjectLockSettings => ({ enabled, mode, days });
  assert.deepEqual(lockRisks(s(false, 'GOVERNANCE', 30), s(true, 'GOVERNANCE', 30)), ['enable']);
  assert.deepEqual(lockRisks(s(false, 'GOVERNANCE', 30), s(true, 'COMPLIANCE', 30)), ['enable', 'compliance']);
  assert.deepEqual(lockRisks(s(true, 'GOVERNANCE', 30), s(true, 'GOVERNANCE', 31)), ['longer']);
  assert.deepEqual(lockRisks(s(true, 'GOVERNANCE', 30), s(true, 'COMPLIANCE', 30)), ['compliance']);
  assert.deepEqual(lockRisks(s(true, 'GOVERNANCE', 30), s(true, 'COMPLIANCE', 90)), ['longer', 'compliance']);
  assert.deepEqual(lockRisks(s(true, 'COMPLIANCE', 30), s(true, 'COMPLIANCE', 30)), []);
  assert.deepEqual(lockRisks(s(true, 'COMPLIANCE', 30), s(true, 'GOVERNANCE', 10)), []);
  assert.deepEqual(lockRisks(s(true, 'COMPLIANCE', 30), s(false, 'COMPLIANCE', 90)), [], 'switching off never asks');
  // a stored COMPLIANCE that was off counts as new
  assert.deepEqual(lockRisks(s(false, 'COMPLIANCE', 30), s(true, 'COMPLIANCE', 30)), ['enable', 'compliance']);
});

test('lock period: 1 to 3650 whole days', () => {
  assert.deepEqual([0, 1, 30, 3650, 3651, 1.5, NaN].map(lockDaysValid), [false, true, true, true, false, false, false]);
});

test('every text key the views name exists in German and English', () => {
  const states = [lock(false, NONE), lock(false, UNREADABLE), lock(false, { available: true }), lock(true, { available: true }), lock(true, { available: true }, 'COMPLIANCE'), lock(true, DOWN), lock(true, NONE)];
  const keys = states.flatMap((s) => { const v = lockView(s, true); return [v.pill.key, v.notice?.key, v.disabledReason]; })
    .concat((['env', 'derived', null] as const).flatMap((keySource) => { const v = encryptionView({ encrypted: keySource !== null, keySource }); return [v.pill, v.text, v.source, v.advice]; }))
    .filter((k): k is NonNullable<typeof k> => !!k);
  for (const k of keys) assert.ok(backupsDe[k as keyof typeof backupsDe] && backupsEn[k as keyof typeof backupsDe], k);
});
