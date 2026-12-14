/**
 * Let's Encrypt order building blocks shared by the BCP certificates routes
 * (routes/admin/certificates.ts) and the setup wizard's certificate step
 * (routes/setup-followup.ts, 10.6) — one implementation of:
 *
 *   acmeSuggestions() / orderDomains()  host name + autodiscover./autoconfig. when
 *                                 their DNS points here
 *   preflightForServer()          the pre-flight with this server's host name as
 *                                 the DNS reference (+ the external staging test)
 *   requestLetsEncryptCertificate() create the PENDING row and start the issuance
 *                                 (lib/cert-renewal.ts startRenewal, per-cert lock)
 *   activateHttpsCertificate()    serve a certificate on the integrated HTTPS server
 *   acmeTermsOfServiceUrl()       the CA's current terms of service (ACME directory
 *                                 `meta.termsOfService`)
 *
 * No ACME protocol logic lives here — issuance is lib/cert-acme.ts runAcmeIssuance.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@coremail/storage';
import { createLogger, getRedisClient } from '@coremail/core';
import { isDefaultHostname, isPemCurrentlyValid, parseCertValidity, RENEW_BEFORE_DAYS } from './cert-lifecycle.js';
import { getChallengeServing, LE_DIRECTORY, publishTlsReload, runAcmeValidationTest } from './cert-acme.js';
import {
  lookupAddresses, runPreflight, suggestAdditionalSans, type PreflightReport, type SanSuggestion,
} from './acme-preflight.js';
import { startRenewal, type RenewRedis } from './cert-renewal.js';
import { httpsProvidedBy, httpsTerminatedByProxy, publicHttpsFront } from './public-https-check.js';
import type { HttpsProvidedBy } from './proxy-detect.js';
import {
  assignProtocolCert, CERT_PROTOCOLS, mailServicesOf, PENDING_HTTPS, preselectSniProtocols, sniDisabledFor, type ProtocolActor,
} from './protocol-cert-assign.js';

const log = createLogger('admin:certificates');

// ── Names of the order ────────────────────────────────────────────────────────

export interface AcmeSuggestions {
  publicHostname: string | null;
  domain: string | null;
  sans: SanSuggestion[];
  preselectServices: string[];
  /** 10.9: a proxy terminates HTTPS in front of CoreMail (then HTTPS is not preselected), else null. */
  httpsProvidedBy: HttpsProvidedBy | null;
}

/**
 * The preselected protocols of a Let's Encrypt order: SMTP, IMAP, POP3 and HTTPS —
 * 10.9: without HTTPS while a proxy terminates HTTPS in front of CoreMail (its own
 * HTTPS certificate would never reach a client). Manual selection stays possible.
 */
export function preselectedServices(terminatedByProxy: boolean): string[] {
  return CERT_PROTOCOLS.filter((p) => !(terminatedByProxy && p === 'HTTPS'));
}

/**
 * 9.3: defaults for a Let's Encrypt order for the public host name — SMTP, IMAP,
 * POP3 and (10.9) HTTPS are preselected (HTTPS not while a proxy terminates it),
 * autodiscover.<domain> / autoconfig.<domain> of the
 * primary domain are offered as additional names (`resolvesHere` when their DNS
 * points to this server).
 */
export async function acmeSuggestions(): Promise<AcmeSuggestions> {
  const settings = await prisma.serverSettings.findUnique({
    where: { id: 'singleton' }, select: { publicHostname: true },
  }).catch(() => null);
  const hostname = (settings?.publicHostname ?? '').trim().toLowerCase();
  const providedBy = httpsProvidedBy();
  if (!hostname || isDefaultHostname(hostname) || !hostname.includes('.')) {
    return { publicHostname: null, domain: null, sans: [], preselectServices: [], httpsProvidedBy: providedBy };
  }
  const primary = await prisma.domain.findFirst({
    where: { primary: true }, select: { name: true },
  }).catch(() => null);
  const domain = (primary?.name ?? hostname.split('.').slice(1).join('.')).toLowerCase();
  const sans = await suggestAdditionalSans(hostname, domain).catch(() => []);
  return {
    publicHostname: hostname, domain, sans,
    preselectServices: preselectedServices(httpsTerminatedByProxy()), httpsProvidedBy: providedBy,
  };
}

/**
 * The names of the order: the host name plus the suggested names whose DNS
 * points here — the same decision as the certificates dialog and the dashboard
 * card (admin-panel lib/certificateCard.ts acmeDomains).
 */
export function orderDomains(hostname: string, sans: ReadonlyArray<{ name: string; resolvesHere: boolean }>): string[] {
  const norm = (d: string) => d.trim().toLowerCase().replace(/\.$/, '');
  return [norm(hostname), ...sans.filter((s) => s.resolvesHere).map((s) => norm(s.name))]
    .filter((d, i, a) => d !== '' && a.indexOf(d) === i);
}

