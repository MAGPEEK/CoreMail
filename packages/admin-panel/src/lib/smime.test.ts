import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translations } from '../i18n/translations.ts';
import { smimeDe, smimeEn } from '../i18n/ux/smime.ts';
import { exportPasswordProblem, fingerprintText, mailboxCertState, smimeErrorKey, type SmimeCert } from './smime.ts';

const cert = (patch: Partial<SmimeCert> = {}): SmimeCert => ({
  id: 'k1', fingerprint: 'ab01', addresses: ['a@example.test'], notBefore: '2026-01-01T00:00:00Z', notAfter: '2028-01-01T00:00:00Z',
  source: 'ISSUED', status: 'ACTIVE', exportedAt: null, ...patch,
});
const NOW = Date.parse('2027-01-01T00:00:00Z');

test('status line: valid, expired, withdrawn, none', () => {
  assert.equal(mailboxCertState({ active: cert(), earlier: [] }, NOW).kind, 'valid');
  assert.equal(mailboxCertState({ active: cert({ notAfter: '2026-06-01T00:00:00Z' }), earlier: [] }, NOW).kind, 'expired');
  assert.equal(mailboxCertState({ active: null, earlier: [cert({ status: 'REVOKED' })] }, NOW).kind, 'revoked');
  assert.equal(mailboxCertState({ active: null, earlier: [cert({ status: 'SUPERSEDED' })] }, NOW).kind, 'none');
  assert.equal(mailboxCertState({ active: null, earlier: [] }, NOW).kind, 'none');
});

test('fingerprint and export password', () => {
  assert.equal(fingerprintText('ab01ff'), 'AB:01:FF');
  assert.equal(exportPasswordProblem('short', 'short'), 'smime_err_weak_password');
  assert.equal(exportPasswordProblem('long-enough-pw', 'long-enough-px'), 'smime_password_mismatch');
  assert.equal(exportPasswordProblem('long-enough-pw', 'long-enough-pw'), null);
});

test('every admin error code of the contract has its own German and English text', () => {
  const codes = [
    'CA_EXISTS', 'NO_DOMAINS', 'NO_CA', 'NAME_MISMATCH', 'MFA_NOT_VERIFIED', 'OUT_OF_SCOPE', 'ADDRESS_NOT_COVERED',
    'MAILBOX_INACTIVE', 'ADDRESS_MISMATCH', 'CERT_NOT_USABLE', 'ALREADY_REVOKED', 'WEAK_PASSWORD', 'KEY_WIPED', 'KEY_ACTIVE',
    'P12_wrong-password', 'P12_UNREADABLE', 'P12_no-key', 'P12_TOO_LARGE',
  ];
  for (const code of codes) {
    const key = smimeErrorKey(code);
    assert.ok(key, code);
    assert.ok(translations.de[key] && translations.en[key], key);
  }
  assert.equal(smimeErrorKey('SOMETHING_ELSE'), undefined);
  assert.equal(smimeErrorKey('constructor'), undefined);
  assert.equal(smimeErrorKey(undefined), undefined);
});

test('German and English have the same keys and placeholders', () => {
  assert.deepEqual(Object.keys(smimeEn).sort(), Object.keys(smimeDe).sort());
  const marks = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
  for (const k of Object.keys(smimeDe) as Array<keyof typeof smimeDe>) assert.deepEqual(marks(smimeEn[k]), marks(smimeDe[k]), k);
});
