/**
 * Keep rules for backup runs. Pure, unit-tested.
 *
 * The rules add up: a run goes only when no rule keeps it. `age` (retentionDays)
 * is always one of them, so a policy without keep values is plain age-based
 * retention. The other rules keep the newest run of each of the last n calendar
 * days / ISO weeks / months / years (in the zone of the schedule, UTC without one); only buckets that
 * contain a run count, so a missed day never shortens the history. Within a bucket
 * a complete run goes before a newer partial one.
 */
import { isValidTimeZone, utcToWallClockMs } from '@coremail/core/calendar';
import { retentionCutoff, type KeepField } from './schedule-input.js';

export type RetentionPolicy = { retentionDays: number; timeZone?: string | null } & { [K in KeepField]?: number | null };

/**
 * Every value `keepReasons` of a run can have; the admin panel needs a text for each. `preexisting`: made before
 * retention was first enforced on this installation, never expires. `delete-failed`: see backup-runs.ts.
 */
export const KEEP_REASONS = [
  'last', 'daily', 'weekly', 'monthly', 'yearly', 'age', 'pinned', 'newest', 'preexisting', 'delete-failed', 'elsewhere',
] as const;
export type KeepReason = typeof KEEP_REASONS[number];

export interface RetentionRun {
  id: string;
  createdAt: Date;
  /** Runs of different groups (mailbox sets) never compete for a bucket. */
  group: string;
  /** Completed (also partly) and still holding an archive: takes a place in the buckets. */
  counts: boolean;
  /** No mailbox failed. A partial run takes a bucket only when no complete run is in it. */
  complete: boolean;
  pinned: boolean;
  /** Holds the newest archive of at least one mailbox. */
  newest: boolean;
}

export interface RetentionVerdict {
  keepReasons: KeepReason[];
  /**
   * No rule keeps the run as a whole. With `newest` in keepReasons its archives go
   * except the newest one of a mailbox.
   */
  due: boolean;
  /** Earliest instant no rule keeps the run; null while a rule without a known end keeps it. */
  expiresAt: Date | null;
}

/** The Monday of the ISO week (a unique key also across a year change). */
function isoWeekKey(d: Date): string {
  const monday = new Date(d);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

const TIERS: ReadonlyArray<{ field: KeepField; reason: KeepReason; /** `at`: wall clock of the run as UTC. */ bucket: (r: RetentionRun, at: Date) => string }> = [
  { field: 'keepLast', reason: 'last', bucket: (r) => r.id },
  { field: 'keepDaily', reason: 'daily', bucket: (_, at) => at.toISOString().slice(0, 10) },
  { field: 'keepWeekly', reason: 'weekly', bucket: (_, at) => isoWeekKey(at) },
  { field: 'keepMonthly', reason: 'monthly', bucket: (_, at) => at.toISOString().slice(0, 7) },
  { field: 'keepYearly', reason: 'yearly', bucket: (_, at) => at.toISOString().slice(0, 4) },
];

/** Verdict per run id. `policy: null` = no retention at all (manual backups by default). */
export function evaluateRetention(
  runs: readonly RetentionRun[], policy: RetentionPolicy | null, now: Date, since: Date,
): Map<string, RetentionVerdict> {
  const tierReasons = new Map<string, KeepReason[]>();
  const newestFirst = [...runs].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const zone = policy?.timeZone && isValidTimeZone(policy.timeZone) ? policy.timeZone : null;
  const wallClock = new Map(zone ? runs.map((r) => [r.id, new Date(utcToWallClockMs(r.createdAt.getTime(), zone))]) : []);
  for (const { field, reason, bucket } of TIERS) {
    const max = policy?.[field] ?? 0;
    const seen = new Map<string, Map<string, RetentionRun>>(); // group → bucket → run that takes it
    for (const r of newestFirst) {
      if (!r.counts) continue;
      const buckets = seen.get(r.group) ?? new Map<string, RetentionRun>();
      seen.set(r.group, buckets);
      const key = bucket(r, wallClock.get(r.id) ?? r.createdAt);
      const taken = buckets.get(key);
      if (taken ? !taken.complete && r.complete : buckets.size < max) buckets.set(key, r);
    }
    for (const buckets of seen.values()) {
      for (const r of buckets.values()) tierReasons.set(r.id, [...(tierReasons.get(r.id) ?? []), reason]);
    }
  }

  const out = new Map<string, RetentionVerdict>();
  for (const r of runs) {
    const reasons = tierReasons.get(r.id) ?? [];
    const aged = policy !== null && r.createdAt < retentionCutoff(policy.retentionDays, now);
    if (policy && !aged) reasons.push('age');
    if (r.pinned) reasons.push('pinned');
    if (policy && r.newest) reasons.push('newest');
    if (policy && r.createdAt < since) reasons.push('preexisting');

    const openEnd = !policy || reasons.some((k) => k !== 'age');
    const ends = policy ? r.createdAt.getTime() + (now.getTime() - retentionCutoff(policy.retentionDays, now).getTime()) : 0;
    out.set(r.id, {
      keepReasons: reasons,
      due: policy !== null && reasons.every((k) => k === 'newest'),
      expiresAt: openEnd ? null : new Date(ends),
    });
  }
  return out;
}