// ── Pre-flight ────────────────────────────────────────────────────────────────

/**
 * Let's Encrypt prerequisites for `domains`: DNS (A/AAAA, same address as the
 * server host name), CAA, local serving of /.well-known/acme-challenge/, fetch
 * over the public name (informational) and — `external` — a real validation
 * by the Let's Encrypt STAGING environment (no certificate, no production limits).
 */
export async function preflightForServer(domains: string[], opts: { external: boolean }): Promise<PreflightReport> {
  const settings = await prisma.serverSettings.findUnique({
    where: { id: 'singleton' }, select: { publicHostname: true },
  }).catch(() => null);
  let serverHost: { hostname: string; ipv4: string[] } | null = null;
  const hostname = settings?.publicHostname?.trim().toLowerCase() ?? '';
  if (hostname && !isDefaultHostname(hostname)) {
    const l = await lookupAddresses(hostname).catch(() => null);
    if (l) serverHost = { hostname, ipv4: l.ipv4 };
  }
  const front = publicHttpsFront();
  return runPreflight(domains, {
    serving: getChallengeServing({ ttlSeconds: 120 }),
    serverHost,
    ...(front ? { frontMode: front.mode } : {}),
    ...(opts.external ? { external: (d: string[]) => runAcmeValidationTest(d) } : {}),
  });
}

// ── Order ─────────────────────────────────────────────────────────────────────

export interface LetsEncryptRequest {
  name: string;
  domains: string[];
  /** Contact address of the ACME account (Certificate.acmeEmail — also used by every renewal). */
  email: string;
  /** Protocols to take once issued: SMTP / IMAP / POP3 / HTTPS (10.9: each on its own). */
  services: string[];
  autoRenew: boolean;
  staging: boolean;
  /** 10.9.9: protocols that serve it for its names (default: preselectSniProtocols of the domains). */
  sniProtocols?: string[];
}

export type LetsEncryptRequestResult =
  | { ok: true; cert: Record<string, unknown> & { id: string } }
  | { ok: false; error: string; id: string; duplicate?: undefined }
  /** 10.8.2: no second row for the same names — the existing one is named instead. */
  | { ok: false; error: string; id: string; duplicate: DuplicateOrder };

/** 10.8.2: why a Let's Encrypt order was not created (HTTP 409 with this code). */
export type DuplicateOrderCode = 'ORDER_IN_PROGRESS' | 'CERTIFICATE_EXISTS';
export interface DuplicateOrder { code: DuplicateOrderCode; id: string; name: string }

export interface ExistingAcmeRow {
  id: string;
  name: string;
  domains: string[];
  status: string;
  acmeStaging: boolean | null;
  certPem: string | null;
}

const nameSet = (domains: readonly string[]): string =>
  [...new Set(domains.map((d) => d.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean))].sort().join(',');

/**
 * 10.8.2: an order for exactly the names of an existing Let's Encrypt row (same
 * staging flag) creates no second row:
 *  - that row is being issued / renewed (PENDING, RENEWING) → ORDER_IN_PROGRESS;
 *  - it holds a valid certificate with more than RENEW_BEFORE_DAYS left (automatic
 *    renewal has not started yet) → CERTIFICATE_EXISTS.
 * A failed (ERROR), expired or soon-expiring row does not block a new order; a
 * staging test next to a trusted certificate (or the other way round) neither.
 * Before, a second click (dashboard card shown again, wizard + card) created a
 * second active certificate for the same host name.
 */
export function duplicateLetsEncryptOrder(
  rows: readonly ExistingAcmeRow[], domains: readonly string[], staging: boolean, now: Date = new Date(),
): DuplicateOrder | null {
  const key = nameSet(domains);
  const same = rows.filter((r) => !!r.acmeStaging === staging && nameSet(r.domains) === key);
  const busy = same.find((r) => r.status === 'PENDING' || r.status === 'RENEWING');
  if (busy) return { code: 'ORDER_IN_PROGRESS', id: busy.id, name: busy.name };
  const minValidTo = now.getTime() + RENEW_BEFORE_DAYS * 86_400_000;
  const held = same.find((r) => {
    if (r.status !== 'ACTIVE' && r.status !== 'EXPIRING') return false;
    const v = parseCertValidity(r.certPem);
    return !!v && v.validFrom.getTime() <= now.getTime() && v.validTo.getTime() > minValidTo;
  });
  return held ? { code: 'CERTIFICATE_EXISTS', id: held.id, name: held.name } : null;
}

/**
 * Orders being checked / created right now, per name set: a second concurrent
 * request waits for the first and then finds its PENDING row. In-process part;
 * 10.9.6: replicas share the database, so the check-and-create also runs under
 * a Redis lock (withOrderLock).
 */
