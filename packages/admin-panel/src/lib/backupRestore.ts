/**
 * BCP → Backup & Restore (9.3): pure helpers for restoring stored archives and
 * for the backup automation overview. No imports — unit-tested with `node --test`.
 *
 * Archive keys in the backup store (see backup-service restore/source.ts):
 *   mailbox/<userId>/<epochMs>.zip|mbox[.enc]       single-mailbox backup
 *   full-backup/<day>/<runId>/<email*>.zip[.enc]     one user's part of a full backup
 *   full-backup/<day>/<email*>.zip[.enc]             the same before 9.2
 *   full-backup/<day>/<runId>/shared/<email*>.zip[.enc] a shared mailbox's part (10.9.3+)
 *   system/<day>/<jobId>/…                           database dump (not restorable here)
 */

export interface ArchiveObjectLite { key: string; size: number; lastModified: string }
export interface JobLite {
  id: string;
  userId: string | null;
  scope: string;
  format: string;
  status: string;
  downloadUrl: string | null;
  createdAt: string;
  sizeBytes?: string | number | null;
  /** Incremental backups: size of all messages in it (`sizeBytes` = what the run wrote). */
  logicalBytes?: string | number | null;
  progressMeta?: unknown;
}
export interface UserLite { id: string; email: string; displayName?: string | null }
export interface ScheduleLite {
  scope: string;
  format?: string;
  enabled: boolean;
  cron: string;
  retentionDays: number;
  targetUserId?: string | null;
  /** The monthly ZIP copy next to the incremental backups. */
  secondCopy?: boolean;
}

export type ArchiveKind = 'mailbox' | 'full' | 'system' | 'other';

/** 'snapshot' = incremental backup; the key is the index of one mailbox in the deduplicated store. */
export type ArchiveFormat = 'zip' | 'mbox' | 'snapshot';

/** Name of a backup format for display; `incremental` is the translated word for 'snapshot'. */
export function formatLabel(format: string, incremental: string): string {
  return format === 'snapshot' ? incremental : format.toUpperCase();
}

/**
 * Format a saved schedule is sent with: a new one is incremental, an existing one keeps the format it has
 * (all mailboxes cannot be MBOX). Only the button "Auf inkrementell umstellen" changes it.
 */
export function scheduleFormat(initial: { scope: string; format: string } | null, scope: string): string {
  if (scope === 'system') return 'pgdump';
  if (!initial || initial.format === 'pgdump') return 'snapshot';
  return scope === 'full' && initial.format === 'mbox' ? 'zip' : initial.format;
}

export interface KeyInfo {
  format: ArchiveFormat | null;
  encrypted: boolean;
  kind: ArchiveKind;
  ownerUserId: string | null;
  ownerEmailGuess: string | null;
  /** 10.9.3: true = `ownerEmailGuess` is the address of a shared mailbox (`…/shared/<email*>`). */
  shared: boolean;
  date: string | null;
}

/** Same rules as the backup-service (restore/source.ts archiveKeyInfo). */
export function archiveKeyInfo(key: string): KeyInfo {
  const encrypted = key.endsWith('.enc');
  const plain = encrypted ? key.slice(0, -4) : key;
  const parts = plain.split('/');
  const file = parts[parts.length - 1] ?? '';
  // `….pim.zip` is the non-mail part of an incremental backup, never restored on its own
  const ext = /\.pim\.zip$/i.test(file) ? undefined : /\.(zip|mbox|snap)$/i.exec(file)?.[1]?.toLowerCase();
  const kind: ArchiveKind = parts[0] === 'mailbox' ? 'mailbox'
    : parts[0] === 'full-backup' ? 'full'
      : parts[0] === 'system' ? 'system' : 'other';
  const format: ArchiveFormat | null = kind === 'system' ? null : ext === 'zip' || ext === 'mbox' ? ext : ext === 'snap' ? 'snapshot' : null;
  let ownerUserId: string | null = null;
  let ownerEmailGuess: string | null = null;
  let date: string | null = null;
  const shared = kind === 'full' && parts.length === 5 && parts[3] === 'shared';
  if (kind === 'mailbox' && parts.length === 3) {
    ownerUserId = parts[1] || null;
    const ms = /^(\d{10,16})\./.exec(file)?.[1];
    if (ms) date = new Date(Number(ms)).toISOString();
  } else if (kind === 'full' && (parts.length === 3 || parts.length === 4 || shared)) {
    // "~<mailboxId>" = name clash within the run (backup-service fullBackupMailboxKey); not part of the address
    const base = file.replace(/\.(zip|mbox|snap)$/i, '').replace(/~[A-Za-z0-9_-]+$/, '');
    ownerEmailGuess = base.includes('_at_') ? base.replace('_at_', '@') : null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(parts[1] ?? '')) date = `${parts[1]}T00:00:00.000Z`;
  }
  return { format, encrypted, kind, ownerUserId, ownerEmailGuess, shared, date };
}

