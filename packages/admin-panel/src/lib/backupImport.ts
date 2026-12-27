/**
 * BCP → Backup & Restore → saving space: switch of a schedule to incremental backups, import of old
 * ZIP backups into the deduplicated store and the room for the monthly ZIP copy. API types and pure logic.
 * Only type imports — unit-tested with `node --test`.
 */
import type { TranslationKey } from '../i18n/translations.js';
import type { RetentionPreview } from './backupOverview.js';

// ─── Import of old ZIP backups ──────────────────────────────────────────────

export interface ImportItem { jobId: string; email: string | null; createdAt: string; reason: string; until?: string; detail?: string }

export interface ImportRun {
  id: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  stopping: boolean;
  errorMsg: string | null;
  done: number;
  total: number;
  imported: number;
  bytesBefore: number;
  bytesFreed: number;
  /** Dry run: lower end when the content of some archives is not known without reading them. */
  bytesFreedMin?: number;
  skipped: Record<string, number>;
  items: ImportItem[];
  /** Archives a later run takes up by itself. */
  pending: number;
  current: string | null;
}

/** Newest run and newest dry run. */
export interface ImportState { run: ImportRun | null; dryRun: ImportRun | null }

const SKIP_REASONS: Record<string, TranslationKey> = {
  mbox: 'bki_skip_mbox',
  'schedule-zip': 'bki_skip_schedule_zip',
  'schedule-deleted': 'bki_skip_schedule_deleted',
  'second-copy': 'bki_skip_second_copy',
  'case-reference': 'bki_skip_case_reference',
  'key-missing': 'bki_skip_key_missing',
  'too-large': 'bki_skip_too_large',
  'expires-soon': 'bki_skip_expires_soon',
  locked: 'bki_skip_locked',
  pinned: 'bki_skip_pinned',
  'shared-file': 'bki_skip_shared_file',
  'file-missing': 'bki_skip_file_missing',
  damaged: 'bki_skip_damaged',
  changed: 'bki_skip_changed',
  failed: 'bki_skip_failed',
};

/** Why an archive stays a ZIP file. */
export const skipReasonKey = (reason: string): TranslationKey => (Object.hasOwn(SKIP_REASONS, reason) ? SKIP_REASONS[reason]! : 'bkp_unknown');

/** What an admin agrees to has to be true: older figures are counted again before a start. */
const PLAN_VALID_MS = 3_600_000;

/**
 * What the section shows: a running import or count, the plan a start can be confirmed for,
 * a count that failed, the result of the last import, or nothing yet.
 */
export function importView(s: ImportState, now: Date = new Date()): { kind: 'running' | 'checking' | 'plan' | 'check-failed' | 'result'; run: ImportRun } | { kind: 'idle' } {
  const { run, dryRun } = s;
  if (run?.status === 'RUNNING') return { kind: 'running', run };
  if (dryRun?.status === 'RUNNING') return { kind: 'checking', run: dryRun };
  if (dryRun && (!run || dryRun.startedAt > run.startedAt)) {
    if (dryRun.status !== 'COMPLETED') return { kind: 'check-failed', run: dryRun };
    if (now.getTime() - Date.parse(dryRun.finishedAt ?? dryRun.startedAt) < PLAN_VALID_MS) return { kind: 'plan', run: dryRun };
  }
  return run ? { kind: 'result', run } : { kind: 'idle' };
}

// ─── Switch to incremental ──────────────────────────────────────────────────

interface ScheduleKind { scope: string; format?: string; enabled: boolean; secondCopy?: boolean }

/** Schedules that write complete copies although they need not: not the system dump, not the monthly ZIP copy. */
export const isSwitchable = (s: Pick<ScheduleKind, 'scope' | 'format' | 'secondCopy'>): boolean =>
  s.scope !== 'system' && !s.secondCopy && (s.format === 'zip' || s.format === 'mbox');

/** Active schedules that write a complete copy at least every day. */
export function dailyCopies<T extends ScheduleKind & { cron: string }>(schedules: readonly T[], intervalDays: (cron: string) => number | null): T[] {
  return schedules.filter((s) => s.enabled && isSwitchable(s) && (intervalDays(s.cron) ?? Infinity) <= 1);
}

/** Stored backups of a schedule and the size of one; null = nothing stored yet, so nothing can be said. */
export function switchFigures(p: Pick<RetentionPreview, 'runs' | 'lastRunBytes'>): { n: number; total: number; one: number } | null {
  const stored = p.runs.filter((r) => r.archives > 0);
  if (!stored.length || !p.lastRunBytes) return null;
  return { n: stored.length, total: stored.reduce((sum, r) => sum + r.sizeBytes, 0), one: p.lastRunBytes };
}

// ─── Room for the monthly ZIP copy ──────────────────────────────────────────

/** GET /settings/storage. */
export interface StorageRoom {
  /** The limit an admin entered; the budget when the storage tells nothing. */
  storageBudgetBytes: number | null;
  /** What the server checks against: the smaller of what it read from the storage and the limit; null = not known. */
  budgetBytes: number | null;
  /** Total and free bytes are those of the whole storage, also where other data shares it. */
  detection: { totalBytes: number | null; freeBytes: number | null; usedBytes: number; source: 'volume' | 'endpoint' | 'manual' | 'unknown'; detectedAt: string; detail?: string; nodes?: { asked: number; answered: number } };
  usedBytes: number;
  reserveBytes: number;
  copy: { expectedBytes: number; fits: boolean; missingBytes: number; storedBytes: number };
  peakBytes: number;
  /** External storage for the ZIP copy; null = none. `next` = the next copy goes there; `freeBytes` null = it does not tell. */
  external?: { kind: 's3' | 'azure' | 'sftp' | 'folder'; mode: 'overflow' | 'always'; next: boolean; storedBytes: number; freeBytes: number | null } | null;
  /** The backups were put on another storage; `runs` older ones are only there when they were copied over. */
  moved?: { at: string; runs: number } | null;
  /** false = the storage has not answered yet whether the existing backups lie on it. */
  placeKnown?: boolean;
}

/** Monthly copies that exist at the same time while each is locked for `days` (0 = no Object Lock). */
export const copiesAtOnce = (days: number): number => 1 + Math.ceil(days / 30);

const GB = 1024 ** 3;

/** Stored figure as the text of the form (GB, '' = not known). */
export const budgetText = (bytes: number | null): string => (bytes === null ? '' : String(Math.round((bytes / GB) * 100) / 100).replace('.', ','));

/** Bytes of the form; null = not known, undefined = not a number from 1 GB up. */
export function parseBudget(text: string): number | null | undefined {
  const v = text.trim().replace(',', '.');
  if (!v) return null;
  const gb = /^\d{1,6}(\.\d{1,2})?$/.test(v) ? Number(v) : 0;
  return gb >= 1 ? Math.round(gb * GB) : undefined;
}