const ordersInFlight = new Map<string, Promise<unknown>>();

/** 10.9.6: Redis key prefix and lifetime of the cluster-wide order lock. */
export const ORDER_LOCK_PREFIX = 'acme:order:';
export const ORDER_LOCK_TTL_MS = 30_000;
const ORDER_LOCK_RETRY_MS = 100;
const RELEASE_ORDER_LOCK =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
type OrderLockRedis = Pick<RenewRedis, 'set' | 'eval'>;
const orderLockRedis = (): OrderLockRedis =>
  (globalThis as { __certRenewRedis?: OrderLockRedis }).__certRenewRedis ?? getRedisClient() as unknown as OrderLockRedis;

/**
 * Runs `fn` under SET NX PX `acme:order:<key>`: another replica checking /
 * creating the same order is waited for (its PENDING row is then found). After
 * ORDER_LOCK_TTL_MS, or when Redis cannot be used, `fn` runs anyway — the
 * duplicate check against the database still applies, an order is never refused
 * because Redis is down.
 */
async function withOrderLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const r = orderLockRedis();
  const lockKey = `${ORDER_LOCK_PREFIX}${key}`;
  const token = randomUUID();
  const deadline = Date.now() + ORDER_LOCK_TTL_MS;
  let held = false;
  const status = (r as { status?: unknown }).status;
  if (typeof status !== 'string' || status === 'ready') {
    try {
      for (;;) {
        held = (await r.set(lockKey, token, 'PX', ORDER_LOCK_TTL_MS, 'NX')) === 'OK';
        if (held || Date.now() >= deadline) break;
        await new Promise((res) => setTimeout(res, ORDER_LOCK_RETRY_MS));
      }
    } catch (err) {
      log.warn({ err }, 'Let\'s Encrypt order lock: Redis unavailable — serialised in this process only');
    }
  }
  try {
    return await fn();
  } finally {
    if (held) {
      await r.eval(RELEASE_ORDER_LOCK, 1, lockKey, token)
        .catch((err: unknown) => log.warn({ err }, 'Let\'s Encrypt order lock release failed (expires by TTL)'));
    }
  }
}

/**
 * Creates the certificate as PENDING (the mail services stay on the current
 * certificate until this one is issued — afterAcmeIssued applies it) and starts
 * the issuance in the background (same code path as retry / renewal: per-cert
 * lock, stored staging flag, ERROR with the CA's problem detail on failure).
 * The caller decides whether staging may hold mail services.
 * 10.8.2: refuses a duplicate of an existing row (duplicateLetsEncryptOrder).
 */
export async function requestLetsEncryptCertificate(r: LetsEncryptRequest): Promise<LetsEncryptRequestResult> {
  const key = `${r.staging ? 'staging' : 'production'}:${nameSet(r.domains)}`;
  const before = ordersInFlight.get(key) ?? Promise.resolve();
  const run = before.catch(() => undefined).then(() => withOrderLock(key, () => checkAndCreate(r)));
  ordersInFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (ordersInFlight.get(key) === run) ordersInFlight.delete(key);
  }
}

async function checkAndCreate(r: LetsEncryptRequest): Promise<LetsEncryptRequestResult> {
  const existing = await prisma.certificate.findMany({
    where: { type: 'LETSENCRYPT' },
    select: { id: true, name: true, domains: true, status: true, acmeStaging: true, certPem: true },
  });
  const duplicate = duplicateLetsEncryptOrder(existing, r.domains, r.staging);
  if (duplicate) {
    log.info({ existing: duplicate.id, code: duplicate.code, domains: r.domains }, 'Let\'s Encrypt order refused — a certificate for these names exists');
    return {
      ok: false, id: duplicate.id, duplicate,
      error: duplicate.code === 'ORDER_IN_PROGRESS'
        ? `A certificate for these names is being issued (${duplicate.name})`
        : `A valid certificate for these names exists (${duplicate.name})`,
    };
  }
  return await createLetsEncryptOrder(r);
}

async function createLetsEncryptOrder(r: LetsEncryptRequest): Promise<LetsEncryptRequestResult> {
  // 10.9: the requested protocols wait on the PENDING row (HTTPS as the
  // PENDING_HTTPS marker) — afterAcmeIssued switches them once it is issued.
  const services = [...mailServicesOf(r.services), ...(r.services.includes('HTTPS') ? [PENDING_HTTPS] : [])];
  const cert = await prisma.certificate.create({
    data: {
      name: r.name,
      domains: r.domains,
      services,
      type: 'LETSENCRYPT',
      status: 'PENDING',
      acmeEmail: r.email,
      acmeStaging: r.staging,
      autoRenew: r.autoRenew,
      sniDisabled: sniDisabledFor(r.sniProtocols ?? preselectSniProtocols(r.domains)),
    },
  });
  log.info({ id: cert.id, domains: r.domains, staging: r.staging }, 'Let\'s Encrypt certificate requested');
  const failed = await startIssuance(cert.id);
  if (failed) return { ok: false, error: failed, id: cert.id };
  return { ok: true, cert: cert as unknown as Record<string, unknown> & { id: string } };
}