export interface RestoreSource {
  key: string;
  jobId: string | null;
  kind: Exclude<ArchiveKind, 'system'>;
  format: ArchiveFormat;
  encrypted: boolean;
  ownerUserId: string | null;
  ownerEmail: string | null;
  /** 10.9.3: part of a shared mailbox (ownerEmail = its address); restored into it without a target user. */
  shared?: boolean;
  /** Backup time (ISO). */
  date: string;
  size: number | null;
}

/**
 * Restorable mailbox archives: the objects of the backup store plus the stored
 * archives of completed jobs (union by key), newest first. System dumps and
 * other files are left out. The owner comes from the job, the key or the
 * address in a full-backup key.
 */
export function restoreSources(objects: readonly ArchiveObjectLite[], jobs: readonly JobLite[], users: readonly UserLite[]): RestoreSource[] {
  const byKey = new Map<string, RestoreSource>();
  const jobByKey = new Map<string, JobLite>();
  for (const j of jobs) if (j.status === 'COMPLETED' && j.downloadUrl && !jobByKey.has(j.downloadUrl)) jobByKey.set(j.downloadUrl, j);
  const emailOf = (id: string | null): string | null => (id ? users.find((u) => u.id === id)?.email ?? null : null);
  const idOfEmail = (email: string | null): string | null =>
    (email ? users.find((u) => u.email.toLowerCase() === email.toLowerCase())?.id ?? null : null);

  const add = (key: string, size: number | null, fallbackDate: string | null): void => {
    if (byKey.has(key)) return;
    const info = archiveKeyInfo(key);
    if (!info.format || info.kind === 'system') return;
    const job = jobByKey.get(key) ?? null;
    // a shared mailbox's address is never matched against the users
    const ownerUserId = job?.userId ?? info.ownerUserId ?? (info.shared ? null : idOfEmail(info.ownerEmailGuess));
    // an incremental backup's file is only its index: the size is that of the messages in it
    const snapshot = info.format === 'snapshot';
    const rawSize = snapshot ? job?.logicalBytes : job?.sizeBytes;
    const jobSize = rawSize === null || rawSize === undefined ? null : Number(rawSize);
    // a full-backup key names only the day: the file's own time tells the hour
    const sameDay = info.kind === 'full' && info.date?.slice(0, 10) === fallbackDate?.slice(0, 10) ? fallbackDate : null;
    byKey.set(key, {
      key,
      jobId: job?.id ?? null,
      kind: info.kind as Exclude<ArchiveKind, 'system'>,
      format: info.format,
      encrypted: info.encrypted,
      ownerUserId,
      ownerEmail: emailOf(ownerUserId) ?? info.ownerEmailGuess,
      shared: info.shared,
      date: job?.createdAt ?? sameDay ?? info.date ?? fallbackDate ?? new Date(0).toISOString(),
      size: (snapshot ? null : size) ?? (Number.isFinite(jobSize) ? jobSize : null),
    });
  };
  for (const o of objects) add(o.key, o.size, o.lastModified);
  for (const [key, j] of jobByKey) add(key, null, j.createdAt);
  return [...byKey.values()].sort((a, b) => b.date.localeCompare(a.date));
}

