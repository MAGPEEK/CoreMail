import { test } from 'node:test';
import assert from 'node:assert/strict';
import { totpConfirmFailure } from './totpSetup.ts';
import { translations } from '../i18n/translations.ts';

test('a wrong code tells what to check (device time, newest entry, rescan) — also for older servers without a code', () => {
  assert.deepEqual(totpConfirmFailure('TOTP_INVALID_CODE', 400), { key: 'totp_confirm_invalid', restart: false });
  assert.deepEqual(totpConfirmFailure(undefined, 400), { key: 'totp_confirm_invalid', restart: false });
});

test('a replaced / missing setup leaves the wizard', () => {
  assert.deepEqual(totpConfirmFailure('TOTP_SETUP_REPLACED', 409), { key: 'totp_confirm_replaced', restart: true });
  assert.deepEqual(totpConfirmFailure('TOTP_NO_SETUP', 409), { key: 'totp_confirm_replaced', restart: true });
});

test('429 keeps the setup (a new start would replace the scanned secret)', () => {
  assert.deepEqual(totpConfirmFailure(undefined, 429), { key: 'totp_confirm_rate_limited', restart: false });
  assert.deepEqual(totpConfirmFailure('RATE_LIMITED', 429), { key: 'totp_confirm_rate_limited', restart: false });
});

test('other errors show the server message', () => {
  assert.deepEqual(totpConfirmFailure('REAUTH_FAILED', 403), { key: null, restart: false });
  assert.deepEqual(totpConfirmFailure(undefined, 500), { key: null, restart: false });
});

test('every TOTP enrolment text exists in DE/EN/ES/IT', () => {
  const keys = ['totp_confirm_invalid', 'totp_confirm_replaced', 'totp_confirm_rate_limited', 'totp_setup_replaced_pending'] as const;
  for (const lang of ['de', 'en', 'es', 'it'] as const) {
    for (const k of keys) assert.ok((translations[lang] as Record<string, string>)[k]?.length > 20, `${lang}.${k}`);
  }
  assert.notEqual(translations.es.totp_confirm_invalid, translations.en.totp_confirm_invalid, 'ES translated');
  assert.notEqual(translations.it.totp_confirm_invalid, translations.en.totp_confirm_invalid, 'IT translated');
});
