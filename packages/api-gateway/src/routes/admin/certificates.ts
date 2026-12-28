/**
 * Admin API: SSL/TLS certificate management
 *
 * GET    /api/v1/admin/certificates              — all certificates
 * GET    /api/v1/admin/certificates/:id          — single certificate (without private key)
 * POST   /api/v1/admin/certificates/letsencrypt  — request Let's Encrypt certificate (ACME HTTP-01)
 * POST   /api/v1/admin/certificates/upload       — upload own certificate (PEM)
 * POST   /api/v1/admin/certificates/self-signed  — generate self-signed certificate
 * PUT    /api/v1/admin/certificates/:id          — edit name, protocols (services SMTP/IMAP/POP3 + https — each applied immediately), autoRenew
 * GET    /api/v1/admin/certificates/served       — certificate each mail port (and the HTTPS server) really serves (9.3)
 * GET    /api/v1/admin/certificates/acme-suggestions — defaults for an order for the public host name (9.3)
 * POST   /api/v1/admin/certificates/:id/renew    — renew certificate immediately
 * DELETE /api/v1/admin/certificates/:id          — delete certificate
 *
 * Internal (no auth):
 * GET    /.well-known/acme-challenge/:token      — ACME HTTP-01 challenge (registered in server.ts)
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { z } from 'zod';
import { prisma, encryptPrivateKey, unreadableInUseCertKeys } from '@coremail/storage';
import { loadMailPick, mailNameCoverage } from '../../lib/client-mail-hosts.js';
import { createLogger, extractCertHostnames } from '@coremail/core';
import { organizationalDomain } from '@coremail/core/domain-alignment';
import { requireArea } from '../../middleware/auth.js';

import {
  deriveCertStatus, isPemCurrentlyValid, parseCertValidity,
  recomputeStatus, uncoveredDomains,
} from '../../lib/cert-lifecycle.js';
import {
  publishTlsReload, runAcmeIssuance,
  storeAcmeChallenge, getAcmeChallenge,
} from '../../lib/cert-acme.js';
import { lockedUntilText, startRenewal } from '../../lib/cert-renewal.js';
import {
  acmeSuggestions, activateHttpsCertificate, preflightForServer, requestLetsEncryptCertificate,
} from '../../lib/acme-order.js';
import {
  httpsFixHint, httpsNameResults, httpsNameTotal, httpsTrustVerdict, publicHttpsFront, publicHttpsSnapshot, refreshHttpsNameChecks,
  refreshPublicHttpsCheck,
} from '../../lib/public-https-check.js';
import { withHttpsAssignment, type FrontInfo } from '../../lib/proxy-detect.js';
import { readHttpsAutoFallbackCertId } from '../../lib/https-auto-fallback.js';
import {
  assignProtocolCert, assignProtocolCertHeld, claimServices, createSelfSignedPem, diffProtocols, fallbackToSelfSignedHeld,
  hasMailService, holdsTrustedPem, httpsBlocker, isMailService, isProtocolSwitchBusy, isStagingCert, MAIL_SERVICES,
  mailServicesOf, normalizeProtocols, PENDING_HTTPS, preselectSniProtocols, protocolBlocker, protocolsOf, sniDisabledFor,
  sniProtocolsOf, withProtocolSwitchLock,
  type AssignResult, type CertProtocol, type FallbackResult, type ProtocolActor,
} from '../../lib/protocol-cert-assign.js';
import {
  DEFAULT_PROBE_TARGETS, httpsProbeTarget, judgeServedPort, pickMailSuggestion, probeServedCert, servedCertProblem,
  type ProbeResult, type ProbeTarget, type ServedHostNames,
} from '../../lib/served-cert.js';
import { pop3HostCandidates, protocolHostCandidates } from '../../lib/client-mail-hosts.js';
import { httpsServerState } from '../../tls-proxy.js';
import { audit, auditContext } from '../../lib/audit.js';

// Re-exported for server.ts (ACME HTTP-01 challenge endpoint) and older imports.
export { storeAcmeChallenge, getAcmeChallenge, runAcmeIssuance };
// Moved to lib/protocol-cert-assign.ts in 9.3; re-exported for older imports / tests.
export { claimServices, holdsTrustedPem };

const log = createLogger('admin:certificates');
export const adminCertificatesRouter: RouterType = Router();
adminCertificatesRouter.use(requireArea('servers'));

// 10.9: the protocols a certificate serves — SMTP, IMAP, POP3 and HTTPS, each on
// its own (HTTPS can also be given as `https: true`); unknown strings used to be
// stored and shown as badges.
const ServicesSchema = z.array(z.enum(['SMTP', 'IMAP', 'POP3', 'HTTPS'])).transform((s) => normalizeProtocols(s));

/** The protocols of a create request: `services` plus `https: true`. */
function requestedProtocols(services: readonly CertProtocol[], https: boolean | undefined): CertProtocol[] {
  return normalizeProtocols([...services, ...(https ? ['HTTPS'] : [])]);
}
const DomainsSchema = z.array(
  // host names (single labels such as "localhost" allowed for self-signed), optional "*." wildcard
  z.string().trim().toLowerCase()
    .regex(/^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/, 'Invalid domain name'),
).min(1).max(100);

/**
 * Let's Encrypt (HTTP validation): at most 10 public DNS names — no wildcard,
 * no single-label name (localhost, intranet hosts), no IPv4 literal. 9.2.x:
 * refused here instead of failing at the CA (and the pre-flight never fetches
 * internal hosts).
 */
const AcmeDomainsSchema = DomainsSchema.max(10)
  .refine((d) => d.every((x) => !x.startsWith('*.')), 'Wildcards need DNS-01 — HTTP-01 cannot issue them')
  .refine((d) => d.every((x) => x.includes('.') && !/^\d+(\.\d+){3}$/.test(x)),
    'Let\'s Encrypt needs public domain names (no single-label names or IP addresses)');

/**
 * null when the private key belongs to the certificate, otherwise a readable error.
 * A mismatched upload used to be accepted and broke TLS once activated.
 */
export function pemKeyMismatch(certPem: string, keyPem: string): string | null {
  try {
    const x509 = new X509Certificate(certPem);
    return x509.checkPrivateKey(createPrivateKey(keyPem)) ? null : 'The private key does not belong to this certificate';
  } catch {
    return 'Invalid certificate or private key PEM';
  }
}

// ── Helper: hide private key ──────────────────────────────────────────────────
function safe(cert: Record<string, unknown>) {
  const { keyPem: _, acmeAccount: __, ...rest } = cert;
  return rest;
}

// ── Protocol TLS assignment helpers (9.3) ─────────────────────────────────────
// Assigning SMTP/IMAP/POP3 IS the switch: the certificate is applied to the mail
// servers right away (lib/protocol-cert-assign.ts).

function actorOf(req: Request): ProtocolActor {
  return {
    ...(req.apiUser ? { actorId: req.apiUser.userId, actorEmail: req.apiUser.email } : {}),
    ...auditContext(req),
  };
}