/** One line for the archive picker. */
export function sourceLabel(s: RestoreSource, fmtDate: (iso: string) => string): string {
  const what = s.kind === 'full' ? 'Vollbackup' : s.kind === 'mailbox' ? 'Postfach-Backup' : 'Archiv';
  const fmt = `${formatLabel(s.format, 'Inkrementell')}${s.encrypted ? ', verschlüsselt' : ''}`;
  return `${s.ownerEmail ?? 'unbekanntes Postfach'} — ${what} (${fmt}) — ${fmtDate(s.date)}`;
}

/** "Wiederhergestellt YYYY-MM-DD" for a backup date (same rule as the backup-service). */
export function restoreFolderPreview(iso: string): string {
  const d = new Date(iso);
  return `Wiederhergestellt ${(Number.isNaN(d.getTime()) ? new Date() : d).toISOString().slice(0, 10)}`;
}

export type RestoreMode = 'subfolder' | 'original' | 'folder';

export interface RestoreForm {
  source: RestoreSource | null;
  /** '' = the archive's owner. */
  targetUserId: string;
  mode: RestoreMode;
  folderId: string;
}

/** Validation of the restore form; the error text is shown in the BCP. */
export function restoreFormError(f: RestoreForm): string | null {
  if (!f.source) return 'Bitte ein Backup-Archiv wählen';
  // 10.9.3: a shared mailbox's archive goes back into the shared mailbox (resolved by the backup-service)
  const sharedOwner = !f.targetUserId && !!f.source.shared;
  if (!f.targetUserId && !f.source.ownerUserId && !sharedOwner) return 'Das ursprüngliche Postfach ist unbekannt — bitte ein Zielpostfach wählen';
  if (sharedOwner && f.mode === 'folder') return 'Geteiltes Postfach: bitte in einen neuen Ordner oder in die ursprünglichen Ordner wiederherstellen';
  if (f.mode === 'folder' && !f.folderId) return 'Bitte einen Zielordner wählen';
  return null;
}

/** Body of POST /admin/backups/restore. */
export function restoreRequestBody(f: RestoreForm): Record<string, string> {
  const body: Record<string, string> = {};
  if (f.source?.jobId) body['jobId'] = f.source.jobId;
  else if (f.source) body['key'] = f.source.key;
  if (f.targetUserId) body['targetUserId'] = f.targetUserId;
  body['mode'] = f.mode;
  if (f.mode === 'folder' && f.folderId) body['folderId'] = f.folderId;
  return body;
}

/** Query of the upload restore (POST /admin/backups/import/:userId?…). */
export function uploadQuery(mode: RestoreMode, folderId: string): string {
  return mode === 'folder' ? `mode=folder&folderId=${encodeURIComponent(folderId)}` : `mode=${mode}`;
}

/**
 * 10.10.7: runs a restore request; a 409 RESTORE_TARGET_MISMATCH (archive of another
 * person) or RESTORE_OVER_QUOTA is put to the admin (`ask`) and, when confirmed,
 * sent again with confirmTarget / force. null = the admin declined.
 */
export async function withRestoreConfirmations<T>(
  send: (extra: Record<string, string>) => Promise<T>,
  ask: (message: string) => boolean | Promise<boolean>,
): Promise<T | null> {
  const extra: Record<string, string> = {};
  for (;;) {
    try {
      return await send(extra);
    } catch (e) {
      const err = (e ?? {}) as { status?: number; code?: string; existingId?: string; message?: string };
      if (err.status !== 409) throw e;
      if (err.code === 'RESTORE_TARGET_MISMATCH' && err.existingId && !extra['confirmTarget']) {
        if (!(await ask(err.message ?? ''))) return null;
        extra['confirmTarget'] = err.existingId;
      } else if (err.code === 'RESTORE_OVER_QUOTA' && !extra['force']) {
        if (!(await ask(err.message ?? ''))) return null;
        extra['force'] = 'true';
      } else {
        throw e;
      }
    }
  }
}

/** Query suffix (`&k=v`) for the confirmations of an upload restore. */
export function confirmationQuery(extra: Record<string, string>): string {
  return Object.entries(extra).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join('');
}

