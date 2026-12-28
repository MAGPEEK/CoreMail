/**
 * Backup schedules (9.1.x BCP review): input validation for
 * POST/PUT /backup/admin/schedules, the reload signature of a registered
 * CronJob, and the expiry rule of `retentionDays`. Pure, unit-tested.
 */

import { isValidTimeZone } from '@coremail/core/calendar';

/** Keep rules of a schedule (retention-tiers.ts); null = rule off. */
export const KEEP_FIELDS = ['keepLast', 'keepDaily', 'keepWeekly', 'keepMonthly', 'keepYearly'] as const;
export type KeepField = typeof KEEP_FIELDS[number];

export interface ScheduleData extends Partial<Record<KeepField, number | null>> {
  name: string;
  cron: string;
  /** IANA zone of the cron expression; null = UTC. */
  timeZone?: string | null;
  /** 9.3: 'system' = database dump + object-store manifest (system-backup.ts). */
  scope: 'full' | 'user' | 'system';
  /** 'snapshot' = incremental into the deduplicated store (scope full or user). */
  format: 'zip' | 'mbox' | 'pgdump' | 'snapshot';
  targetUserId: string | null;
  retentionDays: number;
  enabled: boolean;
  /** The monthly ZIP copy (at most one schedule); set on create only. */
  secondCopy?: boolean;
}

export type ScheduleInput = { ok: true; data: Partial<ScheduleData> } | { ok: false; error: string; code?: string };

/** What makes a schedule the monthly ZIP copy. Only the newest one is kept: the age rule must not keep the previous copy as well. */
export const COPY_VALUES = { scope: 'full', format: 'zip', targetUserId: null, retentionDays: 1, keepLast: 1, secondCopy: true } as const satisfies Partial<ScheduleData>;
/** Once a month, every month: one time on one day from 1 to 28. */
const MONTHLY_CRON = /^\d{1,2}\s+\d{1,2}\s+(0?[1-9]|1\d|2[0-8])\s+\*\s+\*$/;

const RETENTION_MIN = 1;
const RETENTION_MAX = 3650;

/** A retention value (1..3650) from a request body. */
export function parseRetentionDays(n: unknown, field: string): { ok: true; days: number } | { ok: false; error: string } {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < RETENTION_MIN || n > RETENTION_MAX) {
    return { ok: false, error: `${field} must be ${RETENTION_MIN}..${RETENTION_MAX}` };
  }
  return { ok: true, days: n };
}

/**
 * Validates a create (`partial=false`) or update body. Full backups are ZIP
 * archives or incremental (snapshot), any other format becomes zip;
 * `scope: 'user'` needs a target user. `current` is the stored row for updates,
 * so the scope/target combination is checked on the merged result. The monthly
 * ZIP copy (`secondCopy`, create only) has fixed values: a body may leave them
 * out or repeat them, never change them.
 */
