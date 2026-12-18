/**
 * 10.14.0: Settings → Sicherheit — how an MFA change (TOTP on/off, backup codes,
 * security key) may be confirmed. The server (verifyReauth) takes the password,
 * an authenticator/backup code or a passkey assertion; offering only the password
 * locked out passkey-only accounts and accounts whose directory is down.
 * Pure helpers (no React, no stores) so node:test can load them.
 */

/** Body fields of a re-authentication (spread into the request body). */
export type ReauthBody =
  | { currentPassword: string }
  | { mfaCode: string }
  | { webauthnFlowId: string; webauthnResponse: unknown };

export interface ReauthChoices {
  /** false for a passkey-only account (its password is refused). */
  password: boolean;
  /** an authenticator code or a backup code is left */
  mfaCode: boolean;
  /** a passkey (not a second-factor-only security key) can confirm */
  passkey: boolean;
}

export function reauthChoices(
  status: { totpEnabled?: boolean; backupCodesCount?: number; passkeyCount?: number } | undefined,
  passwordLoginDisabled: boolean | undefined,
  webauthn: boolean,
): ReauthChoices {
  return {
    password: passwordLoginDisabled !== true,
    mfaCode: status?.totpEnabled === true || (status?.backupCodesCount ?? 0) > 0,
    passkey: webauthn && (status?.passkeyCount ?? 0) > 0,
  };
}

/** Body of a typed secret (PasswordPromptDialog kind 'password' | 'mfa'). */
export function reauthBodyOf(secret: string, kind: 'password' | 'mfa'): ReauthBody {
  return kind === 'mfa' ? { mfaCode: secret } : { currentPassword: secret };
}

/**
 * Only a password can be sent twice: a TOTP code is replay-protected, a backup
 * code and a passkey flow are single-use. The TOTP wizard reuses the setup's
 * confirmation for the backup codes only then; otherwise it asks again.
 */
export function reusableReauth(r: ReauthBody | null): ReauthBody | null {
  return r && 'currentPassword' in r ? r : null;
}
