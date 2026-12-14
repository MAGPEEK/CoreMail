/**
 * Certificate lifecycle — pure helpers (no Prisma / Redis imports, unit-testable).
 *
 * Used by the admin certificates router, the renewal scheduler
 * (lib/cert-renewal.ts) and the integrated HTTPS proxy (tls-proxy.ts).
 */
import { X509Certificate } from 'node:crypto';
import { extractCertHostnames, isSelfSignedRow, matchSni, planSni, resolveSni, type SniPlan } from '@coremail/core/sni';

/** Mirrors the Prisma enum CertStatus without importing @prisma/client. */
export type CertStatus = 'PENDING' | 'ACTIVE' | 'EXPIRING' | 'EXPIRED' | 'ERROR' | 'RENEWING';

const DAY_MS = 24 * 3600 * 1000;

/** A certificate counts as EXPIRING (and is renewed) when ≤ this many days remain. */
export const RENEW_BEFORE_DAYS = 30;

/** Hostnames that are considered "never configured" (schema defaults / self-signed fallbacks). */
const DEFAULT_HOSTNAMES = new Set(['', 'mail.local', 'mail.localhost', 'localhost']);

export interface CertValidity { validFrom: Date; validTo: Date }

/** Parses notBefore/notAfter from a PEM certificate. Returns null for missing/invalid PEM. */
export function parseCertValidity(certPem: string | null | undefined): CertValidity | null {
  if (!certPem) return null;
  try {
    const x509 = new X509Certificate(certPem);
    const validFrom = new Date(x509.validFrom);
    const validTo   = new Date(x509.validTo);
    if (Number.isNaN(validFrom.getTime()) || Number.isNaN(validTo.getTime())) return null;
    return { validFrom, validTo };
  } catch {
    return null;
  }
}

/** True when the PEM parses and `now` lies inside [notBefore, notAfter]. */
export function isPemCurrentlyValid(certPem: string | null | undefined, now: Date = new Date()): boolean {
  const v = parseCertValidity(certPem);
  if (!v) return false;
  const t = now.getTime();
  return v.validFrom.getTime() <= t && t <= v.validTo.getTime();
}

/** ACTIVE / EXPIRING (≤ RENEW_BEFORE_DAYS left) / EXPIRED from the expiry date; PENDING without one. */
export function deriveCertStatus(
  validTo: Date | null | undefined,
  now: Date = new Date(),
  expiringDays: number = RENEW_BEFORE_DAYS,
): CertStatus {
  if (!validTo) return 'PENDING';
  const expMs = validTo.getTime();
  const nowMs = now.getTime();
  if (expMs <= nowMs)                          return 'EXPIRED';
  if (expMs <= nowMs + expiringDays * DAY_MS)  return 'EXPIRING';
  return 'ACTIVE';
}

/**
 * Status recomputation for the periodic check. Only "settled" states are
 * touched — PENDING/RENEWING belong to a running ACME process and ERROR keeps
 * its lastError visible until a renewal succeeds.
 */
export function recomputeStatus(
  current: CertStatus,
  validTo: Date | null | undefined,
  now: Date = new Date(),
): CertStatus {
  if (current !== 'ACTIVE' && current !== 'EXPIRING' && current !== 'EXPIRED') return current;
  if (!validTo) return current;
  return deriveCertStatus(validTo, now);
}

// ── Renewal decision ─────────────────────────────────────────────────────────

export interface RenewalCandidate {
  id: string;
  type: string;            // CertType: LETSENCRYPT | CUSTOM | SELF_SIGNED
  status: CertStatus;
  autoRenew: boolean;
  acmeEmail: string | null;
  domains: string[];
  certPem: string | null;
  expiresAt: Date | null;
}

export interface RenewalBackoff {
  /** Consecutive failed renewal attempts. */
  failures: number;
  /** Time of the last failed attempt (ms since epoch). */
  lastFailureAt: number;
}

/** Backoff after a failed renewal: 2h, 4h, 8h, 16h, then capped at 24h. */
export const BACKOFF_BASE_MS = 2 * 3600 * 1000;
export const BACKOFF_MAX_MS  = 24 * 3600 * 1000;

export function backoffDelayMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
}

export function nextAttemptAt(backoff: RenewalBackoff | null): number {
  if (!backoff || backoff.failures <= 0) return 0;
  return backoff.lastFailureAt + backoffDelayMs(backoff.failures);
}

export type RenewalDecision =
  | { renew: true; reason: 'due'; daysLeft: number }
  | { renew: false; reason:
      'not-letsencrypt' | 'auto-renew-off' | 'no-acme-email' | 'no-domains'
      | 'in-progress' | 'not-due' | 'backoff' | 'locked' | 'no-expiry';
      daysLeft?: number; retryAt?: number };

/**
 * Decides whether the scheduler should renew a certificate now.
 * Expiry comes from the PEM (authoritative) with the DB `expiresAt` as fallback.
 */
