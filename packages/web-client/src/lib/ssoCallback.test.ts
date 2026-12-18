import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ssoExchangeError } from './ssoCallback.ts';

test('10.14.0 SSO exchange errors map to translated texts, never the raw server string', () => {
  assert.deepEqual(ssoExchangeError({ error: 'SSO login expired or invalid — please try again', code: 'SSO_INVALID' }), { key: 'auth_sso_err_invalid_state' });
  assert.deepEqual(ssoExchangeError({ error: 'Too many SSO attempts.', code: 'RATE_LIMITED' }), { key: 'auth_sso_err_rate_limited' });
  assert.deepEqual(ssoExchangeError({ error: 'webmail access is disabled for this account', code: 'PROTOCOL_DISABLED' }), { key: 'auth_sso_err_webmail_disabled' });
  assert.deepEqual(ssoExchangeError({ error: 'Internal server error' }), { key: 'auth_sso_err_failed' });
  assert.deepEqual(ssoExchangeError({}), { key: 'auth_sso_err_failed' });
  // maintenance: the administrator's message, else the generic text
  assert.deepEqual(ssoExchangeError({ error: 'maintenance', message: 'Wartung bis 18 Uhr' }), { text: 'Wartung bis 18 Uhr' });
  assert.deepEqual(ssoExchangeError({ error: 'maintenance', message: ' ' }), { key: 'auth_sso_err_maintenance' });
});
