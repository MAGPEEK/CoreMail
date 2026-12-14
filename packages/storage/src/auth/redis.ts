/**
 * Minimal Redis surface used by the auth module. Tests inject an in-memory
 * implementation through `globalThis.__authRedis` (set before the first call).
 */
import { getRedisClient } from '@coremail/core';

export interface AuthRedis {
  get(key: string): Promise<string | null>;
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  del(key: string): Promise<number>;
  incr(key: string): Promise<number>;
  /** 10.9.6: gives back a claimed attempt slot. */
  decr(key: string): Promise<number>;
  /** 10.10.5: `NX` (Redis ≥ 7) sets the TTL only on a key that has none. */
  expire(key: string, seconds: number, mode?: 'NX'): Promise<unknown>;
  /** 10.6: GETDEL (Redis ≥ 6.2) — single-use values (passkey challenges). Optional for older fakes. */
  getdel?(key: string): Promise<string | null>;
}

/**
 * 10.6: reads and deletes a key; the value is returned to exactly one caller
 * (GETDEL, or GET + DEL where only the caller whose DEL removed the key wins).
 */
export async function takeOnce(key: string): Promise<string | null> {
  const r = authRedis();
  if (typeof r.getdel === 'function') return r.getdel(key);
  const v = await r.get(key);
  if (v === null) return null;
  return (await r.del(key)) === 1 ? v : null;
}

declare global {
  // eslint-disable-next-line no-var
  var __authRedis: AuthRedis | undefined;
}

export function authRedis(): AuthRedis {
  return globalThis.__authRedis ?? (getRedisClient() as unknown as AuthRedis);
}

/**
 * INCR + the TTL of the window. Returns the new count. 10.10.5: EXPIRE NX on every
 * call, not only the first — a process that died between INCR and EXPIRE left a
 * counter without a TTL, which then locked the key out for good; the next call
 * now gives it one (the window of a live key is not extended).
 */
export async function incrWithTtl(key: string, ttlSeconds: number): Promise<number> {
  const r = authRedis();
  const n = await r.incr(key);
  await r.expire(key, ttlSeconds, 'NX');
  return n;
}

/** 10.9.6: gives back one claimed attempt slot (DECR; the key goes at 0 — never below, e.g. after a reset meanwhile). */
export async function releaseSlot(key: string): Promise<void> {
  const r = authRedis();
  if ((await r.decr(key)) <= 0) await r.del(key);
}
