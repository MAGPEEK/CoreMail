/**
 * 10.13.0: log forwarding settings (model LogForwardingSettings, singleton) —
 * the shape the forwarder and the admin API use, the validation of an admin
 * change (validateLogForwardingInput, pure) and load / save.
 *
 * Rules enforced here (docs/log-forwarding.md):
 *  - syslog: TLS unless `tls: false` AND `allowInsecure: true` (plain TCP must be
 *    chosen explicitly); host required when enabled; optional CA PEM.
 *  - webhook: https only (http only for a loopback host), no user:password in
 *    the URL; the secret is write-only (encrypted at rest with the certificate
 *    key helper, private-key-crypto.ts) — `undefined` keeps it, `null` clears it;
 *    a new URL origin or auth header name clears it too unless a new one is sent.
 */
import { X509Certificate } from 'node:crypto';
import net from 'node:net';
import { CHANNEL_SETTINGS_RELOAD, createLogger, isLoopbackAddress, peekRedisClient } from '@coremail/core';
import { prisma } from '../prisma/index.js';
import { decryptPrivateKey, encryptPrivateKey, PRIVATE_KEY_PREFIX } from '../private-key-crypto.js';
import type { LogEventCategory } from './index.js';
import { LOG_EVENT_CATEGORIES, type Redaction } from './ecs.js';

const log = createLogger('log-forwarding');

/** Payload `type` on CHANNEL_SETTINGS_RELOAD after a change. */
export const LOG_FORWARDING_RELOAD = 'log-forwarding';

export interface SyslogSettings {
  enabled: boolean;
  host: string;
  port: number;
  tls: boolean;
  allowInsecure: boolean;
  caPem: string | null;
  facility: number;
  appName: string;
  categories: LogEventCategory[];
}

export interface WebhookSettings {
  enabled: boolean;
  url: string;
  authHeader: string | null;
  categories: LogEventCategory[];
}

export interface LogForwardingConfig {
  syslog: SyslogSettings;
  webhook: WebhookSettings & { secret: string | null };
  redaction: Redaction;
  /** the stored secret could not be decrypted (key changed) — re-enter it */
  secretUnreadable: boolean;
}

/** What the admin API returns: never the secret. */
export interface LogForwardingView {
  syslog: SyslogSettings;
  webhook: WebhookSettings & { hasSecret: boolean; secretUnreadable: boolean };
  redaction: Redaction;
  updatedAt: string | null;
  updatedBy: string | null;
}

export const DEFAULT_LOG_FORWARDING: LogForwardingConfig = {
  syslog: {
    enabled: false, host: '', port: 6514, tls: true, allowInsecure: false, caPem: null,
    facility: 13, appName: 'coremail', categories: [...LOG_EVENT_CATEGORIES],
  },
  webhook: { enabled: false, url: '', authHeader: null, secret: null, categories: [...LOG_EVENT_CATEGORIES] },
  redaction: { addresses: 'clear', subject: false },
  secretUnreadable: false,
};

type Row = NonNullable<Awaited<ReturnType<typeof prisma.logForwardingSettings.findUnique>>>;

const categoriesOf = (v: readonly string[]): LogEventCategory[] =>
  LOG_EVENT_CATEGORIES.filter((c) => v.includes(c));

/** Pure: the config of a stored row (null = defaults). */
export function configFromRow(row: Row | null, decrypt: (s: string) => string = decryptPrivateKey): LogForwardingConfig {
  if (!row) return structuredClone(DEFAULT_LOG_FORWARDING);
  let secret: string | null = null;
  let secretUnreadable = false;
  if (row.webhookSecret) {
    try { secret = decrypt(row.webhookSecret); } catch { secretUnreadable = true; }
  }
  return {
    syslog: {
      enabled: row.syslogEnabled, host: row.syslogHost, port: row.syslogPort, tls: row.syslogTls,
      allowInsecure: row.syslogAllowInsecure, caPem: row.syslogCaPem, facility: row.syslogFacility,
      appName: row.syslogAppName, categories: categoriesOf(row.syslogCategories),
    },
    webhook: {
      enabled: row.webhookEnabled, url: row.webhookUrl, authHeader: row.webhookAuthHeader,
      secret, categories: categoriesOf(row.webhookCategories),
    },
    redaction: { addresses: row.redactAddresses === 'hmac' ? 'hmac' : 'clear', subject: row.forwardSubject },
    secretUnreadable,
  };
}

