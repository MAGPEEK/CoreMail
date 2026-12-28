/** BCP → Einstellungen: pure helpers (docs in pages/SettingsPage.tsx; the server validates again). */

/** The fields of the page's save bar and the endpoint each belongs to. */
const ORG_FIELDS = ['orgName', 'adminEmail'] as const;
const SECURITY_FIELDS = ['minPasswordLength', 'inactivityTimeoutMinutes', 'auditLogEnabled', 'mailboxAccessAuditEnabled'] as const;

export interface PageForm {
  orgName: string;
  adminEmail: string;
  minPasswordLength: number;
  inactivityTimeoutMinutes: number;
  auditLogEnabled: boolean;
  mailboxAccessAuditEnabled: boolean;
}
export type SaveGroup = 'org' | 'security';

/** The edits that differ from the stored values. */
export function changedEdits(saved: PageForm, edits: Partial<PageForm>): Partial<PageForm> {
  return Object.fromEntries(Object.entries(edits).filter(([k, v]) => v !== saved[k as keyof PageForm])) as Partial<PageForm>;
}

/** One request per endpoint with changed fields, in the order they are sent. */
export function saveRequests(changes: Partial<PageForm>): Array<{ group: SaveGroup; body: Partial<PageForm> }> {
  const pick = (keys: readonly string[]) => Object.fromEntries(Object.entries(changes).filter(([k]) => keys.includes(k))) as Partial<PageForm>;
  return ([['org', pick(ORG_FIELDS)], ['security', pick(SECURITY_FIELDS)]] as const)
    .filter(([, body]) => Object.keys(body).length > 0)
    .map(([group, body]) => ({ group, body }));
}

export function validEmail(text: string): boolean {
  return text === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text);
}

/** The offered values, plus the stored one when it is none of them (0 = "never" stays last). */
export function withStored(options: readonly number[], stored: number): number[] {
  const rank = (n: number) => (n === 0 ? Infinity : n);
  return [...new Set([...options, stored])].sort((a, b) => rank(a) - rank(b));
}

/** A typed whole number within the bounds, else null. */
export function parseWhole(text: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

// ── Log retention (days, 0 = forever) ─────────────────────────────────────────

export const RETENTION_FIELDS = [
  'systemLogRetentionDays', 'mailFlowRetentionDays', 'dnsblHitRetentionDays', 'auditLogRetentionDays', 'mailboxAccessAuditRetentionDays',
] as const;
export type RetentionField = typeof RETENTION_FIELDS[number];
export type Retention = Record<RetentionField, number>;

/** Server rule: the audit log is kept forever or at least this long. */
export const AUDIT_MIN_DAYS = 365;
export const RETENTION_MAX_DAYS = 3650;

export function parseRetention(field: RetentionField, text: string): number | null {
  const n = parseWhole(text, 0, RETENTION_MAX_DAYS);
  return field === 'auditLogRetentionDays' && n !== null && n > 0 && n < AUDIT_MIN_DAYS ? null : n;
}

/** The logs whose older entries a change deletes: a limit where there was none, or a shorter one. */
export function retentionLosses(before: Retention, after: Retention): RetentionField[] {
  return RETENTION_FIELDS.filter((k) => after[k] > 0 && (before[k] === 0 || after[k] < before[k]));
}

/** Logs with the same period together, in the order of the fields: "A, B and C unlimited, D 180 days". */
export function retentionGroups(r: Retention): Array<{ days: number; fields: RetentionField[] }> {
  const groups = new Map<number, RetentionField[]>();
  for (const k of RETENTION_FIELDS) groups.set(r[k], [...(groups.get(r[k]) ?? []), k]);
  return [...groups].map(([days, fields]) => ({ days, fields }));
}
