/**
 * Protocol TLS (SMTP / IMAP / POP3 / HTTPS) — one certificate per protocol (10.9).
 *
 * Every protocol is served by exactly one certificate at a time:
 *   - SMTP, IMAP, POP3: the certificate whose `services` contain the protocol
 *     (loadProtocolTls in @coremail/storage — each mail server loads its own
 *     service, so SMTP, IMAP and POP3 can use different certificates);
 *   - HTTPS: the certificate marked `isActiveHttps` (default certificate and
 *     first claim of its names on the integrated HTTPS server, tls-proxy.ts).
 * One certificate can hold all four. `isActiveProtocol` marks every
 * certificate that serves at least one mail protocol.
 *
 * Every path that assigns protocols (PUT, upload, self-signed, ACME
 * issuance/renewal, activate-protocol / activate-https, startup
 * reconciliation) goes through `assignProtocolCert()`, which
 *   - gives the certificate the requested protocols and takes each of them
 *     away from the certificate that had it (planProtocolMove — pure),
 *   - applies the change (writeProtocolCert in the move's transaction: isActiveProtocol, the legacy copy
 *     ServerSettings.tlsCert/tlsKey of the SMTP certificate, reload of the mail
 *     servers; tls reload for HTTPS) — no restart, and
 *   - writes one audit entry `certificate.protocol.switch` per protocol that
 *     moved (changes.protocol names it).
 * Taking a protocol away from its certificate gives it to a usable trusted
 * certificate covering the public host name, else to the self-signed default
 * for it (`fallbackToSelfSigned()`): a protocol always keeps a certificate.
 * Every read-plan-write of this state runs under the protocol switch lock
 * (`withProtocolSwitchLock()`, in-process + Redis); the row writes of one
 * switch are one transaction.
 *
 * Before 10.9 the three mail protocols always shared one certificate (9.3);
 * existing installs keep their state unchanged: the mail certificate holds
 * SMTP/IMAP/POP3, the HTTPS certificate HTTPS.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { X509Certificate, generateKeyPair, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { prisma, encryptPrivateKey } from '@coremail/storage';
import { createLogger, getRedisClient, randomCertSerialHex } from '@coremail/core';
import { applyProtocolCert, clearProtocolCert, publishTlsReload, writeProtocolCert, publishProtocolCertReload } from './cert-acme.js';
import type { RenewRedis } from './cert-renewal.js';
import {
  buildFullChainPem, deriveCertStatus, extractCertHostnames, isDefaultHostname, isPemCurrentlyValid,
  parseCertValidity, uncoveredDomains,
} from './cert-lifecycle.js';
import { audit, type AuditEntry } from './audit.js';
import { httpsTerminatedByProxy } from './public-https-check.js';
import { writeHttpsAutoFallbackCertId } from './https-auto-fallback.js';

const log = createLogger('admin:certificates');
const generateKeyPairAsync = promisify(generateKeyPair);

export const MAIL_SERVICES = ['SMTP', 'IMAP', 'POP3'] as const;
export type MailService = typeof MAIL_SERVICES[number];
const MAIL_SET = new Set<string>(MAIL_SERVICES);

/** The four protocols a certificate can be assigned to (BCP → SSL/TLS switches). */
export const CERT_PROTOCOLS = ['SMTP', 'IMAP', 'POP3', 'HTTPS'] as const;
export type CertProtocol = typeof CERT_PROTOCOLS[number];

/**
 * Marker in `services` of a not-yet-issued Let's Encrypt certificate: switch
 * HTTPS to it once it is issued (afterAcmeIssued). Never stays on an issued one.
 */
export const PENDING_HTTPS = 'HTTPS';

/** Self-signed fallback name when no usable public host name is configured. */
export const DEFAULT_SELF_SIGNED_HOSTNAME = 'mail.localhost';

export function isMailService(s: string): s is MailService {
  return MAIL_SET.has(s);
}

export function hasMailService(services: readonly string[] | null | undefined): boolean {
  return (services ?? []).some((s) => MAIL_SET.has(s));
}

/** The mail protocols in `services`, in the order SMTP, IMAP, POP3. */
export function mailServicesOf(services: readonly string[] | null | undefined): MailService[] {
  const have = new Set(services ?? []);
  return MAIL_SERVICES.filter((s) => have.has(s));
}

/** Services with the mail group replaced by SMTP+IMAP+POP3 (non-mail entries kept). */
export function withMailServices(services: readonly string[] | null | undefined, on: boolean): string[] {
  const rest = (services ?? []).filter((s) => !MAIL_SET.has(s));
  return on ? [...rest, ...MAIL_SERVICES] : rest;
}

/** Protocols in canonical order without duplicates (unknown entries dropped). */
export function normalizeProtocols(list: readonly string[] | null | undefined): CertProtocol[] {
  const have = new Set(list ?? []);
  return CERT_PROTOCOLS.filter((p) => have.has(p));
}

/**
 * 10.9.9: the protocols that serve a certificate for its names (SNI) — all four
 * minus Certificate.sniDisabled. The default certificate of a protocol (services /
 * isActiveHttps) is served there in any case.
 */
export function sniProtocolsOf(c: { sniDisabled?: readonly string[] | null }): CertProtocol[] {
  const off = new Set(c.sniDisabled ?? []);
  return CERT_PROTOCOLS.filter((p) => !off.has(p));
}

/** 10.9.9: Certificate.sniDisabled for the protocols that should serve it. */
export function sniDisabledFor(on: readonly string[]): CertProtocol[] {
  const keep = new Set(on);
  return CERT_PROTOCOLS.filter((p) => !keep.has(p));
}

/**
 * 10.9.9: pre-selection for a new certificate from its names — imap.<…> → IMAP,
 * smtp.<…> → SMTP, pop./pop3.<…> → POP3; any other name (mail., webmail.,
 * autodiscover., a wildcard, the bare domain, …) switches on all four.
 */
export function preselectSniProtocols(names: readonly string[]): CertProtocol[] {
  if (names.length === 0) return [...CERT_PROTOCOLS];
  const on = new Set<CertProtocol>();
  for (const n of names) {
    const first = n.trim().toLowerCase().split('.')[0];
    if (first === 'imap') on.add('IMAP');
    else if (first === 'smtp') on.add('SMTP');
    else if (first === 'pop' || first === 'pop3') on.add('POP3');
    else return [...CERT_PROTOCOLS];
  }
  return normalizeProtocols([...on]);
}

/** An issued certificate that is not a Let's Encrypt staging (untrusted) one. */
export function holdsTrustedPem(c: { type?: unknown; acmeStaging?: unknown; certPem?: unknown }): boolean {
  return typeof c.certPem === 'string' && c.certPem.length > 0 && !(c.type === 'LETSENCRYPT' && c.acmeStaging === true);
}

export function isStagingCert(c: { type?: unknown; acmeStaging?: unknown }): boolean {
  return c.type === 'LETSENCRYPT' && c.acmeStaging === true;
}

/** Why a certificate cannot serve SMTP/IMAP/POP3 (or HTTPS) right now, or null when it can. */
export type ProtocolBlocker = 'staging' | 'no-pem' | 'not-valid';

