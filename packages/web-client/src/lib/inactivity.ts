/**
 * Automatic sign-out after inactivity, shared by all tabs of the webmail: the
 * tab in use writes the time of its last input to localStorage (throttled), the
 * others read it before they warn or sign out.
 */
export const LAST_ACTIVITY_KEY = 'coremail:last-activity';
export const LIMIT_KEY = 'coremail:inactivity-limit';
/** At most one write per this interval while somebody is working. */
export const ACTIVITY_WRITE_MS = 5_000;

/** Pure: ms until the sign-out, counted from the last input in this tab (`own`) or in another one (`shared`, the stored text). */
export function idleRemainingMs(own: number, shared: string | null, limitMs: number, now: number): number {
  const other = Number(shared);
  // a time in the future (changed clock) counts as "now", else nobody would ever be signed out
  const last = Math.max(Math.min(own, now), Number.isFinite(other) ? Math.min(other, now) : 0);
  return last + limitMs - now;
}
