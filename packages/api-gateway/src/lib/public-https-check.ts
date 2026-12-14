/**
 * 10.8.2: HTTPS check of the PUBLIC endpoint — a real TLS handshake to the configured
 * public host name on port 443 (SNI = that name), with full chain validation against
 * the default trust store (Node's bundled roots + the system store), the host name and
 * the validity dates. It does not matter
 * who terminates TLS (the integrated HTTPS server, a reverse proxy, a Kubernetes
 * ingress): the check sees what clients see.
 *
 * Outcomes:
 *  - valid        — trusted chain, name matches, not expired → no warning;
 *  - invalid      — reachable, but the certificate is self-signed, for another name,
 *                   expired / not yet valid, or its chain is incomplete / untrusted
 *                   → warning with the reason and the presented certificate;
 *  - unverifiable — DNS, timeout, refused, handshake aborted (hairpin NAT, split DNS)
 *                   → no alarm, "could not be verified from the server".
 * `servedBy` tells whether the presented certificate is one of CoreMail's rows
 * (fingerprint) — 'upstream' = TLS is terminated in front of CoreMail.
 * 10.9: `front` (lib/proxy-detect.ts) names the front mode (standalone / terminated /
 * passthrough / unknown), the proxy and the hint; when a proxy terminates, the scheduled
 * check also sends one `GET /` over the same connection (Server / Via / cf-ray headers)
 * — same single target, no new outbound destination. httpsTerminatedByProxy() lets the
 * certificate code skip CoreMail's own HTTPS certificate (preselection, auto-assignment,
 * dashboard card, setup wizard); SMTP / IMAP / POP3 are never affected.
 *
 * No SSRF surface: the only target is ServerSettings.publicHostname, port 443 (the
 * `port` / `ca` options exist for the unit tests only and are not reachable through any
 * API). 10.9.9: the per-name check connects to an address of the name that is also an
 * address of the public host name (`connectHost`), so it only ever reaches this server. Short timeout; results are cached and refreshed in
 * the background (page loads never wait), after certificate / TLS reloads, when the
 * host name changes, and on "Jetzt prüfen" (POST /admin/certificates/https-check).
 *
 * The same result feeds the SSL/TLS page banner, the dashboard warning, the HTTPS
 * chip of the certificate list, the dashboard card "Zertifikat einrichten" and the
 * MAPI HTTPS warning of the protocol overview (httpsTrustVerdict).
 */
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { prisma } from '@coremail/storage';
import { createLogger, extractCertHostnames } from '@coremail/core';
import { describeCert, type ServedCert } from './served-cert.js';
import { isDefaultHostname } from './cert-lifecycle.js';
import { evidenceHeaders } from './acme-flow.js';
import {
  buildFrontHint, cnOf, currentDeployment, evidenceFromHttp, evidenceFromTls, fingerprintProxy, mergeEvidence,
  type Deployment, type FrontInfo, type HttpsProvidedBy, type ProxyEvidence,
} from './proxy-detect.js';

const log = createLogger('api:public-https');

export type PublicHttpsOutcome = 'valid' | 'invalid' | 'unverifiable';
export type PublicHttpsInvalidReason =
  | 'self-signed' | 'wrong-name' | 'expired' | 'not-yet-valid' | 'incomplete-chain' | 'untrusted-chain';
export type PublicHttpsUnverifiableReason = 'no-hostname' | 'dns' | 'timeout' | 'refused' | 'unreachable' | 'handshake';

export interface PublicHttpsResult {
  hostname: string;
  port: number;
  /** ISO time of the check. */
  checkedAt: string;
  outcome: PublicHttpsOutcome;
  reason: PublicHttpsInvalidReason | PublicHttpsUnverifiableReason | null;
  /** Low-level detail (TLS verification code / socket error code), for the tooltip and logs. */
  detail: string | null;
  /** The certificate the endpoint presented (null when no handshake happened). */
  peer: ServedCert | null;
  /** 'coremail' = one of CoreMail's certificate rows, 'upstream' = another one (TLS terminated in front), null = no handshake. */
  servedBy: 'coremail' | 'upstream' | null;
  /** The matching certificate row when servedBy = 'coremail'. */
  certId: string | null;
  certName: string | null;
  /**
   * 10.9: how HTTPS reaches clients (lib/proxy-detect.ts) — servedBy 'coremail' →
   * 'passthrough' when HTTPS_PROXY_PROTOCOL_FROM is set, else 'standalone'; 'upstream'
   * with a completed handshake → 'terminated' (proxy from the presented certificate and
   * the Server / Via / cf-ray headers of one GET / over the same connection); else 'unknown'.
   */
  front: FrontInfo;
}

