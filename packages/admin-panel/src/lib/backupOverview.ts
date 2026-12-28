/**
 * BCP → Backup & Restore: API types of the run / overview routes and the pure logic
 * behind them (API value → text key, retention state, month grid, keep rules).
 * Only type imports — unit-tested with `node --test`.
 */
import type { TranslationKey } from '../i18n/translations.js';
import type { RestoreSource } from './backupRestore.js';

export type RunResult = 'running' | 'ok' | 'partial' | 'failed' | 'skipped';
export type KeepReason =
  | 'last' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'age' | 'pinned' | 'newest' | 'preexisting' | 'delete-failed' | 'elsewhere';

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
  nextRunAt?: string | null;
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

  preexisting: 'bkp_keep_preexisting',
  'delete-failed': 'bkp_keep_delete_failed',
  elsewhere: 'bkp_keep_elsewhere',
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
  run: Pick<BackupRun, 'expired' | 'archives' | 'keepReasons' | 'expiresAt' | 'pin'>, now: Date = new Date(),
): RetentionChip[] {
  if (run.expired) return [{ key: 'bkp_state_expired', tone: 'muted' }];
  if (run.archives === 0) return [];
  // nothing here keeps or expires it: it is not on a storage of this server any more
  if (run.keepReasons.includes('elsewhere')) return [{ key: 'bkp_state_elsewhere', tone: 'warn' }];
  const chips: RetentionChip[] = [];
  if (run.pin) chips.push({ key: 'bkp_state_pinned', tone: 'info' });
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

/** Keep rules of the suggestion for a new mailbox schedule. */
export const RECOMMENDED_TIERS = { keepDaily: 7, keepWeekly: 4, keepMonthly: 6 } as const;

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

// ─── Cadence of a schedule (cron) ──────────────────────────────────────

export interface Cadence {
  kind: 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom';
  minute: number;
  hour: number;
  /** Weekly: 0 (Sunday) … 6, ascending. */
  weekdays: number[];
  /** Monthly: day of the month. */
  day: number;
}

/** `1`, `1,3,5` or `1-5` (7 = Sunday); null for anything else. */
function parseWeekdays(field: string): number[] | null {
  const days = new Set<number>();
  for (const part of field.split(',')) {
    const m = /^([0-7])(?:-([0-7]))?$/.exec(part);
    if (!m || Number(m[2] ?? m[1]) < Number(m[1])) return null;
    for (let d = Number(m[1]); d <= Number(m[2] ?? m[1]); d++) days.add(d % 7);
  }
  return [...days].sort((a, b) => a - b);
}

/** The simple shapes of a 5-field cron expression; everything else is 'custom'. */
export function parseCadence(cron: string): Cadence {
  const [m = '', h = '', dom = '', mon = '', dow = '', ...rest] = cron.trim().split(/\s+/);
  const num = (v: string, min: number, max: number): number | null => (/^\d{1,2}$/.test(v) && Number(v) >= min && Number(v) <= max ? Number(v) : null);
  const minute = num(m, 0, 59);
  const hour = num(h, 0, 23);
  const day = num(dom, 1, 31);
  const base = { minute: minute ?? 0, hour: hour ?? 2, weekdays: [1], day: day ?? 1 };
  const custom: Cadence = { ...base, kind: 'custom' };
  if (rest.length || minute === null || mon !== '*') return custom;
  if (h === '*' && dom === '*' && dow === '*') return { ...base, kind: 'hourly' };
  if (hour === null) return custom;
  if (dom === '*' && dow === '*') return { ...base, kind: 'daily' };
  if (dom === '*') {
    const weekdays = parseWeekdays(dow);
    return weekdays ? { ...base, kind: 'weekly', weekdays } : custom;
  }
  return day !== null && dow === '*' ? { ...base, kind: 'monthly' } : custom;
}

export function cadenceCron(c: Omit<Cadence, 'kind'> & { kind: Exclude<Cadence['kind'], 'custom'> }): string {
  switch (c.kind) {
    case 'hourly':  return `${c.minute} * * * *`;
    case 'daily':   return `${c.minute} ${c.hour} * * *`;
    case 'weekly':  return `${c.minute} ${c.hour} * * ${c.weekdays.join(',')}`;
    case 'monthly': return `${c.minute} ${c.hour} ${c.day} * *`;
  }
}

/** Average days between two runs of a common cron expression, or null. */
export function cronIntervalDays(cron: string): number | null {
  const c = parseCadence(cron);
  switch (c.kind) {
    case 'hourly':  return 1 / 24;
    case 'daily':   return 1;
    case 'weekly':  return 7 / c.weekdays.length;
    case 'monthly': return 30;
    default:        return null;
  }
}

export const browserZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Calendar day of the browser as a number of days. */
const localDay = (d: Date): number => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS;

/**
 * The time of a schedule as the page shows and edits it. One without a zone runs in UTC (made before 12.6): it is
 * turned into the zone of the browser (`converted`), with the offset of its next run. What cannot be turned (own cron
 * expressions, a day of the month that would become another one) stays UTC, `timeZone` null.
 */
export function scheduleTime(s: { cron: string; timeZone?: string | null; nextRunAt?: string | null }): { cadence: Cadence; cron: string; timeZone: string | null; converted: boolean } {
  const cadence = parseCadence(s.cron);
  const asStored = { cadence, cron: s.cron, timeZone: s.timeZone ?? null, converted: false };
  const zone = browserZone();
  if (s.timeZone || cadence.kind === 'custom' || !s.nextRunAt || zone === 'UTC') return asStored;
  const at = new Date(s.nextRunAt);
  const shift = localDay(at) - Math.floor(at.getTime() / DAY_MS);
  if (cadence.kind === 'monthly' && shift) return asStored;
  const weekdays = cadence.weekdays.map((d) => (d + shift + 7) % 7).sort((a, b) => a - b);
  const local = { ...cadence, kind: cadence.kind, hour: cadence.kind === 'hourly' ? cadence.hour : at.getHours(), minute: at.getMinutes(), weekdays };
  return { cadence: local, cron: cadenceCron(local), timeZone: zone, converted: true };
}

/** The clocks of the browser's zone change during the year. */
export function hasSummerTime(year: number = new Date().getFullYear()): boolean {
  return new Date(year, 0, 1).getTimezoneOffset() !== new Date(year, 6, 1).getTimezoneOffset();
}

/** "in 5 Std." up to the next run; null once it has passed. */
export function waitText(at: Date, now: Date): { key: TranslationKey; n: number } | null {
  const minutes = Math.ceil((at.getTime() - now.getTime()) / 60_000);
  if (minutes <= 0) return null;
  if (minutes < 60) return { key: 'bsc_in_minutes', n: minutes };
  return minutes < 48 * 60 ? { key: 'bsc_in_hours', n: Math.round(minutes / 60) } : { key: 'bsc_in_days', n: Math.floor(minutes / 1440) };
}

export type RelativeDay = 'today' | 'tomorrow' | 'yesterday';

/** Judged in the browser's time zone, the one in which the page prints times. */
export function relativeDay(at: Date, now: Date = new Date()): RelativeDay | null {
  return ({ [-1]: 'yesterday', 0: 'today', 1: 'tomorrow' } as Record<number, RelativeDay>)[localDay(at) - localDay(now)] ?? null;
}

/** A failed check or clean-up of the store that no health reason tells (yet). */
export function storeCareIssues(
  store: BackupOverview['storage']['store'], reasons: ReadonlyArray<Pick<HealthReason, 'code'>>,
): Array<'check' | 'gc'> {
  const told = (...codes: string[]) => reasons.some((r) => codes.includes(r.code));
  const issues: Array<'check' | 'gc'> = [];
  if (store?.checkFailed && !told('store-check-failed')) issues.push('check');
  if (store?.lastGc && store.lastGc.status !== 'COMPLETED' && !told('store-gc-braked', 'store-gc-stale')) issues.push('gc');
  return issues;
}

// ─── Retention of manual backups ────────────────────────────────────────────

/** True when saving `next` days can delete backups that the stored rule would keep. */
export function needsRetentionConfirm(stored: number | null, next: number | null): boolean {
  return next !== null && (stored === null || next < stored);
}

// ─── Suggestion for a new schedule ──────────────────────────────────────────

export type SuggestionKind = 'full' | 'system';

export interface Suggestion {
  nameKey: TranslationKey;
  hour: number;
  minute: number;
  cron: string;
  retentionDays: number;
  keep: Partial<Record<KeepField, number>>;
  /** True: a schedule of this kind exists, the time is 30 minutes after the latest one. */
  shifted: boolean;
}

/** `schedules`: their times in the zone of the browser (scheduleTime). */
export function suggestSchedule(kind: SuggestionKind, schedules: ReadonlyArray<{ scope: string; cron: string; secondCopy?: boolean }>): Suggestion {
  const times = schedules.filter((s) => s.scope === kind && !s.secondCopy)
    .map((s) => parseCadence(s.cron))
    .filter((c) => c.kind !== 'custom' && c.kind !== 'hourly')
    .map((c) => c.hour * 60 + c.minute);
  const at = times.length ? (Math.max(...times) + 30) % 1440 : kind === 'full' ? 180 : 90; // not between 2 and 3: that hour is missing on the day the clocks go forward
  const [hour, minute] = [Math.floor(at / 60), at % 60];
  return {
    nameKey: kind === 'full' ? 'bsc_name_full' : 'bsc_name_system',
    hour, minute, cron: `${minute} ${hour} * * *`,
    // mailboxes: the age rule covers no more than the daily stages do
    ...(kind === 'full' ? { retentionDays: 7, keep: RECOMMENDED_TIERS } : { retentionDays: 30, keep: {} }),
    shifted: times.length > 0,
  };
}

/** About how many runs the rules keep once the schedule has run long enough. */
export function estimateKeptRuns(r: KeepRules, intervalDays: number): number {
  let covered = r.retentionDays; // days back in time that already hold runs
  let runs = Math.max(1, Math.ceil(covered / intervalDays));
  for (const [n, days] of [[r.keepLast, 0], [r.keepDaily, 1], [r.keepWeekly, 7], [r.keepMonthly, 30], [r.keepYearly, 365]] as const) {
    if (!n) continue;
    const step = Math.max(days, intervalDays); // only periods that contain a run count
    // the period that is still running always holds one of the newest runs
    runs += Math.max(0, n - Math.floor(covered / step) - (step > intervalDays ? 1 : 0));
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
  return keys.filter((k) => k.startsWith('full-backup/') && k.split('/').length >= 4 && (k.split('/')[2] === runId || k.split('/')[2]!.startsWith(`${runId}.ext.`))); // .ext.<id>: the copy lies on the external storage
}

/** What `after` deletes that `before` (the stored rules) would have kept. */
export function newlyExpiring(after: RetentionPreview, before: RetentionPreview): RetentionPreview['expiring'] {
  const had = new Map(before.runs.map((r) => [r.id, r.expiringArchives]));
  const more = after.runs.filter((r) => r.expiringArchives > (had.get(r.id) ?? 0));
  return { runs: more.length, archives: more.reduce((n, r) => n + r.expiringArchives, 0), bytes: more.reduce((n, r) => n + r.expiringBytes, 0) };
}

/** The rules in two short lines: what is kept in full, and what older backups stay (null = none). A rule whose periods end inside the full time says nothing. */
export function retentionText(r: KeepRules, intervalDays: number | null, t: (key: TranslationKey) => string): { all: string; also: string | null } {
  // periods count from today, and the one that is running holds the newest backup
  const adds = (n: number | null, period: number): n is number => !!n && n > 1 && !(intervalDays && (n - 1) * Math.max(period, intervalDays) <= r.retentionDays);
  const tiers = ([[r.keepDaily, 1, 'bsc_say_daily'], [r.keepWeekly, 7, 'bsc_say_weekly'], [r.keepMonthly, 31, 'bsc_say_monthly'], [r.keepYearly, 366, 'bsc_say_yearly']] as const)
    .flatMap(([n, period, key]) => (adds(n, period) ? [fill(t(key), { n })] : []));
  const parts = [...(tiers.length ? [fill(t('bsc_say_also'), { list: tiers.join(', ') })] : []), ...(adds(r.keepLast, 0) ? [fill(t('bsc_say_last'), { n: r.keepLast })] : [])];
  return {
    all: fill(t(r.retentionDays === 1 ? 'bsc_say_day' : 'bsc_say_days'), { days: r.retentionDays }),
    also: parts.join(' · ') || null,
  };
}

// ─── The monthly ZIP copy ───────────────────────────────────────────────────

/** There is at most one copy schedule; a switched off one counts too. */
export const copyTaken = (schedules: ReadonlyArray<{ secondCopy?: boolean | undefined }>): boolean => schedules.some((s) => s.secondCopy);

/** Request body of a copy schedule: the server fixes everything else. `secondCopy` is set on create only. */
export function copyScheduleBody(form: { name: string; day: number; hour: number; minute: number }, create: boolean): {
  name: string; cron: string; secondCopy?: true;
} {
  const cron = cadenceCron({ kind: 'monthly', day: form.day, hour: form.hour, minute: form.minute, weekdays: [] });
  return { name: form.name.trim(), cron, ...(create ? { secondCopy: true as const } : {}) };
}

// ─── Address of the settings page ───────────────────────────────────────────

export const SETTINGS_TABS = ['schedules', 'retention', 'storage', 'protection'] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

export const settingsPath = (tab: SettingsTab, anchor?: string): string => `/backups/settings/${tab}${anchor ? `#${anchor}` : ''}`;

export const settingsTabOf = (param: string | undefined): SettingsTab | null => SETTINGS_TABS.find((t) => t === param) ?? null;

/** The tab in which something can be done about a health reason. */
export function settingsTabOfReason(code: string): SettingsTab {
  if (code.startsWith('key-')) return 'protection';
  if (code.startsWith('copy-') || code.startsWith('store-') || code === 'temp-space-low') return 'storage';
  return code === 'expiry-failed' ? 'retention' : 'schedules';
}