export function protocolBlocker(
  c: { type?: unknown; acmeStaging?: unknown; certPem?: string | null; keyPem?: string | null; status?: unknown },
  now: Date = new Date(),
): ProtocolBlocker | null {
  if (isStagingCert(c)) return 'staging';
  if (!c.certPem || !c.keyPem || c.status === 'PENDING') return 'no-pem';
  if (!isPemCurrentlyValid(c.certPem, now)) return 'not-valid';
  return null;
}

/**
 * HTTPS: a staging certificate may be served (a test — the HTTPS server has
 * always allowed it); it needs a PEM that is valid now.
 */
export function httpsBlocker(
  c: { certPem?: string | null; keyPem?: string | null; status?: unknown },
  now: Date = new Date(),
): ProtocolBlocker | null {
  if (!c.certPem || !c.keyPem || c.status === 'PENDING') return 'no-pem';
  if (!isPemCurrentlyValid(c.certPem, now)) return 'not-valid';
  return null;
}

/** The protocols a certificate serves (or is waiting for, when not issued yet). */
export function protocolsOf(c: { services?: readonly string[] | null; isActiveHttps?: boolean | null }): CertProtocol[] {
  return normalizeProtocols([...(c.services ?? []), ...(c.isActiveHttps ? ['HTTPS'] : [])]);
}

// ── Pure assignment rules ─────────────────────────────────────────────────────

export interface ProtocolHolderRow {
  id: string;
  services: readonly string[];
  isActiveHttps: boolean;
  isActiveProtocol: boolean;
  /** null = not issued yet (keeps a pending claim when `keepPendingClaims`). */
  certPem?: string | null;
}

export interface CertStateChange {
  services?: string[];
  isActiveHttps?: boolean;
  isActiveProtocol?: boolean;
}

export interface ProtocolMove {
  protocol: CertProtocol;
  /** Certificates that held the protocol before (normally one). */
  from: string[];
}

/**
 * Moves `protocols` to `certId` — exactly one certificate per protocol:
 *   - the target gets every requested mail protocol in `services` (and keeps
 *     the ones it had), HTTPS sets its `isActiveHttps`;
 *   - every other certificate loses the requested protocols (a pending
 *     PENDING_HTTPS marker for HTTPS as well); with `keepPendingClaims` a
 *     not-yet-issued certificate keeps its pending claim (startup repair);
 *   - `isActiveProtocol` follows "holds a mail protocol".
 * Returns the per-certificate changes and the protocols that really moved.
 */
export function planProtocolMove(
  rows: readonly ProtocolHolderRow[], certId: string, protocols: readonly CertProtocol[],
  opts: { keepPendingClaims?: boolean } = {},
): { changes: Map<string, CertStateChange>; moves: ProtocolMove[] } {
  const wanted = normalizeProtocols(protocols);
  const mail = wanted.filter(isMailService);
  const https = wanted.includes('HTTPS');
  const changes = new Map<string, CertStateChange>();
  const moves: ProtocolMove[] = [];
  const target = rows.find((r) => r.id === certId);

  for (const p of wanted) {
    const from = rows
      .filter((r) => r.id !== certId && (p === 'HTTPS' ? r.isActiveHttps : r.services.includes(p)))
      .map((r) => r.id);
    const targetHad = target ? (p === 'HTTPS' ? target.isActiveHttps : target.services.includes(p)) : false;
    if (!targetHad || from.length > 0) moves.push({ protocol: p, from });
  }

  for (const r of rows) {
    const services = [...r.services];
    let nextServices = services;
    let nextHttps = r.isActiveHttps;
    if (r.id === certId) {
      nextServices = [...services.filter((s) => s !== PENDING_HTTPS || !https), ...mail.filter((m) => !services.includes(m))];
      if (https) nextHttps = true;
    } else {
      const pending = !r.certPem;
      if (!(opts.keepPendingClaims && pending)) {
        nextServices = services.filter((s) => !(mail as string[]).includes(s) && !(https && s === PENDING_HTTPS));
      }
      if (https) nextHttps = false;
    }
    const holdsMail = hasMailService(nextServices);
    const nextActive = r.id === certId ? (mail.length > 0 ? true : r.isActiveProtocol && holdsMail) : r.isActiveProtocol && holdsMail;
    const change: CertStateChange = {};
    if (nextServices.join(',') !== services.join(',')) change.services = nextServices;
    if (nextHttps !== r.isActiveHttps) change.isActiveHttps = nextHttps;
    if (nextActive !== r.isActiveProtocol) change.isActiveProtocol = nextActive;
    if (Object.keys(change).length > 0) changes.set(r.id, change);
  }
  return { changes, moves };
}

/**
 * Pure: the PUT body's protocol set against the certificate's current one —
 * protocols to assign (switched on) and to give back (switched off).
 */
export function diffProtocols(
  current: readonly CertProtocol[], wanted: readonly CertProtocol[],
): { add: CertProtocol[]; remove: CertProtocol[] } {
  return {
    add: normalizeProtocols(wanted.filter((p) => !current.includes(p))),
    remove: normalizeProtocols(current.filter((p) => !wanted.includes(p))),
  };
}

/** True when the PEM's subject equals its issuer (self-signed / self-issued). */
export function isSelfIssuedPem(pem: string | null | undefined): boolean {
  if (!pem) return false;
  try {
    const x = new X509Certificate(pem);
    return x.subject === x.issuer;
  } catch {
    return false;
  }
}

/** Common name of a PEM certificate (lowercased) or null. */
export function certCommonName(pem: string | null | undefined): string | null {
  if (!pem) return null;
  try {
    const m = /(?:^|\n|,\s*)CN=([^,\n]+)/i.exec(new X509Certificate(pem).subject);
    return m?.[1]?.trim().toLowerCase() ?? null;
  } catch {
    return null;
  }
}

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Host name for the self-signed default: the configured public host name, else mail.localhost. */
export function selfSignedHostnameFor(publicHostname: string | null | undefined): string {
  const h = (publicHostname ?? '').trim().toLowerCase();
  return h && HOSTNAME_RE.test(h) && !isDefaultHostname(h) ? h : DEFAULT_SELF_SIGNED_HOSTNAME;
}

/**
 * Ensures exclusivity of the services assignment: removes the given services
 * from all other certificates.
 *
 * 9.2.x review: for a Let's Encrypt STAGING certificate the services are never
 * taken away from a certificate that holds an issued, trusted PEM.
 */
export async function claimServices(
  certId: string, services: readonly string[], opts: { staging?: boolean; onlyIssued?: boolean } = {},
): Promise<void> {
  if (services.length === 0) return;
  await withProtocolSwitchLock(() => claimServicesHeld(certId, services, opts));
}

async function claimServicesHeld(
  certId: string, services: readonly string[], opts: { staging?: boolean; onlyIssued?: boolean },
): Promise<void> {
  const all = await prisma.certificate.findMany({
    where:  { id: { not: certId } },
    select: { id: true, services: true, type: true, acmeStaging: true, certPem: true },
  });
  // onlyIssued: a not-yet-issued certificate keeps its pending assignment (startup repair)
  const others = all.filter((o) => (!opts.staging || !holdsTrustedPem(o)) && (!opts.onlyIssued || !!o.certPem));
  for (const other of others) {
    const current = (other.services ?? []) as string[];
    const remaining = current.filter((s) => !services.includes(s));
    if (remaining.length !== current.length) {
      await prisma.certificate.update({ where: { id: other.id }, data: { services: remaining } });
      log.info({ fromCertId: other.id, toCertId: certId, services }, 'Services transferred to another certificate (exclusivity enforced)');
    }
  }
}

