/**
 * BCP → Backup & Restore: API types of the run / overview routes and the pure logic
 * behind them (API value → text key, retention state, month grid, keep rules).
 * Only type imports — unit-tested with `node --test`.
 */
import type { TranslationKey } from '../i18n/translations.js';
import type { RestoreSource } from './backupRestore.js';

export type RunResult = 'running' | 'ok' | 'partial' | 'failed' | 'skipped';
export type KeepReason =
  | 'last' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'age' | 'pinned' | 'newest' | 'locked' | 'preexisting' | 'delete-failed';

export interface BackupRun {
  id: string;
  scope: string;
  scheduleId: string | null;
  scheduleName: string | null;
  userId: string | null;
  userEmail: string | null;
  triggeredBy: string;
  result: RunResult;
  expired: boolean;
  createdAt: string;
  completedAt: string | null;
  durationMs: number | null;
  progress: number;
  errorMsg: string | null;
  mailboxes: { total: number; failed: number } | null;
  messageCount: number | null;
  archives: number;
  format?: string;
  sizeBytes: number;
  /** Messages of an incremental run that are lost in the store for good. */
  damaged: number;
  failures: Array<{ userId: string | null; email: string | null; error: string | null }>;
  keepReasons: KeepReason[];
  expiresAt: string | null;
  pin: { at: string; by: string | null; note: string | null } | null;
  lock: { until: string | null; mode: string } | null;
}

export interface HealthReason {
  level: 'error' | 'warning';
  code: string;
  scheduleId?: string;
  scheduleName?: string;
  lastFullBackupAt?: string | null;
  count?: number;
  freeBytes?: number;
  missingBytes?: number;
  lastCopyAt?: string;
}

export interface OverviewMailbox {
  mailboxId: string;
  userId: string | null;
  email: string;
  shared: boolean;
  backups: number;
  lastBackupAt: string | null;
  lastBackupBytes: number | null;
  /** null = no failed backup; '' = failed without a message. */
  lastError: string | null;
}

export interface CalendarDay { date: string; result: Exclude<RunResult, 'running' | 'skipped'>; runs: number; failed: number }

export interface BackupOverview {
  health: { state: 'ok' | 'warning' | 'error'; reasons: HealthReason[]; lastFullBackupAt: string | null };
  mailboxes: { total: number; protected: number; items: OverviewMailbox[] };
  storage: {
    bytes: number; runs: number;
    /** Monthly ZIP copies among them. */
    copyBytes: number;
    /** Storage available for backups; null = not entered. */
    budgetBytes: number | null;
    /** Deduplicated store of the incremental backups; null without one. Counted by its last check. */
    store: {
      bytes: number | null; objects: number | null; dedupFactor: number | null; lastCheckAt: string | null; checkFailed: boolean;
      lastGc: { at: string; status: string; deletedBytes: number; braked: boolean } | null;
    } | null;
  };
  lastRun: { id: string; scope: string; at: string; result: RunResult } | null;
  nextRunAt: string | null;
  failedRuns: { days: number; failed: number; partial: number };
  calendar: { month: string; days: CalendarDay[] };
}

export interface RetentionPreview {
  runs: Array<{
    id: string; createdAt: string; keepReasons: KeepReason[]; due: boolean; expiresAt: string | null;
    archives: number; sizeBytes: number; expiringArchives: number; expiringBytes: number;
  }>;
  expiring: { runs: number; archives: number; bytes: number };
  lastRunBytes: number | null;
  /** Incremental schedules: size of the store and what a day adds (null = not measured yet). */
  growth: { storeBytes: number | null; dailyBytes: number | null } | null;
}

export type Tone = 'ok' | 'warn' | 'error' | 'info' | 'muted';
export interface Label { key: TranslationKey; tone: Tone }

/** Fills `{name}` placeholders. */
export function fill(text: string, vars: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (vars[k] === undefined ? m : String(vars[k])));
}

// ─── API value → text ───────────────────────────────────────────────────────

const UNKNOWN: Label = { key: 'bkp_unknown', tone: 'muted' };

export const RESULT_LABELS: Record<RunResult, Label> = {
  running: { key: 'bkp_result_running', tone: 'info' },
  ok: { key: 'bkp_result_ok', tone: 'ok' },
  partial: { key: 'bkp_result_partial', tone: 'warn' },
  failed: { key: 'bkp_result_failed', tone: 'error' },
  skipped: { key: 'bkp_result_skipped', tone: 'warn' },
};

