/**
 * Re-authentication for security-sensitive account changes (MFA setup/disable,
 * backup-code regeneration, WebAuthn registration): the request must carry the
 * current password, a fresh MFA code (TOTP or backup code) or — 10.6 — a
 * passkey assertion (`webauthnFlowId` from POST /auth/passkeys/reauth/options
 * + `webauthnResponse`, user verification required).
 * Failed attempts are limited per user (REAUTH_MAX_FAILURES per window).
 */
import { prisma } from '../prisma/index.js';
import { authenticatePassword } from './login-service.js';
import { verifyUserTotp } from './totp.js';
import { consumeBackupCode } from './backup-codes.js';
import { incrWithTtl, releaseSlot } from './redis.js';

const FAIL_PREFIX = 'auth:reauth:fail:';
export const REAUTH_MAX_FAILURES = 10;
const WINDOW = 15 * 60;

export interface ReauthInput {
  currentPassword?: unknown;
  mfaCode?: unknown;
  /** 10.6: passkey re-authentication. */
  webauthnFlowId?: unknown;
  webauthnResponse?: unknown;
}

export type ReauthResult = 'ok' | 'missing' | 'invalid' | 'locked';

/** 10.6: (userId, flowId, response, action) → valid passkey assertion of this user for that action. */
export type ReauthWebAuthnVerifier = (userId: string, flowId: unknown, response: unknown, action?: string) => Promise<boolean>;
let webauthnVerifier: ReauthWebAuthnVerifier | null = null;

/**
 * Registered by @coremail/storage/auth/webauthn on import — services that do
 * not load the WebAuthn library refuse passkey re-authentication ('invalid').
 */
export function registerReauthWebAuthnVerifier(fn: ReauthWebAuthnVerifier | null): void {
  webauthnVerifier = fn;
}

/** `action`: a passkey assertion must have been started for exactly this action (none for most callers). */
export async function verifyReauth(userId: string, input: ReauthInput, action?: string): Promise<ReauthResult> {
  const password = typeof input.currentPassword === 'string' ? input.currentPassword : '';
  const code = typeof input.mfaCode === 'string' ? input.mfaCode.trim() : '';
  const withPasskey = input.webauthnResponse !== undefined && input.webauthnResponse !== null;
  if (!password && !code && !withPasskey) return 'missing';

  const failKey = `${FAIL_PREFIX}${userId}`;
  // 10.9.6: counted before the check (concurrent guesses cannot all pass); a success gives its slot back
  if ((await incrWithTtl(failKey, WINDOW)) > REAUTH_MAX_FAILURES) {
    await releaseSlot(failKey); // a refused attempt is not a failure
    return 'locked';
  }

  let ok = false;
  try {
  if (withPasskey) {
    ok = webauthnVerifier ? await webauthnVerifier(userId, input.webauthnFlowId, input.webauthnResponse, action).catch(() => false) : false;
  } else if (password) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, passwordLoginDisabled: true } });
    // 10.6: a passkey-only account cannot confirm with its (disabled) password
    if (user && user.passwordLoginDisabled !== true) ok = (await authenticatePassword(user.email, password))?.id === userId;
  } else if (/^\d{6}$/.test(code)) {
    ok = await verifyUserTotp(userId, code);
  } else {
    ok = await consumeBackupCode(userId, code);
  }
  } catch (err) {
    await releaseSlot(failKey); // 10.9.7: an error is no verdict — the slot is not a failure
    throw err;
  }

  if (!ok) return 'invalid';
  await releaseSlot(failKey);
  return 'ok';
}

/**
 * HTTP mapping of a failed re-auth. 403, never 401: the caller's session is
 * valid, only the confirmation was missing or wrong. A 401 made the frontends
 * refresh the token, re-send the request (a second counted failure) and log out.
 */
export function reauthErrorBody(r: Exclude<ReauthResult, 'ok'>): { status: number; body: Record<string, unknown> } {
  switch (r) {
    case 'missing': return { status: 403, body: { error: 'Re-authentication required (currentPassword, mfaCode or a passkey)', code: 'REAUTH_REQUIRED' } };
    case 'invalid': return { status: 403, body: { error: 'Re-authentication failed', code: 'REAUTH_FAILED' } };
    case 'locked': return { status: 429, body: { error: 'Too many failed re-authentication attempts', code: 'REAUTH_LOCKED' } };
  }
}