export interface CheckOptions {
  hostname: string;
  /** Row fingerprints (sha256, colon hex as X509Certificate.fingerprint256) → row. */
  knownCerts?: ReadonlyMap<string, { id: string; name: string }>;
  timeoutMs?: number;
  now?: Date;
  /** Tests only: port of a local TLS server (production: always 443). */
  port?: number;
  /** Connect to this address instead of resolving the host name (tests; 10.9.9 per-name check: the verified address). */
  connectHost?: string;
  /** Tests only: additional trusted roots (throwaway CA). */
  ca?: string[];
  /**
   * 10.9: when a foreign certificate is presented (TLS terminated in front), send one
   * `GET /` over the same connection and record status, Server / Via / cf-ray /
   * Content-Type and a body snippet as proxy evidence (≤ 2 s, ≤ 4 KiB read). The
   * scheduled check sets it; the default (off) keeps a pure handshake.
   */
  httpProbe?: boolean;
  /** 10.9 tests: deployment for `front` (default: detected). */
  deployment?: Deployment;
  /** 10.9 tests: value of HTTPS_PROXY_PROTOCOL_FROM (default: the environment). */
  proxyProtocolFrom?: string | null;
}

// ── 10.9: front mode ─────────────────────────────────────────────────────────

type CheckCore = Omit<PublicHttpsResult, 'front'>;

/**
 * Pure: the front mode of a check result. Never 'terminated' without a completed
 * handshake that presented a certificate which is none of CoreMail's.
 */
export function frontOf(
  r: Pick<PublicHttpsResult, 'hostname' | 'outcome' | 'servedBy' | 'peer'>,
  o: { deployment?: Deployment; proxyProtocolFrom?: string | null; httpEvidence?: ProxyEvidence | null } = {},
): FrontInfo {
  const deployment = o.deployment ?? currentDeployment();
  const ppFrom = (o.proxyProtocolFrom === undefined ? process.env['HTTPS_PROXY_PROTOCOL_FROM'] : o.proxyProtocolFrom) ?? '';
  const handshaken = r.outcome !== 'unverifiable' && r.peer !== null;
  if (handshaken && r.servedBy === 'coremail') {
    if (ppFrom.trim()) {
      const proxy = o.httpEvidence ? fingerprintProxy(o.httpEvidence) : null;
      return { mode: 'passthrough', proxy, deployment, hint: buildFrontHint({ mode: 'passthrough', proxy }), evidence: o.httpEvidence ?? null };
    }
    return { mode: 'standalone', proxy: null, deployment, hint: buildFrontHint({ mode: 'standalone', proxy: null }), evidence: null };
  }
  if (handshaken && r.servedBy === 'upstream' && r.peer) {
    const issuerCn = cnOf(r.peer.issuer);
    const evidence = mergeEvidence(evidenceFromTls({ certCn: r.peer.commonName, issuerCn }), o.httpEvidence ?? null)!;
    const proxy = fingerprintProxy(evidence) ?? 'unknown';
    return {
      mode: 'terminated', proxy, deployment, evidence,
      hint: buildFrontHint({
        mode: 'terminated', proxy, server: evidence.server ?? null, issuer: issuerCn ?? r.peer.issuer,
        expiresAt: r.peer.validTo, hosts: [r.hostname],
      }),
    };
  }
  return { mode: 'unknown', proxy: null, deployment, hint: null, evidence: null };
}

