/**
 * The single web/API login service (v7.0.0) — used by POST /auth/login and
 * POST /auth/mfa/verify in the api-gateway and (delegated) the auth-service.
 *
 * Steps: lockout check → first factor (local password, then registered external
 * authenticators such as LDAP/OIDC) → active check → maintenance mode
 * (admins exempt) → MFA decision (challenge) → session issue.
 *
 * v8.1: brute-force protection shares the Redis per-account / per-IP counters
 * of the mail protocols (mail-auth.ts → sharedLoginLockout): every failed
 * password AND every failed MFA code counts; a locked account or IP gets 429
 * ACCOUNT_LOCKED before any password work (same answer for unknown accounts —
 * no enumeration, and `mfaRequired` is only ever returned after this check).
 * Only a completed login (tokens issued) resets the account counter; a correct
 * password that leads to an MFA challenge does not.
 * 10.8: on top of that a growing wait time per (account, client IP) pair after
 * a few failures (sharedLoginLockout('web') → scope 'delay'): 429
 * LOGIN_THROTTLED with Retry-After, also before any password / MFA work; the
 * refused attempt is not counted. Locks keep priority (ACCOUNT_LOCKED).
 *
 * Extension point: `registerAuthenticator()` adds an external first-factor step
 * (LDAP, SSO, …). Steps run in registration order after the local password
 * check failed (or the user has no local password). A step returns the CoreMail
 * userId it authenticated, or null.
 */
import { createLogger, hashPassword, verifyPassword } from '@coremail/core';
import { prisma } from '../prisma/index.js';
import { maintenanceBlock } from './policy.js';
import { protocolDisabledBody, webLoginBlocked } from './web-access.js';
import { issueSession, type ClientInfo, type TokenPair } from './sessions.js';
import {
  MFA_MAX_ATTEMPTS, claimMfaAttempt, claimMfaIpAttempt, consumeMfaChallenge, createMfaChallenge, getMfaChallenge, releaseMfaIpAttempt,
  type MfaChallengeData, type MfaMethod,
} from './mfa-challenge.js';
import { verifyUserTotp } from './totp.js';
import { consumeBackupCode } from './backup-codes.js';
import { sharedLoginLockout } from '../mail-auth.js';
import { safeAccountLabel } from '../mail-auth-core.js';
import { loadUserMfaPolicy } from './mfa-policy.js';
import { checkTrustedDevice, issueTrustedDevice, type DeviceSurface } from './trusted-devices.js';
import { getAuthFactors } from './factors.js';

const log = createLogger('auth:login');

// ── Extension point ───────────────────────────────────────────────────────────

export interface AuthenticatorUser {
  id: string;
  email: string;
  authSource: string;
  active: boolean;
  hasLocalPassword: boolean;
}

export interface ExternalAuthenticator {
  /** Unique name, also used as the `source` of the login (e.g. 'ldap', 'oidc'). */
  name: string;
  /**
   * Verify the credentials. `user` is the CoreMail user with that email, if
   * any (a step may provision users itself). Return the authenticated userId
   * or null. Throwing counts as "not authenticated" — except an
   * AuthenticatorUnavailableError (10.12.1): the backend could not decide, the
   * login fails without counting a failure.
   */
  authenticate(email: string, password: string, user: AuthenticatorUser | null): Promise<{ userId: string } | null>;
}

/**
 * 10.12.1: thrown by an authenticator whose backend cannot decide (directory
 * unreachable, bind error other than invalid credentials). Not a wrong
 * password: authenticatePassword() rethrows it, login() answers `unavailable`
 * and counts no failure. Recognised by its flag (isAuthenticatorUnavailable),
 * not by `instanceof` — packages may load separate copies of this module.
 */
export class AuthenticatorUnavailableError extends Error {
  readonly authenticatorUnavailable = true;
  constructor(name: string) {
    super(`${name}: the directory is temporarily unavailable`);
    this.name = 'AuthenticatorUnavailableError';
  }
}

export function isAuthenticatorUnavailable(err: unknown): boolean {
  return (err as { authenticatorUnavailable?: unknown } | null)?.authenticatorUnavailable === true;
}

const authenticators: ExternalAuthenticator[] = [];

export function registerAuthenticator(a: ExternalAuthenticator): void {
  const idx = authenticators.findIndex((x) => x.name === a.name);
  if (idx >= 0) authenticators[idx] = a;
  else authenticators.push(a);
}

export function unregisterAuthenticator(name: string): void {
  const idx = authenticators.findIndex((x) => x.name === name);
  if (idx >= 0) authenticators.splice(idx, 1);
}

