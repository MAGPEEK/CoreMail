/**
 * Who may use the deduplicated store at the same time. Everything that reads or writes
 * shared objects (incremental backup, structure check, data check, restore of an incremental
 * backup) holds a shared lease; the collector is the only one that deletes and needs the store
 * for itself: it does not start while a lease exists, and nobody gets one while it runs.
 *
 * A lease expires when its process is gone. `assertHeld()` asks Redis, so work that stood still
 * for longer than the lease (a paused process) finds out before its next step — the collector
 * asks before every group of deletes, a backup before it writes its index.
 */
import { randomUUID } from 'node:crypto';
import { getRedisClient } from '@coremail/core';
import { EXTEND_SCRIPT, LockLostError, RELEASE_SCRIPT, type LockRedis } from '../scheduler/locks.js';

/**
 * Longer than any single request to the backup store (upload/s3.ts: at most 10 minutes), and many times
 * the limit of a delete (DELETE_TIMEOUT_MS): one the store carries out late lands before the lock is gone.
 */
export const LEASE_TTL_MS = 15 * 60_000;
/** How long a backup, check or restore waits for the collector. */
export const WAIT_MS = 4 * 60 * 60_000;
const REDIS_TIMEOUT_MS = 15_000;

const GC_KEY = 'backup:store:gc';
const USERS_KEY = 'backup:store:users';

const NOW = "local t = redis.call('time'); local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)\n";
const ADD = "redis.call('zadd', KEYS[2], now + tonumber(ARGV[2]), ARGV[1]); redis.call('pexpire', KEYS[2], ARGV[2]); return 1";
/** KEYS: collector lock, users (sorted set: token → expiry). ARGV: token, TTL in ms. */
export const SHARE_SCRIPT = `${NOW}if redis.call('exists', KEYS[1]) == 1 then return 0 end\n${ADD}`;
export const SHARE_EXTEND_SCRIPT = `${NOW}local e = redis.call('zscore', KEYS[2], ARGV[1])\nif not e or tonumber(e) <= now then return 0 end\n${ADD}`;
export const SHARE_RELEASE_SCRIPT = "return redis.call('zrem', KEYS[2], ARGV[1])";
export const EXCLUSIVE_SCRIPT = `${NOW}redis.call('zremrangebyscore', KEYS[2], '-inf', now)\n`
  + "if redis.call('exists', KEYS[1]) == 1 or redis.call('zcard', KEYS[2]) > 0 then return 0 end\n"
  + "redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2]); return 1";

export const HELD_SCRIPT = "return redis.call('exists', KEYS[1])";
export const CLAIM_SCRIPT = "if redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2], 'NX') then return 1 else return 0 end";

/** Redis of the backup locks (tests: `globalThis.__backupRedis`). */
export const backupRedis = (): LockRedis => ((globalThis as { __backupRedis?: unknown }).__backupRedis ?? getRedisClient()) as LockRedis;

export interface Lease {
  /** LockLostError unless the lease is still ours; extends it. Once lost it stays lost. */
  assertHeld(): Promise<void>;
  /**
   * LockLostError unless Redis confirmed the lease a short while ago. Asked right before a delete is sent,
   * without a request in between: a process that stood still after `assertHeld()` must not send it.
   */
  assertRecent(): void;
  release(): Promise<void>;
  /** Stops renewing but keeps the lock until it expires: a delete without an answer may still be carried out. */
  abandon(): void;
}

/** The collector works on the store (or Redis does not answer): the work cannot start now. */
export class StoreBusyError extends Error {
  constructor(message = 'Der Sicherungsspeicher wird gerade aufgeräumt — bitte später erneut versuchen') { super(message); this.name = 'StoreBusyError'; }
}

/** No answer is an error, never a wait without end. */
async function ask(r: LockRedis, script: string, keys: string[], ...args: string[]): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return Number(await Promise.race([
      r.eval(script, keys.length, ...keys, ...args),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Redis does not answer')), REDIS_TIMEOUT_MS); }),
    ])) === 1;
  } finally {
    clearTimeout(timer);
  }
}