/** Pure: the API view of a config. */
export function viewOf(c: LogForwardingConfig, meta: { updatedAt: Date | null; updatedBy: string | null }): LogForwardingView {
  const { secret, ...webhook } = c.webhook;
  return {
    syslog: c.syslog,
    webhook: { ...webhook, hasSecret: secret !== null || c.secretUnreadable, secretUnreadable: c.secretUnreadable },
    redaction: c.redaction,
    updatedAt: meta.updatedAt?.toISOString() ?? null,
    updatedBy: meta.updatedBy,
  };
}

// ─── Validation ──────────────────────────────────────────────────────────────

export type ValidationResult =
  | { ok: true; config: LogForwardingConfig; secretChanged: boolean }
  | { ok: false; field: string; error: string };

const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;
const APP_NAME_RE = /^[\x21-\x7e]{1,48}$/;
const HEADER_TOKEN_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'cookie', 'expect', 'upgrade', 'te', 'trailer']);
const MAX_CA_PEM = 64 * 1024;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Pure: every PEM block of the bundle parses as an X.509 certificate. */
function isCaBundle(pem: string): boolean {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) return false;
  try { for (const b of blocks) new X509Certificate(b); return true; } catch { return false; }
}

/** Pure: a syslog host name or IP literal. */
export function isValidSyslogHost(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  return net.isIP(host) !== 0 || HOST_RE.test(host);
}

/** Pure: why a webhook URL is refused (null = acceptable). */
export function webhookUrlError(raw: string): string | null {
  if (raw.length > 2048) return 'URL too long';
  let u: URL;
  try { u = new URL(raw); } catch { return 'Invalid URL'; }
  if (u.username || u.password) return 'No user name or password in the URL — use the auth header';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && (host === 'localhost' || isLoopbackAddress(host))) return null;
  return 'Only https:// URLs (http:// only for a loopback host)';
}

const urlOrigin = (raw: string): string => { try { return new URL(raw).origin; } catch { return raw; } };

function bool(v: unknown, field: string): boolean | { field: string; error: string } {
  return typeof v === 'boolean' ? v : { field, error: 'Must be true or false' };
}

function categories(v: unknown, field: string): LogEventCategory[] | { field: string; error: string } {
  if (!Array.isArray(v) || v.some((c) => typeof c !== 'string' || !(LOG_EVENT_CATEGORIES as readonly string[]).includes(c))) {
    return { field, error: `Categories: a list of ${LOG_EVENT_CATEGORIES.join(', ')}` };
  }
  return categoriesOf(v as string[]);
}

const isErr = (v: unknown): v is { field: string; error: string } => isObj(v) && typeof v['error'] === 'string' && typeof v['field'] === 'string';

/**
 * Pure: applies an admin change (partial `{syslog?, webhook?, redaction?}`) to the
 * current config and validates the result. Unknown keys are refused.
 */