export const HEALTH_LABELS: Record<BackupOverview['health']['state'], Label> = {
  ok: { key: 'bkp_health_ok', tone: 'ok' },
  warning: { key: 'bkp_health_warning', tone: 'warn' },
  error: { key: 'bkp_health_error', tone: 'error' },
};

const HEALTH_REASONS: Record<string, TranslationKey> = {
  'store-unreachable': 'bkp_why_store_unreachable',
  'store-check-failed': 'bkp_why_store_check_failed',
  'store-check-stale': 'bkp_why_store_check_stale',
  'store-verify-failed': 'bkp_why_store_verify_failed',
  'store-gc-braked': 'bkp_why_store_gc_braked',
  'store-gc-stale': 'bkp_why_store_gc_stale',
  'expiry-failed': 'bkp_why_expiry_failed',
  'key-invalid': 'bkp_why_key_invalid',
  'no-full-schedule': 'bkp_why_no_full_schedule',
  'last-run-failed': 'bkp_why_last_run_failed',
  'full-backup-stale': 'bkp_why_full_backup_stale',
  'last-run-partial': 'bkp_why_last_run_partial',
  'mailboxes-without-backup': 'bkp_why_mailboxes_without_backup',
  'key-derived': 'bkp_why_key_derived',
  'no-system-schedule': 'bkp_why_no_system_schedule',
  'temp-space-low': 'bkp_why_temp_space_low',
  'copy-skipped': 'bkp_why_copy_skipped',
  'copy-missing': 'bkp_why_copy_missing',
};

export function healthReasonKey(r: Pick<HealthReason, 'code' | 'lastFullBackupAt'>): TranslationKey {
  if (r.code === 'full-backup-stale' && !r.lastFullBackupAt) return 'bkp_why_full_backup_never';
  return HEALTH_REASONS[r.code] ?? UNKNOWN.key;
}

export const KEEP_REASON_KEYS: Record<KeepReason, TranslationKey> = {
  last: 'bkp_keep_last',
  daily: 'bkp_keep_daily',
  weekly: 'bkp_keep_weekly',
  monthly: 'bkp_keep_monthly',
  yearly: 'bkp_keep_yearly',
  age: 'bkp_keep_age',
  pinned: 'bkp_keep_pinned',
  newest: 'bkp_keep_newest',
  locked: 'bkp_keep_locked',
  preexisting: 'bkp_keep_preexisting',
  'delete-failed': 'bkp_keep_delete_failed',
};

export function scopeKey(scope: string): TranslationKey {
  switch (scope) {
    case 'full': return 'bkp_scope_full';
    case 'user': return 'bkp_scope_user';
    case 'system': return 'bkp_scope_system';
    case 'restore': return 'bkp_scope_restore';
    default: return UNKNOWN.key;
  }
}

export function triggerKey(triggeredBy: string): TranslationKey {
  switch (triggeredBy) {
    case 'CRON': return 'bkp_trigger_cron';
    case 'MANUAL': return 'bkp_trigger_manual';
    case 'RESTORE': return 'bkp_scope_restore';
    default: return UNKNOWN.key;
  }
}

/** `lastStatus` of a schedule. */
export function scheduleStatusLabel(status: string | null): Label {
  switch (status) {
    case 'COMPLETED': return RESULT_LABELS.ok;
    case 'PARTIAL': return RESULT_LABELS.partial;
    case 'FAILED': return RESULT_LABELS.failed;
    case 'SKIPPED': return RESULT_LABELS.skipped;
    case 'RUNNING': return RESULT_LABELS.running;
    case 'INVALID_CRON': return { key: 'bkp_sched_invalid_cron', tone: 'error' };
    case 'INVALID': return { key: 'bkp_sched_invalid', tone: 'error' };
    case null: case '': return { key: 'bkp_sched_never', tone: 'muted' };
    default: return UNKNOWN;
  }
}

/** Backup state of a mailbox. */
export function mailboxLabel(m: Pick<OverviewMailbox, 'backups' | 'lastError'>): Label {
  if (m.lastError !== null) return { key: 'bkp_mb_failed', tone: 'error' };
  return m.backups > 0 ? { key: 'bkp_mb_ok', tone: 'ok' } : { key: 'bkp_mb_none', tone: 'warn' };
}

export interface RetentionChip extends Label {
  /** ISO date for the `{date}` placeholder. */
  date?: string;
  /** Texts for the `{reasons}` placeholder. */
  reasons?: TranslationKey[];
}

