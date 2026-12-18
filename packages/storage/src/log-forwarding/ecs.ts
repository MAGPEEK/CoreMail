/**
 * 10.13.0: ECS-style JSON documents for log forwarding, the redaction applied to
 * them, and the mapping of an AuditLog row to a log event. Pure except for the
 * HMAC key derivation (secret-keys.ts).
 *
 * Redaction works on values, not field paths: in `hmac` mode every e-mail
 * address in any string of the document (user.email, targetName lists, `changes`,
 * error texts …) becomes `hmac:<32 hex>` = HMAC-SHA256(key, lower-cased address),
 * so the same address always maps to the same value and SIEM correlations keep
 * working. `email.message_id` is exempt (a Message-ID is not an address). With
 * subjects off, every key named `subject` is dropped.
 *
 * The HMAC key is derived with HKDF-SHA256 from the master key for secrets at
 * rest (MFA_ENCRYPTION_KEY, else JWT_SECRET + PEPPER). Setting or rotating these
 * changes every hash. Without a key, addresses become `[redacted]` — never clear.
 */
import { createHmac, hkdfSync } from 'node:crypto';
import { primarySecretKey } from '../secret-keys.js';
import { emitLogEvent, type LogEvent, type LogEventCategory } from './index.js';

export interface Redaction {
  /** `clear` = addresses as they are; `hmac` = keyed HMAC of every address. */
  addresses: 'clear' | 'hmac';
  /** true = subjects are forwarded. */
  subject: boolean;
}

export interface EcsContext {
  service: string;
  host: string;
  version: string;
}

export type EcsDoc = Record<string, unknown> & { '@timestamp': string };

// Same address syntax as the admin-scope redactor (api-gateway lib/admin-scope.ts), bare addresses only.
const ADDRESS_RE = /[\p{L}\p{M}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{M}\p{N}-]+(?:[.\u3002\uFF0E\uFF61][\p{L}\p{M}\p{N}-]+)*/gu;
const EXEMPT_KEYS = new Set(['message_id']);
export const REDACTED_ADDRESS = '[redacted]';

let cachedKey: Buffer | null | undefined;

/** The address HMAC key (HKDF of the secrets-at-rest master key); null when it cannot be derived. */
export function addressHmacKey(): Buffer | null {
  if (cachedKey !== undefined) return cachedKey;
  try {
    cachedKey = Buffer.from(hkdfSync('sha256', primarySecretKey(), 'coremail-log-forwarding', 'address-hmac-v1', 32));
  } catch {
    cachedKey = null;
  }
  return cachedKey;
}

/** `hmac:` + the first 128 bits (hex) of HMAC-SHA256(key, trimmed lower-cased address). */
export function hmacAddress(address: string, key: Buffer): string {
  return `hmac:${createHmac('sha256', key).update(address.trim().toLowerCase()).digest('hex').slice(0, 32)}`;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v);

/** Applies the redaction to any JSON-like value (see the file comment). */
export function redactValue(value: unknown, r: Redaction, key: Buffer | null, keyName = ''): unknown {
  if (r.addresses === 'clear' && r.subject) return value;
  if (typeof value === 'string') {
    if (r.addresses !== 'hmac' || EXEMPT_KEYS.has(keyName)) return value;
    return value.replace(ADDRESS_RE, (a) => (key ? hmacAddress(a, key) : REDACTED_ADDRESS));
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v, r, key, keyName));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (!r.subject && k.toLowerCase() === 'subject') continue;
      out[k] = redactValue(v, r, key, k);
    }
    return out;
  }
  return value;
}

/**
 * The ECS document of one event: `@timestamp`, `event.{category,action,outcome,dataset}`,
 * `service.name`, `host.name`, `observer.{vendor,product,version}` plus the event's
 * own fields (theirs never override these), redacted.
 */
export function buildEcsDoc(e: LogEvent, ctx: EcsContext, r: Redaction, key: Buffer | null): EcsDoc {
  const at = e.at && !Number.isNaN(e.at.getTime()) ? e.at : new Date();
  const fields = isPlainObject(e.fields) ? e.fields : {};
  const sub = (name: string): Record<string, unknown> => (isPlainObject(fields[name]) ? fields[name] : {});
  const doc = {
    ...fields,
    '@timestamp': at.toISOString(),
    event: {
      ...sub('event'),
      category: e.category,
      action: e.action,
      outcome: e.outcome ?? 'unknown',
      dataset: `coremail.${e.category}`,
    },
    service: { ...sub('service'), name: ctx.service },
    host: { ...sub('host'), name: ctx.host },
    observer: { vendor: 'CoreMail', product: 'CoreMail', version: ctx.version },
  };
  return redactValue(doc, r, key) as EcsDoc;
}

/** The columns of an AuditLog row the mapping reads (nullable like the model). */
export interface AuditRowLike {
  action: string;
  timestamp?: Date | null | undefined;
  actorId?: string | null | undefined;
  actorEmail?: string | null | undefined;
  targetType?: string | null | undefined;
  targetId?: string | null | undefined;
  targetName?: string | null | undefined;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
  requestId?: string | null | undefined;
  changes?: unknown;
  success?: boolean | null | undefined;
  errorMsg?: string | null | undefined;
}

/** Pure: the log event (category `audit`) of an AuditLog row. */
export function auditRowToLogEvent(row: AuditRowLike): LogEvent {
  const fields: Record<string, unknown> = {};
  if (row.actorId || row.actorEmail) {
    fields['user'] = {
      ...(row.actorId ? { id: row.actorId } : {}),
      ...(row.actorEmail ? { name: row.actorEmail, email: row.actorEmail } : {}),
    };
  }
  if (row.ipAddress) fields['source'] = { ip: row.ipAddress };
  if (row.userAgent) fields['user_agent'] = { original: row.userAgent };
  if (row.requestId) fields['http'] = { request: { id: row.requestId } };
  if (row.errorMsg) fields['error'] = { message: row.errorMsg };
  const target = {
    ...(row.targetType ? { type: row.targetType } : {}),
    ...(row.targetId ? { id: row.targetId } : {}),
    ...(row.targetName ? { name: row.targetName } : {}),
  };
  fields['coremail'] = {
    ...(Object.keys(target).length > 0 ? { target } : {}),
    ...(row.changes !== undefined && row.changes !== null ? { changes: row.changes } : {}),
  };
  return {
    category: 'audit',
    action: row.action,
    outcome: row.success === false ? 'failure' : 'success',
    ...(row.timestamp ? { at: row.timestamp } : {}),
    fields,
  };
}

/** Hands a written AuditLog row to the forwarder. Never throws. */
export function emitAuditRow(row: AuditRowLike): void {
  try { emitLogEvent(auditRowToLogEvent(row)); } catch { /* forwarding never breaks the writer */ }
}

export const LOG_EVENT_CATEGORIES: readonly LogEventCategory[] = ['audit', 'security', 'authentication', 'mailflow'];
