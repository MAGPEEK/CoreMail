/**
 * 10.13: optional S3 Object Lock for stored backups (pure, unit-testable).
 *
 * CoreMail never switches Object Lock on for a bucket: it only works on a bucket
 * created with Object Lock (S3 / MinIO `--with-lock`). When the bucket has it and
 * the admin enabled it (BackupSettings), every uploaded backup object gets a
 * retention (mode GOVERNANCE | COMPLIANCE, retain-until = upload + days). Deleting
 * a backup (admin action or schedule expiry) is refused while an object is still
 * under retention — on a versioned lock bucket a plain delete would only add a
 * delete marker and the UI would claim a deletion that did not happen.
 */

export type ObjectLockMode = 'GOVERNANCE' | 'COMPLIANCE';
export const OBJECT_LOCK_MODES: readonly ObjectLockMode[] = ['GOVERNANCE', 'COMPLIANCE'];
/** Retention days an admin may set (1 day … 10 years). */
export const OBJECT_LOCK_MAX_DAYS = 3650;

export interface ObjectLockSettings {
  enabled: boolean;
  mode: ObjectLockMode;
  days: number;
}

export const DEFAULT_OBJECT_LOCK: ObjectLockSettings = { enabled: false, mode: 'GOVERNANCE', days: 30 };

/** Object Lock state of the backup bucket. */
export type BucketLockState =
  | { available: true }
  /** not-enabled: the bucket was created without Object Lock; unreachable: storage not configured / error. */
  /** unreadable: the state could not be read; it counts as not-enabled only while the setting is off. */
  | { available: false; reason: 'not-enabled' | 'unreachable'; detail?: string; unreadable?: true };

/** Name, code and HTTP status of a storage error for admins. Never its message: that can quote the configured endpoint. */
export function errorLabel(err: unknown): string {
  const e = (err ?? {}) as { name?: unknown; code?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const parts = [e.name, e.code].filter((v, i, all): v is string => typeof v === 'string' && /^[\w.-]{1,60}$/.test(v) && all.indexOf(v) === i);
  const status = e.$metadata?.httpStatusCode;
  return [...parts, ...(typeof status === 'number' ? [`HTTP ${status}`] : [])].join(', ') || 'Error';
}

export class BackupObjectLockedError extends Error {
  constructor(readonly key: string, readonly retainUntil: Date, readonly mode: string) {
    super(mode === 'LEGAL_HOLD'
      ? 'Die Sicherung ist im Speicher per Legal Hold gesperrt und kann nicht gelöscht werden'
      : `Die Sicherung ist bis ${retainUntil.toISOString().slice(0, 10)} per Objektsperre (${mode}) geschützt und kann erst danach gelöscht werden`);
    this.name = 'BackupObjectLockedError';
  }
}

/** 10.13 review: the Object Lock state of a backup could not be determined — nothing is deleted. */
export class BackupLockStateUnknownError extends Error {
  constructor(readonly key: string, detail?: string) {
    super(`Der Sperrstatus der Sicherung im Speicher ist nicht prüfbar${detail ? ` (${detail})` : ''} — es wird nichts gelöscht. Bitte später erneut versuchen.`);
    this.name = 'BackupLockStateUnknownError';
  }
}

/** A stored object shows no lock although it was uploaded with one: the account may not read retentions, or the storage ignored it. */
export class ObjectLockUnverifiedError extends Error {
  constructor(readonly key: string) {
    super(`Die Objektsperre von ${key} ist im Speicher nicht nachweisbar — dem Zugangskonto fehlt vermutlich das Recht, Aufbewahrungsfristen zu lesen. Sicherung nicht abgeschlossen`);
    this.name = 'ObjectLockUnverifiedError';
  }
}

type HeadLike = Parameters<typeof activeRetention>[0];

/**
 * Throws when an object must not be deleted (fail-closed): BackupObjectLockedError
 * while a retention or legal hold is active, BackupLockStateUnknownError when the
 * bucket's lock state or the object's head cannot be read. `head` resolves to
 * 'gone' for a missing object. A bucket without Object Lock needs no head check.
 */
export async function checkDeletable(
  key: string, lockState: () => Promise<BucketLockState>, head: () => Promise<HeadLike | 'gone'>, now: Date = new Date(),
): Promise<void> {
  const state = await lockState();
  if (!state.available) {
    if (state.reason === 'unreachable') throw new BackupLockStateUnknownError(key, state.detail);
    return;
  }
  let h: HeadLike | 'gone';
  try { h = await head(); } catch (err) { throw new BackupLockStateUnknownError(key, err instanceof Error ? err.message : String(err)); }
  if (h === 'gone') return;
  const r = activeRetention(h, now);
  if (r) throw new BackupObjectLockedError(key, r.until, r.mode);
}

/** Settings row (or nothing) → settings with valid values. */
export function objectLockSettingsOf(row: { objectLockEnabled?: boolean; objectLockMode?: string; objectLockDays?: number } | null | undefined): ObjectLockSettings {
  if (!row) return { ...DEFAULT_OBJECT_LOCK };
  const mode = OBJECT_LOCK_MODES.includes(row.objectLockMode as ObjectLockMode) ? row.objectLockMode as ObjectLockMode : 'GOVERNANCE';
  const days = Number.isInteger(row.objectLockDays) && row.objectLockDays! >= 1 && row.objectLockDays! <= OBJECT_LOCK_MAX_DAYS ? row.objectLockDays! : DEFAULT_OBJECT_LOCK.days;
  return { enabled: row.objectLockEnabled === true, mode, days };
}

/** Validates a PUT body (all three fields required). */
export function parseObjectLockInput(body: unknown): { ok: true; value: ObjectLockSettings } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof b['enabled'] !== 'boolean') return { ok: false, error: 'enabled must be a boolean' };
  if (!OBJECT_LOCK_MODES.includes(b['mode'] as ObjectLockMode)) return { ok: false, error: 'mode must be GOVERNANCE or COMPLIANCE' };
  const days = b['days'];
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > OBJECT_LOCK_MAX_DAYS) {
    return { ok: false, error: `days must be an integer from 1 to ${OBJECT_LOCK_MAX_DAYS}` };
  }
  return { ok: true, value: { enabled: b['enabled'], mode: b['mode'] as ObjectLockMode, days } };
}