/** Why and how long a stored run is kept. */
export function retentionChips(
  run: Pick<BackupRun, 'expired' | 'archives' | 'keepReasons' | 'expiresAt' | 'pin' | 'lock'>, now: Date = new Date(),
): RetentionChip[] {
  if (run.expired) return [{ key: 'bkp_state_expired', tone: 'muted' }];
  if (run.archives === 0) return [];
  const chips: RetentionChip[] = [];
  if (run.pin) chips.push({ key: 'bkp_state_pinned', tone: 'info' });
  if (run.lock && run.lock.until === null) chips.push({ key: 'bkp_state_locked_open', tone: 'info' });
  else if (run.lock?.until && new Date(run.lock.until) > now) chips.push({ key: 'bkp_state_locked', tone: 'info', date: run.lock.until });
  // the age rule is told by the expiry date when there is one
  const rules = run.keepReasons.filter((r) => ['last', 'daily', 'weekly', 'monthly', 'yearly'].includes(r) || (r === 'age' && !run.expiresAt));
  if (rules.length) chips.push({ key: 'bkp_state_keep', tone: 'ok', reasons: rules.map((r) => KEEP_REASON_KEYS[r]) });
  if (run.keepReasons.includes('newest')) chips.push({ key: 'bkp_state_newest', tone: 'ok' });
  if (run.keepReasons.includes('preexisting')) chips.push({ key: 'bkp_state_preexisting', tone: 'muted' });
  if (run.keepReasons.includes('delete-failed')) chips.push({ key: 'bkp_state_delete_failed', tone: 'warn' });
  else if (run.expiresAt) {
    chips.push(new Date(run.expiresAt) > now
      ? { key: 'bkp_state_expires', tone: 'muted', date: run.expiresAt }
      : { key: 'bkp_state_due', tone: 'warn' });
  }
  return chips.length ? chips : [{ key: 'bkp_state_until_deleted', tone: 'muted' }];
}

// ─── Month calendar (UTC days, like the API) ────────────────────────────────

const DAY_MS = 86_400_000;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function utcToday(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** `2026-12` shifted by n months. */
export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** Weeks (Monday first) of a month; null = day of another month. */
export function monthWeeks(month: string): Array<Array<string | null>> {
  const first = Date.parse(`${month}-01T00:00:00Z`);
  const count = Math.round((Date.parse(`${shiftMonth(month, 1)}-01T00:00:00Z`) - first) / DAY_MS);
  const lead = (new Date(first).getUTCDay() + 6) % 7;
  return Array.from({ length: Math.ceil((lead + count) / 7) }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => {
      const n = w * 7 + d - lead;
      return n < 0 || n >= count ? null : isoDay(first + n * DAY_MS);
    }));
}

/** Day a key moves to in the calendar (never beyond today), or null for any other key. */
export function calendarKeyTarget(date: string, key: string, today: string): string | null {
  const ms = Date.parse(`${date}T00:00:00Z`);
  const weekday = (new Date(ms).getUTCDay() + 6) % 7;
  const days: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -weekday, End: 6 - weekday };
  let to: string;
  if (days[key] !== undefined) to = isoDay(ms + days[key] * DAY_MS);
  else if (key === 'PageUp' || key === 'PageDown') {
    const month = shiftMonth(date.slice(0, 7), key === 'PageUp' ? -1 : 1);
    const last = monthWeeks(month).flat().filter((d) => d !== null).at(-1)!;
    to = `${month}-${date.slice(8)}` > last ? last : `${month}-${date.slice(8)}`;
  } else return null;
  return to > today ? today : to;
}

// ─── Keep rules of a schedule ───────────────────────────────────────────────

export const KEEP_FIELDS = ['keepLast', 'keepDaily', 'keepWeekly', 'keepMonthly', 'keepYearly'] as const;
export type KeepField = typeof KEEP_FIELDS[number];
export type KeepRules = { retentionDays: number } & Record<KeepField, number | null>;
/** Form state: text fields, '' = rule off. */
export type KeepForm = Record<'retentionDays' | KeepField, string>;

/** Stages the recommended schedules get (backup-service recommendedSchedules). */
export const RECOMMENDED_TIERS = { keepDaily: 7, keepWeekly: 4, keepMonthly: 6 } as const;

