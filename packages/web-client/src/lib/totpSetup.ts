/**
 * 10.8.2: TOTP enrolment (Settings → Sicherheit) — what the confirmation step says
 * when the server refuses the code. Pure helpers (no React, no stores) so node:test
 * can load them; the texts live in i18n/translations.ts (keys totp_confirm_*).
 *
 *  - TOTP_INVALID_CODE (400): the code does not match the pending secret → check the
 *    device time and use the newest CoreMail entry; otherwise go back and rescan.
 *  - TOTP_SETUP_REPLACED / TOTP_NO_SETUP (409): the scanned QR code belongs to a setup
 *    that was replaced (a second start, another window) or nothing is pending → the
 *    wizard goes back to the start; the scanned entry must be deleted.
 *  - 429: too many requests in a short time — the code itself was not checked, the
 *    user must wait and must NOT start again (a new start replaces the scanned secret).
 */

export type TotpConfirmErrorKey =
  | 'totp_confirm_invalid'
  | 'totp_confirm_replaced'
  | 'totp_confirm_rate_limited';

export interface TotpConfirmFailure {
  /** Translation key of the message; null = show the server message as it is. */
  key: TotpConfirmErrorKey | null;
  /** true: the pending setup is gone — leave the wizard (back to "2FA einrichten"). */
  restart: boolean;
}

/** Maps the refusal of POST /auth/mfa/totp/confirm (error code + HTTP status) to the UI reaction. */
export function totpConfirmFailure(code: string | undefined, status: number | undefined): TotpConfirmFailure {
  if (code === 'TOTP_SETUP_REPLACED' || code === 'TOTP_NO_SETUP') return { key: 'totp_confirm_replaced', restart: true };
  if (status === 429 || code === 'RATE_LIMITED') return { key: 'totp_confirm_rate_limited', restart: false };
  // older servers answer 400 { error: 'Invalid TOTP code' } without a code
  if (code === 'TOTP_INVALID_CODE' || code === 'MFA_INVALID_CODE' || (status === 400 && !code)) {
    return { key: 'totp_confirm_invalid', restart: false };
  }
  return { key: null, restart: false };
}