export function validateLogForwardingInput(body: unknown, current: LogForwardingConfig): ValidationResult {
  if (!isObj(body)) return { ok: false, field: '', error: 'Body must be an object' };
  const next: LogForwardingConfig = structuredClone(current);
  let secretChanged = false;
  const fail = (field: string, error: string): ValidationResult => ({ ok: false, field, error });

  for (const key of Object.keys(body)) {
    if (!['syslog', 'webhook', 'redaction'].includes(key)) return fail(key, 'Unknown setting');
  }

  if (body['syslog'] !== undefined) {
    const s = body['syslog'];
    if (!isObj(s)) return fail('syslog', 'Must be an object');
    for (const [k, v] of Object.entries(s)) {
      const f = `syslog.${k}`;
      switch (k) {
        case 'enabled': case 'tls': case 'allowInsecure': {
          const b = bool(v, f); if (isErr(b)) return fail(b.field, b.error);
          next.syslog[k] = b as boolean; break;
        }
        case 'host':
          if (typeof v !== 'string') return fail(f, 'Must be a string');
          next.syslog.host = v.trim(); break;
        case 'port':
          if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 65535) return fail(f, 'Port 1–65535');
          next.syslog.port = v as number; break;
        case 'caPem':
          if (v === null || v === '') { next.syslog.caPem = null; break; }
          if (typeof v !== 'string' || v.length > MAX_CA_PEM || !v.includes('-----BEGIN CERTIFICATE-----')) {
            return fail(f, 'CA certificate: PEM (-----BEGIN CERTIFICATE-----)');
          }
          if (!isCaBundle(v)) return fail(f, 'CA certificate cannot be read');
          next.syslog.caPem = v.trim(); break;
        case 'facility':
          if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 23) return fail(f, 'Facility 0–23');
          next.syslog.facility = v as number; break;
        case 'appName':
          if (typeof v !== 'string' || !APP_NAME_RE.test(v)) return fail(f, 'App name: 1–48 printable ASCII characters, no spaces');
          next.syslog.appName = v; break;
        case 'categories': {
          const c = categories(v, f); if (isErr(c)) return fail(c.field, c.error);
          next.syslog.categories = c as LogEventCategory[]; break;
        }
        default: return fail(f, 'Unknown setting');
      }
    }
  }

  if (body['webhook'] !== undefined) {
    const w = body['webhook'];
    if (!isObj(w)) return fail('webhook', 'Must be an object');
    for (const [k, v] of Object.entries(w)) {
      const f = `webhook.${k}`;
      switch (k) {
        case 'enabled': {
          const b = bool(v, f); if (isErr(b)) return fail(b.field, b.error);
          next.webhook.enabled = b as boolean; break;
        }
        case 'url':
          if (typeof v !== 'string') return fail(f, 'Must be a string');
          next.webhook.url = v.trim(); break;
        case 'authHeader':
          if (v === null || v === '') { next.webhook.authHeader = null; break; }
          if (typeof v !== 'string' || !HEADER_TOKEN_RE.test(v) || FORBIDDEN_HEADERS.has(v.toLowerCase())) {
            return fail(f, 'Header name: a token such as Authorization or X-Api-Key');
          }
          next.webhook.authHeader = v; break;
        case 'secret':
          if (v === null) { next.webhook.secret = null; secretChanged = true; break; }
          if (typeof v !== 'string' || v.length === 0 || v.length > 4096 || /[\x00-\x1f\x7f]/.test(v) || v.startsWith(PRIVATE_KEY_PREFIX)) {
            return fail(f, 'Secret: 1–4096 characters, no control characters');
          }
          next.webhook.secret = v; secretChanged = true; break;
        case 'categories': {
          const c = categories(v, f); if (isErr(c)) return fail(c.field, c.error);
          next.webhook.categories = c as LogEventCategory[]; break;
        }
        default: return fail(f, 'Unknown setting');
      }
    }
  }

  if (body['redaction'] !== undefined) {
    const r = body['redaction'];
    if (!isObj(r)) return fail('redaction', 'Must be an object');
    for (const [k, v] of Object.entries(r)) {
      if (k === 'addresses') {
        if (v !== 'clear' && v !== 'hmac') return fail('redaction.addresses', 'clear or hmac');
        next.redaction.addresses = v;
      } else if (k === 'subject') {
        const b = bool(v, 'redaction.subject'); if (isErr(b)) return fail(b.field, b.error);
        next.redaction.subject = b as boolean;
      } else {
        return fail(`redaction.${k}`, 'Unknown setting');
      }
    }
  }

  // whole-config rules (also catch a stored state that a partial change would keep)
  if (!next.syslog.tls && !next.syslog.allowInsecure) {
    return fail('syslog.allowInsecure', 'Unencrypted syslog (TLS off) must be allowed explicitly');
  }
  if (next.syslog.enabled && !isValidSyslogHost(next.syslog.host)) return fail('syslog.host', 'Host name or IP address required');
  if (next.syslog.host && !isValidSyslogHost(next.syslog.host)) return fail('syslog.host', 'Invalid host name or IP address');
  if (next.webhook.enabled || next.webhook.url) {
    const err = webhookUrlError(next.webhook.url);
    if (err) return fail('webhook.url', err);
  }
  // 10.13 review: the secret belongs to the receiver it was entered for — a new URL
  // origin or header name clears it unless a new secret comes with the same change
  const hadSecret = current.webhook.secret !== null || current.secretUnreadable;
  if (!secretChanged && hadSecret && (urlOrigin(next.webhook.url) !== urlOrigin(current.webhook.url)
    || (next.webhook.authHeader ?? '').toLowerCase() !== (current.webhook.authHeader ?? '').toLowerCase())) {
    next.webhook.secret = null;
    secretChanged = true;
  }
  if (secretChanged) next.secretUnreadable = false;
  return { ok: true, config: next, secretChanged };
}

