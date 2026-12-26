/**
 * Overall state of the backups ("is my backup fine?"). Pure, unit-tested. The
 * reasons are codes with parameters; the admin panel has the texts.
 */
import type { RunResult } from './backup-runs.js';

export interface HealthInput {
  now: Date;
  storeReachable: boolean;
  /** null = no usable key: every backup fails. */
  keySource: 'env' | 'derived' | null;
  /** Enabled schedules; `intervalMs` = longest gap between two runs (null = unreadable cron). */
  schedules: ReadonlyArray<{ id: string; name: string; scope: string; createdAt: Date; intervalMs: number | null; lastResult: Exclude<RunResult, 'running'> | null }>;
  /** Newest completed full backup (a partial one counts). */
  lastFullBackupAt: Date | null;
  mailboxesWithoutBackup: number;
  /** Free space of the directory the archives are built in; null = unknown. */
  tempFreeBytes: number | null;
  largestArchiveBytes: number;
}

export type HealthReason =
  | { level: 'error'; code: 'store-unreachable' | 'key-invalid' | 'no-full-schedule' }
  | { level: 'error'; code: 'last-run-failed'; scheduleId: string; scheduleName: string }
  | { level: 'error'; code: 'full-backup-stale'; lastFullBackupAt: Date | null }
  | { level: 'warning'; code: 'last-run-partial'; scheduleId: string; scheduleName: string }
  | { level: 'warning'; code: 'mailboxes-without-backup'; count: number }
  | { level: 'warning'; code: 'key-derived' | 'no-system-schedule' }
  | { level: 'warning'; code: 'temp-space-low'; freeBytes: number };

/** An archive is built in the temp directory before the upload and unpacked there for a restore. */
const MIN_FREE_BYTES = 1024 ** 3;

export function backupHealth(i: HealthInput): { state: 'ok' | 'warning' | 'error'; reasons: HealthReason[] } {
  const reasons: HealthReason[] = [];
  if (!i.storeReachable) reasons.push({ level: 'error', code: 'store-unreachable' });
  if (!i.keySource) reasons.push({ level: 'error', code: 'key-invalid' });
  const full = i.schedules.filter((s) => s.scope === 'full');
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
  if (i.keySource === 'derived') reasons.push({ level: 'warning', code: 'key-derived' });
  if (!i.schedules.some((s) => s.scope === 'system')) reasons.push({ level: 'warning', code: 'no-system-schedule' });
  if (i.tempFreeBytes !== null && i.tempFreeBytes < Math.max(MIN_FREE_BYTES, 2 * i.largestArchiveBytes)) {
    reasons.push({ level: 'warning', code: 'temp-space-low', freeBytes: i.tempFreeBytes });
  }
  return { state: reasons.some((r) => r.level === 'error') ? 'error' : reasons.length ? 'warning' : 'ok', reasons };
}
