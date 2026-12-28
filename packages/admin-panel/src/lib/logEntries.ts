/**
 * System log page (12.2): what one entry says in plain words, and the list of a page: entries and grouped
 * SMTP rejections, newest first, by day. Pure, unit-tested.
 */
import type { TranslationKey } from '../i18n/translations.ts';

export interface LogEntry {
  id: string; timestamp: string; level: string; service: string; category: string; message: string;
  metadata?: unknown; acknowledgedAt: string | null; acknowledgedBy: string | null;
}
/** SMTP rejections of one day for one reason (GET /admin/logs, `rejections`). */
export interface RejectionGroup {
  day: string; reason: string; count: number; first: string; last: string; ips: number; ip: string | null; reply: string | null;
}
export type LogRow = { kind: 'entry'; entry: LogEntry } | { kind: 'group'; group: RejectionGroup };
export interface LogDay { day: string; rows: LogRow[] }

export const LOG_VIEWS = ['', 'problems', 'rejected', 'mail', 'security'] as const;
export type LogView = typeof LOG_VIEWS[number];
export const LOG_RANGES = { '24h': 1, '7d': 7, '30d': 30, all: 0 } as const;
export type LogRange = keyof typeof LOG_RANGES;

const REASONS: Record<string, TranslationKey> = {
  'connect-block': 'slg_r_connect', 'unknown-recipient': 'slg_r_unknown', greylisting: 'slg_r_grey',
  'sender-refused': 'slg_r_sender', 'sender-auth': 'slg_r_auth', content: 'slg_r_content', size: 'slg_r_size',
  quota: 'slg_r_quota', policy: 'slg_r_policy', loop: 'slg_r_loop', 'too-many-recipients': 'slg_r_many',
  temporary: 'slg_r_temporary', suppressed: 'slg_r_suppressed',
};
export const reasonKey = (reason: string): TranslationKey => REASONS[reason] ?? 'slg_r_other';

const STATUSES: Record<string, TranslationKey> = {
  ACCEPTED: 'mox_mt_status_accepted', DELIVERED: 'mox_mt_status_delivered', JUNK: 'mox_mt_status_junk',
  REJECTED: 'mox_mt_status_rejected', DEFERRED: 'mox_mt_status_deferred', QUARANTINE: 'mox_mt_status_quarantine',
};

/** Value at a path of the untyped metadata, as text ('' when missing); a list is joined. */
function at(meta: unknown, ...path: string[]): string {
  let v: unknown = meta;
  for (const k of path) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined;
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(', ');
  return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
}

export interface EntryText {
  /** Kind of the entry (first column). */
  type: TranslationKey;
  tone: 'danger' | 'warning' | 'plain';
  /** Reason of a rejection, shown before `text`. */
  lead: TranslationKey | null;
  text: string;
  status: TranslationKey | null;
  facts: Array<{ label: TranslationKey; value: string; mono?: boolean }>;
}

export function describeEntry(e: LogEntry): EntryText {
  const m = e.metadata;
  const from = at(m, 'envelope', 'from') || at(m, 'email', 'from', 'address');
  const to = at(m, 'email', 'to', 'address');
  const route = to ? `${from || '<>'} → ${to}` : from;
  const ip = at(m, 'source', 'ip') || at(m, 'client', 'ip') || at(m, 'ip');
  const reject = e.category === 'SMTP_REJECT';
  const reason = at(m, 'reason');
  const suppressed = reason === 'suppressed';
  const tone = e.level === 'ERROR' ? 'danger' : e.level === 'WARN' ? 'warning' : 'plain';
  const mail = e.category === 'MAIL_FLOW';
  return {
    tone,
    type: tone === 'danger' ? 'slg_error' : tone === 'warning' ? 'slg_warning'
      : reject ? 'slg_rejected' : mail ? 'slg_message'
        : e.category === 'SECURITY' || e.category === 'AUTODISCOVER_AUTH' ? 'slg_security' : 'slg_system',
    lead: reject && !suppressed ? reasonKey(reason) : null,
    text: reject && !suppressed ? route || ip || e.message : mail && route ? route : e.message,
    status: mail ? STATUSES[at(m, 'status')] ?? null : null,
    facts: ([
      { label: 'slg_f_subject', value: at(m, 'email', 'subject') },
      { label: 'slg_f_reason', value: mail ? reason : '' },
      { label: 'slg_f_reply', value: at(m, 'reply'), mono: true },
      { label: 'slg_f_ip', value: ip, mono: true },
      { label: 'slg_f_helo', value: at(m, 'helo'), mono: true },
      { label: 'mfl_trace_id', value: at(m, 'trace', 'id'), mono: true },
      { label: 'slg_f_service', value: e.service, mono: true },
      { label: 'slg_f_entry', value: e.message, mono: true },
    ] satisfies EntryText['facts']).filter((f) => f.value),
  };
}

/** YYYY-MM-DD of a moment in the browser's time zone. */
export function localDay(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Start of a day and the last millisecond of it, as instants for the API. */
export function dayBounds(day: string): { from: string; to: string } {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return { from: new Date(y, m - 1, d).toISOString(), to: new Date(new Date(y, m - 1, d + 1).getTime() - 1).toISOString() };
}

/** Start of a range as an instant ('' = no start); 7 and 30 days are whole days, so a day is never cut in half. */
export function rangeFrom(range: LogRange): string {
  if (range === '24h') return new Date(Date.now() - 86_400_000).toISOString();
  if (!LOG_RANGES[range]) return '';
  const start = new Date();
  start.setDate(start.getDate() - LOG_RANGES[range]);
  return dayBounds(localDay(start)).from;
}

/** Entries and groups in one order (newest first), cut into days. */
export function logDays(entries: readonly LogEntry[], groups: readonly RejectionGroup[]): LogDay[] {
  const rows = [
    ...entries.map((entry) => ({ at: Date.parse(entry.timestamp), day: localDay(new Date(entry.timestamp)), row: { kind: 'entry', entry } as LogRow })),
    ...groups.map((group) => ({ at: Date.parse(group.last), day: group.day, row: { kind: 'group', group } as LogRow })),
  ].sort((a, b) => b.at - a.at);
  const days: LogDay[] = [];
  for (const r of rows) {
    if (days.at(-1)?.day !== r.day) days.push({ day: r.day, rows: [] });
    days.at(-1)!.rows.push(r.row);
  }
  return days;
}