/** Who triggered a switch (HTTP request) — absent for background switches. */
export type ProtocolActor = Pick<AuditEntry, 'actorId' | 'actorEmail' | 'ipAddress' | 'userAgent'>;

export interface AssignOptions {
  /** Why the switch happens — goes into the log and the audit entry. */
  reason: string;
  actor?: ProtocolActor;
  /** Keep ServerSettings.publicHostname unchanged (renewal, startup repair). */
  keepHostname?: boolean;
  /** Do not take protocols away from not-yet-issued certificates. */
  keepPendingClaims?: boolean;
  /** The protocols to assign (default: SMTP, IMAP and POP3). */
  protocols?: readonly CertProtocol[];
  /** Re-apply the mail protocols even when nothing moved (renewal: new PEM). */
  reapply?: boolean;
  /** Set by the fallback: which kind of certificate took the protocols (audit `changes.fallback`). */
  fallback?: FallbackKind;
  /**
   * Who decided an HTTPS assignment (read only when `protocols` contain HTTPS):
   * 'auto-fallback' sets the marker httpsAutoFallbackCertId (no HTTP → HTTPS
   * redirect while this certificate holds HTTPS); 'admin' and 'auto-trusted'
   * clear it. Absent = 'admin' (the redirect stays on, as before 10.9).
   */
  httpsOrigin?: HttpsOrigin;
}

/** What took the protocols of a certificate switched off / deleted (10.9 release review S2). */
export type FallbackKind = 'trusted-certificate' | 'self-signed-default';

/**
 * Origin of an HTTPS assignment (lib/https-auto-fallback.ts):
 *   - 'admin': an admin chose the certificate (PUT / create / activate-https,
 *     setup wizard, an admin's pending HTTPS claim applied after issuance);
 *   - 'auto-fallback': an automatic path gave HTTPS to the self-signed default
 *     (HTTPS switched off, its certificate deleted);
 *   - 'auto-trusted': an automatic path gave HTTPS to a trusted certificate
 *     (trusted fallback, auto-assign after a Let's Encrypt issuance).
 */
export type HttpsOrigin = 'admin' | 'auto-fallback' | 'auto-trusted';

export type AssignResult =
  | { applied: true; certId: string; previousCertIds: string[]; protocols: CertProtocol[] }
  | { applied: false; certId: string; blocker: ProtocolBlocker | 'not-found' };

type HolderRow = ProtocolHolderRow & { name: string };

async function holderRows(): Promise<HolderRow[]> {
  const rows = await prisma.certificate.findMany({
    select: { id: true, name: true, services: true, isActiveHttps: true, isActiveProtocol: true, certPem: true },
  });
  return rows.map((r) => ({
    id: r.id, name: r.name, services: (r.services ?? []) as string[], isActiveHttps: !!r.isActiveHttps,
    isActiveProtocol: !!r.isActiveProtocol, certPem: r.certPem ?? null,
  }));
}

// ── Protocol switch lock (10.9 release review S1) ────────────────────────────
// Every read-plan-write of the protocol state (services / isActiveHttps /
// isActiveProtocol) runs under ONE lock: an in-process mutex (FIFO) plus a
// cluster-wide Redis lock (SET NX PX + compare-and-delete, same mechanism as
// the reconcile lock). Without it two parallel switches ("IMAP to A" and
// "POP3 to A", HTTPS to A and to B, an admin switch and a background ACME
// issuance) planned from the same snapshot and left a protocol with two holders
// or none. The lock is NOT reentrant: it is taken once at the outer entry point
// (assignProtocolCert, fallbackToSelfSigned, afterAcmeIssued,
// afterStagingAcmeIssued, reconcileProtocolCertState, the certificate routes via
// withProtocolSwitchLock); everything called inside uses the *Held variants.

export const PROTOCOL_SWITCH_LOCK_KEY = 'cert:protocol:switch:lock';
/** Upper bound for one switch (a self-signed key pair takes well under a second). */
export const PROTOCOL_SWITCH_LOCK_TTL_MS = 2 * 60_000;
/** How long an admin request waits for a running switch before it gets 409 PROTOCOL_SWITCH_BUSY. */
export const PROTOCOL_SWITCH_WAIT_MS = 15_000;
/**
 * How long background work (ACME issuance, startup reconciliation) waits — longer
 * than the lock TTL, so a lock left by a crashed instance expires while it waits.
 */
export const PROTOCOL_SWITCH_BACKGROUND_WAIT_MS = PROTOCOL_SWITCH_LOCK_TTL_MS + 30_000;
const LOCK_RETRY_MS = 50;
let defaultWaitMs: number | null = null;

/** Test seam: shortens the default wait of a request (null restores PROTOCOL_SWITCH_WAIT_MS). */
export function setProtocolSwitchWaitForTests(ms: number | null): void {
  defaultWaitMs = ms;
}

/** Another switch held the lock longer than the bounded wait. */
export class ProtocolSwitchBusyError extends Error {
  readonly code = 'PROTOCOL_SWITCH_BUSY';
  constructor() {
    super('Another certificate switch is running — try again in a moment');
    this.name = 'ProtocolSwitchBusyError';
  }
}

export function isProtocolSwitchBusy(err: unknown): err is ProtocolSwitchBusyError {
  return err instanceof ProtocolSwitchBusyError || (err as { code?: unknown } | null)?.code === 'PROTOCOL_SWITCH_BUSY';
}

const lockHeld = new AsyncLocalStorage<true>();
let localTail: Promise<void> = Promise.resolve();

/** In-process FIFO mutex with a bounded wait; resolves with its release function. */
async function acquireLocal(waitMs: number): Promise<() => void> {
  const prev = localTail;
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  localTail = prev.then(() => mine);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    prev.then(() => false),
    new Promise<boolean>((r) => { timer = setTimeout(() => r(true), Math.max(0, waitMs)); }),
  ]);
  clearTimeout(timer);
  if (timedOut) { release(); throw new ProtocolSwitchBusyError(); }
  return release;
}

/**
 * The cluster-wide part: true when taken, false when Redis cannot be used
 * (then the in-process mutex alone serialises — the integrated stack runs one
 * api-gateway; the switch is not refused because Redis is down). Throws
 * ProtocolSwitchBusyError when another instance holds it past the deadline.
 */
async function acquireRedis(r: LockRedis, token: string, deadline: number): Promise<boolean> {
  const status = (r as { status?: unknown }).status;
  if (typeof status === 'string' && status !== 'ready') {
    log.warn({ status }, 'Protocol switch lock: Redis not ready — serialised in this process only');
    return false;
  }
  for (;;) {
    let got: 'OK' | null;
    try {
      got = await r.set(PROTOCOL_SWITCH_LOCK_KEY, token, 'PX', PROTOCOL_SWITCH_LOCK_TTL_MS, 'NX');
    } catch (err) {
      log.warn({ err }, 'Protocol switch lock: Redis unavailable — serialised in this process only');
      return false;
    }
    if (got === 'OK') return true;
    const left = deadline - Date.now();
    if (left <= 0) throw new ProtocolSwitchBusyError();
    await new Promise((res) => setTimeout(res, Math.min(LOCK_RETRY_MS, left)));
  }
}