const STAGING_NO_MAIL = {
  error:   'Let\'s Encrypt staging certificates are untrusted and cannot be used for SMTP/IMAP/POP3',
  code:    'STAGING_NO_MAIL_SERVICES',
  message: 'Staging-Zertifikate (Test) sind nicht vertrauenswürdig und können nicht für SMTP/IMAP/POP3 verwendet werden. Bitte ein produktives Let\'s Encrypt-Zertifikat verwenden.',
} as const;

function protocolCertRequired(protocols: readonly CertProtocol[]) {
  const list = protocols.join('/');
  return {
    error:   `${list} always need${protocols.length === 1 ? 's' : ''} a certificate — assign ${protocols.length === 1 ? 'it' : 'them'} to another certificate instead`,
    code:    'PROTOCOL_CERT_REQUIRED',
    protocols,
    message: `${list} ${protocols.length === 1 ? 'braucht' : 'brauchen'} immer ein Zertifikat. Schalte ${list} bei einem anderen Zertifikat ein — das selbstsignierte wird dabei automatisch abgelöst.`,
  } as const;
}

/** Response fields describing what happened to the protocols. */
function protocolOutcome(r: AssignResult | null): Record<string, unknown> {
  if (!r) return {};
  return r.applied
    ? { protocolApplied: true, ...(r.protocols.some(isMailService) ? { isActiveProtocol: true } : {}) }
    : { protocolApplied: false, protocolPending: r.blocker };
}

/**
 * Response field naming the certificate that took the protocols switched off
 * (10.9 release review S2): a trusted certificate covering the public host
 * name, or the self-signed default.
 */
function fallbackOutcome(fb: FallbackResult | null): Record<string, unknown> {
  return fb ? { fallback: { certId: fb.certId, certName: fb.certName, kind: fb.kind, protocols: fb.protocols } } : {};
}

const PROTOCOL_SWITCH_BUSY = {
  error:   'Another certificate switch is running — try again in a moment',
  code:    'PROTOCOL_SWITCH_BUSY',
  message: 'Gerade läuft eine andere Zertifikatsumschaltung. Bitte gleich noch einmal versuchen.',
} as const;

/** Response view of a certificate: `protocols` (10.9) = SMTP/IMAP/POP3/HTTPS it serves or waits for. */
/**
 * `protocols` = the protocols whose DEFAULT this certificate is; 10.9.9 `sniProtocols` =
 * the protocols that serve it for its names (SNI). `sniDisabled` stays internal.
 */
function view<T extends { services?: unknown; isActiveHttps?: unknown; sniDisabled?: unknown }>(c: T): Omit<T, 'sniDisabled'> & { protocols: CertProtocol[]; sniProtocols: CertProtocol[] } {
  const { sniDisabled, ...rest } = c;
  return {
    ...rest,
    protocols: protocolsOf({ services: (c.services ?? []) as string[], isActiveHttps: c.isActiveHttps === true }),
    sniProtocols: sniProtocolsOf({ sniDisabled: (sniDisabled ?? []) as string[] }),
  };
}

/**
 * The domains the certificate list groups by: the Organizational Domain of each name
 * (the name itself when it has none), the first name's one first; no names: the certificate name.
 */
export function certGroupDomains(name: string, domains: unknown): string[] {
  const all = (Array.isArray(domains) ? domains as string[] : []).map((d) => {
    const bare = d.replace(/^\*\./, '');
    return organizationalDomain(bare) ?? bare;
  });
  return all.length > 0 ? [...new Set(all)] : [name];
}

// ── GET /tls-proxy-info ───────────────────────────────────────────────────────
// Returns the currently active HTTPS certificate.
// Used by the BCP to render the status banner.
adminCertificatesRouter.get('/tls-proxy-info', async (_req: Request, res: Response) => {
  const port = parseInt(process.env['HTTPS_PORT'] ?? '443', 10);

  const activeCert = await prisma.certificate.findFirst({
    where: { isActiveHttps: true },
    select: { id: true, name: true, domains: true, status: true },
  });

  res.json({ port, activeCert: activeCert ?? null });
});

// ── GET /served ───────────────────────────────────────────────────────────────
// 9.3: the certificate every mail listener ACTUALLY serves (local connection,
// SNI = public host name, STARTTLS/STLS on the plain ports), matched against the
// certificates table, plus a suggestion which certificate to assign when a port
// serves a self-signed / name-mismatched / expired certificate.
// w1: `unreadableKeys` (additive) lists the certificates in use whose stored
// private key cannot be read — the mail servers then serve the self-signed
// replacement (and HTTPS skips the certificate) until it is re-issued or uploaded.
// w2b: `https` (additive) — the same probe against the integrated HTTPS server,
// null while it does not listen; `problem` keeps meaning "a mail port".
// 10.9.2 (additive, mail ports): `names`, `coveredNames`, `uncoveredNames` and
// `note` — 'public-hostname-not-covered' when the port serves a trusted, valid
// certificate for a protocol host name (imap.<domain>) but not for the public
// host name: no problem, no "Jetzt zuweisen" that would undo that choice.
const MAX_PROBE_TARGETS = 16;
async function servedProbeTargets(): Promise<ProbeTarget[]> {
  const rows = await prisma.serviceListener.findMany({
    where:  { active: true, service: { in: ['SMTP_RECEIVE', 'IMAP', 'POP3'] } },
    select: { service: true, address: true, port: true, ssl: true },
  }).catch(() => []);
  if (!rows || rows.length === 0) return DEFAULT_PROBE_TARGETS;
  // probeServedCert only connects to wildcard/loopback/own interface addresses
  // (lib/served-cert.ts localProbeHost) — never to a foreign host of a stored row.
  return rows
    .filter((r) => Number.isInteger(r.port) && r.port > 0 && r.port < 65536)
    .map((r) => ({
      protocol: (r.service === 'SMTP_RECEIVE' ? 'smtp' : r.service === 'IMAP' ? 'imap' : 'pop3') as ProbeTarget['protocol'],
      port: r.port, implicitTls: r.ssl, host: r.address || '0.0.0.0',
    }))
    .sort((a, b) => Number(b.implicitTls) - Number(a.implicitTls) || a.port - b.port)
    .slice(0, MAX_PROBE_TARGETS);
}

/**
 * 10.9.2: the host names clients may use per mail protocol — the protocol host
 * names lib/client-mail-hosts.ts can hand out for the mail domains (candidates
 * only, no DNS lookups here).
 */
const MAX_SERVED_DOMAINS = 1_000;

/**
 * 10.9.8: the name a client of the certificate assigned to a mail protocol connects
 * with (SNI). Since 10.9.5 the mail ports pick the certificate per SNI, so a port
 * probed only as the public host name (mail.<domain>) returns the mail certificate
 * even where IMAP/SMTP has its own (imap.<domain>) — a false "serves another
 * certificate". null = the public-host-name probe already answers it (the
 * certificate covers that name, has no concrete name, or nothing is assigned).
 */
