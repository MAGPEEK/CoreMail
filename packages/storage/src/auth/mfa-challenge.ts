/**
 * MFA login challenges (Redis). A challenge is created after a successful
 * first factor and consumed by exactly one successful /auth/mfa/verify.
 * Limits: MAX_ATTEMPTS failed codes per challenge (then it is deleted) and
 * MAX_IP_FAILURES failed verifications per client IP per IP_WINDOW.
 */
import { randomBytes } from 'node:crypto';
import { authRedis, incrWithTtl, releaseSlot } from './redis.js';

export const MFA_CHALLENGE_TTL = 10 * 60;
export const MFA_CHALLENGE_PREFIX = 'auth:mfa:challenge:';
const ATTEMPTS_PREFIX = 'auth:mfa:attempts:';
const IP_PREFIX = 'auth:mfa:ipfail:';
export const MFA_MAX_ATTEMPTS = 5;
export const MFA_MAX_IP_FAILURES = 20;
const IP_WINDOW = 15 * 60;

export type MfaMethod = 'totp' | 'webauthn' | 'backup_code';

export interface MfaChallengeData {
  userId: string;
  /** Primary method (kept for the existing frontends). */
  method: 'totp' | 'webauthn';
  /** All methods accepted for this challenge. */
  methods: MfaMethod[];
  createdAt: number;
}

export async function createMfaChallenge(
  userId: string,
  method: MfaChallengeData['method'],
  methods: MfaMethod[],
): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const data: MfaChallengeData = { userId, method, methods, createdAt: Date.now() };
  await authRedis().setex(`${MFA_CHALLENGE_PREFIX}${token}`, MFA_CHALLENGE_TTL, JSON.stringify(data));
  return token;
}

export async function getMfaChallenge(token: string): Promise<MfaChallengeData | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const raw = await authRedis().get(`${MFA_CHALLENGE_PREFIX}${token}`);
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Partial<MfaChallengeData>;
    if (typeof d.userId !== 'string') return null;
    return {
      userId: d.userId,
      method: d.method === 'webauthn' ? 'webauthn' : 'totp',
      methods: Array.isArray(d.methods) ? d.methods : [d.method === 'webauthn' ? 'webauthn' : 'totp', 'backup_code'],
      createdAt: d.createdAt ?? 0,
    };
  } catch {
    return null;
  }
}

/** Deletes the challenge. Returns true only for the caller that deleted it. */
export async function consumeMfaChallenge(token: string): Promise<boolean> {
  // 10.9.6: the attempt counter stays until its TTL — deleting it would hand in-flight guesses a fresh budget
  return (await authRedis().del(`${MFA_CHALLENGE_PREFIX}${token}`)) === 1;
}

/**
 * 10.9.6: the limits are counted BEFORE a code is checked, then compared — a
 * check-then-count let hundreds of concurrent guesses all see "under the limit".
 *
 * Counts one MFA attempt of a client IP; false = the IP used up its budget
 * (MFA_MAX_IP_FAILURES per IP_WINDOW). Give the slot back with
 * releaseMfaIpAttempt when the attempt did not fail (success, no verdict).
 */
export async function claimMfaIpAttempt(ip: string): Promise<boolean> {
  if ((await incrWithTtl(`${IP_PREFIX}${ip}`, IP_WINDOW)) <= MFA_MAX_IP_FAILURES) return true;
  await releaseMfaIpAttempt(ip); // a refused attempt is not a failure
  return false;
}

export async function releaseMfaIpAttempt(ip: string): Promise<void> {
  await releaseSlot(`${IP_PREFIX}${ip}`);
}

/**
 * 10.9.6: counts one code attempt of a challenge before the code is checked.
 * Returns the attempt number: above MFA_MAX_ATTEMPTS the attempt must be
 * refused; a failed attempt numbered MFA_MAX_ATTEMPTS exhausts the challenge.
 */
export async function claimMfaAttempt(token: string): Promise<number> {
  return incrWithTtl(`${ATTEMPTS_PREFIX}${token}`, MFA_CHALLENGE_TTL);
}