export function decideRenewal(
  cert: RenewalCandidate,
  opts: { now?: Date; backoff?: RenewalBackoff | null; lockHeld?: boolean; renewBeforeDays?: number } = {},
): RenewalDecision {
  const now = opts.now ?? new Date();
  const renewBeforeDays = opts.renewBeforeDays ?? RENEW_BEFORE_DAYS;

  if (cert.type !== 'LETSENCRYPT') return { renew: false, reason: 'not-letsencrypt' };
  if (!cert.autoRenew)             return { renew: false, reason: 'auto-renew-off' };
  if (!cert.acmeEmail)             return { renew: false, reason: 'no-acme-email' };
  if (cert.domains.length === 0)   return { renew: false, reason: 'no-domains' };
  if (cert.status === 'PENDING' || cert.status === 'RENEWING') return { renew: false, reason: 'in-progress' };
  if (opts.lockHeld)               return { renew: false, reason: 'locked' };

  const validTo = parseCertValidity(cert.certPem)?.validTo ?? cert.expiresAt;
  if (!validTo) return { renew: false, reason: 'no-expiry' };
  const daysLeft = (validTo.getTime() - now.getTime()) / DAY_MS;
  if (daysLeft > renewBeforeDays) return { renew: false, reason: 'not-due', daysLeft };

  const retryAt = nextAttemptAt(opts.backoff ?? null);
  if (retryAt > now.getTime()) return { renew: false, reason: 'backoff', daysLeft, retryAt };

  return { renew: true, reason: 'due', daysLeft };
}

// ── publicHostname rule ──────────────────────────────────────────────────────

export function isDefaultHostname(hostname: string | null | undefined): boolean {
  return DEFAULT_HOSTNAMES.has((hostname ?? '').trim().toLowerCase());
}

/**
 * Returns the hostname to store in ServerSettings.publicHostname when a cert
 * is applied to SMTP/IMAP/POP3, or null to leave it unchanged.
 * Only an unconfigured (default) hostname is replaced, and never on renewal.
 */
export function hostnameUpdateFor(
  currentHostname: string | null | undefined,
  domains: string[],
  opts: { isRenewal: boolean },
): string | null {
  if (opts.isRenewal) return null;
  if (!isDefaultHostname(currentHostname)) return null;
  const primary = domains.find(d => !d.startsWith('*') && !isDefaultHostname(d));
  return primary ?? null;
}

// ── HTTPS proxy cert selection ───────────────────────────────────────────────

export interface ProxyCertRow {
  id: string;
  name: string;
  certPem: string | null;
  keyPem: string | null;
  chainPem: string | null;
  domains: string[];
  isActiveHttps: boolean;
  createdAt?: Date;
  /** Let's Encrypt staging certificate (untrusted) — never preferred over a trusted one. */
  acmeStaging?: boolean;
  /** Certificate.type (SELF_SIGNED / LETSENCRYPT / CUSTOM); a self-signed one ranks after CA-issued ones. */
  type?: string | null;
  /** 10.9.9: 'HTTPS' here = not served on HTTPS (unless it is the HTTPS default, isActiveHttps). */
  sniDisabled?: readonly string[] | null;
}

export interface SelectedProxyCert extends ProxyCertRow {
  certPem: string;
  keyPem: string;
  validFrom: Date;
  validTo: Date;
}

/**
 * A self-signed (self-issued) certificate row: by the row type; for uploaded /
 * unknown rows, issuer = subject in the PEM. Only orders the proxy certificates —
 * the HTTP → HTTPS redirect does not depend on it (10.9: it is skipped only while
 * HTTPS is held by the self-signed default CoreMail assigned automatically, the
 * marker httpsAutoFallbackCertId; a self-signed certificate an admin assigned
 * for HTTPS keeps the redirect — tls-proxy.ts redirectsToHttps).
 * 10.9.5: lives in @coremail/core (tls/sni.ts), shared with the mail ports.
 */
export { isSelfSignedRow };

/**
 * Selects every certificate whose PEM is currently valid — regardless of its
 * DB status (EXPIRING / RENEWING / ERROR with a still-valid PEM keep serving).
 * Priority order (the first certificate claiming a host name wins it, planSni):
 *  1. the certificate switched on for HTTPS (isActiveHttps) — 10.8.2: it used to
 *     be only the default, so a newer certificate for the same name won the name
 *     (Let's Encrypt backdates notBefore by an hour, so the self-signed setup
 *     certificate created minutes earlier was "newer" and kept being served);
 *  2. trusted before Let's Encrypt staging (9.2.x: a staging test must not
 *     replace a working certificate in browsers);
 *  3. CA-issued before self-signed;
 *  4. newest first (notBefore, then createdAt) — a renewal next to the old one.
 */
