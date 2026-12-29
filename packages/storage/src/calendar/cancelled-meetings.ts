/**
 * 12.7.1: meetings an organizer cancelled, kept for 90 days, so an older invitation still in the mailbox cannot
 * bring them back once the event is gone. Redis unreachable: nothing is refused, as before.
 */
import { createHash } from 'node:crypto';
import { createLogger } from '@coremail/core';
import { authRedis } from '../auth/redis.js';

const log = createLogger('calendar-cancellation');
const KEEP_SECONDS = 90 * 86_400;
const WAIT_MS = 2_000;

/** A Redis that never answers must not hold up the delivery or the opened mail. */
function inTime<T>(answer: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Redis did not answer in time')), WAIT_MS); });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

export interface MeetingVersion { uid: string; organizer: string; sequence: number; stamp: number | undefined }

/** With the organizer: whoever learnt a UID could otherwise block somebody else's invitation. */
const keyOf = (userId: string, m: MeetingVersion): string =>
  `calendar:cancelled:${userId}:${createHash('sha256').update(`${m.uid}\n${m.organizer}`).digest('hex')}`;

/** Is the version not newer than the cancellation known for it (RFC 5546 §2.1.5: SEQUENCE, then DTSTAMP)? */
export async function isCancelled(userId: string, m: MeetingVersion): Promise<boolean> {
  try {
    const held = await inTime(authRedis().get(keyOf(userId, m)));
    if (!held) return false;
    const [sequence = 0, stamp = 0] = held.split(' ').map(Number);
    return m.sequence < sequence || (m.sequence === sequence && (m.stamp ?? 0) <= stamp);
  } catch (err) {
    log.warn({ err, userId }, 'known cancellations not readable');
    return false;
  }
}

export async function rememberCancelled(userId: string, m: MeetingVersion): Promise<void> {
  try {
    // an older cancellation arriving late never replaces a newer one
    if (!(await isCancelled(userId, m))) await inTime(authRedis().setex(keyOf(userId, m), KEEP_SECONDS, `${m.sequence} ${m.stamp ?? 0}`));
  } catch (err) {
    log.warn({ err, userId }, 'cancellation not remembered');
  }
}