/**
 * Runs `fn` under the protocol switch lock (in-process + cluster-wide). Waits at
 * most `waitMs` (default PROTOCOL_SWITCH_WAIT_MS), then throws
 * ProtocolSwitchBusyError (routes answer 409 PROTOCOL_SWITCH_BUSY). Not
 * reentrant: calling it again inside `fn` throws instead of deadlocking.
 */
export async function withProtocolSwitchLock<T>(
  fn: () => Promise<T>, opts: { waitMs?: number; redis?: LockRedis } = {},
): Promise<T> {
  if (lockHeld.getStore()) throw new Error('protocol switch lock is not reentrant — use the *Held variant inside the lock');
  const waitMs = opts.waitMs ?? defaultWaitMs ?? PROTOCOL_SWITCH_WAIT_MS;
  const deadline = Date.now() + waitMs;
  const releaseLocal = await acquireLocal(waitMs);
  const r = opts.redis ?? lockRedis();
  const token = randomUUID();
  let redisHeld = false;
  try {
    redisHeld = await acquireRedis(r, token, deadline);
    return await lockHeld.run(true, fn);
  } finally {
    if (redisHeld) {
      await r.eval(RELEASE_LOCK_SCRIPT, 1, PROTOCOL_SWITCH_LOCK_KEY, token)
        .catch((err: unknown) => log.warn({ err }, 'Protocol switch lock release failed (expires by TTL)'));
    }
    releaseLocal();
  }
}

/**
 * Makes `certId` the certificate of the given protocols (default SMTP, IMAP,
 * POP3): each protocol is taken away from the certificate that had it, the
 * mail servers reload their TLS context per service and the HTTPS server its
 * SNI map, one audit entry per protocol that moved. Refuses (applied:false)
 * for unissued or invalid PEMs, and for staging certificates when a mail
 * protocol is requested — the caller decides how to report that.
 * Takes the protocol switch lock (ProtocolSwitchBusyError after the bounded wait).
 */
export async function assignProtocolCert(certId: string, opts: AssignOptions): Promise<AssignResult> {
  return withProtocolSwitchLock(() => assignProtocolCertHeld(certId, opts));
}

/**
 * assignProtocolCert for a caller that already holds the protocol switch lock.
 * The row changes of the plan are written in one transaction (a crash never
 * leaves a half-applied switch); reloads and audit entries follow the commit.
 */
export async function assignProtocolCertHeld(certId: string, opts: AssignOptions): Promise<AssignResult> {
  const protocols = normalizeProtocols(opts.protocols ?? MAIL_SERVICES);
  const mail = protocols.filter(isMailService);
  const cert = await prisma.certificate.findUnique({
    where:  { id: certId },
    select: {
      id: true, name: true, type: true, status: true, acmeStaging: true, certPem: true, keyPem: true,
      chainPem: true, domains: true, services: true,
    },
  });
  if (!cert) return { applied: false, certId, blocker: 'not-found' };
  const blocker = mail.length > 0 ? protocolBlocker(cert) : httpsBlocker(cert);
  if (blocker) return { applied: false, certId, blocker };

  const rows = await holderRows();
  const { changes, moves } = planProtocolMove(rows, certId, protocols, { keepPendingClaims: !!opts.keepPendingClaims });
  const takesHttps = protocols.includes('HTTPS');
  const httpsOrigin: HttpsOrigin = opts.httpsOrigin ?? 'admin';
  let markerChanged = false;
  const mailMoved = moves.some((m) => isMailService(m.protocol));
  const applyMail = mail.length > 0 && (mailMoved || !!opts.reapply);
  const certOpts = { isRenewal: !!opts.keepHostname, writeLegacy: [...(rows.find((r) => r.id === certId)?.services ?? []), ...mail].includes('SMTP') };
  const fullChain = applyMail ? buildFullChainPem(cert.certPem!, cert.chainPem) : '';
  let newHostname: string | null = null;
  if (changes.size > 0 || takesHttps || applyMail) {
    await prisma.$transaction(async (tx) => {
      // 10.9.6: the legacy copy / isActiveProtocol commit with the move — a failure
      // rolls the whole switch back, so retrying the switch applies it again.
      if (applyMail) newHostname = await writeProtocolCert(tx, certId, fullChain, cert.keyPem!, (cert.domains ?? []) as string[], certOpts);
      for (const [id, data] of changes) await tx.certificate.update({ where: { id }, data });
      // HTTPS is exclusive even against a row the snapshot did not contain.
      if (takesHttps) {
        await tx.certificate.updateMany({ where: { isActiveHttps: true, id: { not: certId } }, data: { isActiveHttps: false } });
        // 10.9: no HTTP → HTTPS redirect only while HTTPS is held by the self-signed
        // default an automatic path assigned; every other HTTPS assignment clears it.
        markerChanged = await writeHttpsAutoFallbackCertId(tx, httpsOrigin === 'auto-fallback' ? certId : null);
      }
    });
  }
  for (const [id, data] of changes) {
    if (id !== certId && data.services) {
      log.info({ fromCertId: id, toCertId: certId, protocols }, 'Protocols transferred to another certificate (one certificate per protocol)');
    }
  }

  if (applyMail) await publishProtocolCertReload(certId, newHostname, certOpts);
  // Also when only the marker changed (HTTPS assigned to the certificate that
  // already held it): tls-proxy.ts re-reads it on every reload.
  if (moves.some((m) => m.protocol === 'HTTPS') || markerChanged) await publishTlsReload(certId);

  const nameOf = new Map(rows.map((r) => [r.id, r.name]));
  const previousCertIds = [...new Set(moves.flatMap((m) => m.from))];
  for (const m of moves) {
    log.info({ certId, name: cert.name, protocol: m.protocol, previous: m.from, reason: opts.reason },
      `${m.protocol} now uses this certificate`);
    audit({
      ...(opts.actor ?? {}),
      action: 'certificate.protocol.switch',
      targetType: 'certificate',
      targetId: certId,
      targetName: cert.name,
      changes: {
        protocol: m.protocol,
        reason: opts.reason,
        ...(opts.fallback ? { fallback: opts.fallback } : {}),
        from: m.from.map((id) => ({ id, name: nameOf.get(id) ?? id })),
        to: { id: certId, name: cert.name },
      },
    });
  }
  // HTTPS stayed on this certificate, only its origin changed (an admin confirmed
  // the automatic self-signed default): audited as an HTTPS switch onto itself.
  if (markerChanged && !moves.some((m) => m.protocol === 'HTTPS')) {
    log.info({ certId, name: cert.name, httpsOrigin, reason: opts.reason }, 'HTTPS certificate unchanged — HTTP → HTTPS redirect marker updated');
    audit({
      ...(opts.actor ?? {}),
      action: 'certificate.protocol.switch',
      targetType: 'certificate',
      targetId: certId,
      targetName: cert.name,
      changes: {
        protocol: 'HTTPS',
        reason: opts.reason,
        httpsOrigin,
        from: [{ id: certId, name: cert.name }],
        to: { id: certId, name: cert.name },
      },
    });
  }
  return { applied: true, certId, previousCertIds, protocols };
}

export interface SelfSignedPemOptions {
  /** Serial as hex (default: a fresh randomCertSerialHex()). */
  serialHex?: string;
  /** An existing RSA private key (PEM) to certify instead of generating a new RSA-2048 key. */
  keyPem?: string;
}

