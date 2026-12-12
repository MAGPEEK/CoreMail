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
 *   - applies the change (applyProtocolCert: isActiveProtocol, the legacy copy
 *     ServerSettings.tlsCert/tlsKey of the SMTP certificate, reload of the mail
 *     servers; tls reload for HTTPS) — no restart, and
 *   - writes one audit entry `certificate.protocol.switch` per protocol that
 *     moved (changes.protocol names it).
 * Taking a protocol away from its certificate gives it to the self-signed
 * default for the public host name (`fallbackToSelfSigned()`): a protocol
 * always keeps a certificate.
 *
 * Before 10.9 the three mail protocols always shared one certificate (9.3);
 * existing installs keep their state unchanged: the mail certificate holds
 * SMTP/IMAP/POP3, the HTTPS certificate HTTPS.
 */
import { X509Certificate, generateKeyPair, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { prisma, encryptPrivateKey } from '@coremail/storage';
import { createLogger, getRedisClient, randomCertSerialHex } from '@coremail/core';
import { applyProtocolCert, clearProtocolCert, publishTlsReload } from './cert-acme.js';
import type { RenewRedis } from './cert-renewal.js';
import {
  buildFullChainPem, deriveCertStatus, extractCertHostnames, isDefaultHostname, isPemCurrentlyValid,
} from './cert-lifecycle.js';
import { audit, type AuditEntry } from './audit.js';
import { httpsTerminatedByProxy } from './public-https-check.js';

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
}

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

/**
 * Makes `certId` the certificate of the given protocols (default SMTP, IMAP,
 * POP3): each protocol is taken away from the certificate that had it, the
 * mail servers reload their TLS context per service and the HTTPS server its
 * SNI map, one audit entry per protocol that moved. Refuses (applied:false)
 * for unissued or invalid PEMs, and for staging certificates when a mail
 * protocol is requested — the caller decides how to report that.
 */
export async function assignProtocolCert(certId: string, opts: AssignOptions): Promise<AssignResult> {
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
  for (const [id, data] of changes) {
    await prisma.certificate.update({ where: { id }, data });
    if (id !== certId && data.services) {
      log.info({ fromCertId: id, toCertId: certId, protocols }, 'Protocols transferred to another certificate (one certificate per protocol)');
    }
  }

  const mailMoved = moves.some((m) => isMailService(m.protocol));
  if (mail.length > 0 && (mailMoved || opts.reapply)) {
    const target = rows.find((r) => r.id === certId);
    const servesSmtp = [...(target?.services ?? []), ...mail].includes('SMTP');
    await applyProtocolCert(
      certId, buildFullChainPem(cert.certPem!, cert.chainPem), cert.keyPem!, (cert.domains ?? []) as string[],
      { isRenewal: !!opts.keepHostname, writeLegacy: servesSmtp },
    );
  }
  if (moves.some((m) => m.protocol === 'HTTPS')) await publishTlsReload(certId);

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
        from: m.from.map((id) => ({ id, name: nameOf.get(id) ?? id })),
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

/**
 * The self-signed default for the public host name: an existing usable
 * SELF_SIGNED row covering the name (newest first), else a new one. Takes the
 * given protocols (default SMTP/IMAP/POP3). When nothing can be generated and
 * all mail protocols are affected, the protocol certificate is cleared (the
 * servers generate their own fallback).
 */
export async function fallbackToSelfSigned(opts: AssignOptions & { excludeId?: string }): Promise<AssignResult | null> {
  const hostname = selfSignedHostnameFor(await publicHostname());
  const protocols = normalizeProtocols(opts.protocols ?? MAIL_SERVICES);
  try {
    const rows = await prisma.certificate.findMany({
      where:  { type: 'SELF_SIGNED' },
      select: { id: true, certPem: true, keyPem: true, status: true, type: true, acmeStaging: true, createdAt: true },
    });
    const candidate = rows
      .filter((r) => r.id !== opts.excludeId && !protocolBlocker(r) && extractCertHostnames(r.certPem!).includes(hostname))
      .sort((a, b) => (b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0))[0];
    let id = candidate?.id;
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
    const r = await assignProtocolCert(id, { ...opts, protocols });
    if (r.applied) return r;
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
    const r = await assignProtocolCert(certId, {
      reason: opts.isRenewal ? 'acme-renewal' : 'acme-issued', keepHostname: opts.isRenewal, protocols, reapply: true,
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
  const r = await assignProtocolCert(certId, {
    reason: 'acme-auto-assign-public-hostname', keepHostname: true,
    protocols: [...selfSignedMail, ...(takeHttps ? ['HTTPS' as const] : [])],
  });
  if (!r.applied) return 'none';
  if (takeHttps) log.info({ certId }, 'Certificate for the public host name also activated for HTTPS (no trusted HTTPS certificate was active)');
  return 'auto-assigned';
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
 */
export async function reconcileProtocolCertState(now: Date = new Date()): Promise<ReconcileReport> {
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
    const r = await assignProtocolCert(cert.id, { ...opts, protocols: services, reapply: true });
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
    const r = await fallbackToSelfSigned({ ...opts, protocols: missing });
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
  await assignProtocolCert(target.id, {
    ...opts, protocols: services, reapply: true, reason: 'self-signed-regenerated-for-public-hostname',
  });
  if (target.isActiveHttps) await publishTlsReload(target.id);
  log.warn({ certId: target.id, hostname: wanted }, 'Self-signed default regenerated for the public host name (was CN=mail.localhost)');
  return `self-signed default regenerated for ${wanted}`;
}