/** PutObject / CreateMultipartUpload parameters for a new backup object ({} = no retention). */
export function objectLockParams(
  settings: ObjectLockSettings, bucket: BucketLockState, now: Date = new Date(),
): { ObjectLockMode?: ObjectLockMode; ObjectLockRetainUntilDate?: Date } {
  if (!settings.enabled || !bucket.available) return {};
  return { ObjectLockMode: settings.mode, ObjectLockRetainUntilDate: new Date(now.getTime() + settings.days * 86_400_000) };
}

// ── Incremental backups: objects many backups share (docs/plans/backup-incremental.md, section F) ──

const DAY_MS = 86_400_000;

/** Protection of one stored object. */
export interface ObjectLock { mode: ObjectLockMode; until: Date }

/** Length of a lock period in days (BACKUP_LOCK_PERIOD_DAYS, 1–365). */
export function lockPeriodDays(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env['BACKUP_LOCK_PERIOD_DAYS'] || NaN);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : 30;
}

/** Whole seconds, rounded up: a store that keeps no milliseconds must not seem to hold an earlier date. */
const inSeconds = (ms: number): Date => new Date(Math.ceil(ms / 1000) * 1000);

/**
 * Locks of an incremental backup created at `created`: `run` for its index and pim archive, `objects` for
 * everything they list. Objects get one date per period (end of the period + lock days), so a later backup of
 * the same period need not extend them again; it is never earlier than that of the run.
 */
export function snapshotLocks(s: ObjectLockSettings, created: Date, periodDays = lockPeriodDays()): { run: ObjectLock; objects: ObjectLock } {
  const at = created.getTime();
  const period = periodDays * DAY_MS;
  const periodEnd = (Math.floor(at / period) + 1) * period;
  // shortcut: at the cap the date moves with every run, which then extends everything; a smaller lock time avoids it
  const objects = Math.min(periodEnd + s.days * DAY_MS, at + OBJECT_LOCK_MAX_DAYS * DAY_MS);
  return { run: { mode: s.mode, until: inSeconds(at + s.days * DAY_MS) }, objects: { mode: s.mode, until: inSeconds(objects) } };
}

const strength = (mode: ObjectLockMode): number => OBJECT_LOCK_MODES.indexOf(mode);

/** Does `held` protect at least as long and as strictly as `wanted`? */
export const lockCovers = (held: ObjectLock | null | undefined, wanted: ObjectLock): boolean =>
  !!held && strength(held.mode) >= strength(wanted.mode) && held.until.getTime() >= wanted.until.getTime();

/** The later date and the stricter mode of both: what is written never protects less than what was there. */
export function strongestLock(a: ObjectLock | null, b: ObjectLock | null): ObjectLock | null {
  if (!a || !b) return a ?? b;
  return { mode: strength(a.mode) >= strength(b.mode) ? a.mode : b.mode, until: a.until >= b.until ? a.until : b.until };
}

/** The active retention of an object (HeadObject), without a legal hold. */
export function heldLock(head: HeadLike): ObjectLock | null {
  const r = activeRetention({ ObjectLockRetainUntilDate: head.ObjectLockRetainUntilDate, ObjectLockMode: head.ObjectLockMode });
  return r && { mode: r.mode as ObjectLockMode, until: r.until };
}

/** The retention of an object (HeadObject) that still blocks a delete, or null. */
export function activeRetention(
  head: { ObjectLockRetainUntilDate?: Date | undefined; ObjectLockMode?: string | undefined; ObjectLockLegalHoldStatus?: string | undefined },
  now: Date = new Date(),
): { until: Date; mode: string } | null {
  if (head.ObjectLockLegalHoldStatus === 'ON') return { until: new Date(8_640_000_000_000_000), mode: 'LEGAL_HOLD' };
  const until = head.ObjectLockRetainUntilDate;
  if (!(until instanceof Date) || Number.isNaN(until.getTime()) || until.getTime() <= now.getTime()) return null;
  return { until, mode: head.ObjectLockMode ?? 'GOVERNANCE' };
}
