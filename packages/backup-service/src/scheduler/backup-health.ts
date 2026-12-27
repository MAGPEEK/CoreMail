/**
 * Overall state of the backups ("is my backup fine?"). Pure, unit-tested. The
 * reasons are codes with parameters; the admin panel has the texts.
 */
import type { EndResult } from './backup-runs.js';

export interface HealthInput {
  now: Date;
  storeReachable: boolean;
  /** null = no usable key: every backup fails. */
  keySource: 'env' | 'derived' | null;
  /** Enabled schedules; `intervalMs` = longest gap between two runs (null = unreadable cron). */
  schedules: ReadonlyArray<{ id: string; name: string; scope: string; createdAt: Date; intervalMs: number | null; lastResult: EndResult | null; secondCopy?: boolean }>;
  /** The monthly ZIP copy when its newest run was skipped for lack of room; `lastCopyAt` = the copy that is still there. */
  copySkipped?: { missingBytes: number; lastCopyAt: Date | null } | null;
  /** Newest completed full backup (a partial one counts), the monthly ZIP copy left out. */
  lastFullBackupAt: Date | null;
  mailboxesWithoutBackup: number;
  /** The storage did not delete (all of) an expired backup. */
  expiryFailed: boolean;
  /** Free space of the directory the archives are built in; null = unknown. */
  tempFreeBytes: number | null;
  largestArchiveBytes: number;
  /** Deduplicated store; null = no incremental backup is stored. */
  store: {
    /** Newest finished structure check. */
    check: { at: Date; failed: boolean } | null;
    /** The newest data check could not read everything. */
    verifyFailed: boolean;
    /** Newest real pass of the collector: the brake stopped it. */
    gcBraked: boolean;
    /** Newest real pass of the collector that went through. */
    lastGcAt: Date | null;
    /** When the store began to be used (one without any check is judged by it). */
    since: Date;
  } | null;
}

/** Every code a reason can have; the admin panel needs a text for each. */
export const HEALTH_CODES = [
  'store-unreachable', 'key-invalid', 'no-full-schedule', 'store-check-failed', 'store-check-stale', 'store-verify-failed', 'store-gc-braked', 'store-gc-stale',
  'last-run-failed', 'full-backup-stale', 'last-run-partial', 'mailboxes-without-backup', 'key-derived', 'no-system-schedule', 'expiry-failed', 'temp-space-low',
  'copy-skipped', 'copy-missing',
] as const;
type Coded<T extends { code: typeof HEALTH_CODES[number] }> = T;

export type HealthReason = Coded<
  | { level: 'error'; code: 'store-unreachable' | 'key-invalid' | 'no-full-schedule' }
  | { level: 'error'; code: 'store-check-failed' }
  | { level: 'warning'; code: 'store-check-stale' | 'store-verify-failed' | 'store-gc-braked' | 'store-gc-stale' }
  | { level: 'error'; code: 'last-run-failed'; scheduleId: string; scheduleName: string }
  | { level: 'error'; code: 'full-backup-stale'; lastFullBackupAt: Date | null }
  | { level: 'warning'; code: 'last-run-partial'; scheduleId: string; scheduleName: string }
  | { level: 'warning'; code: 'mailboxes-without-backup'; count: number }
  | { level: 'warning'; code: 'key-derived' | 'no-system-schedule' | 'expiry-failed' }
  | { level: 'warning'; code: 'temp-space-low'; freeBytes: number }
  | { level: 'warning'; code: 'copy-skipped'; missingBytes: number; lastCopyAt: Date }
  | { level: 'warning'; code: 'copy-missing'; missingBytes: number }
>;

/** An archive is built in the temp directory before the upload and unpacked there for a restore. */
const MIN_FREE_BYTES = 1024 ** 3;
const CHECK_STALE_MS = 14 * 86_400_000;
/** The collector runs every day. */
const GC_STALE_MS = 3 * 86_400_000;

export function backupHealth(i: HealthInput): { state: 'ok' | 'warning' | 'error'; reasons: HealthReason[] } {
  const reasons: HealthReason[] = [];
  if (!i.storeReachable) reasons.push({ level: 'error', code: 'store-unreachable' });
  if (!i.keySource) reasons.push({ level: 'error', code: 'key-invalid' });
  if (i.store?.check?.failed) reasons.push({ level: 'error', code: 'store-check-failed' });
  const full = i.schedules.filter((s) => s.scope === 'full' && !s.secondCopy);
  if (!full.length) reasons.push({ level: 'error', code: 'no-full-schedule' });
  for (const s of i.schedules) {
    if (s.lastResult === 'failed') reasons.push({ level: 'error', code: 'last-run-failed', scheduleId: s.id, scheduleName: s.name });
  }
  // a new schedule gets two intervals before a missing backup counts as stale
  const stale = full.some((s) => s.intervalMs !== null
    && i.now.getTime() - (i.lastFullBackupAt ?? s.createdAt).getTime() > 2 * s.intervalMs);
  if (stale) reasons.push({ level: 'error', code: 'full-backup-stale', lastFullBackupAt: i.lastFullBackupAt });

  for (const s of i.schedules) {
    if (s.lastResult === 'partial') reasons.push({ level: 'warning', code: 'last-run-partial', scheduleId: s.id, scheduleName: s.name });
  }
  if (i.mailboxesWithoutBackup > 0) reasons.push({ level: 'warning', code: 'mailboxes-without-backup', count: i.mailboxesWithoutBackup });
  if (i.store) {
    if (i.now.getTime() - (i.store.check?.at ?? i.store.since).getTime() > CHECK_STALE_MS) reasons.push({ level: 'warning', code: 'store-check-stale' });
    if (i.store.verifyFailed) reasons.push({ level: 'warning', code: 'store-verify-failed' });
    if (i.store.gcBraked) reasons.push({ level: 'warning', code: 'store-gc-braked' });
    else if (i.now.getTime() - (i.store.lastGcAt ?? i.store.since).getTime() > GC_STALE_MS) reasons.push({ level: 'warning', code: 'store-gc-stale' });
  }
  if (i.copySkipped) {
    const { missingBytes, lastCopyAt } = i.copySkipped;
    reasons.push(lastCopyAt ? { level: 'warning', code: 'copy-skipped', missingBytes, lastCopyAt } : { level: 'warning', code: 'copy-missing', missingBytes });
  }
  if (i.expiryFailed) reasons.push({ level: 'warning', code: 'expiry-failed' });
  if (i.keySource === 'derived') reasons.push({ level: 'warning', code: 'key-derived' });
  if (!i.schedules.some((s) => s.scope === 'system')) reasons.push({ level: 'warning', code: 'no-system-schedule' });
  if (i.tempFreeBytes !== null && i.tempFreeBytes < Math.max(MIN_FREE_BYTES, 2 * i.largestArchiveBytes)) {
    reasons.push({ level: 'warning', code: 'temp-space-low', freeBytes: i.tempFreeBytes });
  }
  return { state: reasons.some((r) => r.level === 'error') ? 'error' : reasons.length ? 'warning' : 'ok', reasons };
}