/** RSA-2048 self-signed certificate (node crypto key, node-forge signature). */
export async function createSelfSignedPem(
  domains: string[], days = 3650, opts: SelfSignedPemOptions = {},
): Promise<{ certPem: string; keyPem: string; expiresAt: Date }> {
  const forge = (await import('node-forge')).default;
  const keyPem = opts.keyPem ?? (await generateKeyPairAsync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding:  { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  })).privateKey;
  const pki = forge.pki;
  const privateKey = pki.privateKeyFromPem(keyPem) as import('node-forge').pki.rsa.PrivateKey;
  const cert = pki.createCertificate();
  cert.publicKey = pki.setRsaPublicKey(privateKey.n, privateKey.e);
  // Unique serial (browsers reject two certificates with the same issuer + serial),
  // positive and minimally encoded (OpenSSL refuses a padded DER INTEGER).
  cert.serialNumber = opts.serialHex ?? randomCertSerialHex();
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setDate(cert.validity.notAfter.getDate() + days);
  const attrs = [{ name: 'commonName', value: domains[0] }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'subjectAltName', altNames: domains.map((d) => ({ type: 2, value: d })) },
    { name: 'keyUsage', keyCertSign: false, digitalSignature: true, nonRepudiation: true, keyEncipherment: true, dataEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
  ]);
  cert.sign(privateKey, forge.md.sha256.create());
  return { certPem: pki.certificateToPem(cert), keyPem, expiresAt: cert.validity.notAfter };
}

async function publicHostname(): Promise<string | null> {
  const s = await prisma.serverSettings.findUnique({
    where: { id: 'singleton' }, select: { publicHostname: true },
  }).catch(() => null);
  return s?.publicHostname ?? null;
}

/** Statuses of an issued certificate that may serve (RENEWING keeps its valid PEM). */
const SERVING_STATUSES = new Set(['ACTIVE', 'EXPIRING', 'RENEWING']);

export interface FallbackCandidateRow {
  id: string; type: string; status: string; acmeStaging: boolean;
  certPem: string | null; keyPem: string | null; createdAt?: Date | null;
}

/**
 * A certificate clients trust and that can serve right now: not self-signed
 * (type or self-issued PEM; Let's Encrypt rows are CA-issued), not staging,
 * with key, a serving status and a PEM that is valid now.
 */
export function isTrustedUsable(c: FallbackCandidateRow, now: Date = new Date()): boolean {
  if (c.type === 'SELF_SIGNED' || isStagingCert(c)) return false;
  if (!c.certPem || !c.keyPem || !SERVING_STATUSES.has(c.status)) return false;
  if (!isPemCurrentlyValid(c.certPem, now)) return false;
  return c.type === 'LETSENCRYPT' || !isSelfIssuedPem(c.certPem);
}

/**
 * Pure (10.9 release review S2): the trusted certificate that takes over the
 * protocols of a certificate switched off / deleted — usable and trusted
 * (isTrustedUsable), its PEM names `hostname` (exact or one-label wildcard),
 * never `excludeId`; latest expiry first, then newest. Null: none → the
 * self-signed default.
 */
export function trustedFallbackCandidate<T extends FallbackCandidateRow>(
  rows: readonly T[], hostname: string | null, excludeId?: string, now: Date = new Date(),
): T | null {
  const host = (hostname ?? '').trim().toLowerCase();
  if (selfSignedHostnameFor(host) === DEFAULT_SELF_SIGNED_HOSTNAME) return null;
  const validTo = (c: T) => parseCertValidity(c.certPem)?.validTo.getTime() ?? 0;
  return rows
    .filter((c) => c.id !== excludeId && isTrustedUsable(c, now) && uncoveredDomains(c.certPem!, [host]).length === 0)
    .sort((a, b) => (validTo(b) - validTo(a)) || ((b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0)))[0] ?? null;
}

/** Result of the fallback: which certificate (and kind) took the protocols. */
export type FallbackResult = Extract<AssignResult, { applied: true }> & { certName: string; kind: FallbackKind };

/**
 * A protocol always keeps a certificate. The given protocols (default
 * SMTP/IMAP/POP3) of a certificate switched off / deleted go to
 *   - with `preferTrusted` (admin switch-off / delete, 10.9 release review S2):
 *     a usable trusted certificate covering the public host name
 *     (trustedFallbackCandidate; never `excludeId`), else
 *   - the self-signed default for the public host name: an existing usable
 *     SELF_SIGNED row covering the name (newest first), else a new one.
 * When nothing can be applied and all mail protocols are affected, the
 * protocol certificate is cleared (the servers generate their own fallback).
 * HTTPS given to the self-signed default sets the marker httpsAutoFallbackCertId
 * (httpsOrigin 'auto-fallback' — no HTTP → HTTPS redirect to it); HTTPS given to
 * a trusted certificate clears it ('auto-trusted').
 * Takes the protocol switch lock.
 */
export async function fallbackToSelfSigned(
  opts: AssignOptions & { excludeId?: string; preferTrusted?: boolean },
): Promise<FallbackResult | null> {
  return withProtocolSwitchLock(() => fallbackToSelfSignedHeld(opts));
}

/** fallbackToSelfSigned for a caller that already holds the protocol switch lock. */
export async function fallbackToSelfSignedHeld(
  opts: AssignOptions & { excludeId?: string; preferTrusted?: boolean },
): Promise<FallbackResult | null> {
  const configured = await publicHostname();
  const hostname = selfSignedHostnameFor(configured);
  const protocols = normalizeProtocols(opts.protocols ?? MAIL_SERVICES);
  const { excludeId: _x, preferTrusted: _p, ...assignOpts } = opts;
  if (opts.preferTrusted) {
    try {
      const rows = await prisma.certificate.findMany({
        where:  { type: { not: 'SELF_SIGNED' } },
        select: { id: true, name: true, type: true, status: true, acmeStaging: true, certPem: true, keyPem: true, createdAt: true },
      });
      const trusted = trustedFallbackCandidate(rows, configured, opts.excludeId);
      if (trusted) {
        const r = await assignProtocolCertHeld(trusted.id, {
          ...assignOpts, protocols, fallback: 'trusted-certificate', httpsOrigin: 'auto-trusted',
        });
        if (r.applied) {
          log.info({ certId: trusted.id, name: trusted.name, protocols, hostname, reason: opts.reason },
            `${protocols.join('/')} now use the trusted certificate "${trusted.name}" (covers ${hostname})`);
          return { ...r, certName: trusted.name, kind: 'trusted-certificate' };
        }
        log.warn({ certId: trusted.id, blocker: r.blocker }, 'Trusted fallback certificate not usable — self-signed default instead');
      }
    } catch (err) {
      log.warn({ err }, 'Trusted fallback lookup failed — self-signed default instead');
    }
  }
  try {
    const rows = await prisma.certificate.findMany({
      where:  { type: 'SELF_SIGNED' },
      select: { id: true, name: true, certPem: true, keyPem: true, status: true, type: true, acmeStaging: true, createdAt: true },
    });
    const candidate = rows
      .filter((r) => r.id !== opts.excludeId && !protocolBlocker(r) && extractCertHostnames(r.certPem!).includes(hostname))
      .sort((a, b) => (b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0))[0];
    let id = candidate?.id;
    const name = candidate?.name ?? hostname;
    if (!id) {
      const { certPem, keyPem, expiresAt } = await createSelfSignedPem([hostname]);
      const created = await prisma.certificate.create({
        data: {
          name: hostname, domains: [hostname], services: [], type: 'SELF_SIGNED',
          status: deriveCertStatus(expiresAt), certPem, keyPem: encryptPrivateKey(keyPem), issuedAt: new Date(), expiresAt, autoRenew: false,
        },
        select: { id: true },
      });
      id = created.id;
      await publishTlsReload(id);
      log.info({ id, hostname }, 'Self-signed default certificate generated');
    }
    const r = await assignProtocolCertHeld(id, {
      ...assignOpts, protocols, fallback: 'self-signed-default', httpsOrigin: 'auto-fallback',
    });
    if (r.applied) return { ...r, certName: name, kind: 'self-signed-default' };
    throw new Error(`self-signed default not usable (${r.blocker})`);
  } catch (err) {
    if (MAIL_SERVICES.every((s) => protocols.includes(s))) {
      log.error({ err, hostname }, 'Self-signed default could not be applied — clearing protocol TLS (servers generate their own fallback)');
      await clearProtocolCert().catch(() => undefined);
    } else {
      log.error({ err, hostname, protocols }, 'Self-signed default could not be applied — the protocols keep the legacy server certificate');
      await publishTlsReload('').catch(() => undefined);
    }
    return null;
  }
}