export const KEEP_PRESETS: ReadonlyArray<{ key: TranslationKey; rules: Partial<Record<KeepField, number>> }> = [
  { key: 'bkp_preset_week', rules: { keepDaily: 7 } },
  { key: 'bkp_preset_recommended', rules: RECOMMENDED_TIERS },
  { key: 'bkp_preset_long', rules: { keepDaily: 14, keepWeekly: 8, keepMonthly: 12, keepYearly: 2 } },
];

export function keepForm(s: { retentionDays?: number } & Partial<Record<KeepField, number | null>>): KeepForm {
  const text = (n: number | null | undefined): string => (n == null ? '' : String(n));
  return {
    retentionDays: text(s.retentionDays ?? 30), keepLast: text(s.keepLast), keepDaily: text(s.keepDaily),
    keepWeekly: text(s.keepWeekly), keepMonthly: text(s.keepMonthly), keepYearly: text(s.keepYearly),
  };
}

/** The rules of the form, or the fields that are not a whole number from 1 to 3650. */
export function parseKeepForm(f: KeepForm): { rules: KeepRules } | { invalid: Array<keyof KeepForm> } {
  const invalid: Array<keyof KeepForm> = [];
  const num = (k: keyof KeepForm): number | null => {
    const v = f[k].trim();
    if (!v && k !== 'retentionDays') return null;
    const n = /^\d{1,4}$/.test(v) ? Number(v) : 0;
    if (n < 1 || n > 3650) invalid.push(k);
    return n;
  };
  const rules: KeepRules = {
    retentionDays: num('retentionDays') ?? 0, keepLast: num('keepLast'), keepDaily: num('keepDaily'),
    keepWeekly: num('keepWeekly'), keepMonthly: num('keepMonthly'), keepYearly: num('keepYearly'),
  };
  return invalid.length ? { invalid } : { rules };
}

/** True for a schedule that keeps its backups by age only. */
export function withoutTiers(s: Partial<Record<KeepField, number | null>>): boolean {
  return KEEP_FIELDS.every((k) => s[k] == null);
}

/** Days between two runs of a common cron expression, or null. */
export function cronIntervalDays(cron: string): number | null {
  const [m, h, dom, mon, dow, ...rest] = cron.trim().split(/\s+/);
  const n = (v: string | undefined): boolean => /^\d+$/.test(v ?? '');
  if (rest.length || !n(m) || mon !== '*') return null;
  if (h === '*' && dom === '*' && dow === '*') return 1 / 24;
  if (!n(h)) return null;
  if (dom === '*' && dow === '*') return 1;
  if (dom === '*' && n(dow)) return 7;
  return n(dom) && dow === '*' ? 30 : null;
}

/** About how many runs the rules keep once the schedule has run long enough. */
export function estimateKeptRuns(r: KeepRules, intervalDays: number): number {
  let covered = r.retentionDays; // days back in time that already hold runs
  let runs = Math.max(1, Math.ceil(covered / intervalDays));
  for (const [n, days] of [[r.keepLast, 0], [r.keepDaily, 1], [r.keepWeekly, 7], [r.keepMonthly, 30], [r.keepYearly, 365]] as const) {
    if (!n) continue;
    const step = Math.max(days, intervalDays); // only periods that contain a run count
    runs += Math.max(0, n - Math.floor(covered / step));
    covered = Math.max(covered, n * step);
  }
  return runs;
}

// ─── Stored archives ────────────────────────────────────────────────────────

/** Archives of one mailbox (same matching as the backup-service: user id, clash suffix, address). */
export function mailboxSources(m: Pick<OverviewMailbox, 'mailboxId' | 'userId' | 'email' | 'shared'>, sources: readonly RestoreSource[]): RestoreSource[] {
  const address = m.email.replace(/[^A-Za-z0-9._+@-]/g, '_').toLowerCase();
  return sources.filter((s) => {
    const clash = s.kind === 'full' ? /~([A-Za-z0-9_-]+)\.(?:zip|snap)(\.enc)?$/.exec(s.key)?.[1] : undefined;
    if (clash) return clash === m.mailboxId;
    if (s.ownerUserId) return s.ownerUserId === m.userId;
    return !!s.shared === m.shared && s.ownerEmail?.toLowerCase() === address;
  });
}

/** Keys of all archives of a full backup run. */
export function fullRunKeys(runId: string, keys: readonly string[]): string[] {
  return keys.filter((k) => k.startsWith('full-backup/') && k.split('/').length >= 4 && [runId, `${runId}.ext`].includes(k.split('/')[2]!)); // .ext: the copy lies on the external storage
}