export function selectProxyCerts<T extends ProxyCertRow>(rows: T[], now: Date = new Date()): Array<T & SelectedProxyCert> {
  const out: Array<T & SelectedProxyCert> = [];
  for (const r of rows) {
    if (!r.certPem || !r.keyPem) continue;
    const v = parseCertValidity(r.certPem);
    if (!v) continue;
    const t = now.getTime();
    if (v.validFrom.getTime() > t || v.validTo.getTime() < t) continue;
    out.push({ ...r, certPem: r.certPem, keyPem: r.keyPem, validFrom: v.validFrom, validTo: v.validTo });
  }
  const selfSigned = new Map(out.map((c) => [c.id, isSelfSignedRow(c)]));
  out.sort((a, b) =>
    (Number(b.isActiveHttps) - Number(a.isActiveHttps)) ||
    (Number(!!a.acmeStaging) - Number(!!b.acmeStaging)) ||
    (Number(selfSigned.get(a.id)) - Number(selfSigned.get(b.id))) ||
    (b.validFrom.getTime() - a.validFrom.getTime()) ||
    ((b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0)));
  // 10.9.9: a certificate switched off for HTTPS is not served there; the HTTPS default always
  // is. With none left the first valid one keeps port 443 on TLS.
  const served = out.filter((c) => c.isActiveHttps || !(c.sniDisabled ?? []).includes('HTTPS'));
  return served.length > 0 ? served : out.slice(0, 1);
}

/**
 * HTTPS proxy (w1): unreadable private keys removed certificates from the SNI map
 * and none is left — port 443 would stop serving TLS. The self-signed replacement
 * for the public host name is served instead.
 */
export function needsHttpsReplacement(usableCount: number, unreadableKeys: number): boolean {
  return usableCount === 0 && unreadableKeys > 0;
}

/**
 * The self-signed replacement (storage selfSignedReplacement) as the only, default
 * proxy certificate. Not marked isActiveHttps: no HTTP → HTTPS redirect to an
 * untrusted certificate. Null when its PEM cannot be parsed.
 */
export function replacementProxyCert(
  r: { certPem: string; keyPem: string; hostname: string; certId?: string; certName?: string },
  now: Date = new Date(),
): SelectedProxyCert | null {
  const v = parseCertValidity(r.certPem);
  if (!v) return null;
  return {
    id: r.certId ?? `self-signed-replacement:${r.hostname}`,
    name: r.certName ?? `${r.hostname} (self-signed replacement)`,
    certPem: r.certPem,
    keyPem: r.keyPem,
    chainPem: null,
    domains: [r.hostname],
    isActiveHttps: false,
    createdAt: now,
    acmeStaging: false,
    validFrom: v.validFrom,
    validTo: v.validTo,
  };
}

const PEM_CERT_RE =/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/**
 * Leaf + intermediates as one PEM (what TLS servers must send). Certificates
 * from `chainPem` that are not already part of `certPem` are appended — an
 * uploaded certificate with a separate chain used to be served without its
 * intermediates on SMTP/IMAP/POP3 (and relied on `ca` for HTTPS).
 */
export function buildFullChainPem(certPem: string, chainPem: string | null | undefined): string {
  if (!chainPem) return certPem;
  const norm = (s: string) => s.replace(/\s+/g, '');
  const have = new Set((certPem.match(PEM_CERT_RE) ?? []).map(norm));
  const extra = (chainPem.match(PEM_CERT_RE) ?? []).filter((c) => !have.has(norm(c)));
  if (extra.length === 0) return certPem;
  return `${certPem.trimEnd()}\n${extra.join('\n')}\n`;
}

/** Host name covered by a certificate name (exact, or `*.` wildcard for exactly one label). */
function nameCovers(certName: string, host: string): boolean {
  const n = certName.toLowerCase();
  const h = host.toLowerCase();
  if (n === h) return true;
  if (n.startsWith('*.')) {
    const suffix = n.slice(1);
    if (!h.endsWith(suffix)) return false;
    const prefix = h.slice(0, -suffix.length);
    return prefix.length > 0 && !prefix.includes('.');
  }
  return false;
}

/** Domains the certificate (CN + DNS SANs) does not cover; [] when all are covered. */
export function uncoveredDomains(certPem: string, domains: string[]): string[] {
  const names = extractCertHostnames(certPem);
  return domains.filter((d) => !names.some((n) => nameCovers(n, d) || n === d.toLowerCase()));
}

// 10.9.5: host-name extraction and the SNI plan live in @coremail/core (tls/sni.ts),
// shared with the SMTP/IMAP/POP3 listeners.
export { extractCertHostnames, planSni, matchSni, resolveSni, type SniPlan };

/**
 * The certificate the integrated HTTPS server serves for `hostname` — the same
 * selection as tls-proxy.ts (selectProxyCerts → planSni → resolveSni): rows
 * without a key or with a PEM that is not currently valid are skipped, then
 * exact → wildcard → default (isActiveHttps, else newest). Null when no
 * certificate would be served at all.
 */
export function servedProxyCert<T extends ProxyCertRow>(
  rows: T[], hostname: string, now: Date = new Date(),
): (T & SelectedProxyCert) | null {
  const certs = selectProxyCerts(rows, now);
  const id = resolveSni(planSni(certs), hostname);
  return certs.find((c) => c.id === id) ?? null;
}