export interface HolderCert { id: string; name: string; type: string; certPem: string | null; acmeStaging: boolean }

/**
 * The certificate each protocol uses now (null: none assigned — mail servers
 * then use the legacy ServerSettings copy / their own fallback, HTTPS the
 * automatic SNI choice).
 */
export async function protocolHolders(): Promise<Record<CertProtocol, HolderCert | null>> {
  const rows = await prisma.certificate.findMany({
    select: {
      id: true, name: true, type: true, certPem: true, acmeStaging: true, status: true, keyPem: true,
      services: true, isActiveHttps: true, isActiveProtocol: true,
    },
  });
  const pick = (p: CertProtocol): HolderCert | null => {
    const r = p === 'HTTPS'
      ? rows.find((c) => c.isActiveHttps)
      : rows.find((c) => c.isActiveProtocol && ((c.services ?? []) as string[]).includes(p) && !protocolBlocker(c));
    return r ? { id: r.id, name: r.name, type: r.type, certPem: r.certPem, acmeStaging: r.acmeStaging } : null;
  };
  return { SMTP: pick('SMTP'), IMAP: pick('IMAP'), POP3: pick('POP3'), HTTPS: pick('HTTPS') };
}

/** Current protocol TLS state: whether a mail protocol uses the self-signed default (kept for older imports). */
export async function protocolState(): Promise<{
  active: { id: string; type: string; certPem: string | null } | null;
  usesSelfSigned: boolean;
}> {
  const holders = await protocolHolders();
  const mail = MAIL_SERVICES.map((s) => holders[s]);
  const active = mail.find((h) => h !== null) ?? null;
  if (mail.every((h) => h !== null)) {
    return { active, usesSelfSigned: mail.some((h) => h!.type === 'SELF_SIGNED') };
  }
  const s = await prisma.serverSettings.findUnique({
    where: { id: 'singleton' }, select: { tlsCert: true },
  }).catch(() => null);
  const tlsCert = (s as { tlsCert?: string | null } | null)?.tlsCert ?? null;
  return { active, usesSelfSigned: !tlsCert || isSelfIssuedPem(tlsCert) || mail.some((h) => h?.type === 'SELF_SIGNED') };
}

/**
 * After a successful (non-staging) Let's Encrypt issuance or renewal:
 *   - the mail protocols the certificate holds (or waits for) are applied —
 *     a renewal re-applies them with the new PEM (host name kept); a pending
 *     HTTPS claim (PENDING_HTTPS) switches HTTPS to it;
 *   - otherwise, when its domains include ServerSettings.publicHostname, it
 *     takes every mail protocol that still uses the self-signed default — and
 *     HTTPS when no trusted HTTPS certificate is active (10.9: and no proxy
 *     terminates HTTPS in front of CoreMail, httpsTerminatedByProxy).
 */
export async function afterAcmeIssued(certId: string, opts: { isRenewal: boolean }): Promise<'applied' | 'auto-assigned' | 'none'> {
  return withProtocolSwitchLock(() => afterAcmeIssuedHeld(certId, opts), { waitMs: PROTOCOL_SWITCH_BACKGROUND_WAIT_MS });
}

async function afterAcmeIssuedHeld(certId: string, opts: { isRenewal: boolean }): Promise<'applied' | 'auto-assigned' | 'none'> {
  const cert = await prisma.certificate.findUnique({
    where: { id: certId }, select: { id: true, name: true, domains: true, services: true, isActiveProtocol: true, isActiveHttps: true },
  });
  if (!cert) return 'none';
  const services = (cert.services ?? []) as string[];
  const held = mailServicesOf(services);
  const pendingHttps = services.includes(PENDING_HTTPS) && !cert.isActiveHttps;
  if (held.length > 0 || pendingHttps || (cert.isActiveProtocol && held.length === 0)) {
    const protocols: CertProtocol[] = [
      ...(held.length > 0 ? held : cert.isActiveProtocol ? [...MAIL_SERVICES] : []),
      ...(pendingHttps ? ['HTTPS' as const] : []),
    ];
    const r = await assignProtocolCertHeld(certId, {
      reason: opts.isRenewal ? 'acme-renewal' : 'acme-issued', keepHostname: opts.isRenewal, protocols, reapply: true,
      httpsOrigin: 'admin', // HTTPS only via the pending claim the admin made with the order
    });
    if (!r.applied && pendingHttps) {
      await prisma.certificate.update({ where: { id: certId }, data: { services: services.filter((s) => s !== PENDING_HTTPS) } });
    }
    return r.applied ? 'applied' : 'none';
  }
  const host = (await publicHostname())?.trim().toLowerCase() ?? '';
  if (!host || isDefaultHostname(host)) return 'none';
  if (!((cert.domains ?? []) as string[]).some((d) => d.toLowerCase() === host)) return 'none';
  const holders = await protocolHolders();
  const legacy = await protocolState();
  const selfSignedMail = MAIL_SERVICES.filter((s) => holders[s] ? holders[s]!.type === 'SELF_SIGNED' : legacy.usesSelfSigned);
  if (selfSignedMail.length === 0) return 'none';

  const httpsHolder = holders.HTTPS;
  const trustedHttps = !!httpsHolder && httpsHolder.type !== 'SELF_SIGNED' && holdsTrustedPem(httpsHolder) && isPemCurrentlyValid(httpsHolder.certPem);
  // 10.9: a proxy terminates HTTPS in front of CoreMail — its own HTTPS certificate never
  // reaches a client, so HTTPS is not switched automatically (an admin still can).
  const takeHttps = !trustedHttps && !httpsTerminatedByProxy();
  const r = await assignProtocolCertHeld(certId, {
    reason: 'acme-auto-assign-public-hostname', keepHostname: true,
    protocols: [...selfSignedMail, ...(takeHttps ? ['HTTPS' as const] : [])],
    httpsOrigin: 'auto-trusted',
  });
  if (!r.applied) return 'none';
  if (takeHttps) log.info({ certId }, 'Certificate for the public host name also activated for HTTPS (no trusted HTTPS certificate was active)');
  return 'auto-assigned';
}