// ─── Load / save ─────────────────────────────────────────────────────────────

export interface StoredLogForwarding {
  config: LogForwardingConfig;
  updatedAt: Date | null;
  updatedBy: string | null;
}

export async function loadLogForwarding(): Promise<StoredLogForwarding> {
  const row = await prisma.logForwardingSettings.findUnique({ where: { id: 'singleton' } });
  return { config: configFromRow(row), updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedBy ?? null };
}

export async function loadLogForwardingConfig(): Promise<LogForwardingConfig> {
  return (await loadLogForwarding()).config;
}

/**
 * Stores a validated config. The secret column is written only when it changed
 * (an unreadable stored secret stays until it is re-entered or cleared). Every
 * process reloads via CHANNEL_SETTINGS_RELOAD.
 */
export async function saveLogForwarding(c: LogForwardingConfig, secretChanged: boolean, updatedBy: string | null): Promise<StoredLogForwarding> {
  const data = {
    syslogEnabled: c.syslog.enabled, syslogHost: c.syslog.host, syslogPort: c.syslog.port, syslogTls: c.syslog.tls,
    syslogAllowInsecure: c.syslog.allowInsecure, syslogCaPem: c.syslog.caPem, syslogFacility: c.syslog.facility,
    syslogAppName: c.syslog.appName, syslogCategories: c.syslog.categories,
    webhookEnabled: c.webhook.enabled, webhookUrl: c.webhook.url, webhookAuthHeader: c.webhook.authHeader,
    webhookCategories: c.webhook.categories,
    redactAddresses: c.redaction.addresses, forwardSubject: c.redaction.subject,
    updatedBy,
    ...(secretChanged ? { webhookSecret: c.webhook.secret === null ? null : encryptPrivateKey(c.webhook.secret) } : {}),
  };
  await prisma.logForwardingSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', ...data }, update: data });
  try {
    const r = peekRedisClient();
    if (r) void r.publish(CHANNEL_SETTINGS_RELOAD, JSON.stringify({ type: LOG_FORWARDING_RELOAD }))
      .catch((err: unknown) => log.warn({ err }, 'Could not publish the log forwarding reload signal'));
  } catch (err) {
    log.warn({ err }, 'Could not publish the log forwarding reload signal — services reload within 5 minutes');
  }
  return loadLogForwarding();
}

/** Pure: is a CHANNEL_SETTINGS_RELOAD message about log forwarding? */
export function isLogForwardingReload(message: string): boolean {
  try { return (JSON.parse(message) as { type?: unknown }).type === LOG_FORWARDING_RELOAD; } catch { return false; }
}