type AssignableCert = { id?: string; certPem: string | null; isActiveProtocol: boolean; services: string[]; status: string; type: string; acmeStaging: boolean | null };

/** The certificate assigned to a mail protocol, by the rule of storage loadProtocolCert. */
function assignedCertOf<C extends AssignableCert>(protocol: ProbeTarget['protocol'], certs: ReadonlyArray<C>): C | undefined {
  const svc = protocol.toUpperCase();
  return certs.find((c) => c.isActiveProtocol && c.services.includes(svc) && c.status !== 'PENDING' && !!c.certPem
    && !(c.type === 'LETSENCRYPT' && c.acmeStaging === true));
}

/** 10.9.8: the SNI name for the second probe of a mail port — a name of its assigned certificate when that does not cover the public host name. */
export function probeServername(
  protocol: ProbeTarget['protocol'],
  certs: ReadonlyArray<{ certPem: string | null; isActiveProtocol: boolean; services: string[]; status: string; type: string; acmeStaging: boolean | null }>,
  hostname: string,
): string | null {
  const assigned = assignedCertOf(protocol, certs);
  if (!assigned?.certPem || uncoveredDomains(assigned.certPem, [hostname]).length === 0) return null;
  // CN or SAN (core/tls/sni.ts), first concrete name — a wildcard has no name to ask for
  return extractCertHostnames(assigned.certPem).find((n) => !n.includes('*') && /^[a-z0-9.-]+$/.test(n)) ?? null;
}
async function servedHostNames(publicHostname: string): Promise<ServedHostNames> {
  const rows = await Promise.resolve()
    .then(() => prisma.domain.findMany({ select: { name: true }, take: MAX_SERVED_DOMAINS }))
    .catch(() => []);
  const domains = (rows ?? []).map((d) => d.name);
  return {
    publicHostname,
    protocolHosts: {
      imap: protocolHostCandidates('imap', domains),
      smtp: protocolHostCandidates('smtp', domains),
      // 10.9.2: pop.<domain> / pop3.<domain> — for this check only (clients are not shown them)
      pop3: pop3HostCandidates(domains),
    },
  };
}

adminCertificatesRouter.get('/served', async (_req: Request, res: Response) => {
  const settings = await prisma.serverSettings.findUnique({
    where: { id: 'singleton' }, select: { publicHostname: true },
  }).catch(() => null);
  const hostname = (settings?.publicHostname ?? '').trim().toLowerCase() || 'localhost';
  const targets = await servedProbeTargets();
  const timeoutMs = Math.min(Math.max(parseInt(process.env['SERVED_CERT_PROBE_TIMEOUT_MS'] ?? '4000', 10) || 4000, 500), 15_000);
  const httpsServer = httpsServerState();
  const httpsTarget = httpsProbeTarget({ active: httpsServer.listening, port: httpsServer.port });
  const certs = await prisma.certificate.findMany({
    select: {
      id: true, name: true, type: true, status: true, acmeStaging: true, certPem: true, keyPem: true,
      isActiveProtocol: true, isActiveHttps: true, expiresAt: true, services: true, domains: true, createdAt: true,
    },
  });
  // 10.9.8: a second handshake as the assigned certificate's own name decides only WHICH
  // certificate the protocol serves (certId/certName for the chips); problem, names and
  // note stay judged from the public-host-name handshake, as clients of that name see it.
  const [results, ownResults, httpsResult] = await Promise.all([
    Promise.all(targets.map((t) => probeServedCert(t, hostname, { timeoutMs }))),
    Promise.all(targets.map((t) => {
      const sni = probeServername(t.protocol, certs, hostname);
      return sni ? probeServedCert(t, hostname, { timeoutMs, sni }) : Promise.resolve(null);
    })),
    httpsTarget ? probeServedCert(httpsTarget, hostname, { timeoutMs }) : Promise.resolve(null),
  ]);
  const byFingerprint = new Map<string, { id: string; name: string }>();
  for (const c of certs) {
    if (!c.certPem) continue;
    try { byFingerprint.set(new X509Certificate(c.certPem).fingerprint256, { id: c.id, name: c.name }); } catch { /* unparsable */ }
  }
  const withCertRow = (r: ProbeResult) => {
    const match = r.cert ? byFingerprint.get(r.cert.fingerprint256) : undefined;
    return { ...r, problem: servedCertProblem(r), certId: match?.id ?? null, certName: match?.name ?? null };
  };
  // 10.9.2: a mail port is judged against every name clients may use for it —
  // the public host name plus imap.<domain> / smtp.<domain> (lib/client-mail-hosts.ts).
  // A trusted certificate for a protocol host name only is no problem (`note`).
  const hosts = await servedHostNames(hostname);
  // 10.9.8: what the mail servers really load — default per protocol + SNI candidates
  const coverageBy = new Map<string, (name: string) => boolean>();
  for (const p of new Set(results.map((r) => r.protocol))) {
    const { defaultPem, candidates } = await loadMailPick(p.toUpperCase());
    coverageBy.set(p, mailNameCoverage(defaultPem, candidates));
  }
  const coverage = (p: ProbeTarget['protocol']) => coverageBy.get(p);
  const ports = results.map((r, i) => {
    const own = ownResults[i]?.ok ? withCertRow(ownResults[i]!) : null;
    return { ...withCertRow(r), ...judgeServedPort(r, hosts, coverage(r.protocol)), ...(own ? { certId: own.certId, certName: own.certName } : {}) };
  });
  const problem = ports.some((p) => p.problem !== null);
  // The mail servers / HTTPS proxy log the unreadable key; this only reports it.
  const unreadableKeys = await unreadableInUseCertKeys();

  // Usable, trusted (not self-signed, not staging) certificates, with their expiry.
  const usable = certs.flatMap((c) => {
    if (c.type === 'SELF_SIGNED' || isStagingCert(c) || !c.certPem || !c.keyPem || c.status === 'PENDING') return [];
    const validTo = parseCertValidity(c.certPem)?.validTo.getTime() ?? 0;
    if (validTo <= Date.now()) return [];
    const pem = c.certPem;
    return [{ ...c, validTo, covers: (host: string) => uncoveredDomains(pem, [host]).length === 0 }];
  });
  // A trusted certificate covering the public host name — latest expiry first (HTTPS).
  const suggestion = usable.filter((c) => c.covers(hostname)).sort((a, b) => b.validTo - a.validTo)[0];
  // "Jetzt zuweisen" (switches SMTP/IMAP/POP3 at once): never drops the name of a port in
  // the note case; prefers one that also covers the warning ports' protocol host names.
  const mailSuggestion = pickMailSuggestion(usable, ports, hostname);

  if (problem) {
    log.warn({ hostname, problems: ports.filter((p) => p.problem).map((p) => ({ port: p.port, problem: p.problem, cn: p.cert?.commonName })) },
      'A mail port serves a self-signed, expired or name-mismatched certificate');
  }
  const https = httpsResult ? withCertRow(httpsResult) : null;

  // 10.8.2: HTTPS is judged by what the PUBLIC endpoint presents (lib/public-https-check.ts:
  // cached handshake to <publicHostname>:443, refreshed in the background — never awaited
  // here). The integrated server's own view counts only when it is the public endpoint.
  const { result: publicHttps, integratedIsPublic } = publicHttpsSnapshot(hostname);
  // Not checked yet (first check ~15 s after start) and the integrated server does not
  // listen: nothing to judge yet — no banner, as before 10.8.2.
  const httpsTrust = !publicHttps && !(https?.ok)
    ? 'unknown' as const
    : httpsTrustVerdict(publicHttps, integratedIsPublic, {
      listening: https !== null && https.ok, trusted: https !== null && https.ok && https.problem === null && https.cert?.trusted === true,
    });
  // The trusted certificate for the name: the one switched on for HTTPS first.
  const httpsCert = suggestion
    ? (certs.find((c) => c.isActiveHttps && c.id !== suggestion.id && c.type !== 'SELF_SIGNED' && !isStagingCert(c) && !!c.certPem && !!c.keyPem
        && c.status !== 'PENDING' && (parseCertValidity(c.certPem)?.validTo.getTime() ?? 0) > Date.now()
        && uncoveredDomains(c.certPem, [hostname]).length === 0) ?? suggestion)
    : null;
  const servedBy = publicHttps?.outcome === 'invalid' ? publicHttps.servedBy : 'coremail';
  const presentedCertId = publicHttps?.outcome === 'invalid' ? publicHttps.certId : https?.certId ?? null;
  // 10.9: front mode of the public endpoint, with front.https_assigned_but_proxy_answers
  // when a CoreMail certificate holds HTTPS while a proxy terminates it.
  const front = apiFront(publicHttps?.front ?? null, certs.find((c) => c.isActiveHttps) ?? null);
  res.json({
    hostname,
    ports,
    problem,
    suggestedCert: mailSuggestion ? { id: mailSuggestion.id, name: mailSuggestion.name } : null,
    unreadableKeys,
    https,
    // 10.8.2 (additive)
    publicHttps,
    httpsTrust,
    httpsHint: httpsTrust === 'problem' ? httpsFixHint(servedBy, httpsCert, presentedCertId) : null,
    httpsSuggestedCert: httpsCert ? { id: httpsCert.id, name: httpsCert.name, isActiveHttps: httpsCert.isActiveHttps } : null,
    // 10.9 (additive): FrontInfo | null (lib/proxy-detect.ts)
    front,
    // 10.9.9 (additive): the HTTPS names of the mail domains, each as its own public check
    httpsNames: httpsNameResults(),
    httpsNamesTotal: httpsNameTotal(),
  });
});

