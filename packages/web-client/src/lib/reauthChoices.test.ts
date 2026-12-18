import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reauthBodyOf, reauthChoices, reusableReauth } from './reauthChoices.ts';

test('a password account without factors confirms with the password only', () => {
  assert.deepEqual(reauthChoices({ totpEnabled: false, backupCodesCount: 0, passkeyCount: 0 }, false, true),
    { password: true, mfaCode: false, passkey: false });
});

test('a passkey-only account gets no password field, but its passkey (and codes when left)', () => {
  assert.deepEqual(reauthChoices({ totpEnabled: false, backupCodesCount: 0, passkeyCount: 1 }, true, true),
    { password: false, mfaCode: false, passkey: true });
  assert.deepEqual(reauthChoices({ totpEnabled: false, backupCodesCount: 3, passkeyCount: 1 }, true, true).mfaCode, true);
});

test('TOTP or remaining backup codes offer the code; no WebAuthn in the browser → no passkey', () => {
  assert.equal(reauthChoices({ totpEnabled: true, backupCodesCount: 0 }, false, true).mfaCode, true);
  assert.equal(reauthChoices({ totpEnabled: false, backupCodesCount: 0, passkeyCount: 2 }, false, false).passkey, false);
  assert.deepEqual(reauthChoices(undefined, undefined, true), { password: true, mfaCode: false, passkey: false });
});

test('bodies: password → currentPassword, code → mfaCode; only a password is reused', () => {
  assert.deepEqual(reauthBodyOf('pw', 'password'), { currentPassword: 'pw' });
  assert.deepEqual(reauthBodyOf('123456', 'mfa'), { mfaCode: '123456' });
  assert.deepEqual(reusableReauth({ currentPassword: 'pw' }), { currentPassword: 'pw' });
  assert.equal(reusableReauth({ mfaCode: '123456' }), null);
  assert.equal(reusableReauth({ webauthnFlowId: 'f', webauthnResponse: {} }), null);
  assert.equal(reusableReauth(null), null);
});