/** Result line of a restore job (progressMeta counts), or null for other jobs. */
export function restoreSummary(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object') return null;
  const m = meta as Record<string, unknown>;
  const n = (k: string): number => (typeof m[k] === 'number' ? m[k] as number : 0);
  if (typeof m['imported'] !== 'number' && typeof m['duplicates'] !== 'number') return null;
  const mail = [`${n('imported')} wiederhergestellt`];
  if (n('duplicates')) mail.push(`${n('duplicates')} bereits vorhanden`);
  if (n('failed')) mail.push(`${n('failed')} fehlgeschlagen`);
  const folder = typeof m['targetFolder'] === 'string' && m['targetFolder'] ? ` → „${m['targetFolder']}“` : '';
  // The target folder belongs to the messages; the address book has no folder.
  // A restore of contacts, notes or tasks only has no messages to report.
  const itemsOnly = !!(m['source'] as { itemKind?: unknown } | undefined)?.itemKind;
  const parts = itemsOnly ? [] : [mail.join(' · ') + folder];
  const addressBook = addressBookSummary(n);
  if (addressBook) parts.push(addressBook);
  if (n('addressBookFailed')) parts.push(`${n('addressBookFailed')} Kontakte/Kontaktlisten fehlgeschlagen`);
  for (const [name, key] of [['Notizen', 'notes'], ['Aufgaben', 'tasks']] as const) {
    if (n(`${key}Imported`) || n(`${key}Duplicates`)) parts.push(`${name} wiederhergestellt: ${n(`${key}Imported`)}, übersprungen (bereits vorhanden): ${n(`${key}Duplicates`)}`);
    if (n(`${key}Failed`)) parts.push(`${n(`${key}Failed`)} ${name} fehlgeschlagen`);
  }
  if (n('otherEntries')) parts.push(`${n('otherEntries')} Kalender-/sonstige Dateien nicht übernommen`);
  return parts.join(' · ') || null;
}

/** 9.5: restored contacts / contact lists of a restore job, or null when the archive held none. */
function addressBookSummary(n: (k: string) => number): string | null {
  const contacts = n('contactsImported');
  const groups = n('contactGroupsImported');
  const skipped = n('contactsDuplicates') + n('contactGroupsDuplicates');
  if (!contacts && !groups && !skipped) return null;
  return `Kontakte wiederhergestellt: ${contacts}, Kontaktlisten: ${groups}, übersprungen (bereits vorhanden): ${skipped}`;
}

/** Mailbox archives of completed jobs can be restored (system dumps / restores cannot). */
export function canRestoreJob(j: Pick<JobLite, 'status' | 'downloadUrl' | 'scope'>): boolean {
  return j.status === 'COMPLETED' && !!j.downloadUrl && j.scope === 'user' && archiveKeyInfo(j.downloadUrl).format !== null;
}

/** System dumps: download for ORGANIZATION_MANAGEMENT only (role unknown → let the server decide). */
export function canDownloadJob(role: string | null, j: Pick<JobLite, 'scope' | 'downloadUrl'>): boolean {
  const system = j.scope === 'system' || (j.downloadUrl ?? '').startsWith('system/');
  return !system || role === null || role === 'ORGANIZATION_MANAGEMENT';
}

const WEEKDAYS = ['sonntags', 'montags', 'dienstags', 'mittwochs', 'donnerstags', 'freitags', 'samstags'];

/** Short German description of a 5-field cron expression (UTC), or the expression itself. */
export function describeCron(cron: string): string {
  const p = cron.trim().split(/\s+/);
  if (p.length !== 5) return cron;
  const [m, h, dom, mon, dow] = p as [string, string, string, string, string];
  const num = (s: string): number | null => (/^\d+$/.test(s) ? Number(s) : null);
  const mm = num(m);
  const hh = num(h);
  const at = mm !== null && hh !== null ? `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} UTC` : null;
  if (mon !== '*') return cron;
  if (at && dom === '*' && dow === '*') return `täglich ${at}`;
  if (at && dom === '*' && num(dow) !== null && num(dow)! <= 7) return `${WEEKDAYS[num(dow)! % 7]} ${at}`;
  if (at && num(dom) !== null && dow === '*') return `monatlich am ${num(dom)}. ${at}`;
  if (mm !== null && h === '*' && dom === '*' && dow === '*') return `stündlich zur Minute ${mm}`;
  return cron;
}