/**
 * 10.9: FrontInfo for the API — terminated while a CoreMail certificate (not the
 * self-signed default) holds HTTPS → hint front.https_assigned_but_proxy_answers.
 */
function apiFront(front: FrontInfo | null, httpsHolder: { name: string; type: string } | null): FrontInfo | null {
  if (!front) return null;
  return withHttpsAssignment(front, httpsHolder && httpsHolder.type !== 'SELF_SIGNED' ? httpsHolder.name : null);
}

async function httpsHolderRow(): Promise<{ name: string; type: string } | null> {
  return prisma.certificate.findFirst({ where: { isActiveHttps: true }, select: { name: true, type: true } }).catch(() => null);
}

// ── POST /https-check ─────────────────────────────────────────────────────────
// 10.8.2: "Jetzt prüfen" — runs the public HTTPS check now (handshake to the
// configured public host name on port 443 only; no target from the request) and
// returns its result. Concurrent clicks share one run.
// 10.9: the result's `front` (FrontInfo) carries front.https_assigned_but_proxy_answers
// when a CoreMail certificate holds HTTPS while a proxy terminates it.
adminCertificatesRouter.post('/https-check', async (_req: Request, res: Response) => {
  void refreshHttpsNameChecks(); // 10.9.9: the names of the mail domains — GET /served shows them when done
  const r = await refreshPublicHttpsCheck();
  res.json({ ...r, front: apiFront(r.front, await httpsHolderRow()) ?? r.front });
});

// ── GET /acme-suggestions ─────────────────────────────────────────────────────
// 9.3: defaults for a Let's Encrypt order for the public host name — the mail
// services are preselected, autodiscover.<domain> / autoconfig.<domain> are
// offered as additional names (checked by default when their DNS points here).
adminCertificatesRouter.get('/acme-suggestions', async (_req: Request, res: Response) => {
  // 10.6: shared with the setup wizard's certificate step (lib/acme-order.ts).
  res.json(await acmeSuggestions());
});

// ── GET / ─────────────────────────────────────────────────────────────────────
adminCertificatesRouter.get('/', async (_req: Request, res: Response) => {
  const certs = await prisma.certificate.findMany({
    orderBy: { createdAt: 'desc' },
    select: {
      id: true, name: true, domains: true, services: true,
      type: true, status: true, issuedAt: true, expiresAt: true,
      autoRenew: true, isActiveHttps: true, isActiveProtocol: true, sniDisabled: true,
      acmeEmail: true, acmeStaging: true, lastError: true, lastErrorCode: true,
      createdAt: true, updatedAt: true,
      certPem: false, keyPem: false, chainPem: false, acmeAccount: false,
    },
  });
  // Live status between scheduler runs: ACTIVE/EXPIRING/EXPIRED follow expiresAt.
  const now = new Date();
  // 10.9: the row holding HTTPS carries `front` (FrontInfo | null, cached public check) —
  // the response stays an array; other rows have no `front`.
  const front = publicHttpsFront();
  res.json(certs.map(c => {
    const row = { ...view({ ...c, status: recomputeStatus(c.status, c.expiresAt, now) }), groupDomains: certGroupDomains(c.name, c.domains) };
    return c.isActiveHttps ? { ...row, front: apiFront(front, c) } : row;
  }));
});

// ── GET /:id ──────────────────────────────────────────────────────────────────
adminCertificatesRouter.get('/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const cert = await prisma.certificate.findUnique({ where: { id } });
  if (!cert) { res.status(404).json({ error: 'Certificate not found' }); return; }
  res.json(view(safe(cert as unknown as Record<string, unknown>)));
});