/** The status line and headers (+ body start) of a raw HTTP/1.x answer → port-443 evidence; null when it is none. */
export function httpEvidenceOfRaw(raw: Buffer): ProxyEvidence | null {
  const text = raw.toString('latin1');
  const m = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(text);
  if (!m) return null;
  const end = text.indexOf('\r\n\r\n');
  const head = end >= 0 ? text.slice(0, end) : text;
  const headers: Record<string, string> = {};
  for (const line of head.split('\r\n').slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  let body = end >= 0 ? raw.subarray(Buffer.byteLength(text.slice(0, end + 4), 'latin1')).toString('utf8') : '';
  if (/chunked/i.test(headers['transfer-encoding'] ?? '')) body = body.replace(/^[0-9a-f]+(?:;[^\r\n]*)?\r\n/i, '');
  return evidenceFromHttp(443, { status: parseInt(m[1]!, 10), headers: evidenceHeaders(headers), body });
}

const UNVERIFIABLE_CODES: Record<string, PublicHttpsUnverifiableReason> = {
  ENOTFOUND: 'dns', EAI_AGAIN: 'dns', ENODATA: 'dns', ESERVFAIL: 'dns',
  ETIMEDOUT: 'timeout', ECONNREFUSED: 'refused',
  EHOSTUNREACH: 'unreachable', ENETUNREACH: 'unreachable', ECONNRESET: 'unreachable', EPIPE: 'unreachable',
  EADDRNOTAVAIL: 'unreachable',
};

/** Pure: TLS verification code (socket.authorizationError) → reason of an invalid certificate. */
export function invalidReasonOf(code: string | null, peer: ServedCert, now: Date = new Date()): PublicHttpsInvalidReason {
  if (code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || peer.selfSigned) return 'self-signed';
  if (code === 'CERT_HAS_EXPIRED' || peer.expired) return 'expired';
  if (code === 'CERT_NOT_YET_VALID' || new Date(peer.validFrom).getTime() > now.getTime()) return 'not-yet-valid';
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || !peer.hostnameMatch) return 'wrong-name';
  if (code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' || code === 'UNABLE_TO_GET_ISSUER_CERT') {
    return 'incomplete-chain';
  }
  return 'untrusted-chain';
}

/** Fingerprints of CoreMail's certificate rows (leaf of certPem). */
export function rowFingerprints(rows: ReadonlyArray<{ id: string; name: string; certPem: string | null }>): Map<string, { id: string; name: string }> {
  const out = new Map<string, { id: string; name: string }>();
  for (const r of rows) {
    if (!r.certPem) continue;
    try { out.set(new X509Certificate(r.certPem).fingerprint256, { id: r.id, name: r.name }); } catch { /* unparsable */ }
  }
  return out;
}

/** A host name worth checking: configured, with a dot, not a schema default (mail.local, localhost). */
export function checkableHostname(hostname: string | null | undefined): string | null {
  const h = (hostname ?? '').trim().toLowerCase().replace(/\.$/, '');
  return h && h.includes('.') && !isDefaultHostname(h) ? h : null;
}

/**
 * Trusted roots: Node's bundled roots plus the operating system's trust store
 * (tls.getCACertificates, Node ≥ 22.15) — an operator can add an internal CA to the
 * image's system store. NODE_EXTRA_CA_CERTS does not help here: Node ignores it for
 * the app's node binary, which carries the cap_net_bind_service file capability.
 * undefined = Node's default store (older Node).
 */