/**
 * True when "Empfohlene Sicherung einrichten" would add something: a schedule for all mailboxes or the system
 * (database), or the monthly ZIP copy when no schedule writes full ZIP backups (backup-service recommendedSchedules).
 */
export function needsRecommendedSetup(schedules: readonly ScheduleLite[]): boolean {
  const has = (scope: string): boolean => schedules.some((s) => s.enabled && s.scope === scope && !s.secondCopy);
  return !has('full') || !has('system') || !schedules.some((s) => s.secondCopy || (s.enabled && s.scope === 'full' && s.format !== 'snapshot'));
}

export type CoverageState = 'covered' | 'partial' | 'missing' | 'manual';

export interface CoverageItem {
  what: string;
  state: CoverageState;
  detail: string;
}

/**
 * What the configured automation covers — and what it does NOT (shown in the
 * BCP so nobody mistakes the mailbox backups for a complete server backup).
 */
export function backupCoverage(schedules: readonly ScheduleLite[]): CoverageItem[] {
  const enabled = schedules.filter((s) => s.enabled && !s.secondCopy);
  const first = (scope: string): ScheduleLite | undefined => enabled.find((s) => s.scope === scope);
  const when = (s: ScheduleLite): string => `${describeCron(s.cron)}, ${s.retentionDays} Tage aufbewahrt`;
  const full = first('full');
  const system = first('system');
  const single = enabled.filter((s) => s.scope === 'user').length;
  return [
    full
      ? { what: 'Postfächer (E-Mails mit Anhängen, Ordnern und Markierungen)', state: 'covered', detail: `Vollbackup ${when(full)}` }
      : single
        ? { what: 'Postfächer (E-Mails mit Anhängen, Ordnern und Markierungen)', state: 'partial', detail: `nur ${single} einzelne(s) Postfach/Postfächer per Zeitplan` }
        : { what: 'Postfächer (E-Mails mit Anhängen, Ordnern und Markierungen)', state: 'missing', detail: 'kein Zeitplan — nur manuelle Sicherungen' },
    {
      what: 'Kontakte und Kalender',
      state: full ? 'partial' : 'missing',
      detail: full
        ? `als .vcf/.ics im ${full.format === 'snapshot' ? 'inkrementellen ' : 'ZIP-'}Vollbackup enthalten; Wiederherstellung per Import im Client`
        : 'nur in ZIP-Postfach-Sicherungen enthalten',
    },
    system
      ? { what: 'Datenbank (Benutzer, Einstellungen, Zertifikate, DKIM-Schlüssel, Regeln)', state: 'covered', detail: `System-Sicherung ${when(system)}` }
      : { what: 'Datenbank (Benutzer, Einstellungen, Zertifikate, DKIM-Schlüssel, Regeln)', state: 'missing', detail: 'kein Zeitplan mit „System (Datenbank)“' },
    {
      what: 'Objektspeicher als Ganzes (für eine komplette Server-Wiederherstellung)',
      state: 'manual',
      detail: 'Volume coremail-data bzw. S3-Bucket separat sichern; die System-Sicherung enthält nur eine Liste aller Objekte',
    },
    {
      what: 'Schlüssel und Zugangsdaten (.env: BACKUP_ENCRYPTION_KEY, JWT_SECRET, PEPPER …)',
      state: 'manual',
      detail: 'nie in den Backups — getrennt vom Server aufbewahren; ohne BACKUP_ENCRYPTION_KEY sind Backups nicht lesbar',
    },
    {
      what: 'Kopie außerhalb des Servers',
      state: 'manual',
      detail: 'Backups liegen im Bucket coremail-backups — beim mitgelieferten Objektspeicher auf demselben Server; extern kopieren oder ein externes S3-Ziel verwenden',
    },
  ];
}
