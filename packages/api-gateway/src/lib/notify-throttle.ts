/**
 * 10.23: at most one notification mail per key and window (share: collection + grantee,
 * assignment: task + assignee), so toggling a share or an assignee does not flood an inbox.
 * Redis `SET NX EX`; when Redis fails or is slow the mail is sent (a duplicate beats a lost one).
 * Test seam: `globalThis.__notifyThrottleRedis`.
 */
import { getRedisClient } from '@coremail/core';

export const NOTIFY_THROTTLE_SECONDS = 600;

interface ThrottleRedis { set(key: string, value: string, ex: 'EX', seconds: number, nx: 'NX'): Promise<'OK' | null> }

declare global {
  // eslint-disable-next-line no-var
  var __notifyThrottleRedis: ThrottleRedis | undefined;
}

/** True for the first call per key within {@link NOTIFY_THROTTLE_SECONDS}. */
export async function firstNotice(key: string): Promise<boolean> {
  try {
    const redis = globalThis.__notifyThrottleRedis ?? (getRedisClient() as unknown as ThrottleRedis);
    const got = await Promise.race([
      redis.set(`notify:throttle:${key}`, '1', 'EX', NOTIFY_THROTTLE_SECONDS, 'NX'),
      new Promise<'OK'>((resolve) => setTimeout(() => resolve('OK'), 2000).unref()),
    ]);
    return got === 'OK';
  } catch {
    return true;
  }
}