export function parseScheduleInput(body: unknown, current?: ScheduleData): ScheduleInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const out: Partial<ScheduleData> = {};
  const create = current === undefined;

  if (b['name'] !== undefined || create) {
    if (typeof b['name'] !== 'string' || !b['name'].trim() || b['name'].length > 120) return { ok: false, error: 'name required (max 120 characters)' };
    out.name = b['name'].trim();
  }
  if (b['cron'] !== undefined || create) {
    if (typeof b['cron'] !== 'string' || !b['cron'].trim() || b['cron'].length > 120) return { ok: false, error: 'cron required' };
    out.cron = b['cron'].trim();
  }
  if (b['timeZone'] !== undefined) {
    const zone = b['timeZone'];
    if (zone !== null && (typeof zone !== 'string' || zone.length > 64 || !isValidTimeZone(zone))) return { ok: false, error: 'unknown timeZone' };
    out.timeZone = zone as string | null;
  }
  if (b['scope'] !== undefined) {
    if (b['scope'] !== 'full' && b['scope'] !== 'user' && b['scope'] !== 'system') return { ok: false, error: 'scope must be full, user or system' };
    out.scope = b['scope'];
  }
  if (b['format'] !== undefined) {
    if (b['format'] !== 'zip' && b['format'] !== 'mbox' && b['format'] !== 'pgdump' && b['format'] !== 'snapshot') return { ok: false, error: 'format must be zip, mbox or snapshot' };
    out.format = b['format'];
  }
  if (b['targetUserId'] !== undefined) {
    if (b['targetUserId'] !== null && (typeof b['targetUserId'] !== 'string' || b['targetUserId'].length > 64)) return { ok: false, error: 'invalid targetUserId' };
    out.targetUserId = (b['targetUserId'] as string | null) || null;
  }
  if (b['retentionDays'] !== undefined) {
    const n = parseRetentionDays(b['retentionDays'], 'retentionDays');
    if (!n.ok) return n;
    out.retentionDays = n.days;
  }
  // keep rules: same range, null = rule off
  for (const f of KEEP_FIELDS) {
    if (b[f] === undefined) continue;
    if (b[f] === null) { out[f] = null; continue; }
    const n = parseRetentionDays(b[f], f);
    if (!n.ok) return n;
    out[f] = n.days;
  }
  if (b['enabled'] !== undefined) {
    if (typeof b['enabled'] !== 'boolean') return { ok: false, error: 'enabled must be a boolean' };
    out.enabled = b['enabled'];
  }
  if (b['secondCopy'] !== undefined) {
    if (typeof b['secondCopy'] !== 'boolean') return { ok: false, error: 'secondCopy must be a boolean' };
    if (current && b['secondCopy'] !== (current.secondCopy ?? false)) {
      return { ok: false, error: 'Ein vorhandener Zeitplan kann nicht zur monatlichen ZIP-Kopie werden und umgekehrt', code: 'BACKUP_COPY_SWITCH' };
    }
  }
  if (current ? current.secondCopy : b['secondCopy'] === true) {
    const fixed: Partial<ScheduleData> = COPY_VALUES;
    for (const f of ['scope', 'format', 'targetUserId', 'retentionDays', ...KEEP_FIELDS] as const) {
      // the panel sends the stored values back
      if (out[f] !== undefined && out[f] !== (fixed[f] ?? null) && !(current && out[f] === (current[f] ?? null))) {
        return { ok: false, error: `Die monatliche ZIP-Kopie ist immer eine vollständige ZIP-Sicherung aller Postfächer, und nur die neueste bleibt (${f})`, code: 'BACKUP_COPY_FIXED' };
      }
    }
    if (out.cron !== undefined && out.cron !== current?.cron && !MONTHLY_CRON.test(out.cron)) {
      return { ok: false, error: 'Die ZIP-Kopie läuft einmal im Monat, an einem Tag von 1 bis 28 (cron: "M H T * *")', code: 'BACKUP_COPY_MONTHLY' };
    }
    if (create) Object.assign(out, COPY_VALUES);
  }

  const scope = out.scope ?? current?.scope ?? 'full';
  const target = out.targetUserId !== undefined ? out.targetUserId : (current?.targetUserId ?? null);
  if (scope === 'user' && !target) return { ok: false, error: 'targetUserId required for scope user' };
  if (scope === 'user' && (out.format ?? current?.format) === 'pgdump') return { ok: false, error: 'format must be zip, mbox or snapshot' };
  if (scope === 'full' || scope === 'system') {
    // system backups are always a database dump; neither has a target. A body that does not name the
    // format never turns an incremental schedule into a full copy.
    const wanted = out.format ?? (current?.scope === scope ? current.format : undefined);
    const forced = scope === 'system' ? 'pgdump' : wanted === 'snapshot' ? 'snapshot' : 'zip';
    if (out.scope !== undefined || out.format !== undefined || current?.format !== forced) out.format = forced;
    if (target) out.targetUserId = null;
  }
  if (create) {
    out.scope = scope;
    out.format ??= 'zip';
    out.targetUserId ??= null;
    out.retentionDays ??= 30;
    out.enabled ??= true;
  }
  return { ok: true, data: out };
}

/** Everything a registered CronJob captured — a change re-registers it. */
export function scheduleSignature(s: Pick<ScheduleData, 'cron' | 'timeZone' | 'scope' | 'format' | 'targetUserId'>): string {
  return [s.cron, s.timeZone ?? '', s.scope, s.format, s.targetUserId ?? ''].join('|');
}

/** Jobs of a schedule completed before this instant are expired (`retentionDays`). */
export function retentionCutoff(retentionDays: number, now: Date = new Date()): Date {
  return new Date(now.getTime() - Math.max(RETENTION_MIN, retentionDays) * 86_400_000);
}

