/**
 * 10.8: wait time after failed sign-ins — the server answers 429
 * `{ code: 'LOGIN_THROTTLED', retryAfter: <s> }` (password and MFA step); the
 * login pages count the seconds down and keep the submit button disabled.
 * Pure helpers (no React, no stores) so node:test can load them.
 */

export const LOGIN_THROTTLED = 'LOGIN_THROTTLED';

/**
 * Seconds to wait when `err` is a LOGIN_THROTTLED error (ApiError with
 * `retryAfterSec`), else 0. At least 1 s, at most 1 h.
 */
export function throttleSecondsOf(err: unknown): number {
  if (!err || typeof err !== 'object') return 0;
  const e = err as { code?: unknown; retryAfterSec?: unknown };
  if (e.code !== LOGIN_THROTTLED) return 0;
  const n = typeof e.retryAfterSec === 'number' && Number.isFinite(e.retryAfterSec) ? Math.ceil(e.retryAfterSec) : 1;
  return Math.min(3600, Math.max(1, n));
}

/** Whole seconds left until `endAt` (ms since the epoch), never negative. */
export function secondsLeft(endAt: number, now: number): number {
  return Math.max(0, Math.ceil((endAt - now) / 1000));
}

/** Translation key of the countdown text (singular for one second). */
export function throttleTextKey(seconds: number): 'auth_throttled' | 'auth_throttled_one' {
  return seconds === 1 ? 'auth_throttled_one' : 'auth_throttled';
}
