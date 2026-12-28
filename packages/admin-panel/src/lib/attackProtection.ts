/**
 * BCP → Schutz → Angriffsschutz (10.5) — pure helpers of the page (unit-tested
 * with node --test, type imports only). Server side: api-gateway
 * routes/admin/security-protection.ts, docs/attack-protection.md.
 */
import type { TranslationKey } from '../i18n/translations.js';

export interface ActiveLockView {
  scope: 'ip' | 'account';
  /** IP or account hash — the release id. */
  id: string;
  ip: string | null;
  /** 10.14.0: ISO 3166-1 alpha-2 of `ip` (local GeoIP database), null = unknown / private. */
  country?: string | null;
  account: string | null;
  remainingSec: number;
  strikes: number;
  failures: number | null;
  protocol: string | null;
  lockedAt: string | null;
  lockSec: number | null;
  locksInWindow: number | null;
  /** IP locks: an exception covers the address, the lock has no effect. */
  exempt?: boolean;
}

export interface LocksView {
  ips: ActiveLockView[];
  accounts: ActiveLockView[];
  truncated: boolean;
  repeatWindowDays: number;
}

export interface IpRuleView {
  id: string;
  kind: 'BLOCK' | 'ALLOW';
  cidr: string;
  /** 10.14.0: country of a single-address entry (ranges: null). */
  country?: string | null;
  note: string;
  auto: boolean;
  expiresAt: string | null;
  createdBy: string | null;
  createdAt: string;
  expired: boolean;
  /** Block entries: an exception covers all of it, the entry has no effect. */
  exempt?: boolean;
  /** Block entries: other active ones that hold all of it. */
  coveredBy?: string[];
}

export interface RulesView {
  block: IpRuleView[];
  allow: IpRuleView[];
  callerIp: string;
  callerVerdict: 'allow' | 'block' | 'none';
  /** The caller comes from a private address (often the proxy in front of the server). */
  callerPrivate: boolean;
  envExempt: string[];
  maxEntries: number;
  /** Smallest accepted prefix per address family. */
  minPrefix: { 4: number; 6: number };
}

interface LockLimit { maxFailures: number; windowSec: number }

export interface ProtectionSettingsView {
  notifyEnabled: boolean;
  notifyRecipient: string;
  failureAlertThreshold: number;
  autoBlockEnabled: boolean;
  autoBlockThreshold: number;
  autoBlockDays: number;
  effectiveRecipients: string[];
  limits: {
    failureAlertThreshold: { min: number; max: number };
    autoBlockThreshold: { min: number; max: number };
    autoBlockDays: { min: number; max: number };
  };
  /** Limits of the temporary locks in effect on the server. */
  lockLimits: { ip: LockLimit; account: LockLimit };
  /** Days of the first, second … block of a repeat offender; 0 = permanent. */
  autoBlockSteps: number[];
  repeatWindowDays: number;
  failureWindowSec: number;
}

const PROTOCOL_LABELS: Record<string, string> = {
  smtp: 'SMTP', imap: 'IMAP', pop3: 'POP3', web: 'Webmail/API', jmap: 'JMAP', caldav: 'CalDAV/CardDAV',
  activesync: 'ActiveSync', mapi: 'MAPI', autodiscover: 'Autodiscover', mcp: 'MCP', http: 'HTTP',
};

/** Display name of a login surface / protocol. */
export function protocolLabel(p: string | null | undefined): string {
  if (!p) return '—';
  return PROTOCOL_LABELS[p] ?? p.toUpperCase();
}

/** 10.14.0: source of the IP countries (CC BY 4.0 attribution on the page). */
export const GEOIP_ATTRIBUTION_URL = 'https://db-ip.com';

const regionNames = new Map<string, Intl.DisplayNames>();

/**
 * Name of an ISO 3166-1 alpha-2 country code in the given language ("DE" → "Deutschland");
 * null for a missing, malformed or unknown code. Never throws.
 */
export function countryName(code: string | null | undefined, lang = 'de'): string | null {
  if (!code || !/^[A-Z]{2}$/.test(code) || code === 'ZZ') return null; // ZZ = "unknown region"
  try {
    let names = regionNames.get(lang);
    if (!names) regionNames.set(lang, names = new Intl.DisplayNames(lang, { type: 'region', fallback: 'none' }));
    return names.of(code) ?? null;
  } catch {
    return null;
  }
}

/** 10.14.0: text after an IP — " · Deutschland" ("203.0.113.5 · Deutschland"); "" when unknown. */
export function countrySuffix(code: string | null | undefined, lang = 'de'): string {
  const name = countryName(code, lang);
  return name ? ` · ${name}` : '';
}

/** Lifetime choices of a manual entry (null = permanent). */
export const EXPIRY_CHOICES: ReadonlyArray<number | null> = [null, 1, 7, 30, 90, 365];

/** 10.6: every query of the page is refreshed this often. */
export const AUTO_REFRESH_MS = 30_000;

// ─── One list of everything that is blocked ─────────────────────────────────

/** An entry without the prefix of a single address ("203.0.113.7/32" → "203.0.113.7"); ranges stay. */
export function displayCidr(cidr: string): string {
  return cidr.replace(cidr.includes(':') ? /\/128$/ : /\/32$/, '');
}