/**
 * After a Let's Encrypt STAGING issuance (10.9 release review N1): staging never
 * serves SMTP/IMAP/POP3, but may serve HTTPS (httpsBlocker — a test). Its
 * pending HTTPS claim (PENDING_HTTPS) is resolved, never left behind:
 *   - applied when HTTPS is not served by a trusted certificate right now
 *     (self-signed default, another staging certificate, none) — the claim the
 *     admin made with the order;
 *   - otherwise cleared: a background issuance never replaces a working trusted
 *     HTTPS certificate with an untrusted one (an admin still can, PUT https:true).
 * Takes the protocol switch lock.
 */
export async function afterStagingAcmeIssued(certId: string): Promise<'applied' | 'cleared' | 'none'> {
  return withProtocolSwitchLock(async () => {
    const cert = await prisma.certificate.findUnique({
      where: { id: certId }, select: { id: true, name: true, services: true, isActiveHttps: true },
    });
    if (!cert) return 'none';
    const services = (cert.services ?? []) as string[];
    if (!services.includes(PENDING_HTTPS) || cert.isActiveHttps) {
      if (services.includes(PENDING_HTTPS)) {
        await prisma.certificate.update({ where: { id: certId }, data: { services: services.filter((s) => s !== PENDING_HTTPS) } });
      }
      return 'none';
    }
    const httpsRows = await prisma.certificate.findMany({
      where:  { isActiveHttps: true },
      select: { id: true, name: true, type: true, status: true, acmeStaging: true, certPem: true, keyPem: true },
    });
    const trustedHolder = httpsRows.find((r) => r.id !== certId && isTrustedUsable(r));
    if (!trustedHolder) {
      // the pending HTTPS claim the admin made with the order
      const r = await assignProtocolCertHeld(certId, { reason: 'acme-staging-issued', protocols: ['HTTPS'], httpsOrigin: 'admin' });
      if (r.applied) return 'applied';
      log.warn({ certId, blocker: r.blocker }, 'Staging certificate issued but not usable for HTTPS — pending HTTPS claim cleared');
    } else {
      log.info({ certId, name: cert.name, httpsCert: trustedHolder.name },
        'Staging certificate issued — HTTPS stays on the trusted certificate, pending HTTPS claim cleared');
    }
    await prisma.certificate.update({ where: { id: certId }, data: { services: services.filter((s) => s !== PENDING_HTTPS) } });
    return 'cleared';
  }, { waitMs: PROTOCOL_SWITCH_BACKGROUND_WAIT_MS });
}

// ── Startup reconciliation ───────────────────────────────────────────────────

export interface ReconcileReport {
  action: 'consistent' | 'applied' | 'fallback-self-signed' | 'regenerated-self-signed' | 'none';
  /** The SMTP certificate (kept for older callers). */
  certId?: string;
  /** The certificate each mail protocol uses after the run. */
  holders?: Partial<Record<MailService, string>>;
  notes: string[];
}

type CertRow = {
  id: string; name: string; type: string; status: string; acmeStaging: boolean; certPem: string | null;
  keyPem: string | null; chainPem: string | null; domains: string[]; services: string[];
  isActiveProtocol: boolean; isActiveHttps: boolean; updatedAt?: Date;
};

/** Pure: the certificate each mail protocol should use (null: none usable → self-signed default). */
export function reconcileTargets<T extends {
  id: string; type: string; services: string[]; isActiveProtocol: boolean; updatedAt?: Date;
}>(certs: readonly T[], usable: (c: T) => boolean): Record<MailService, T | null> {
  const out = {} as Record<MailService, T | null>;
  for (const s of MAIL_SERVICES) {
    const holders = certs.filter((c) => c.services.includes(s) && usable(c));
    out[s] = holders.length > 0
      ? holders.find((c) => c.isActiveProtocol)
        ?? [...holders].sort((a, b) =>
          (Number(a.type === 'SELF_SIGNED') - Number(b.type === 'SELF_SIGNED'))
          || ((b.updatedAt?.getTime?.() ?? 0) - (a.updatedAt?.getTime?.() ?? 0)))[0]!
      // nothing usable holds it → a usable active certificate (activated before services existed) keeps serving
      : certs.find((c) => c.isActiveProtocol && usable(c) && !hasMailService(c.services)) ?? null;
  }
  return out;
}

/**
 * Idempotent startup repair of the protocol TLS state (9.3, per protocol since 10.9):
 *   - staging certificates never hold mail services / isActiveProtocol;
 *   - per mail protocol, the usable certificate holding it wins ("services
 *     win" — that is what the admin sees in the BCP); when another usable
 *     certificate also holds it, or isActiveProtocol disagrees, it is applied;
 *   - a protocol nobody usable holds: a usable isActiveProtocol certificate
 *     without services (activated before services existed) keeps serving and
 *     gets it; otherwise the self-signed default takes it;
 *   - ServerSettings.tlsCert (legacy copy) follows the SMTP certificate;
 *   - an active self-signed default with CN=mail.localhost is regenerated for
 *     the real public host name (a trusted certificate is never replaced).
 * HTTPS is not touched (isActiveHttps is already exclusive).
 * An install from before 10.9 (one certificate with SMTP+IMAP+POP3) is consistent as it is.
 * Runs under the protocol switch lock (never interleaves with an admin switch).
 */
export async function reconcileProtocolCertState(now: Date = new Date()): Promise<ReconcileReport> {
  return withProtocolSwitchLock(() => reconcileProtocolCertStateHeld(now), { waitMs: PROTOCOL_SWITCH_BACKGROUND_WAIT_MS });
}

