/**
 * 10.13.1: TOTP setup on the BCP MFA page — after which refusals of
 * POST /auth/mfa/totp/confirm the wizard goes back to the start: the scanned QR
 * code belongs to a setup that was replaced (TOTP_SETUP_REPLACED) or nothing is
 * pending any more (TOTP_NO_SETUP). A wrong code (TOTP_INVALID_CODE) stays on the
 * code step. Same rules as the webmail (web-client lib/totpSetup.ts).
 */
export function totpSetupRestarts(code: string | undefined): boolean {
  return code === 'TOTP_SETUP_REPLACED' || code === 'TOTP_NO_SETUP';
}