export interface BlockedRow {
  key: string;
  kind: 'ip' | 'range' | 'account';
  /** Address, range or e-mail; null = account of an unnamed lock. */
  who: string | null;
  country: string | null;
  lock: ActiveLockView | null;
  rule: IpRuleView | null;
  /** End in ms; null = permanent. */
  until: number | null;
  /** An exception covers it: nothing is blocked. */
  exempt: boolean;
}

/**
 * Temporary locks and the block list as one list, the next to end first. An address in both is
 * one row that lasts as long as the longer of the two. `lockedAt` = when the locks were read.
 */
export function mergeBlocked(locks: LocksView, rules: readonly IpRuleView[], lockedAt: number, now = Date.now()): BlockedRow[] {
  const rows = new Map<string, BlockedRow>();
  for (const lock of [...locks.ips, ...locks.accounts]) {
    const isIp = lock.scope === 'ip';
    rows.set(`${lock.scope}:${lock.id}`, {
      key: `${lock.scope}:${lock.id}`, kind: !isIp ? 'account' : lock.id.includes('/') ? 'range' : 'ip',
      who: isIp ? lock.id : lock.account, country: isIp ? lock.country ?? null : null,
      lock, rule: null, until: lockedAt + lock.remainingSec * 1000, exempt: lock.exempt === true,
    });
  }
  for (const rule of rules) {
    const until = rule.expiresAt ? Date.parse(rule.expiresAt) : null;
    if (rule.expired || (until !== null && until <= now)) continue;
    const who = displayCidr(rule.cidr);
    const key = `ip:${who}`;
    const lock = rows.get(key);
    rows.set(key, {
      key, kind: who.includes('/') ? 'range' : 'ip', who, country: rule.country ?? lock?.country ?? null,
      lock: lock?.lock ?? null, rule, exempt: rule.exempt === true,
      until: until === null ? null : Math.max(until, lock?.until ?? 0),
    });
  }
  return [...rows.values()].sort((a, b) => (a.until ?? Number.MAX_VALUE) - (b.until ?? Number.MAX_VALUE));
}

export interface UnlockApi {
  removeRule: (id: string) => Promise<unknown>;
  release: (scope: 'ip' | 'account', id: string) => Promise<{ stillBlockedBy?: string[] }>;
}
export interface UnlockResult { ruleError?: unknown; lockError?: unknown; stillBlockedBy: string[] }

/**
 * Lifts everything a row stands for. A single address (or IPv6 /64) is also released when no
 * temporary lock is listed: its level may outlive the lock, or the lock is newer than the list.
 */
export async function unlockRow(row: BlockedRow, api: UnlockApi): Promise<UnlockResult> {
  const result: UnlockResult = { stillBlockedBy: [] };
  if (row.rule) {
    try {
      await api.removeRule(row.rule.id);
      if (!row.exempt) result.stillBlockedBy = row.rule.coveredBy ?? [];
    } catch (err) {
      if ((err as { status?: number }).status !== 404) result.ruleError = err; // 404: already gone
    }
  }
  const releaseId = row.lock?.id ?? (row.who && (row.kind === 'ip' || (row.who.includes(':') && row.who.endsWith('/64'))) ? row.who : null);
  if (releaseId) {
    try {
      const answer = await api.release(row.kind === 'account' ? 'account' : 'ip', releaseId);
      result.stillBlockedBy = answer.stillBlockedBy ?? [];
    } catch (err) {
      result.lockError = err;
    }
  }
  return result;
}

/** What to say after an unlock: every part that is still blocked, or null when all of it is lifted. */
export function unlockProblem(row: BlockedRow, r: UnlockResult): { key: TranslationKey; error?: unknown; by?: string } | null {
  if (r.ruleError && r.lockError) return { key: 'atk_unlock_failed', error: r.ruleError };
  if (r.ruleError) return { key: row.lock ? 'atk_unlock_rule_left' : 'atk_unlock_failed', error: r.ruleError };
  if (r.lockError) return { key: row.rule ? 'atk_unlock_lock_left' : 'atk_unlock_failed', error: r.lockError };
  return r.stillBlockedBy.length ? { key: 'atk_unlock_covered', by: r.stillBlockedBy.map(displayCidr).join(', ') } : null;
}

// ─── Values of the texts ────────────────────────────────────────────────────

/** Up to an hour as minutes left (at least 1), later as a point in time. */
export function untilView(until: number | null, now = Date.now()): 'permanent' | { minutes: number } | { at: number } {
  if (until === null) return 'permanent';
  const minutes = Math.max(1, Math.ceil((until - now) / 60_000));
  return minutes <= 60 ? { minutes } : { at: until };
}

/** A time window as whole minutes, else in seconds. */
export function windowView(sec: number): { unit: 'minutes' | 'seconds'; n: number } {
  return sec % 60 === 0 ? { unit: 'minutes', n: sec / 60 } : { unit: 'seconds', n: sec };
}

/** "first 1 day, then 7 days, then permanently"; a single step stands alone. */
export function escalationText(steps: readonly number[], text: { first: string; then: string; duration: (days: number) => string }): string {
  if (steps.length === 1) return text.duration(steps[0]!);
  return steps.map((d, i) => (i ? text.then : text.first).replace('{d}', text.duration(d))).join(', ');
}