// ── POST /letsencrypt ─────────────────────────────────────────────────────────
adminCertificatesRouter.post('/letsencrypt', async (req: Request, res: Response) => {
  const schema = z.object({
    name:      z.string().min(1).max(100),
    domains:   AcmeDomainsSchema,
    email:     z.string().email(),
    services:  ServicesSchema.default([]),
    https:     z.boolean().optional(),
    autoRenew: z.boolean().default(true),
    staging:   z.boolean().default(false), // true = Let's Encrypt staging (test)
    // 10.9.9: protocols that serve it for its names (default: from the names)
    sniProtocols: ServicesSchema.optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input', details: parsed.error.issues });
    return;
  }

  const { name, domains, email, autoRenew, staging } = parsed.data;
  // 9.3: staging certificates are untrusted and never serve SMTP/IMAP/POP3.
  if (staging && hasMailService(parsed.data.services)) { res.status(400).json(STAGING_NO_MAIL); return; }

  // Created as PENDING right away (issuance runs async, same code path as
  // retry/renewal); 10.6: shared with the setup wizard (lib/acme-order.ts).
  const services = requestedProtocols(parsed.data.services, parsed.data.https);
  const r = await requestLetsEncryptCertificate({
    name, domains, email, services, autoRenew, staging, ...(parsed.data.sniProtocols ? { sniProtocols: parsed.data.sniProtocols } : {}),
  });
  if (!r.ok && r.duplicate) {
    // 10.8.2: no second certificate row for the same names — the existing one is named
    // (`id`, `name`); the dashboard card continues with it (poll / switch on HTTPS).
    res.status(409).json({
      error: r.error, code: r.duplicate.code, id: r.duplicate.id, name: r.duplicate.name,
      message: r.duplicate.code === 'ORDER_IN_PROGRESS'
        ? `Für diese Namen wird bereits ein Zertifikat ausgestellt („${r.duplicate.name}“).`
        : `Für diese Namen gibt es bereits ein gültiges Let's-Encrypt-Zertifikat („${r.duplicate.name}“) — es wird vor Ablauf automatisch erneuert.`,
    });
    return;
  }
  if (!r.ok) { res.status(503).json({ error: r.error, id: r.id }); return; }

  res.status(202).json({
    ...view(safe(r.cert)),
    message: 'Certificate issuance started. Check status for progress.',
  });
});

// ── POST /preflight ───────────────────────────────────────────────────────────
// Let's Encrypt prerequisites before ordering: DNS (A/AAAA, same address as the
// server host name), CAA, local serving of /.well-known/acme-challenge/, fetch
// over the public name (informational — hairpin NAT), and — `external` — a real
// validation by the Let's Encrypt STAGING environment (no certificate, no
// production limits). Takes up to ~90 s with the external test.
adminCertificatesRouter.post('/preflight', async (req: Request, res: Response) => {
  const schema = z.object({
    domains:  AcmeDomainsSchema,
    external: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input', details: parsed.error.issues });
    return;
  }
  const { domains, external } = parsed.data;
  const report = await preflightForServer(domains, { external });
  log.info({ domains, ok: report.ok, external: report.external.status }, 'Let\'s Encrypt pre-flight check');
  res.json(report);
});

// ── POST /upload ──────────────────────────────────────────────────────────────
adminCertificatesRouter.post('/upload', async (req: Request, res: Response) => {
  const schema = z.object({
    name:      z.string().min(1).max(100),
    domains:   DomainsSchema,
    services:  ServicesSchema.default([]),
    https:     z.boolean().optional(),
    certPem:   z.string().min(50),
    keyPem:    z.string().min(50),
    chainPem:  z.string().optional(),
    autoRenew: z.boolean().default(false),
    sniProtocols: ServicesSchema.optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input', details: parsed.error.issues });
    return;
  }

  // Read expiresAt from the certificate
  const validity = parseCertValidity(parsed.data.certPem);
  if (!validity) {
    res.status(400).json({ error: 'Invalid certificate PEM — could not parse expiry date' });
    return;
  }
  const expiresAt = validity.validTo;
  const mismatch = pemKeyMismatch(parsed.data.certPem, parsed.data.keyPem);
  if (mismatch) { res.status(400).json({ error: mismatch }); return; }
  // 9.2.x: the HTTPS proxy serves the certificate for every listed domain —
  // a domain the certificate does not name produced name-mismatch errors.
  const uncovered = uncoveredDomains(parsed.data.certPem, parsed.data.domains);
  if (uncovered.length > 0) {
    res.status(400).json({ error: `The certificate does not cover: ${uncovered.join(', ')}` });
    return;
  }

  const protocols = requestedProtocols(parsed.data.services, parsed.data.https);
  const cert = await prisma.certificate.create({
    data: {
      name:      parsed.data.name,
      domains:   parsed.data.domains,
      services:  [],
      type:      'CUSTOM',
      status:    deriveCertStatus(expiresAt),
      certPem:   parsed.data.certPem,
      keyPem:    encryptPrivateKey(parsed.data.keyPem),
      chainPem:  parsed.data.chainPem ?? null,
      issuedAt:  new Date(),
      expiresAt,
      autoRenew: parsed.data.autoRenew,
      sniDisabled: sniDisabledFor(parsed.data.sniProtocols ?? preselectSniProtocols(parsed.data.domains)),
    },
  });

  // v3.18.32: update the SNI map in the TLS proxy — new hostname available.
  await publishTlsReload(cert.id);

  // 9.3 / 10.9: switching a protocol on applies the certificate to that server now.
  const assigned = protocols.length > 0 ? await assignOrDiscard(cert.id, { reason: 'upload', actor: actorOf(req), protocols, httpsOrigin: 'admin' }) : null;
  const stored = assigned ? await prisma.certificate.findUnique({ where: { id: cert.id } }) ?? cert : cert;

  log.info({ id: cert.id, name: cert.name, expiresAt, protocols, applied: assigned?.applied ?? false }, 'Custom certificate uploaded');
  res.status(201).json({ ...view(safe(stored as unknown as Record<string, unknown>)), ...protocolOutcome(assigned) });
});

/**
 * 10.9 release cross-check: a newly created row whose protocol switch finds the
 * lock busy is removed again before the 409, so a retry does not store a
 * duplicate certificate that serves nothing.
 */
async function assignOrDiscard(certId: string, opts: Parameters<typeof assignProtocolCert>[1]): ReturnType<typeof assignProtocolCert> {
  try {
    return await assignProtocolCert(certId, opts);
  } catch (err) {
    if (isProtocolSwitchBusy(err)) {
      await prisma.certificate.delete({ where: { id: certId } }).catch(() => undefined);
      await publishTlsReload('');
    }
    throw err;
  }
}

// ── POST /self-signed ─────────────────────────────────────────────────────────
adminCertificatesRouter.post('/self-signed', async (req: Request, res: Response) => {
  const schema = z.object({
    name:     z.string().min(1).max(100),
    domains:  DomainsSchema,
    services: ServicesSchema.default([]),
    https:    z.boolean().optional(),
    days:     z.number().int().min(1).max(3650).default(365),
    sniProtocols: ServicesSchema.optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input', details: parsed.error.issues });
    return;
  }

  const { name, domains, days } = parsed.data;
  const protocols = requestedProtocols(parsed.data.services, parsed.data.https);

  try {
    // RSA key + certificate signed with node-forge (lib/protocol-cert-assign.ts;
    // unique positive serial — browsers reject two certificates with the same
    // issuer + serial). The old "fallback" stored a bare public key as certPem.
    const { certPem, keyPem, expiresAt } = await createSelfSignedPem(domains, days);

    const cert = await prisma.certificate.create({
      data: {
        name,
        domains,
        services:  [],
        type:      'SELF_SIGNED',
        status:    deriveCertStatus(expiresAt),
        certPem,
        keyPem:    encryptPrivateKey(keyPem),
        issuedAt:  new Date(),
        expiresAt,
        autoRenew: false,
        sniDisabled: sniDisabledFor(parsed.data.sniProtocols ?? preselectSniProtocols(domains)),
      },
    });

    // v3.18.32: update the SNI map in the TLS proxy — new hostname available.
    await publishTlsReload(cert.id);

    // 9.3 / 10.9: switching a protocol on applies the certificate to that server now.
    const assigned = protocols.length > 0 ? await assignOrDiscard(cert.id, { reason: 'self-signed', actor: actorOf(req), protocols, httpsOrigin: 'admin' }) : null;
    const stored = assigned ? await prisma.certificate.findUnique({ where: { id: cert.id } }) ?? cert : cert;

    log.info({ id: cert.id, domains, days, protocols, applied: assigned?.applied ?? false }, 'Self-signed certificate generated');
    res.status(201).json({ ...view(safe(stored as unknown as Record<string, unknown>)), ...protocolOutcome(assigned) });
  } catch (err) {
    if (isProtocolSwitchBusy(err)) throw err; // 409 PROTOCOL_SWITCH_BUSY, the new row is already gone
    log.error({ err }, 'Failed to generate self-signed certificate');
    res.status(500).json({ error: 'Failed to generate certificate' });
  }
});

// ── PUT /:id ──────────────────────────────────────────────────────────────────
// 10.9: four switches — `services` (SMTP / IMAP / POP3, each on its own; an
// entry "HTTPS" counts as https:true) and `https`. Switching a protocol on takes
// it away from the certificate that had it and applies it right away; switching
// it off gives it to the self-signed default (a protocol always keeps a
// certificate). `services` omitted = mail protocols unchanged, `https` omitted
// (and no "HTTPS" in services) = HTTPS unchanged.
adminCertificatesRouter.put('/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const schema = z.object({
    name:        z.string().min(1).max(100).optional(),
    services:    ServicesSchema.optional(),
    https:       z.boolean().optional(),
    autoRenew:   z.boolean().optional(),
    // 9.2.x: Let's Encrypt only — switch staging ↔ production for the next run
    acmeStaging: z.boolean().optional(),
    // 10.9.9: the protocols that serve this certificate for its names (SNI)
    sniProtocols: ServicesSchema.optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
    return;
  }
  // 10.9 release review S1: read, decide and write the protocol state under the
  // protocol switch lock — a parallel switch never plans from a stale snapshot.
  await withProtocolSwitchLock(async () => {
    const current = await prisma.certificate.findUnique({
      where: { id },
      select: {
        id: true, type: true, acmeStaging: true, certPem: true, keyPem: true, status: true,
        isActiveProtocol: true, isActiveHttps: true, services: true, sniDisabled: true, name: true,
      },
    });
    if (!current) { res.status(404).json({ error: 'Certificate not found' }); return; }
    const currentServices = (current.services ?? []) as string[];

    // Wanted protocol set: mail from `services`, HTTPS from `https` / "HTTPS" in services.
    const httpsWanted = parsed.data.https ?? (parsed.data.services?.includes('HTTPS') ? true : undefined);
    const currentProtocols = protocolsOf({ services: currentServices, isActiveHttps: current.isActiveHttps });
    const wanted = normalizeProtocols([
      ...(parsed.data.services !== undefined ? parsed.data.services.filter(isMailService) : mailServicesOf(currentServices)),
      ...((httpsWanted ?? currentProtocols.includes('HTTPS')) ? ['HTTPS'] : []),
    ]);
    const { add, remove } = parsed.data.services !== undefined || httpsWanted !== undefined
      ? diffProtocols(currentProtocols, wanted)
      : { add: [] as CertProtocol[], remove: [] as CertProtocol[] };
    const addMail = add.filter(isMailService);

    if (parsed.data.acmeStaging !== undefined && current.type !== 'LETSENCRYPT') {
      res.status(400).json({ error: 'Only Let\'s Encrypt certificates have a staging setting' });
      return;
    }
    // 9.2.x review: switching to staging is only possible while no trusted
    // certificate has been issued (unissued / failed first issuance) — the next
    // run would otherwise replace the working PEM with an untrusted one.
    if (parsed.data.acmeStaging === true && holdsTrustedPem(current)) {
      res.status(409).json({
        error:   'This certificate already holds a trusted (production) certificate — staging can only be enabled for unissued or failed certificates',
        code:    'STAGING_NOT_ALLOWED',
        message: 'Dieses Zertifikat wurde bereits produktiv (vertrauenswürdig) ausgestellt. Staging lässt sich nur für noch nicht ausgestellte oder fehlgeschlagene Zertifikate einschalten — für einen Test bitte ein neues Staging-Zertifikat anlegen.',
      });
      return;
    }
    const stagingCert = current.type === 'LETSENCRYPT' && (parsed.data.acmeStaging ?? current.acmeStaging) === true;
    // 9.3: a staging certificate never serves SMTP/IMAP/POP3 — refuse instead
    // of storing a label the servers ignore.
    if (stagingCert && wanted.some(isMailService)) {
      res.status(409).json(STAGING_NO_MAIL);
      return;
    }
    // Switching a protocol off on the self-signed certificate that serves it would
    // only produce another self-signed one — switch it on elsewhere instead.
    const servedHere = (p: CertProtocol) => p === 'HTTPS' ? current.isActiveHttps : current.isActiveProtocol && currentServices.includes(p);
    const selfSignedOff = remove.filter((p) => current.type === 'SELF_SIGNED' && servedHere(p));
    if (selfSignedOff.length > 0) {
      res.status(409).json(protocolCertRequired(selfSignedOff));
      return;
    }
    // An issued certificate whose PEM is expired / not yet valid can never be
    // applied — refuse instead of storing a label the servers do not serve. A
    // certificate that is not issued yet keeps a pending assignment (applied on issuance).
    const blocker = addMail.length > 0 ? protocolBlocker(current) : add.includes('HTTPS') ? httpsBlocker(current) : null;
    if (blocker === 'not-valid') {
      res.status(400).json({
        error:   `Certificate is not currently valid — expired or not yet valid; it cannot serve ${add.join('/')}`,
        code:    'CERT_NOT_VALID',
        message: `Das Zertifikat ist abgelaufen oder noch nicht gültig und kann nicht für ${add.join('/')} verwendet werden.`,
      });
      return;
    }
    const select = {
      id: true, name: true, domains: true, services: true, type: true,
      status: true, issuedAt: true, expiresAt: true, autoRenew: true,
      isActiveHttps: true, isActiveProtocol: true, acmeEmail: true, acmeStaging: true,
      lastError: true, lastErrorCode: true, createdAt: true, updatedAt: true, sniDisabled: true,
    } as const;
    let cert;
    try {
      cert = await prisma.certificate.update({
        where: { id },
        data: {
          ...(parsed.data.name        !== undefined ? { name: parsed.data.name }               : {}),
          ...(parsed.data.autoRenew   !== undefined ? { autoRenew: parsed.data.autoRenew }     : {}),
          ...(parsed.data.acmeStaging !== undefined ? { acmeStaging: parsed.data.acmeStaging } : {}),
          ...(parsed.data.sniProtocols !== undefined ? { sniDisabled: sniDisabledFor(parsed.data.sniProtocols) } : {}),
        },
        select,
      });
    } catch {
      res.status(404).json({ error: 'Certificate not found' });
      return;
    }

    const actor = actorOf(req);
    // 10.9.9: the per-name switches — every server reloads its SNI certificates
    if (parsed.data.sniProtocols !== undefined) {
      const before = sniProtocolsOf({ sniDisabled: current.sniDisabled as string[] });
      const { add: on, remove: off } = diffProtocols(before, parsed.data.sniProtocols);
      if (on.length > 0 || off.length > 0) {
        await publishTlsReload(id);
        log.info({ certId: id, name: current.name, on, off }, 'Certificate per-name protocols changed');
        audit({
          ...actor, action: 'certificate.sni.switch', targetType: 'certificate', targetId: id, targetName: current.name,
          changes: { on, off },
        });
      }
    }
    // 1. Switched off: protocols this certificate really serves go to a trusted
    //    certificate covering the public host name (never this one), else to the
    //    self-signed default; pending claims are simply dropped.
    const served = remove.filter(servedHere);
    const dropped = remove.filter((p) => !servedHere(p));
    if (dropped.length > 0) {
      const keep = currentServices.filter((s) => !dropped.includes(s as CertProtocol) && !(dropped.includes('HTTPS') && s === PENDING_HTTPS));
      await prisma.certificate.update({ where: { id }, data: { services: keep } });
    }
    let fallback: FallbackResult | null = null;
    if (served.length > 0) {
      const fb = await fallbackToSelfSignedHeld({ reason: 'protocols-switched-off', actor, excludeId: id, protocols: served, preferTrusted: true });
      fallback = fb;
      if (!fb) {
        // nothing could take them — at least stop claiming them here
        const fresh = await prisma.certificate.findUnique({ where: { id }, select: { services: true } });
        await prisma.certificate.update({
          where: { id },
          data: {
            services: ((fresh?.services ?? []) as string[]).filter((s) => !served.includes(s as CertProtocol)),
            ...(served.includes('HTTPS') ? { isActiveHttps: false } : {}),
            ...(hasMailService(((fresh?.services ?? []) as string[]).filter((s) => !served.includes(s as CertProtocol))) ? {} : { isActiveProtocol: false }),
          },
        });
        if (served.includes('HTTPS')) await publishTlsReload('');
      }
    }

    // 2. Switched on: applied now — or kept as a pending claim while the
    //    certificate is not issued yet (Let's Encrypt still pending).
    let assigned: AssignResult | null = null;
    if (add.length > 0) {
      if (blocker === 'no-pem') {
        const fresh = await prisma.certificate.findUnique({ where: { id }, select: { services: true } });
        const have = (fresh?.services ?? []) as string[];
        const pending = [...have, ...add.filter((p) => !have.includes(p))];
        await prisma.certificate.update({ where: { id }, data: { services: pending } });
        assigned = { applied: false, certId: id, blocker: 'no-pem' };
      } else {
        assigned = await assignProtocolCertHeld(id, { reason: 'protocols-switched-on', actor, protocols: add, httpsOrigin: 'admin' });
      }
    } else if (wanted.length > 0 && parsed.data.services !== undefined && remove.length === 0) {
      // unchanged assignment (e.g. only the name was edited) — no reload, no switch audit
      assigned = { applied: true, certId: id, previousCertIds: [], protocols: wanted };
    }
    // 3. HTTPS explicitly switched on for the certificate that already holds it as
    //    the automatic self-signed default (marker httpsAutoFallbackCertId): the
    //    admin keeps it on purpose → marker cleared, audited, TLS reload (redirect back).
    if (httpsWanted === true && current.isActiveHttps && !add.includes('HTTPS') && await readHttpsAutoFallbackCertId() === id) {
      await assignProtocolCertHeld(id, { reason: 'admin-confirm', actor, protocols: ['HTTPS'], httpsOrigin: 'admin' });
    }
    if (add.length > 0 || remove.length > 0) {
      cert = await prisma.certificate.findUnique({ where: { id }, select }) ?? cert;
    }
    res.json({
      ...view(safe(cert as unknown as Record<string, unknown>)),
      ...protocolOutcome(assigned),
      ...fallbackOutcome(fallback),
    });
  });
});

// ── POST /:id/renew ───────────────────────────────────────────────────────────
adminCertificatesRouter.post('/:id/renew', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const cert = await prisma.certificate.findUnique({ where: { id } });
  if (!cert) { res.status(404).json({ error: 'Certificate not found' }); return; }
  if (cert.type !== 'LETSENCRYPT') {
    res.status(400).json({ error: 'Only Let\'s Encrypt certificates can be automatically renewed' });
    return;
  }
  if (!cert.acmeEmail) {
    res.status(400).json({ error: 'No ACME email stored — cannot renew' });
    return;
  }
  // Shared code path with the renewal scheduler: per-cert Redis lock (held
  // until the ACME work really ends) + conditional RENEWING transition —
  // never two concurrent renewals for one certificate.
  let started: Awaited<ReturnType<typeof startRenewal>>;
  try {
    started = await startRenewal(id, 'manual');
  } catch (err) {
    log.error({ err, id }, 'Failed to start certificate renewal');
    res.status(500).json({ error: 'Failed to start renewal' });
    return;
  }
  if (!started.started) {
    if (started.reason === 'not-found') { res.status(404).json({ error: 'Certificate not found' }); return; }
    res.status(409).json({
      error: started.reason === 'in-progress'
        ? `Certificate is already ${(started.status ?? 'renewing').toLowerCase()} — wait for the current process to complete or fail`
        : 'A renewal for this certificate is already running',
      // 9.2.x review: the BCP shows until when the running process holds the lock.
      ...(started.lockedUntil ? {
        lockedUntil: started.lockedUntil.toISOString(),
        message: `Für dieses Zertifikat läuft bereits eine Ausstellung/Erneuerung — ${lockedUntilText(started.lockedUntil)}. Danach erneut versuchen.`,
      } : {}),
    });
    return;
  }

  // v6: respond with the certificate (status RENEWING) like the other
  // endpoints; `message` is kept for older clients.
  const updated = await prisma.certificate.findUnique({ where: { id } });
  res.status(202).json({
    ...(updated ? safe(updated as unknown as Record<string, unknown>) : { id, status: 'RENEWING' }),
    message: 'Certificate renewal started',
  });
});

// ── POST /:id/activate-https ──────────────────────────────────────────────────
// Switches HTTPS (integrated HTTPS server, port 443) to this certificate — the
// same switch as PUT { https: true }. SMTP/IMAP/POP3 are not touched.
adminCertificatesRouter.post('/:id/activate-https', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  // 10.6: shared with the setup wizard (lib/acme-order.ts) — HTTPS only.
  const r = await activateHttpsCertificate(id, { actor: actorOf(req) });
  if (!r.ok) {
    if (r.reason === 'not-found') { res.status(404).json({ error: 'Certificate not found' }); return; }
    if (r.reason === 'no-pem') { res.status(400).json({ error: 'Certificate has no PEM data yet — wait for issuance to complete' }); return; }
    // v6: usability is decided by the PEM validity, not by the DB status
    res.status(400).json({ error: `Certificate is not currently valid (status "${r.status ?? ''}") — expired or not yet valid` });
    return;
  }
  res.json({
    message: 'Certificate activated for HTTPS (port 443). SMTP/IMAP/POP3 are switched separately.',
    certId: id,
  });
});