export function listAuthenticators(): string[] {
  return authenticators.map((a) => a.name);
}

// ── First factor ──────────────────────────────────────────────────────────────

let dummyHash: Promise<string> | null = null;
/** Burns the same bcrypt work for unknown users / users without a local password. */
async function dummyVerify(password: string): Promise<void> {
  dummyHash ??= hashPassword(`dummy-${Math.random()}`);
  await verifyPassword(password, await dummyHash).catch(() => false);
}

const userSelect = {
  id: true, email: true, role: true, domainId: true, active: true, passwordHash: true, authSource: true,
} as const;

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: string;
  domainId: string;
  source: string;
}

/**
 * Verifies email + password against the local hash and the registered
 * authenticators. Returns the active user or null (never reveals why).
 * 10.12.1: throws an AuthenticatorUnavailableError when no step accepted the
 * password and one of them could not decide (no verdict — not a failure).
 */
export async function authenticatePassword(email: string, password: string): Promise<AuthenticatedUser | null> {
  const normalized = email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email: normalized }, select: userSelect });

  if (user?.passwordHash) {
    const ok = await verifyPassword(password, user.passwordHash).catch(() => false);
    if (ok) {
      if (!user.active) return null;
      return { id: user.id, email: user.email, role: user.role, domainId: user.domainId, source: 'local' };
    }
  } else {
    await dummyVerify(password);
  }

  if (user && !user.active) return null;
  let unavailable: unknown = null;
  for (const step of authenticators) {
    let r: { userId: string } | null = null;
    try {
      r = await step.authenticate(normalized, password, user
        ? { id: user.id, email: user.email, authSource: user.authSource, active: user.active, hasLocalPassword: !!user.passwordHash }
        : null);
    } catch (err) {
      if (isAuthenticatorUnavailable(err)) unavailable = err;
      log.warn({ err, step: step.name }, 'Authenticator step failed');
    }
    if (!r) continue;
    const u = await prisma.user.findUnique({ where: { id: r.userId }, select: userSelect });
    if (u?.active) return { id: u.id, email: u.email, role: u.role, domainId: u.domainId, source: step.name };
    return null;
  }
  if (unavailable) throw unavailable;
  return null;
}

// ── MFA decision ──────────────────────────────────────────────────────────────

export interface MfaState {
  enabled: boolean;
  totp: boolean;
  /** Any WebAuthn credential (passkey or security key) — usable as second factor. */
  webauthn: boolean;
  backupCodes: number;
}

/** 10.6: from the central factor helper (factors.ts) — passkeys count as a second factor. */
export async function getMfaState(userId: string): Promise<MfaState> {
  const f = await getAuthFactors(userId);
  return { enabled: f.enrolled, totp: f.totp, webauthn: f.webauthn > 0, backupCodes: f.backupCodes };
}

// ── Outcomes ──────────────────────────────────────────────────────────────────

/** 10.6: a remembered device issued by completeMfaLogin (the router sets the cookie). */
export interface TrustedDeviceGrant {
  surface: DeviceSurface;
  token: string;
  maxAgeSec: number;
}

export type LoginOutcome =
  | { kind: 'tokens'; tokens: TokenPair; userId: string; source: string; trustedDevice?: TrustedDeviceGrant }
  | {
    kind: 'mfa'; challengeToken: string; method: MfaChallengeData['method']; methods: MfaMethod[]; userId: string;
    /** 10.6: days the browser may be remembered after this MFA step (0 = not offered). */
    rememberDays?: number;
  }
  | { kind: 'invalid' }
  | { kind: 'locked'; retryAfterSec: number }
  /** 10.8: the (account, IP) pair has to wait after recent failures — not a lock. */
  | { kind: 'throttled'; retryAfterSec: number }
  | { kind: 'maintenance'; message: string }
  | { kind: 'mfa_failed'; exhausted: boolean }
  /** 10.14.0: the challenge is gone (expired after 10 min, already used) — not a failed code. */
  | { kind: 'mfa_expired' }
  | { kind: 'mfa_ip_blocked' }
  /** 9.4: correct credentials, but Webmail is off for the account (web-access.ts). */
  | { kind: 'protocol_disabled' }
  /** 10.6: correct password of a passkey-only account (User.passwordLoginDisabled). */
  | { kind: 'password_login_disabled' }
  /** 10.12.1: a directory backend could not decide (outage) — no failure counted. */
  | { kind: 'unavailable' };

