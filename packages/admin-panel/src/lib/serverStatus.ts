/**
 * BCP → Server → service status (12.6.0): maps the answer of
 * GET /admin/servers/health to the four groups, the row states and the headline.
 */
import type { TranslationKey } from '../i18n/translations.js';

export interface HealthEntry {
  name: string;
  ports?: string;
  status: 'up' | 'down' | 'unknown';
  state?: 'off' | 'absent';
  reason?: string;
  downPorts?: number[];
  driver?: string;
}

export interface HealthReport {
  checkedAt: string;
  services: HealthEntry[];
  dependencies: HealthEntry[];
}

export type RowState = 'up' | 'down' | 'unknown' | 'off' | 'absent';

export interface StatusRow {
  id: string;
  labelKey: TranslationKey | null;
  /** Name used in the "… is not running" headline. */
  headlineKey: TranslationKey | null;
  state: RowState;
  entry: HealthEntry;
}

export interface StatusGroup { titleKey: TranslationKey; rows: StatusRow[] }

const GROUPS: Array<{ titleKey: TranslationKey; ids: string[] }> = [
  { titleKey: 'sst_group_mail', ids: ['smtp-server', 'imap-server', 'pop3-server'] },
  { titleKey: 'sst_group_protection', ids: ['security-filter', 'rspamd', 'clamav'] },
  { titleKey: 'sst_group_web', ids: ['api-gateway', 'public-https', 'activesync', 'caldav-server', 'mapi-server', 'jmap-server', 'autodiscover'] },
  { titleKey: 'sst_group_base', ids: ['PostgreSQL', 'Redis', 'Object storage', 'auth-service', 'backup-service'] },
];

const LABELS: Record<string, TranslationKey> = {
  'smtp-server': 'sst_smtp', 'imap-server': 'sst_imap', 'pop3-server': 'sst_pop3',
  'security-filter': 'sst_filter', rspamd: 'sst_rspamd', clamav: 'sst_clamav',
  'api-gateway': 'sst_web', 'public-https': 'sst_https', activesync: 'sst_activesync', 'caldav-server': 'sst_dav',
  'mapi-server': 'sst_mapi', 'jmap-server': 'sst_jmap', autodiscover: 'sst_autodiscover',
  PostgreSQL: 'sst_db', Redis: 'sst_cache', 'Object storage': 'sst_storage', 'auth-service': 'sst_auth', 'backup-service': 'sst_backup',
};

/** Row names that do not read well in front of "is not running". */
const HEADLINE: Record<string, TranslationKey> = { 'smtp-server': 'sst_smtp_short', 'caldav-server': 'sst_dav_short' };

export function statusGroups(report: HealthReport): StatusGroup[] {
  const all = new Map([...report.services, ...report.dependencies].map((e) => [e.name, e]));
  const listed = new Set(GROUPS.flatMap((g) => g.ids));
  // a service this build does not know is never hidden
  const extra = [...all.keys()].filter((id) => !listed.has(id));
  return GROUPS.map((g) => ({
    titleKey: g.titleKey,
    rows: [...g.ids, ...(g.titleKey === 'sst_group_base' ? extra : [])].flatMap((id): StatusRow[] => {
      const entry = all.get(id);
      if (!entry) return [];
      const labelKey = LABELS[id] ?? null;
      return [{ id, labelKey, headlineKey: HEADLINE[id] ?? labelKey, state: entry.state ?? entry.status, entry }];
    }),
  }));
}

export function statusSummary(groups: StatusGroup[]) {
  const rows = groups.flatMap((g) => g.rows);
  const off = rows.filter((r) => r.state === 'off' || r.state === 'absent').length;
  return {
    up: rows.filter((r) => r.state === 'up').length,
    total: rows.length - off,
    off,
    unknown: rows.filter((r) => r.state === 'unknown').length,
    // many servers cannot reach their own public address: that alone is no doubt about the services
    doubtful: rows.some((r) => r.state === 'unknown' && r.id !== 'public-https'),
    down: rows.filter((r) => r.state === 'down'),
  };
}

const HTTPS_REASONS: Record<string, TranslationKey> = {
  'self-signed': 'sst_cert_self_signed', 'wrong-name': 'sst_cert_wrong_name', expired: 'sst_cert_expired',
  'not-yet-valid': 'sst_cert_not_yet_valid', 'incomplete-chain': 'sst_cert_incomplete', 'untrusted-chain': 'sst_cert_untrusted',
};
const STORAGE_REASONS: Record<string, TranslationKey> = {
  'missing-objects': 'sst_storage_missing', unavailable: 'sst_storage_unavailable', ephemeral: 'sst_storage_ephemeral',
};
const DRIVERS: Record<string, TranslationKey> = { filesystem: 'sst_driver_filesystem', s3: 'sst_driver_s3', minio: 'sst_driver_minio' };

/** The short text at the end of a row: a translation (with `{ports}`), plain text or nothing. */
export function rowNote({ id, state, entry }: StatusRow): { key: TranslationKey; ports?: string } | { text: string } | null {
  if (state === 'off') return { key: 'sst_off' };
  if (state === 'absent') return { key: 'sst_absent' };
  if (state === 'unknown') return { key: 'sst_unknown' };
  if (state === 'down') {
    const ports = entry.downPorts ?? [];
    if (ports.length) return { key: ports.length === 1 ? 'sst_port_down' : 'sst_ports_down', ports: ports.join(', ') };
    if (id === 'Object storage') return { key: STORAGE_REASONS[entry.reason ?? ''] ?? 'sst_storage_unavailable' };
    return { key: (entry.reason && HTTPS_REASONS[entry.reason]) || 'sst_no_answer' };
  }
  if (id === 'PostgreSQL' || id === 'Redis') return { text: id };
  if (entry.driver) return DRIVERS[entry.driver] ? { key: DRIVERS[entry.driver]! } : { text: entry.driver };
  if (id === 'public-https' || /^(smtp|imap|pop3)-server$/.test(id)) return { text: (entry.ports ?? '').split('/').join(', ') };
  return null;
}