function trustedRoots(): string[] | undefined {
  const get = (tls as unknown as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  if (typeof get !== 'function') return undefined;
  try {
    return [...new Set([...get('default'), ...get('system')])];
  } catch {
    return undefined;
  }
}

/** One handshake to <hostname>:443 (SNI) — never throws. */
export function checkPublicHttps(o: CheckOptions): Promise<PublicHttpsResult> {
  const now = o.now ?? new Date();
  const port = o.port ?? 443;
  const base = { hostname: o.hostname, port, checkedAt: now.toISOString() };
  const empty = { peer: null, servedBy: null, certId: null, certName: null } as const;
  const frontOpts = {
    ...(o.deployment ? { deployment: o.deployment } : {}),
    ...(o.proxyProtocolFrom !== undefined ? { proxyProtocolFrom: o.proxyProtocolFrom } : {}),
  };
  return new Promise((resolve) => {
    let done = false;
    /** 10.9: set while the GET / probe runs — a socket error then ends the probe, not the check. */
    let onProbeEnd: (() => void) | null = null;
    const finish = (r: CheckCore, httpEvidence: ProxyEvidence | null = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ ...r, front: frontOf(r, { ...frontOpts, httpEvidence }) });
    };
    /** 10.9: one GET / over the established connection — proxy evidence, never fatal. */
    const probe = (r: CheckCore) => {
      clearTimeout(timer);
      let buf = Buffer.alloc(0);
      const end = () => {
        if (done) return;
        clearTimeout(probeTimer);
        finish(r, buf.length > 0 ? httpEvidenceOfRaw(buf) : null);
      };
      onProbeEnd = end;
      const probeTimer = setTimeout(end, Math.min(2_000, o.timeoutMs ?? 5_000));
      probeTimer.unref?.();
      sock.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        const headEnd = buf.indexOf('\r\n\r\n');
        if (buf.length >= 4_096 || (headEnd >= 0 && buf.length - headEnd - 4 >= 256)) end();
      });
      sock.once('end', end);
      sock.once('close', end);
      sock.write(`GET / HTTP/1.1\r\nHost: ${o.hostname}\r\nUser-Agent: CoreMail-front-check\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
    };
    const unverifiable = (reason: PublicHttpsUnverifiableReason, detail: string | null) =>
      finish({ ...base, ...empty, outcome: 'unverifiable', reason, detail });

    const sock = tls.connect({
      host: o.connectHost ?? o.hostname,
      port,
      servername: o.hostname,
      rejectUnauthorized: false,
      // 10.9.6: `authorized` judges the chain only (as in served-cert.ts) — describeCert
      // checks the name itself, so peer.chainTrusted is right for a certificate of another name.
      checkServerIdentity: () => undefined,
      ...(() => {
        const roots = trustedRoots();
        if (o.ca) return { ca: [...(roots ?? tls.rootCertificates), ...o.ca] };
        return roots ? { ca: roots } : {};
      })(),
      ALPNProtocols: ['http/1.1'],
    });
    const timer = setTimeout(() => unverifiable('timeout', `no TLS handshake within ${o.timeoutMs ?? 5_000} ms`), o.timeoutMs ?? 5_000);
    timer.unref?.();

    sock.once('secureConnect', () => {
      const raw = sock.getPeerCertificate(false)?.raw;
      if (!raw) { unverifiable('handshake', 'no certificate presented'); return; }
      let peer: ServedCert;
      try {
        peer = describeCert(raw, o.hostname, sock.authorized, sock.authorized ? null : String(sock.authorizationError ?? 'UNTRUSTED'), now);
      } catch (err) {
        unverifiable('handshake', err instanceof Error ? err.message : String(err));
        return;
      }
      const row = o.knownCerts?.get(peer.fingerprint256) ?? null;
      const served = { peer, servedBy: row ? 'coremail' as const : 'upstream' as const, certId: row?.id ?? null, certName: row?.name ?? null };
      // Chain error, else ERR_TLS_CERT_ALTNAME_INVALID for another name (describeCert);
      // the date / name re-checks guard against a cached session without verification.
      const authError = peer.trustError;
      const result: CheckCore = !authError && peer.hostnameMatch && !peer.expired && new Date(peer.validFrom).getTime() <= now.getTime()
        ? { ...base, ...served, outcome: 'valid', reason: null, detail: null }
        : { ...base, ...served, outcome: 'invalid', reason: invalidReasonOf(authError, peer, now), detail: authError };
      // The probe's Host header is the checked name only — never anything but a plain host name.
      if (o.httpProbe && served.servedBy === 'upstream' && /^[a-z0-9.-]{1,253}$/i.test(o.hostname)) { probe(result); return; }
      finish(result);
    });
    sock.on('error', (err: NodeJS.ErrnoException) => {
      if (onProbeEnd) { onProbeEnd(); return; }
      const code = err.code ?? '';
      const reason = UNVERIFIABLE_CODES[code] ?? 'handshake';
      unverifiable(reason, code || err.message);
    });
  });
}

// ── cache + background refresh ───────────────────────────────────────────────

/** A valid / invalid result is re-checked after 6 h, an unverifiable one after 15 min. */
const FRESH_MS = 6 * 60 * 60_000;
const RETRY_MS = 15 * 60_000;
/** "Jetzt prüfen" faster than this returns the running / last check. */
const MIN_INTERVAL_MS = 5_000;

interface CacheState {
  result: PublicHttpsResult | null;
  /** servedBy of the last check that completed a handshake — "the integrated server is the public endpoint". */
  lastServedBy: 'coremail' | 'upstream' | null;
  inflight: Promise<PublicHttpsResult> | null;
  recheckTimer: NodeJS.Timeout | null;
}
const cache: CacheState = { result: null, lastServedBy: null, inflight: null, recheckTimer: null };
/** Background refreshes only in the running api-gateway (startPublicHttpsChecks) — never from unit tests. */
let autoRefresh = false;
/**
 * What the integrated HTTPS server currently serves (set by tls-proxy.ts after each
 * reload) — includes the in-memory self-signed replacement, which is no database row,
 * so a presented replacement certificate is not mistaken for an upstream proxy.
 */
let integratedCerts = new Map<string, { id: string; name: string }>();

/** tls-proxy.ts: the certificates the integrated HTTPS server serves now (empty: not listening). */
export function setIntegratedServedCerts(certs: ReadonlyArray<{ id: string; name: string; certPem: string }>): void {
  integratedCerts = rowFingerprints(certs);
}

/** Test seam: replaces the handshake (globalThis.__publicHttpsCheck). */
type CheckFn = (o: CheckOptions) => Promise<PublicHttpsResult>;
const checkFn = (): CheckFn => (globalThis as { __publicHttpsCheck?: CheckFn }).__publicHttpsCheck ?? checkPublicHttps;

function timeoutMs(): number {
  const v = parseInt(process.env['PUBLIC_HTTPS_CHECK_TIMEOUT_MS'] ?? '5000', 10);
  return Math.min(Math.max(Number.isFinite(v) ? v : 5_000, 1_000), 15_000);
}

async function runCheck(): Promise<PublicHttpsResult> {
  const [settings, rows] = await Promise.all([
    prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { publicHostname: true } }).catch(() => null),
    prisma.certificate.findMany({ select: { id: true, name: true, certPem: true } }).catch(() => []),
  ]);
  const raw = (settings?.publicHostname ?? '').trim().toLowerCase();
  const hostname = checkableHostname(raw);
  if (!hostname) {
    const core: CheckCore = {
      hostname: raw || 'localhost', port: 443, checkedAt: new Date().toISOString(), outcome: 'unverifiable',
      reason: 'no-hostname', detail: null, peer: null, servedBy: null, certId: null, certName: null,
    };
    return { ...core, front: frontOf(core) };
  }
  const knownCerts = new Map([...integratedCerts, ...rowFingerprints(rows ?? [])]);
  const checked = await checkFn()({ hostname, knownCerts, timeoutMs: timeoutMs(), httpProbe: true });
  // A replaced check (test seam) may return no `front` — recomputed from the result then.
  const r: PublicHttpsResult = checked.front ? checked : { ...checked, front: frontOf(checked) };
  if (r.outcome === 'invalid') {
    log.warn({ hostname, reason: r.reason, detail: r.detail, servedBy: r.servedBy, subject: r.peer?.subject, issuer: r.peer?.issuer },
      'Public HTTPS endpoint presents an invalid certificate');
  } else {
    log.info({ hostname, outcome: r.outcome, reason: r.reason, servedBy: r.servedBy, front: r.front.mode, proxy: r.front.proxy }, 'Public HTTPS endpoint checked');
  }
  return r;
}

// ── 10.9.9: every HTTPS host name of the mail domains ────────────────────────

/** At most this many names are handshaken per run; longer lists are checked in turns over several runs. */
export const MAX_HTTPS_NAMES = 100;

/**
 * Pure: the HTTPS names to check besides the public host name — autodiscover.<domain>
 * of every mail domain, and every concrete name (no wildcard) of a certificate served
 * on HTTPS (the HTTPS default or switched on for HTTPS) that is a mail domain or lies
 * under one. Sorted, without duplicates and the public host name.
 */
export function httpsCheckNames(
  domains: readonly string[],
  certs: ReadonlyArray<{ certPem: string | null; isActiveHttps: boolean; sniDisabled?: readonly string[] | null }>,
  publicHostname: string,
): string[] {
  const doms = domains.map((d) => d.trim().toLowerCase()).filter(Boolean);
  const under = (n: string) => doms.some((d) => n === d || n.endsWith(`.${d}`));
  const out = new Set(doms.map((d) => `autodiscover.${d}`));
  for (const c of certs) {
    if (!c.certPem || (!c.isActiveHttps && (c.sniDisabled ?? []).includes('HTTPS'))) continue;
    for (const n of extractCertHostnames(c.certPem)) if (!n.includes('*') && under(n)) out.add(n);
  }
  out.delete(publicHostname.trim().toLowerCase());
  return [...out].sort();
}

const names = {
  /** Last result per name (names no longer listed are dropped). */
  results: new Map<string, PublicHttpsResult>(),
  /** Rotation: where the next run continues in the sorted name list. */
  offset: 0,
  total: 0,
  lastRun: 0,
  inflight: null as Promise<PublicHttpsResult[]> | null,
};
let nameResolver: Resolver | null = null;

/** IPv4 addresses of a name (empty when it has none / on errors). Test seam: globalThis.__httpsNameResolve4. */
async function resolve4(name: string): Promise<string[]> {
  const seam = (globalThis as { __httpsNameResolve4?: (n: string) => Promise<string[]> }).__httpsNameResolve4;
  if (seam) return seam(name).catch(() => []);
  nameResolver ??= new Resolver({ timeout: 2_000, tries: 1 });
  return nameResolver.resolve4(name).catch(() => []);
}

/**
 * Handshakes every name of httpsCheckNames whose A record shares an address with the
 * public host name (a name pointing elsewhere is not this server's business), 4 at a time.
 */
async function runNameChecks(): Promise<PublicHttpsResult[]> {
  const [settings, domains, rows] = await Promise.all([
    prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { publicHostname: true } }).catch(() => null),
    prisma.domain.findMany({ select: { name: true } }).catch(() => []),
    prisma.certificate.findMany({ select: { id: true, name: true, certPem: true, isActiveHttps: true, sniDisabled: true } }).catch(() => []),
  ]);
  const hostname = checkableHostname((settings?.publicHostname ?? '').trim().toLowerCase());
  if (!hostname) return [];
  const own = await resolve4(hostname);
  if (own.length === 0) return [];
  const all = httpsCheckNames((domains ?? []).map((d) => d.name), rows ?? [], hostname);
  for (const n of names.results.keys()) if (!all.includes(n)) names.results.delete(n);
  names.total = all.length;
  if (names.offset >= all.length) names.offset = 0;
  const list = [...all, ...all].slice(names.offset, names.offset + Math.min(MAX_HTTPS_NAMES, all.length));
  names.offset += list.length;
  const knownCerts = new Map([...integratedCerts, ...rowFingerprints(rows ?? [])]);
  const out: PublicHttpsResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const name = list[next++]!;
      const here = (await resolve4(name)).find((ip) => own.includes(ip));
      if (!here) { names.results.delete(name); continue; }
      // connect to the address just checked (no second lookup: no rebinding, no AAAA elsewhere); SNI stays the name
      const r = await checkFn()({ hostname: name, knownCerts, timeoutMs: timeoutMs(), connectHost: here }).catch(() => null);
      if (r) out.push(r.front ? r : { ...r, front: frontOf(r) });
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  const bad = out.filter((r) => r.outcome === 'invalid');
  if (bad.length > 0) log.warn({ names: bad.map((r) => ({ name: r.hostname, reason: r.reason })) }, 'HTTPS host names present an invalid certificate');
  for (const r of out) names.results.set(r.hostname, r);
  return httpsNameResults();
}

/** Runs the per-name check now (concurrent callers share one run; not more than once a minute). */
export function refreshHttpsNameChecks(): Promise<PublicHttpsResult[]> {
  if (names.inflight) return names.inflight;
  if (Date.now() - names.lastRun < 60_000) return Promise.resolve(httpsNameResults());
  names.lastRun = Date.now();
  names.inflight = runNameChecks()
    .catch(() => httpsNameResults())
    .finally(() => { names.inflight = null; });
  return names.inflight;
}

/** The last result per name, sorted (never waits). */
export function httpsNameResults(): PublicHttpsResult[] {
  return [...names.results.values()].sort((a, b) => a.hostname.localeCompare(b.hostname));
}

/** How many HTTPS names the mail domains have (more than MAX_HTTPS_NAMES are checked in turns). */
export function httpsNameTotal(): number {
  return names.total;
}

/** Runs the check now (concurrent callers share one run; a run younger than 5 s is reused). */
export function refreshPublicHttpsCheck(): Promise<PublicHttpsResult> {
  if (cache.inflight) return cache.inflight;
  if (cache.result && Date.now() - Date.parse(cache.result.checkedAt) < MIN_INTERVAL_MS) return Promise.resolve(cache.result);
  // 10.9.9: the names of the mail domains are checked alongside (background, never awaited)
  if (autoRefresh) void refreshHttpsNameChecks();
  const run = runCheck().then((r) => {
    cache.result = r;
    if (r.servedBy) cache.lastServedBy = r.servedBy;
    return r;
  }).finally(() => { cache.inflight = null; });
  cache.inflight = run;
  return run;
}

/**
 * The last result for `hostname` without waiting (null: not checked yet / another
 * host name); starts a background refresh when it is missing or stale.
 */
export function publicHttpsSnapshot(hostname: string): { result: PublicHttpsResult | null; integratedIsPublic: boolean } {
  const h = hostname.trim().toLowerCase();
  const r = cache.result && cache.result.hostname === h ? cache.result : null;
  const age = r ? Date.now() - Date.parse(r.checkedAt) : Infinity;
  if (autoRefresh && (!r || age > (r.outcome === 'unverifiable' ? RETRY_MS : FRESH_MS))) void refreshPublicHttpsCheck().catch(() => undefined);
  return { result: r, integratedIsPublic: r ? (r.servedBy ?? cache.lastServedBy) === 'coremail' : cache.lastServedBy === 'coremail' };
}

/** Re-check shortly after a certificate / TLS / host name change (debounced). */
export function schedulePublicHttpsRecheck(delayMs = 3_000): void {
  if (!autoRefresh) return;
  if (cache.recheckTimer) clearTimeout(cache.recheckTimer);
  cache.recheckTimer = setTimeout(() => {
    cache.recheckTimer = null;
    cache.result = null; // the next snapshot must not show the outdated state
    void refreshPublicHttpsCheck().catch(() => undefined);
  }, delayMs);
  cache.recheckTimer.unref?.();
}

/** Periodic check (api-gateway start): first after `firstMs`, then every 6 h. */
export function startPublicHttpsChecks(firstMs = 15_000): void {
  autoRefresh = true;
  const first = setTimeout(() => { void refreshPublicHttpsCheck().catch(() => undefined); }, firstMs);
  first.unref?.();
  const every = setInterval(() => { void refreshPublicHttpsCheck().catch(() => undefined); }, FRESH_MS);
  every.unref?.();
}

/** Tests: forget the cached state. */
export function resetPublicHttpsCache(): void {
  if (cache.recheckTimer) clearTimeout(cache.recheckTimer);
  Object.assign(cache, { result: null, lastServedBy: null, inflight: null, recheckTimer: null });
  Object.assign(names, { results: new Map(), offset: 0, total: 0, lastRun: 0, inflight: null });
  autoRefresh = false;
}

/** Tests: put a result into the cache (as if a check had run); a missing `front` is derived (frontOf). */
export function setPublicHttpsResultForTests(
  r: (CheckCore & { front?: FrontInfo }) | null, lastServedBy: 'coremail' | 'upstream' | null = r?.servedBy ?? null,
): void {
  cache.result = r ? { ...r, front: r.front ?? frontOf(r) } : null;
  cache.lastServedBy = lastServedBy;
}

// ── 10.9: HTTPS terminated in front of CoreMail ──────────────────────────────

/** The front mode of the last check (null: not checked yet). Does not start a check. */
export function publicHttpsFront(): FrontInfo | null {
  return cache.result?.front ?? null;
}

/**
 * From the cached check: a proxy terminates HTTPS in front of CoreMail — the last check
 * completed a handshake (valid or invalid certificate) and that certificate is none of
 * CoreMail's. Then CoreMail's own HTTPS certificate never reaches a client: no HTTPS
 * preselection, no automatic HTTPS assignment, no "Zertifikat einrichten" card. False in
 * standalone / passthrough / unknown (and before the first check).
 */
export function httpsTerminatedByProxy(): boolean {
  const r = cache.result;
  return !!r && r.front.mode === 'terminated' && (r.outcome === 'valid' || r.outcome === 'invalid');
}

/** Who provides HTTPS when terminated (httpsTerminatedByProxy), else null. */
export function httpsProvidedBy(): HttpsProvidedBy | null {
  const r = cache.result;
  if (!r || !httpsTerminatedByProxy()) return null;
  return {
    proxy: r.front.proxy ?? 'unknown',
    issuer: r.peer ? cnOf(r.peer.issuer) ?? r.peer.issuer : null,
    expiresAt: r.peer?.validTo ?? null,
  };
}

// ── what the BCP and the overview make of it ─────────────────────────────────

export type HttpsTrust = 'ok' | 'problem' | 'unknown';

/**
 * Pure: is HTTPS for the public host name trustworthy?
 *  - the public check decides when it reached the endpoint (valid / invalid);
 *  - unverifiable: the in-process view (the certificate the integrated server serves)
 *    counts only when the integrated server is demonstrably the public endpoint (an
 *    earlier handshake presented one of CoreMail's certificates), else 'unknown';
 *  - not checked yet (the first check runs ~15 s after the start): the in-process view,
 *    as before 10.8.2.
 */
export function httpsTrustVerdict(
  publicResult: Pick<PublicHttpsResult, 'outcome'> | null,
  integratedIsPublic: boolean,
  inProcess: { listening: boolean; trusted: boolean },
): HttpsTrust {
  if (publicResult?.outcome === 'valid') return 'ok';
  if (publicResult?.outcome === 'invalid') return 'problem';
  if (publicResult && !integratedIsPublic) return 'unknown';
  return inProcess.listening && inProcess.trusted ? 'ok' : 'problem';
}

/** What the HTTPS warning tells the admin to do (topology-fitting). */
export type HttpsFixHint =
  /** TLS is terminated in front of CoreMail (reverse proxy / ingress): fix the certificate there. */
  | 'upstream'
  /** A trusted certificate for the name exists but is not switched on for HTTPS. */
  | 'switch-on'
  /** The certificate switched on for HTTPS covers the name but is not presented yet (reload pending). */
  | 'not-served-yet'
  /** The presented certificate IS the trusted-looking one for the name, and it is invalid (chain, dates): replace it. */
  | 'replace'
  /** No trusted certificate for the name exists. */
  | 'order';

/**
 * Pure: the hint for a problem; `suggested` = the trusted certificate covering the name,
 * if any; `presentedCertId` = the row the endpoint presented (null: none / unknown).
 */
export function httpsFixHint(
  servedBy: 'coremail' | 'upstream' | null,
  suggested: { id: string; isActiveHttps: boolean } | null,
  presentedCertId: string | null = null,
): HttpsFixHint {
  if (servedBy === 'upstream') return 'upstream';
  if (!suggested) return 'order';
  if (presentedCertId !== null && presentedCertId === suggested.id) return 'replace';
  return suggested.isActiveHttps ? 'not-served-yet' : 'switch-on';
}
