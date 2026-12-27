/**
 * 10.13: pseudonymised e-mail addresses for exports (audit log JSON Lines,
 * `addresses=hmac`).
 *
 * Works on values, not field paths: every e-mail address in any string of the
 * document (actorEmail, targetName lists, `changes`, error texts …) becomes
 * `hmac:<32 hex>` = HMAC-SHA256(key, lower-cased address), so the same address
 * always maps to the same value and correlations keep working. `message_id` is
 * exempt (a Message-ID is not an address).
 *
 * The HMAC key is derived with HKDF-SHA256 from the master key for secrets at
 * rest (MFA_ENCRYPTION_KEY, else JWT_SECRET + PEPPER). Setting or rotating these
 * changes every hash. Without a key, addresses become `[redacted]` — never clear.
 */
import { createHmac, hkdfSync } from 'node:crypto';
import { primarySecretKey } from './secret-keys.js';

// Same address syntax as the admin-scope redactor (api-gateway lib/admin-scope.ts), bare addresses only.
const ADDRESS_RE = /[\p{L}\p{M}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{M}\p{N}-]+(?:[.\u3002\uFF0E\uFF61][\p{L}\p{M}\p{N}-]+)*/gu;
const EXEMPT_KEYS = new Set(['message_id']);
export const REDACTED_ADDRESS = '[redacted]';

let cachedKey: Buffer | null | undefined;

/** The address HMAC key (HKDF of the secrets-at-rest master key); null when it cannot be derived. */
export function addressHmacKey(): Buffer | null {
  if (cachedKey !== undefined) return cachedKey;
  try {
    // The salt keeps the name of the feature removed in 11.0: another value would change every exported pseudonym.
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

/** Replaces every address in any JSON-like value (see the file comment). */
export function redactAddresses(value: unknown, key: Buffer | null, keyName = ''): unknown {
  if (typeof value === 'string') {
    if (EXEMPT_KEYS.has(keyName)) return value;
    return value.replace(ADDRESS_RE, (a) => (key ? hmacAddress(a, key) : REDACTED_ADDRESS));
  }
  if (Array.isArray(value)) return value.map((v) => redactAddresses(v, key, keyName));
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactAddresses(v, key, k)]));
  return value;
}