// ── POST /:id/activate-protocol ───────────────────────────────────────────────
// Switches SMTP, IMAP and POP3 to this certificate. Kept for API compatibility
// (CLI, older BCP); the same as PUT { services: ['SMTP','IMAP','POP3'] }.
adminCertificatesRouter.post('/:id/activate-protocol', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const r = await assignProtocolCert(id, { reason: 'activate-protocol', actor: actorOf(req) });
  if (!r.applied) {
    if (r.blocker === 'not-found') { res.status(404).json({ error: 'Certificate not found' }); return; }
    if (r.blocker === 'staging') { res.status(409).json(STAGING_NO_MAIL); return; }
    if (r.blocker === 'no-pem') { res.status(400).json({ error: 'Certificate has no PEM data yet' }); return; }
    // v6: usability is decided by the PEM validity, not by the DB status
    res.status(400).json({ error: 'Certificate is not currently valid — expired or not yet valid' });
    return;
  }
  log.info({ id }, 'Certificate activated for mail protocols (SMTP/IMAP/POP3)');
  res.json({
    message: 'Certificate activated for SMTP/IMAP/POP3 — servers reloading TLS',
    certId: id,
    services: [...MAIL_SERVICES],
  });
});

// ── DELETE /:id/activate-https ────────────────────────────────────────────────
// Switches HTTPS off for this certificate (PUT { https: false }): HTTPS goes to
// a usable trusted certificate covering the public host name (never this one),
// else to the self-signed default for it (10.9 — HTTPS always keeps a
// certificate). SMTP/IMAP/POP3 keep their certificates.
adminCertificatesRouter.delete('/:id/activate-https', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  await withProtocolSwitchLock(async () => {
    const cert = await prisma.certificate.findUnique({ where: { id }, select: { type: true, isActiveHttps: true, services: true } });
    if (!cert) { res.status(404).json({ error: 'Certificate not found' }); return; }
    if (cert.isActiveHttps && cert.type === 'SELF_SIGNED') { res.status(409).json(protocolCertRequired(['HTTPS'])); return; }
    let fb: FallbackResult | null = null;
    if (cert.isActiveHttps) {
      fb = await fallbackToSelfSignedHeld({
        reason: 'protocols-switched-off', actor: actorOf(req), excludeId: id, protocols: ['HTTPS'], preferTrusted: true,
      });
      if (!fb) await prisma.certificate.update({ where: { id }, data: { isActiveHttps: false } });
    }
    const services = (cert.services ?? []) as string[];
    if (services.includes(PENDING_HTTPS)) {
      await prisma.certificate.update({ where: { id }, data: { services: services.filter((s) => s !== PENDING_HTTPS) } });
    }
    await publishTlsReload('');

    log.info({ id, httpsCert: fb?.certName ?? null, kind: fb?.kind ?? null }, 'HTTPS switched off for this certificate — SMTP/IMAP/POP3 unchanged');
    const now = fb
      ? fb.kind === 'trusted-certificate'
        ? `the trusted certificate "${fb.certName}" serves HTTPS now`
        : `the self-signed default "${fb.certName}" serves HTTPS now`
      : 'HTTPS was not served by this certificate';
    res.json({
      message: `HTTPS switched off for this certificate (${now}). Mail protocols (SMTP/IMAP/POP3) are unchanged.`,
      ...fallbackOutcome(fb),
    });
  });
});