/** HTTP mapping shared by every router that exposes the login service. */
export function loginOutcomeToHttp(o: LoginOutcome): { status: number; body: Record<string, unknown>; headers?: Record<string, string> } {
  switch (o.kind) {
    case 'tokens': return { status: 200, body: { ...o.tokens } };
    case 'mfa': return {
      status: 200,
      body: {
        mfaRequired: true, challengeToken: o.challengeToken, method: o.method, methods: o.methods,
        // 10.6: the MFA step may offer "Auf diesem Gerät für N Tage nicht mehr fragen"
        ...(o.rememberDays && o.rememberDays > 0 ? { rememberDevice: { days: o.rememberDays } } : {}),
      },
    };
    // 10.14.0: `code` for the frontends' German text; the English `error` stays for API clients
    case 'invalid': return { status: 401, body: { error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' } };
    case 'locked': return {
      status: 429,
      body: { error: 'Too many failed login attempts. Please try again later.', code: 'ACCOUNT_LOCKED', retryAfter: o.retryAfterSec },
      headers: { 'Retry-After': String(Math.max(1, o.retryAfterSec)) },
    };
    case 'throttled': return {
      status: 429,
      body: { error: 'Please wait before trying again.', code: 'LOGIN_THROTTLED', retryAfter: o.retryAfterSec },
      headers: { 'Retry-After': String(Math.max(1, o.retryAfterSec)) },
    };
    case 'maintenance': return { status: 503, body: { error: 'maintenance', message: o.message } };
    case 'unavailable': return {
      status: 503,
      body: { error: 'Sign-in is temporarily unavailable. Please try again later.', code: 'LOGIN_UNAVAILABLE' },
      headers: { 'Retry-After': '30' },
    };
    case 'mfa_failed': return o.exhausted
      ? { status: 401, body: { error: 'Too many failed attempts — please log in again', code: 'MFA_CHALLENGE_EXHAUSTED' } }
      : { status: 401, body: { error: 'MFA verification failed', code: 'MFA_INVALID_CODE' } };
    case 'mfa_expired': return {
      status: 401, body: { error: 'The sign-in step expired — please sign in again', code: 'MFA_CHALLENGE_EXPIRED' },
    };
    case 'mfa_ip_blocked': return {
      status: 429, body: { error: 'Too many failed MFA attempts. Please try again later.', code: 'MFA_IP_BLOCKED' },
    };
    case 'protocol_disabled': return { status: 403, body: protocolDisabledBody('webmail') };
    case 'password_login_disabled': return {
      status: 403,
      body: { error: 'This account signs in with a passkey only', code: 'PASSWORD_LOGIN_DISABLED' },
    };
  }
}

/** "Gerät merken" days of an account for this client (0 = not offered: no browser surface, policy off, DB error). */
async function rememberDaysFor(userId: string, surface: DeviceSurface | null | undefined): Promise<number> {
  if (!surface) return 0;
  try {
    return (await loadUserMfaPolicy(userId))?.rememberDays ?? 0;
  } catch (err) {
    log.warn({ err, userId }, 'MFA policy not readable — device remembering not offered');
    return 0;
  }
}

export interface LoginOptions {
  /** 10.6: raw token of the request's remembered-device cookie (readTrustedDeviceCookie). */
  trustedDeviceToken?: string | null | undefined;
}

/** POST /auth/login */
export async function login(email: string, password: string, client: ClientInfo, opts: LoginOptions = {}): Promise<LoginOutcome> {
  const normalized = email.trim().toLowerCase();
  const lockout = sharedLoginLockout();
  // 10.5 review: an unverified forwarded IP is counted, never escalated or learned
  const hints = { ipTrusted: client.ipTrusted !== false };
  // 10.9.6: the attempt is counted before the password work; every exit below hands the claim back
  const lock = await lockout.attempt(normalized, client.ip, hints);
  const release = () => lockout.release(normalized, client.ip, lock.claim);
  if (lock.locked) {
    if (lock.scope === 'delay') {
      log.warn({ email: safeAccountLabel(normalized), ip: client.ip, retryAfterSec: lock.retryAfterSec }, 'Login refused — wait time after failed attempts');
      return { kind: 'throttled', retryAfterSec: lock.retryAfterSec };
    }
    log.warn({ email: safeAccountLabel(normalized), ip: client.ip, scope: lock.scope }, 'Login refused — locked out');
    return { kind: 'locked', retryAfterSec: lock.retryAfterSec };
  }

  // 10.9.7: a DB error during the check hands the claim back (no verdict, no failure)
  const user = await authenticatePassword(normalized, password).catch(async (err: unknown) => {
    await release();
    if (isAuthenticatorUnavailable(err)) return 'unavailable' as const; // 10.12.1: no verdict, no failure
    throw err;
  });
  if (user === 'unavailable') {
    log.warn({ email: safeAccountLabel(normalized), ip: client.ip }, 'Login refused — directory temporarily unavailable');
    return { kind: 'unavailable' };
  }
  if (!user) {
    await lockout.fail(normalized, client.ip, hints, lock.claim);
    log.warn({ email: safeAccountLabel(normalized), ip: client.ip }, 'Login failed');
    return { kind: 'invalid' };
  }

  // 10.6: passkey-only account — refused only now, after the password was verified (no oracle)
  const flags = await prisma.user.findUnique({ where: { id: user.id }, select: { passwordLoginDisabled: true } });
  if (flags?.passwordLoginDisabled === true) {
    await release();
    log.info({ userId: user.id }, 'Login refused — password sign-in is disabled for this passkey-only account');
    return { kind: 'password_login_disabled' };
  }

  const blocked = await maintenanceBlock(user.role);
  if (blocked) {
    await release();
    log.info({ userId: user.id }, 'Login blocked — maintenance mode active');
    return { kind: 'maintenance', message: blocked };
  }
  // 9.4: only after the password was verified (a wrong one stays `invalid`).
  if (await webLoginBlocked(user, client.surface)) {
    await release();
    log.info({ userId: user.id, surface: client.surface }, 'Login refused — Webmail is disabled for this account');
    return { kind: 'protocol_disabled' };
  }

  const mfa = await getMfaState(user.id);
  if (mfa.enabled) {
    const rememberDays = await rememberDaysFor(user.id, client.deviceSurface);
    // 10.6: a remembered browser of THIS account and surface skips the challenge
    if (rememberDays > 0 && client.deviceSurface && opts.trustedDeviceToken) {
      const deviceId = await checkTrustedDevice(opts.trustedDeviceToken, user.id, client.deviceSurface, rememberDays)
        .catch((err: unknown) => { log.warn({ err, userId: user.id }, 'Remembered-device check failed'); return null; });
      if (deviceId) {
        const tokens = await issueSession(user, { ...client, mfaVerified: true });
        await lockout.success(normalized, client.ip, { ...hints, admin: user.role !== 'USER' }, lock.claim);
        log.info({ userId: user.id, deviceId, surface: client.deviceSurface }, 'Login successful — MFA step skipped (remembered device)');
        return { kind: 'tokens', tokens, userId: user.id, source: 'trusted-device' };
      }
    }
    const method = mfa.webauthn ? 'webauthn' : 'totp';
    const methods: MfaMethod[] = [];
    if (mfa.webauthn) methods.push('webauthn');
    if (mfa.totp) methods.push('totp');
    if (mfa.backupCodes > 0) methods.push('backup_code');
    const challengeToken = await createMfaChallenge(user.id, method, methods);
    await release(); // a correct password before MFA neither fails nor resets the account counter
    log.info({ userId: user.id, method }, 'MFA challenge issued');
    return { kind: 'mfa', challengeToken, method, methods, userId: user.id, ...(rememberDays > 0 ? { rememberDays } : {}) };
  }

  const tokens = await issueSession(user, { ...client, mfaVerified: false });
  // 10.5: with the client IP the network becomes "known" for the account (known-client exception)
  await lockout.success(normalized, client.ip, { ...hints, admin: user.role !== 'USER' }, lock.claim);
  log.info({ userId: user.id, source: user.source }, 'Login successful');
  return { kind: 'tokens', tokens, userId: user.id, source: user.source };
}

export interface MfaVerifyInput {
  challengeToken: string;
  /** 6-digit TOTP code or a backup code (XXXX-XXXX / XXXXXXXX). */
  code?: string;
  /** Deprecated alias of `code` for backup codes. */
  backupCode?: string;
  webauthnResponse?: unknown;
  /** 10.6: "Auf diesem Gerät nicht mehr fragen" — honoured only when the policy allows it for a browser surface. */
  rememberDevice?: boolean;
}

export type WebAuthnVerifier = (userId: string, response: unknown, challengeToken: string) => Promise<boolean>;

/** POST /auth/mfa/verify */
export async function completeMfaLogin(
  input: MfaVerifyInput,
  client: ClientInfo,
  opts: { verifyWebAuthn?: WebAuthnVerifier } = {},
): Promise<LoginOutcome> {
  // 10.9.6: every limit is counted BEFORE the code is checked (concurrent guesses
  // cannot all pass a check); exits without a verdict hand the slots back.
  if (!(await claimMfaIpAttempt(client.ip))) {
    log.warn({ ip: client.ip }, 'MFA verify blocked — too many failures from this IP');
    return { kind: 'mfa_ip_blocked' };
  }
  const challenge = await getMfaChallenge(input.challengeToken);
  if (!challenge) {
    // 10.14.0: expired or already used — not a failure (tokens are 256-bit random, guessing one is no attack)
    await releaseMfaIpAttempt(client.ip);
    return { kind: 'mfa_expired' };
  }

  // v8.1: the shared account lockout also covers the second factor.
  const owner = await prisma.user.findUnique({ where: { id: challenge.userId }, select: { email: true } });
  const lockEmail = owner?.email.toLowerCase() ?? `user:${challenge.userId}`;
  const lockout = sharedLoginLockout();
  const hints = { ipTrusted: client.ipTrusted !== false };
  const lock = await lockout.attempt(lockEmail, client.ip, hints);
  const release = () => Promise.all([releaseMfaIpAttempt(client.ip), lockout.release(lockEmail, client.ip, lock.claim)]);
  if (lock.locked) {
    await releaseMfaIpAttempt(client.ip);
    if (lock.scope === 'delay') {
      log.warn({ userId: challenge.userId, ip: client.ip, retryAfterSec: lock.retryAfterSec }, 'MFA verify refused — wait time after failed attempts');
      return { kind: 'throttled', retryAfterSec: lock.retryAfterSec };
    }
    log.warn({ userId: challenge.userId, ip: client.ip, scope: lock.scope }, 'MFA verify refused — locked out');
    return { kind: 'locked', retryAfterSec: lock.retryAfterSec };
  }

  // 10.14.0: refusals that do not depend on the code come first — a refused login
  // must not burn a backup code, a TOTP step or a challenge attempt
  const user = await prisma.user.findUnique({
    where: { id: challenge.userId },
    select: { id: true, email: true, role: true, domainId: true, active: true },
  });
  if (!user?.active) { await release(); return { kind: 'invalid' }; }
  const blocked = await maintenanceBlock(user.role);
  if (blocked) { await release(); return { kind: 'maintenance', message: blocked }; }
  if (await webLoginBlocked(user, client.surface)) { await release(); return { kind: 'protocol_disabled' }; }

  const attemptNo = await claimMfaAttempt(input.challengeToken);
  if (attemptNo > MFA_MAX_ATTEMPTS) {
    await consumeMfaChallenge(input.challengeToken);
    await release();
    return { kind: 'mfa_failed', exhausted: true };
  }

  const code = (input.code ?? input.backupCode ?? '').trim();
  let verified = false;
  if (input.webauthnResponse !== undefined && input.webauthnResponse !== null) {
    if (opts.verifyWebAuthn && challenge.methods.includes('webauthn')) {
      verified = await opts.verifyWebAuthn(challenge.userId, input.webauthnResponse, input.challengeToken).catch(() => false);
    }
  } else if (/^\d{6}$/.test(code)) {
    verified = await verifyUserTotp(challenge.userId, code);
  } else if (code) {
    verified = await consumeBackupCode(challenge.userId, code);
    if (verified) log.warn({ userId: challenge.userId }, 'Backup code used for login');
  }

  if (!verified) {
    const exhausted = attemptNo >= MFA_MAX_ATTEMPTS;
    if (exhausted) await consumeMfaChallenge(input.challengeToken);
    await lockout.fail(lockEmail, client.ip, hints, lock.claim);
    log.warn({ userId: challenge.userId, ip: client.ip, exhausted }, 'MFA verification failed');
    return { kind: 'mfa_failed', exhausted };
  }
  // a concurrent request completed this challenge first
  if (!(await consumeMfaChallenge(input.challengeToken))) { await release(); return { kind: 'mfa_expired' }; }

  const tokens = await issueSession(user, { ...client, mfaVerified: true });
  await releaseMfaIpAttempt(client.ip);
  await lockout.success(lockEmail, client.ip, { ...hints, admin: user.role !== 'USER' }, lock.claim);
  log.info({ userId: user.id }, 'MFA verified — login complete');
  // 10.6: remember this browser when asked and allowed (never fails the login)
  let trustedDevice: TrustedDeviceGrant | undefined;
  if (input.rememberDevice === true && client.deviceSurface) {
    const days = await rememberDaysFor(user.id, client.deviceSurface);
    if (days > 0) {
      try {
        const d = await issueTrustedDevice(user.id, client.deviceSurface, days, client);
        trustedDevice = { surface: client.deviceSurface, token: d.token, maxAgeSec: d.maxAgeSec };
      } catch (err) {
        log.warn({ err, userId: user.id }, 'Could not remember the device');
      }
    }
  }
  return { kind: 'tokens', tokens, userId: user.id, source: 'mfa', ...(trustedDevice ? { trustedDevice } : {}) };
}
