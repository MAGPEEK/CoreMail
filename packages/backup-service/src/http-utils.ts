/** Small, pure HTTP helpers for the backup-service (v6, unit-tested). */
import { isStoreKey, PIM_SUFFIX } from './store/object-codec.js';

/** Parse a `?limit=` query value: invalid / non-positive → fallback, capped at max. */
export function parseLimit(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? parseInt(raw.trim(), 10) : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

/** Routes that expose or write mailbox CONTENT (per-mailbox backup, downloads, import, 9.3 restore, the messages in a backup). */
const MAILBOX_DATA_ROUTES: ReadonlyArray<RegExp> = [
  /^\/backup\/admin\/mailbox\/[^/]+\/?$/,
  /^\/backup\/admin\/download\/[^/]+\/?$/,
  /^\/backup\/admin\/archive\/download\/?$/,
  /^\/backup\/admin\/import\/[^/]+\/?$/,
  /^\/backup\/admin\/restore\/?$/,
  /^\/backup\/admin\/restore-(points|items)\/?$/,
  /^\/backup\/admin\/archives\/(browse\/(folders|messages)|download-items)\/?$/,
];

/**
 * 9.3: system backups (`system/…`: database dump with password hashes, DKIM and
 * TLS private keys, MFA secrets) are downloadable by ORGANIZATION_MANAGEMENT
 * only — not by COMPLIANCE_MANAGEMENT, whose mailbox-content right covers
 * mailbox archives.
 */
export function canDownloadBackup(role: string | undefined, key: string, scope?: string | null): boolean {
  if (key.startsWith('system/') || scope === 'system') return role === 'ORGANIZATION_MANAGEMENT';
  return role === 'ORGANIZATION_MANAGEMENT' || role === 'COMPLIANCE_MANAGEMENT';
}
/** Listings COMPLIANCE_MANAGEMENT needs to pick a mailbox or job. */
const MAILBOX_DATA_LISTINGS: ReadonlyArray<RegExp> = [
  /^\/backup\/admin\/(users|list|jobs|runs|overview)\/?$/,
];
/** Pinning a backup (case work) is open to COMPLIANCE_MANAGEMENT as well. */
const PIN_ROUTE = /^\/backup\/admin\/jobs\/[^/]+\/pin\/?$/;
/** Dry runs: POST, but only a read. The handler of /store/gc lets only ORGANIZATION_MANAGEMENT run a pass that deletes. */
const PREVIEW_ROUTE = /^\/backup\/admin\/(schedules\/[^/]+\/retention-preview|store\/(gc|import))\/?$/;

/**
 * 9.1: also tested against the lower-cased path — a second guard next to the
 * case-sensitive routing of server.ts, so `/backup/admin/DOWNLOAD/x` can never
 * reach a handler while being classified as "not mailbox data".
 */
export function isMailboxDataRoute(path: string): boolean {
  const lower = path.toLowerCase();
  return MAILBOX_DATA_ROUTES.some((r) => r.test(path) || r.test(lower));
}

/**
 * Backup admin endpoints — mirrors the api-gateway RBAC (9.1, defence in depth):
 *  - ORGANIZATION_MANAGEMENT: everything
 *  - SERVER_MANAGEMENT: everything except mailbox content (per-mailbox backup, downloads, import)
 *  - COMPLIANCE_MANAGEMENT: mailbox content + the listings needed to use it, pinning
 *  - VIEW_ONLY_ORG: read-only listings and the dry runs, no downloads
 * `path` is the request path.
 */
export function isBackupAdmin(role: string | undefined, method: string, path: string): boolean {
  if (!role) return false;
  const read = method === 'GET' || method === 'HEAD';
  const mailboxData = isMailboxDataRoute(path);
  if (role === 'ORGANIZATION_MANAGEMENT') return true;
  if (role === 'SERVER_MANAGEMENT') return !mailboxData;
  if (role === 'COMPLIANCE_MANAGEMENT') {
    return mailboxData || (read && MAILBOX_DATA_LISTINGS.some((r) => r.test(path)))
      || ((method === 'PUT' || method === 'DELETE') && PIN_ROUTE.test(path));
  }
  if (role === 'VIEW_ONLY_ORG') return (read && !mailboxData) || (method === 'POST' && PREVIEW_ROUTE.test(path));
  return false;
}

/**
 * 9.2: an archive key from `?key=` (archive download/delete) must be a plain
 * relative object key — no empty/"."/".." segments, no leading "/", no
 * backslashes or control characters. Such keys used to reach the object store
 * and come back as a 500 ("Resource name contains bad components").
 */
export function isSafeArchiveKey(key: string): boolean {
  if (!key || key.length > 1024) return false;
  // parts of an incremental backup are no archives: never downloaded, restored or deleted by key
  if (isStoreKey(key) || key.endsWith(PIM_SUFFIX)) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\]/.test(key) || key.startsWith('/')) return false;
  return key.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}
