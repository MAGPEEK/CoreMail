import { test } from 'node:test';
import assert from 'node:assert/strict';
import { totpSetupRestarts } from './totpSetup.ts';
import { translations } from '../i18n/translations.ts';

test('a replaced or missing setup restarts the wizard; a wrong code does not', () => {
  assert.equal(totpSetupRestarts('TOTP_SETUP_REPLACED'), true);
  assert.equal(totpSetupRestarts('TOTP_NO_SETUP'), true);
  assert.equal(totpSetupRestarts('TOTP_INVALID_CODE'), false);
  assert.equal(totpSetupRestarts(undefined), false);
});

test('the setup texts exist in German and English', () => {
  for (const lang of ['de', 'en'] as const) {
    const t = translations[lang] as Record<string, string>;
    for (const key of ['mfa_setup_title', 'mfa_setup_start', 'mfa_setup_codes_hint', 'mfa_setup_continue']) {
      assert.ok(t[key], `${lang}.${key}`);
    }
  }
});