/**
 * 9.2: ids retention must never delete — per mailbox (userId, null = schedule-level
 * job) the newest completed job that holds an archive, or the newest completed one
 * if none has an archive. `jobs` must be ordered newest first.
 */
export function newestArchivePerMailbox(jobs: ReadonlyArray<{ id: string; userId: string | null; downloadUrl: string | null }>): Set<string> {
  const withArchive = new Map<string, string>();
  const any = new Map<string, string>();
  for (const j of jobs) {
    // 10.9.3: a shared mailbox's part of a full backup has no userId — its key names the mailbox
    const shared = j.userId ? null : /^full-backup\/[^/]+\/[^/]+\/shared\/([^/]+)$/.exec(j.downloadUrl ?? '')?.[1];
    // the same mailbox whatever the format of the backup (….zip.enc, ….snap.enc)
    const k = j.userId ?? (shared ? `shared:${shared.replace(/\.(zip|snap)(\.enc)?$/, '')}` : '');
    if (!any.has(k)) any.set(k, j.id);
    if (j.downloadUrl && !withArchive.has(k)) withArchive.set(k, j.id);
  }
  const keep = new Set<string>(withArchive.values());
  for (const [k, id] of any) if (!withArchive.has(k)) keep.add(id);
  return keep;
}

/**
 * 9.2: object key of one user's part of a full backup. The run's master job id
 * is part of the key — `full-backup/<date>/<email>.zip` was shared by every full
 * backup of the same day, so a second run overwrote the first one's archive and
 * deleting either job's archive deleted the other's as well.
 */
export function fullBackupUserKey(date: Date, runId: string, email: string): string {
  const day = date.toISOString().slice(0, 10);
  const safeRun = runId.replace(/[^A-Za-z0-9_-]/g, '_');
  const safeUser = email.replace('@', '_at_').replace(/[^A-Za-z0-9._+-]/g, '_');
  return `full-backup/${day}/${safeRun}/${safeUser}.zip`;
}

/**
 * 10.9.3: object key of a shared mailbox's part of a full backup:
 * `full-backup/<day>/<runId>/shared/<email*>.zip` — one level deeper than a
 * user's part, so it never collides with a user key (restore: source.ts).
 */
export function fullBackupSharedKey(date: Date, runId: string, email: string): string {
  return fullBackupUserKey(date, runId, email).replace(/\/([^/]+)$/, '/shared/$1');
}

/**
 * Key of one mailbox's part of a full backup, unique within the run: `o'neil@x`
 * and `o_neil@x` map to the same file name, so a clash appends `~<mailboxId>`
 * ("~" never occurs in a file-safe name). `used` holds the run's keys so far.
 */
export function fullBackupMailboxKey(used: Set<string>, date: Date, runId: string, mb: { mailboxId: string; userId: string | null; email: string }): string {
  let key = (mb.userId ? fullBackupUserKey : fullBackupSharedKey)(date, runId, mb.email);
  if (used.has(key)) key = key.replace(/\.zip$/, `~${mb.mailboxId.replace(/[^A-Za-z0-9_-]/g, '_')}.zip`);
  used.add(key);
  return key;
}

/**
 * 9.3: "Empfohlene Sicherung einrichten" (BCP, explicit one click — never
 * created silently). Returns the schedules to create so that the installation
 * has (1) a nightly incremental backup of every mailbox, (2) a nightly system
 * backup (database dump + object-store manifest) and (3) a monthly ZIP full
 * backup, an independent second copy of what the deduplicated store holds once.
 * Only what is missing is returned: an existing enabled schedule of the same scope
 * counts, and one that writes ZIP full backups makes the second copy needless.
 * BACKUP_SCHEDULE (cron of the full backup, compose default "0 2 * * *") and
 * BACKUP_RETENTION_DAYS (compose default 30) set the defaults — before 9.3
 * these variables were documented but never read.
 */