async function reconcileProtocolCertStateHeld(now: Date): Promise<ReconcileReport> {
  const notes: string[] = [];
  const certs = (await prisma.certificate.findMany({
    select: {
      id: true, name: true, type: true, status: true, acmeStaging: true, certPem: true, keyPem: true,
      chainPem: true, domains: true, services: true, isActiveProtocol: true, isActiveHttps: true, updatedAt: true,
    },
  })) as unknown as CertRow[];
  const settings = await prisma.serverSettings.findUnique({
    where: { id: 'singleton' }, select: { tlsCert: true, publicHostname: true },
  }).catch(() => null) as { tlsCert?: string | null; publicHostname?: string | null } | null;
  const tlsCert = settings?.tlsCert ?? null;
  const opts: AssignOptions = { reason: 'startup-reconcile', keepHostname: true, keepPendingClaims: true };

  // 1. Staging certificates never hold mail services or the protocol flag.
  for (const c of certs.filter(isStagingCert)) {
    if (hasMailService(c.services) || c.isActiveProtocol) {
      await prisma.certificate.update({
        where: { id: c.id }, data: { services: withMailServices(c.services, false), isActiveProtocol: false },
      });
      c.services = withMailServices(c.services, false);
      c.isActiveProtocol = false;
      notes.push(`staging certificate ${c.name}: mail services removed`);
    }
  }

  const usable = (c: CertRow) => !protocolBlocker(c, now);
  const targets = reconcileTargets(certs, usable);

  // 2. Group the protocols by their certificate and repair each group.
  let changed = false;
  const reapplied = new Set<string>();
  const groups = new Map<string, { cert: CertRow; services: MailService[] }>();
  for (const s of MAIL_SERVICES) {
    const t = targets[s];
    if (!t) continue;
    const g = groups.get(t.id) ?? { cert: t, services: [] };
    g.services.push(s);
    groups.set(t.id, g);
  }
  for (const { cert, services } of groups.values()) {
    const consistent = cert.isActiveProtocol
      && services.every((s) => cert.services.includes(s))
      && !certs.some((c) => c.id !== cert.id && usable(c) && services.some((s) => c.services.includes(s)));
    if (consistent) continue;
    const r = await assignProtocolCertHeld(cert.id, { ...opts, protocols: services, reapply: true });
    if (r.applied) {
      changed = true;
      reapplied.add(cert.id);
      notes.push(`${services.join('/')} set to ${cert.name}`);
      log.warn({ certId: cert.id, name: cert.name, services, previous: r.previousCertIds },
        'Startup reconciliation: mail protocol certificate repaired');
    }
  }

  // 3. Stale flags: isActiveProtocol on a certificate that serves no mail protocol.
  const servingIds = new Set([...groups.keys()]);
  for (const c of certs) {
    if (c.isActiveProtocol && !servingIds.has(c.id) && !hasMailService(c.services)) {
      await prisma.certificate.update({ where: { id: c.id }, data: { isActiveProtocol: false } });
      changed = true;
      notes.push(`${c.name}: stale protocol flag cleared`);
    }
  }

  // 4. Protocols without a usable certificate → the self-signed default.
  const missing = MAIL_SERVICES.filter((s) => !targets[s]);
  let fellBack = false;
  if (missing.length > 0) {
    const r = await fallbackToSelfSignedHeld({ ...opts, protocols: missing });
    notes.push(r?.applied ? `self-signed default applied for ${missing.join('/')}` : 'self-signed default could not be applied');
    log.warn({ notes, missing, hadTlsCert: !!tlsCert }, 'Startup reconciliation: no certificate for a mail protocol — self-signed default');
    if (r?.applied) {
      fellBack = true;
      for (const s of missing) targets[s] = { id: r.certId } as CertRow;
    }
  }

  // 5. Legacy copy ServerSettings.tlsCert = the SMTP certificate.
  const smtp = targets.SMTP && groups.get(targets.SMTP.id)?.cert;
  if (smtp && !reapplied.has(smtp.id)) {
    const full = buildFullChainPem(smtp.certPem!, smtp.chainPem);
    if (tlsCert !== full) {
      await applyProtocolCert(smtp.id, full, smtp.keyPem!, smtp.domains, { isRenewal: true, writeLegacy: true });
      changed = true;
      notes.push(`tlsCert re-applied from the SMTP certificate ${smtp.name}`);
    }
  }

  const holders: Partial<Record<MailService, string>> = {};
  for (const s of MAIL_SERVICES) if (targets[s]) holders[s] = targets[s]!.id;

  // 6. Self-signed mail.localhost default while a real host name is configured.
  for (const { cert, services } of groups.values()) {
    const regen = await regenerateDefaultSelfSigned(cert, services, settings?.publicHostname ?? null, opts);
    if (regen) return { action: 'regenerated-self-signed', ...(holders.SMTP ? { certId: holders.SMTP } : {}), holders, notes: [...notes, regen] };
  }

  if (changed) log.warn({ notes }, 'Startup reconciliation: protocol TLS repaired');
  const action = fellBack ? 'fallback-self-signed' : changed ? 'applied' : missing.length > 0 ? 'none' : 'consistent';
  return { action, ...(holders.SMTP ? { certId: holders.SMTP } : {}), holders, notes };
}

// ── Startup reconciliation lock ──────────────────────────────────────────────
// Several api-gateway instances start at the same time (rolling update,
// replicas): without a lock each of them could create its own self-signed
// default row. Same pattern as the certificate renewal locks (cert-renewal.ts:
// SET NX PX with a random token, compare-and-delete release, test seam
// globalThis.__certRenewRedis).

export const RECONCILE_LOCK_KEY = 'cert:protocol:reconcile:lock';
/** Upper bound for one run (a self-signed key pair takes well under a second). */
export const RECONCILE_LOCK_TTL_MS = 2 * 60_000;
const RELEASE_LOCK_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

type LockRedis = Pick<RenewRedis, 'set' | 'eval'>;

function lockRedis(): LockRedis {
  return (globalThis as { __certRenewRedis?: LockRedis }).__certRenewRedis
    ?? getRedisClient() as unknown as LockRedis;
}

/**
 * reconcileProtocolCertState() under a cluster-wide Redis lock. Returns null —
 * without touching anything — when another instance holds the lock (it does
 * the repair) or the lock cannot be taken (Redis unavailable).
 */
export async function reconcileProtocolCertStateLocked(
  now: Date = new Date(), r: LockRedis = lockRedis(),
): Promise<ReconcileReport | null> {
  const token = randomUUID();
  let got: 'OK' | null;
  try {
    got = await r.set(RECONCILE_LOCK_KEY, token, 'PX', RECONCILE_LOCK_TTL_MS, 'NX');
  } catch (err) {
    log.warn({ err }, 'Protocol TLS reconciliation skipped — lock not available (Redis)');
    return null;
  }
  if (got !== 'OK') {
    log.debug('Protocol TLS reconciliation skipped — another instance holds the lock');
    return null;
  }
  try {
    return await reconcileProtocolCertState(now);
  } finally {
    await r.eval(RELEASE_LOCK_SCRIPT, 1, RECONCILE_LOCK_KEY, token)
      .catch((err: unknown) => log.warn({ err }, 'Protocol TLS reconciliation lock release failed (expires by TTL)'));
  }
}

/**
 * A certificate serving mail protocols is the self-signed default for
 * mail.localhost while a real public host name is configured → regenerate it
 * in place for the public host name. Never touches a non-self-signed cert.
 */
async function regenerateDefaultSelfSigned(
  target: CertRow, services: readonly MailService[], hostname: string | null, opts: AssignOptions,
): Promise<string | null> {
  if (target.type !== 'SELF_SIGNED') return null;
  const wanted = selfSignedHostnameFor(hostname);
  if (wanted === DEFAULT_SELF_SIGNED_HOSTNAME) return null;
  if (certCommonName(target.certPem) !== DEFAULT_SELF_SIGNED_HOSTNAME) return null;
  const { certPem, keyPem, expiresAt } = await createSelfSignedPem([wanted]);
  await prisma.certificate.update({
    where: { id: target.id },
    data: {
      name: wanted, domains: [wanted], certPem, keyPem: encryptPrivateKey(keyPem), chainPem: null,
      status: deriveCertStatus(expiresAt), issuedAt: new Date(), expiresAt,
    },
  });
  await assignProtocolCertHeld(target.id, {
    ...opts, protocols: services, reapply: true, reason: 'self-signed-regenerated-for-public-hostname',
  });
  if (target.isActiveHttps) await publishTlsReload(target.id);
  log.warn({ certId: target.id, hostname: wanted }, 'Self-signed default regenerated for the public host name (was CN=mail.localhost)');
  return `self-signed default regenerated for ${wanted}`;
}