function lease(r: LockRedis, keys: string[], token: string, extend: string, release: string): Lease {
  let lost = false;
  let confirmed = Date.now();
  const fail = (): never => { throw new LockLostError(keys[0]!, 'held by another owner or expired'); };
  const held = async (): Promise<void> => {
    const asked = Date.now();
    if (!lost && !(await ask(r, extend, keys, token, String(LEASE_TTL_MS)))) lost = true;
    if (lost) fail();
    confirmed = asked;
  };
  const timer = setInterval(() => { held().catch(() => undefined); }, LEASE_TTL_MS / 3);
  timer.unref();
  return {
    assertHeld: held,
    assertRecent() { if (lost || Date.now() - confirmed > LEASE_TTL_MS / 2) fail(); },
    abandon() { clearInterval(timer); lost = true; },
    async release() {
      clearInterval(timer);
      lost = true;
      await ask(r, release, keys, token).catch(() => undefined);
    },
  };
}

/**
 * A shared lease; waits while the collector runs (`onWait` is called on every try, so a job can
 * show that it is alive). Fails when Redis does not answer: without the lease nothing keeps the
 * collector away.
 */
export async function shareStore(
  opts: { onWait?: () => unknown; waitMs?: number; pollMs?: number } = {}, r: LockRedis = backupRedis(),
): Promise<Lease> {
  const token = randomUUID();
  const until = Date.now() + (opts.waitMs ?? WAIT_MS);
  while (!(await ask(r, SHARE_SCRIPT, [GC_KEY, USERS_KEY], token, String(LEASE_TTL_MS)))) {
    if (Date.now() >= until) throw new StoreBusyError();
    await opts.onWait?.();
    await new Promise((res) => setTimeout(res, opts.pollMs ?? 2_000));
  }
  return lease(r, [GC_KEY, USERS_KEY], token, SHARE_EXTEND_SCRIPT, SHARE_RELEASE_SCRIPT);
}

/** Runs `fn` with a shared lease. */
export async function withStore<T>(fn: (l: Lease) => Promise<T>, opts: Parameters<typeof shareStore>[0] = {}): Promise<T> {
  const l = await shareStore(opts);
  try { return await fn(l); } finally { await l.release(); }
}

export type LockKind = 'gc' | 'gc-dry' | 'gc-wanted' | 'check' | 'import' | 'import-dry' | 'copy-schedule' | 'store-move';

/** Does anyone hold this lock? */
export const lockHeld = (kind: LockKind, r: LockRedis = backupRedis()): Promise<boolean> => ask(r, HELD_SCRIPT, [`backup:store:${kind}`]);

/** The store for the collector alone, or null while anyone uses it. */
export async function claimStore(r: LockRedis = backupRedis()): Promise<Lease | null> {
  const token = randomUUID();
  if (!(await ask(r, EXCLUSIVE_SCRIPT, [GC_KEY, USERS_KEY], token, String(LEASE_TTL_MS)))) return null;
  return lease(r, [GC_KEY], token, EXTEND_SCRIPT, RELEASE_SCRIPT);
}

/**
 * One of a kind at a time: 'gc-dry' (a dry run of the collector: deletes nothing, so it never keeps a
 * backup waiting), 'check' (structure and data check: both write the repair list), 'import' and its dry run,
 * 'gc-wanted' (the daily collector asks an import to pause), 'copy-schedule' (creating the schedule of the monthly
 * ZIP copy: only one may exist), 'store-move' (copying all backups to another storage, or clearing the old one).
 * null = one runs already.
 */
export async function claimOne(kind: Exclude<LockKind, 'gc'>, r: LockRedis = backupRedis()): Promise<Lease | null> {
  const [key, token] = [`backup:store:${kind}`, randomUUID()];
  if (!(await ask(r, CLAIM_SCRIPT, [key], token, String(LEASE_TTL_MS)))) return null;
  return lease(r, [key], token, EXTEND_SCRIPT, RELEASE_SCRIPT);
}