export function recommendedSchedules(
  existing: ReadonlyArray<Pick<ScheduleData, 'scope' | 'enabled' | 'secondCopy'> & { format?: string }>,
  env: Record<string, string | undefined> = process.env,
  isValidCron: (cron: string) => boolean = (c) => /^\S+(\s+\S+){4}$/.test(c.trim()),
): ScheduleData[] {
  const envCron = (env['BACKUP_SCHEDULE'] ?? '').trim();
  const fullCron = envCron && isValidCron(envCron) ? envCron : '0 2 * * *';
  const days = Number(env['BACKUP_RETENTION_DAYS']);
  const retentionDays = Number.isInteger(days) && days >= RETENTION_MIN && days <= RETENTION_MAX ? days : 14;
  const has = (scope: ScheduleData['scope']): boolean => existing.some((s) => s.enabled && s.scope === scope && !s.secondCopy);
  const keep = { keepDaily: 7, keepWeekly: 4, keepMonthly: 6 };
  const out: ScheduleData[] = [];
  if (!has('system')) {
    out.push({
      name: 'Empfohlen: Tägliche System-Sicherung (Datenbank)', cron: systemCronBefore(fullCron), scope: 'system',
      format: 'pgdump', targetUserId: null, retentionDays, ...keep, enabled: true,
    });
  }
  if (!has('full')) {
    out.push({
      name: 'Empfohlen: Tägliche Sicherung aller Postfächer', cron: fullCron, scope: 'full',
      format: 'snapshot', targetUserId: null, retentionDays, ...keep, enabled: true,
    });
  }
  // a copy that is switched off was switched off on purpose
  if (!existing.some((s) => s.secondCopy || (s.enabled && s.scope === 'full' && s.format !== 'snapshot'))) {
    out.push({ name: 'Empfohlen: Monatliche ZIP-Kopie aller Postfächer', cron: monthlyCronAfter(fullCron), enabled: true, ...COPY_VALUES });
  }
  return out;
}

/** System backup 30 minutes before a simple daily "M H * * *" full backup, else 01:30 UTC. */
export function systemCronBefore(fullCron: string): string {
  const m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(fullCron.trim());
  if (!m) return '30 1 * * *';
  const total = (Number(m[2]) * 60 + Number(m[1]) - 30 + 1440) % 1440;
  return `${total % 60} ${Math.floor(total / 60)} * * *`;
}

/** First of the month, three hours after a simple daily "M H * * *" full backup, else 05:00 UTC. */
export function monthlyCronAfter(fullCron: string): string {
  const m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(fullCron.trim());
  return m ? `${m[1]} ${(Number(m[2]) + 3) % 24} 1 * *` : '0 5 1 * *';
}

/** Text of the failure notice to the admins (internal notification into their INBOX). */
export function failureNotice(
  schedule: { name: string; scope: string },
  outcome: { jobId: string; status: string; total: number; failed: number; errorMsg: string | null },
  hostname: string,
): { subject: string; bodyText: string } {
  const what = schedule.scope === 'full' ? 'Vollbackup aller Postfächer'
    : schedule.scope === 'system' ? 'System-Sicherung (Datenbank)' : 'Postfach-Sicherung';
  if (outcome.status === 'SKIPPED') {
    return {
      subject: `Backup ausgesetzt: ${schedule.name}`,
      bodyText: [
        `Die monatliche ZIP-Kopie „${schedule.name}“ auf ${hostname} wurde nicht geschrieben.`,
        '',
        outcome.errorMsg ?? '',
        'Die vorige Kopie bleibt gespeichert. Die täglichen Sicherungen laufen unverändert weiter.',
        `Job: ${outcome.jobId}`,
        '',
        'Abhilfe: Speicher erweitern und den Wert unter BCP → Backup & Restore → Einstellungen → „Verfügbarer Speicher für Sicherungen“ anpassen.',
      ].join('\n'),
    };
  }
  const partial = outcome.status === 'COMPLETED' && outcome.failed > 0;
  const subject = partial
    ? `Backup unvollständig: ${schedule.name}`
    : `Backup fehlgeschlagen: ${schedule.name}`;
  const lines = [
    `Die automatische Sicherung „${schedule.name}“ (${what}) auf ${hostname} ist ${partial ? 'nur teilweise gelungen' : 'fehlgeschlagen'}.`,
    '',
    ...(schedule.scope === 'full' ? [`Postfächer: ${outcome.total}, davon fehlgeschlagen oder unvollständig: ${outcome.failed}`] : []),
    ...(outcome.errorMsg ? [`Fehler: ${outcome.errorMsg.slice(0, 500)}`] : []),
    `Job: ${outcome.jobId}`,
    '',
    'Details: BCP → Backup & Restore → Jobs. Bitte prüfen Sie den Backup-Speicher (S3/MinIO) und den Schlüssel BACKUP_ENCRYPTION_KEY.',
  ];
  return { subject, bodyText: lines.join('\n') };
}
