/**
 * Keep rules for backup runs. Pure, unit-tested.
 *
 * The rules add up: a run goes only when no rule keeps it. `age` (retentionDays)
 * is always one of them, so a policy without keep values is plain age-based
 * retention. The other rules keep the newest run of each of the last n calendar
 * days / ISO weeks / months / years (UTC, like the schedules); only buckets that
 * contain a run count, so a missed day never shortens the history. Within a bucket
 * a complete run goes before a newer partial one.
 */
import { retentionCutoff, type KeepField } from './schedule-input.js';

export type RetentionPolicy = { retentionDays: number } & { [K in KeepField]?: number | null };

/**
 * Every value `keepReasons` of a run can have; the admin panel needs a text for each. `preexisting`: made before
 * retention was first enforced on this installation, never expires. `delete-failed`: see backup-runs.ts.
 */
export const KEEP_REASONS = [
  'last', 'daily', 'weekly', 'monthly', 'yearly', 'age', 'pinned', 'newest', 'locked', 'preexisting', 'delete-failed', 'elsewhere',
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
  /** Object Lock when known; `until: null` = no end date (legal hold). */
  lock?: { until: Date | null } | null;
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

const TIERS: ReadonlyArray<{ field: KeepField; reason: KeepReason; bucket: (r: RetentionRun) => string }> = [
  { field: 'keepLast', reason: 'last', bucket: (r) => r.id },
  { field: 'keepDaily', reason: 'daily', bucket: (r) => r.createdAt.toISOString().slice(0, 10) },
  { field: 'keepWeekly', reason: 'weekly', bucket: (r) => isoWeekKey(r.createdAt) },
  { field: 'keepMonthly', reason: 'monthly', bucket: (r) => r.createdAt.toISOString().slice(0, 7) },
  { field: 'keepYearly', reason: 'yearly', bucket: (r) => r.createdAt.toISOString().slice(0, 4) },
];

/** Verdict per run id. `policy: null` = no retention at all (manual backups by default). */
export function evaluateRetention(
  runs: readonly RetentionRun[], policy: RetentionPolicy | null, now: Date, since: Date,
): Map<string, RetentionVerdict> {
  const tierReasons = new Map<string, KeepReason[]>();
  const newestFirst = [...runs].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  for (const { field, reason, bucket } of TIERS) {
    const max = policy?.[field] ?? 0;
    const seen = new Map<string, Map<string, RetentionRun>>(); // group → bucket → run that takes it
    for (const r of newestFirst) {
      if (!r.counts) continue;
      const buckets = seen.get(r.group) ?? new Map<string, RetentionRun>();
      seen.set(r.group, buckets);
      const key = bucket(r);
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
    const locked = !!r.lock && (r.lock.until === null || r.lock.until > now);
    if (locked) reasons.push('locked');
    if (policy && r.createdAt < since) reasons.push('preexisting');

    const openEnd = !policy || r.lock?.until === null || reasons.some((k) => k !== 'age' && k !== 'locked');
    const ends = policy ? r.createdAt.getTime() + (now.getTime() - retentionCutoff(policy.retentionDays, now).getTime()) : 0;
    out.set(r.id, {
      keepReasons: reasons,
      due: policy !== null && reasons.every((k) => k === 'newest'),
      expiresAt: openEnd ? null : new Date(Math.max(ends, r.lock?.until?.getTime() ?? 0)),
    });
  }
  return out;
}
