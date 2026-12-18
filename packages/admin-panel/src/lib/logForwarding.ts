/**
 * 10.13: BCP → Organisation & Compliance → Log-Weiterleitung — the shape of
 * GET/PUT /admin/compliance/log-forwarding, the page draft (one flat field per
 * input, so the SaveBar counts fields) and the PUT body of the changed fields.
 * The webhook secret is write-only: `secret` '' = keep, `clearSecret` = remove.
 * No React.
 */

export type LogCategory = 'audit' | 'security' | 'authentication' | 'mailflow';
export const LOG_CATEGORIES: readonly LogCategory[] = ['audit', 'security', 'authentication', 'mailflow'];

export interface LogForwardingView {
  syslog: {
    enabled: boolean; host: string; port: number; tls: boolean; allowInsecure: boolean;
    caPem: string | null; facility: number; appName: string; categories: LogCategory[];
  };
  webhook: {
    enabled: boolean; url: string; authHeader: string | null; categories: LogCategory[];
    hasSecret: boolean; secretUnreadable: boolean;
  };
  redaction: { addresses: 'clear' | 'hmac'; subject: boolean };
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface QueueStats {
  queued: number; sent: number; dropped: number; failed: number;
  lastError: string | null; lastErrorAt: string | null; lastSuccessAt: string | null;
}

export interface ProcessStatus {
  service: string; host: string; pid: number; updatedAt: string;
  syslog: QueueStats | null; webhook: QueueStats | null;
}

export interface LogForwardingResponse {
  settings: LogForwardingView;
  processes: ProcessStatus[];
  statusUnavailable?: boolean;
}

export interface LogForwardingDraft {
  syslogEnabled: boolean;
  syslogHost: string;
  syslogPort: number;
  syslogTls: boolean;
  syslogAllowInsecure: boolean;
  syslogCaPem: string;
  syslogFacility: number;
  syslogAppName: string;
  syslogCategories: LogCategory[];
  webhookEnabled: boolean;
  webhookUrl: string;
  webhookAuthHeader: string;
  webhookCategories: LogCategory[];
  /** '' = keep the stored secret */
  secret: string;
  clearSecret: boolean;
  addresses: 'clear' | 'hmac';
  subject: boolean;
}

/** Pure: the draft of a saved view. */
export function draftOf(v: LogForwardingView): LogForwardingDraft {
  return {
    syslogEnabled: v.syslog.enabled,
    syslogHost: v.syslog.host,
    syslogPort: v.syslog.port,
    syslogTls: v.syslog.tls,
    syslogAllowInsecure: v.syslog.allowInsecure,
    syslogCaPem: v.syslog.caPem ?? '',
    syslogFacility: v.syslog.facility,
    syslogAppName: v.syslog.appName,
    syslogCategories: [...v.syslog.categories],
    webhookEnabled: v.webhook.enabled,
    webhookUrl: v.webhook.url,
    webhookAuthHeader: v.webhook.authHeader ?? '',
    webhookCategories: [...v.webhook.categories],
    secret: '',
    clearSecret: false,
    addresses: v.redaction.addresses,
    subject: v.redaction.subject,
  };
}

/** Pure: the PUT body with only the changed fields (null when nothing changed). */
export function patchOf(saved: LogForwardingDraft, d: LogForwardingDraft): Record<string, Record<string, unknown>> | null {
  const changed = <K extends keyof LogForwardingDraft>(k: K): boolean => JSON.stringify(saved[k]) !== JSON.stringify(d[k]);
  const syslog: Record<string, unknown> = {};
  const webhook: Record<string, unknown> = {};
  const redaction: Record<string, unknown> = {};
  if (changed('syslogEnabled')) syslog['enabled'] = d.syslogEnabled;
  if (changed('syslogHost')) syslog['host'] = d.syslogHost.trim();
  if (changed('syslogPort')) syslog['port'] = d.syslogPort;
  if (changed('syslogTls')) syslog['tls'] = d.syslogTls;
  if (changed('syslogAllowInsecure')) syslog['allowInsecure'] = d.syslogAllowInsecure;
  if (changed('syslogCaPem')) syslog['caPem'] = d.syslogCaPem.trim() || null;
  if (changed('syslogFacility')) syslog['facility'] = d.syslogFacility;
  if (changed('syslogAppName')) syslog['appName'] = d.syslogAppName.trim();
  if (changed('syslogCategories')) syslog['categories'] = d.syslogCategories;
  if (changed('webhookEnabled')) webhook['enabled'] = d.webhookEnabled;
  if (changed('webhookUrl')) webhook['url'] = d.webhookUrl.trim();
  if (changed('webhookAuthHeader')) webhook['authHeader'] = d.webhookAuthHeader.trim() || null;
  if (changed('webhookCategories')) webhook['categories'] = d.webhookCategories;
  if (d.clearSecret) webhook['secret'] = null;
  else if (d.secret !== '') webhook['secret'] = d.secret;
  if (changed('addresses')) redaction['addresses'] = d.addresses;
  if (changed('subject')) redaction['subject'] = d.subject;
  const body: Record<string, Record<string, unknown>> = {};
  if (Object.keys(syslog).length) body['syslog'] = syslog;
  if (Object.keys(webhook).length) body['webhook'] = webhook;
  if (Object.keys(redaction).length) body['redaction'] = redaction;
  return Object.keys(body).length ? body : null;
}

/** Pure: a category list with `c` switched on or off, in the canonical order. */
export function toggleCategory(list: readonly LogCategory[], c: LogCategory): LogCategory[] {
  const on = list.includes(c);
  return LOG_CATEGORIES.filter((x) => (x === c ? !on : list.includes(x)));
}

/** One row of the status table: a process and one of its targets. */
export interface StatusRow {
  key: string;
  service: string;
  host: string;
  target: 'syslog' | 'webhook';
  stats: QueueStats;
}

/** Pure: the status table rows (processes × enabled targets), sorted like the server sends them. */
export function statusRows(processes: readonly ProcessStatus[]): StatusRow[] {
  return processes.flatMap((p) => (['syslog', 'webhook'] as const)
    .filter((t) => p[t] !== null)
    .map((t) => ({ key: `${p.service}@${p.host}:${p.pid}:${t}`, service: p.service, host: p.host, target: t, stats: p[t]! })));
}
