import type { TranslationKey } from '../i18n/translations.ts';

/**
 * 10.13.1: the user-facing text of a failed POST /auth/sso/exchange — a
 * translation key, or the administrator's maintenance message as is. Server
 * error strings (English) are never shown.
 */
export function ssoExchangeError(body: Record<string, unknown>): { key: TranslationKey } | { text: string } {
  if (body['error'] === 'maintenance') {
    const msg = body['message'];
    return typeof msg === 'string' && msg.trim() ? { text: msg } : { key: 'auth_sso_err_maintenance' };
  }
  switch (body['code']) {
    case 'SSO_INVALID': return { key: 'auth_sso_err_invalid_state' };
    case 'RATE_LIMITED': return { key: 'auth_sso_err_rate_limited' };
    case 'PROTOCOL_DISABLED': return { key: 'auth_sso_err_webmail_disabled' };
    default: return { key: 'auth_sso_err_failed' };
  }
}