// ── DELETE /:id ───────────────────────────────────────────────────────────────
// Deletes a certificate; every protocol it served (SMTP / IMAP / POP3 / HTTPS)
// first goes to a usable trusted certificate covering the public host name,
// else to the self-signed default for it.
adminCertificatesRouter.delete('/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  try {
    await withProtocolSwitchLock(async () => {
      const cert = await prisma.certificate.findUnique({
        where:  { id },
        select: { isActiveHttps: true, isActiveProtocol: true, name: true, services: true },
      });
      if (!cert) { res.status(404).json({ error: 'Certificate not found' }); return; }

      // Handle side effects BEFORE deleting
      const held = mailServicesOf(cert.services as string[]);
      const protocols: CertProtocol[] = [
        ...(cert.isActiveProtocol ? (held.length > 0 ? held : [...MAIL_SERVICES]) : []),
        ...(cert.isActiveHttps ? ['HTTPS' as const] : []),
      ];
      let fb: FallbackResult | null = null;
      if (protocols.length > 0) {
        // 9.3: a visible self-signed default for the public host name, not an anonymous mail.localhost one
        fb = await fallbackToSelfSignedHeld({ reason: 'certificate-deleted', actor: actorOf(req), excludeId: id, protocols, preferTrusted: true });
        if (!fb && cert.isActiveHttps) await prisma.certificate.updateMany({ data: { isActiveHttps: false } });
      }

      await prisma.certificate.delete({ where: { id } });
      // v6: ALWAYS rebuild the HTTPS proxy SNI map after the row is gone — every
      // cert with a valid PEM is served, so deleting a non-default cert must drop
      // it as well (previously only the default cert triggered a reload, and the
      // reload ran before the delete).
      await publishTlsReload('');
      log.info({ id, name: cert.name, protocols, to: fb ? { id: fb.certId, name: fb.certName, kind: fb.kind } : null },
        'Certificate deleted — its protocols moved to another certificate');
      res.status(204).end();
    });
  } catch (err) {
    if (isProtocolSwitchBusy(err)) throw err;
    if (res.headersSent) return;
    // 10.9.6: 404 only when the row vanished meanwhile — any other failure is logged and a 500
    if ((err as { code?: string }).code === 'P2025') { res.status(404).json({ error: 'Certificate not found' }); return; }
    log.error({ err, id }, 'Certificate delete failed');
    res.status(500).json({ error: 'Certificate could not be deleted' });
  }
});

// 10.9 release review S1: a switch waited longer than the bounded wait for the
// protocol switch lock → 409 (the client retries), never a half-applied switch.
adminCertificatesRouter.use((err: unknown, _req: Request, res: Response, next: (e?: unknown) => void) => {
  if (isProtocolSwitchBusy(err) && !res.headersSent) { res.status(409).json(PROTOCOL_SWITCH_BUSY); return; }
  next(err);
});