/**
 * Starts the ACME run of an existing Let's Encrypt row (first issuance or a
 * retry after ERROR). Returns null when started, else the reason (the row is
 * then marked ERROR with it).
 */
export async function startIssuance(certId: string): Promise<string | null> {
  try {
    const started = await startRenewal(certId, 'issue');
    if (!started.started) throw new Error(`issuance not started (${started.reason})`);
    return null;
  } catch (err) {
    const msg = `Could not start the issuance: ${err instanceof Error ? err.message : String(err)}`;
    log.error({ err, id: certId }, 'Failed to start ACME issuance');
    await prisma.certificate.update({
      where: { id: certId }, data: { status: 'ERROR', lastError: msg.slice(0, 1000), lastErrorCode: 'unknown' },
    }).catch(() => undefined);
    return msg;
  }
}

// ── HTTPS ─────────────────────────────────────────────────────────────────────

export type ActivateHttpsResult =
  | { ok: true; name: string }
  | { ok: false; reason: 'not-found' | 'no-pem' | 'invalid'; status?: string };

/**
 * Serves this certificate on the integrated HTTPS server (port 443) — and only
 * there: SMTP/IMAP/POP3 are not touched. Usability is decided by the PEM
 * validity, not by the DB status. 10.9: the HTTPS switch of
 * assignProtocolCert (audited as protocol HTTPS, tls reload).
 */
export async function activateHttpsCertificate(
  id: string, opts: { actor?: ProtocolActor; reason?: string } = {},
): Promise<ActivateHttpsResult> {
  const cert = await prisma.certificate.findUnique({
    where: { id },
    select: { id: true, name: true, status: true, certPem: true, keyPem: true },
  });
  if (!cert) return { ok: false, reason: 'not-found' };
  if (!cert.certPem || !cert.keyPem) return { ok: false, reason: 'no-pem', status: cert.status };
  if (!isPemCurrentlyValid(cert.certPem)) return { ok: false, reason: 'invalid', status: cert.status };
  const r = await assignProtocolCert(id, {
    protocols: ['HTTPS'], reason: opts.reason ?? 'activate-https', httpsOrigin: 'admin', ...(opts.actor ? { actor: opts.actor } : {}),
  });
  if (!r.applied) return { ok: false, reason: r.blocker === 'not-found' ? 'not-found' : r.blocker === 'no-pem' ? 'no-pem' : 'invalid', status: cert.status };
  log.info({ id, name: cert.name }, 'Certificate activated for HTTPS — SMTP/IMAP/POP3 unchanged');
  return { ok: true, name: cert.name };
}

// ── Terms of service ──────────────────────────────────────────────────────────

/** Shown when the ACME directory cannot be read: the CA's page listing the current agreement. */
export const LE_REPOSITORY_URL = 'https://letsencrypt.org/repository/';

const TOS_CACHE_MS = 60 * 60_000;
let tosCache: { url: string | null; at: number; directory: string } | null = null;

export type DirectoryFetch = (url: string) => Promise<unknown>;

const defaultDirectoryFetch: DirectoryFetch = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(5_000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

/**
 * The CA's current terms of service (RFC 8555 §7.1.1 directory `meta.termsOfService`),
 * cached for an hour; null when the directory cannot be read or names no
 * https URL. Production directory unless `staging`.
 */
export async function acmeTermsOfServiceUrl(
  opts: { staging?: boolean; fetchDirectory?: DirectoryFetch; now?: number } = {},
): Promise<string | null> {
  const directory = opts.staging ? LE_DIRECTORY.staging : LE_DIRECTORY.production;
  const now = opts.now ?? Date.now();
  if (!opts.fetchDirectory && tosCache && tosCache.directory === directory && now - tosCache.at < TOS_CACHE_MS) return tosCache.url;
  let url: string | null = null;
  try {
    const dir = await (opts.fetchDirectory ?? defaultDirectoryFetch)(directory) as { meta?: { termsOfService?: unknown } } | null;
    const tos = dir?.meta?.termsOfService;
    if (typeof tos === 'string' && /^https:\/\/[^\s"<>]+$/i.test(tos) && tos.length <= 500) url = tos;
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'ACME directory not readable — terms of service link falls back to the repository page');
    if (!opts.fetchDirectory) { tosCache = { url: null, at: now - TOS_CACHE_MS + 60_000, directory }; return null; }
    return null;
  }
  if (!opts.fetchDirectory) tosCache = { url, at: now, directory };
  return url;
}
