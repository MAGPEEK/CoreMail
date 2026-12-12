/**
 * 10.9: what stands in front of CoreMail — deployment, reverse-proxy fingerprint
 * and the dynamic hints the BCP renders (pure; no network, no database).
 *
 * CoreMail runs in three front modes:
 *  - standalone   CoreMail itself answers 80/443 and obtains every certificate
 *                 (HTTPS included) over Let's Encrypt HTTP-01 on its own port 80;
 *  - terminated   a reverse proxy (Traefik, ingress-nginx, nginx, Caddy, HAProxy,
 *                 Cloudflare, …) terminates HTTPS in front of CoreMail — CoreMail's
 *                 own HTTPS certificate never reaches a client;
 *  - passthrough  a proxy passes TLS through (PROXY protocol, HTTPS_PROXY_PROTOCOL_FROM)
 *                 — clients see CoreMail's own certificate.
 *
 * ── API contract (consumed by the admin panel; the server never sends a finished
 *    German sentence — every hint is an i18n template key plus parameters) ─────────
 *
 * Types: ProxyKind, Deployment, FrontMode, ProxyEvidence, ProxyHint, FrontInfo,
 * HttpsProvidedBy (below).
 *
 * Where they appear:
 *  - POST /api/v1/admin/certificates/preflight and POST /api/v1/setup/certificate/preflight
 *    (PreflightReport, lib/acme-preflight.ts):
 *      report.deployment: Deployment
 *      report.hints: ProxyHint[]            grouped over all domains (proxy.not_forwarding,
 *                                           standalone.port80_unreachable)
 *      domains[].checks[id='public'] gains optional
 *        proxy?: ProxyKind, evidence?: ProxyEvidence (port 80), evidence443?: ProxyEvidence
 *        (TLS default certificate on 443 of the same name), hint?: ProxyHint (this domain only)
 *  - GET /api/v1/admin/certificates/served:  publicHttps.front: FrontInfo (cached check) and
 *      top-level `front: FrontInfo | null` (same, with front.https_assigned_but_proxy_answers
 *      when an admin assigned HTTPS to a CoreMail certificate while a proxy terminates)
 *  - POST /api/v1/admin/certificates/https-check: PublicHttpsResult incl. `front: FrontInfo`
 *      (hint as in /served)
 *  - GET /api/v1/admin/certificates: the row holding HTTPS (isActiveHttps: true) carries
 *      `front: FrontInfo | null` (other rows: no `front` property; the response stays an array)
 *  - GET /api/v1/admin/certificates/acme-suggestions: `httpsProvidedBy: HttpsProvidedBy | null`
 *      (preselectServices then lacks 'HTTPS')
 *  - GET /api/v1/admin/setup-state: `httpsProvidedBy: HttpsProvidedBy | null` (certificateCard
 *      is false while it is set)
 *  - GET /api/v1/setup/certificate/status: `httpsProvidedBy: HttpsProvidedBy | null` (the
 *      wizard then does not switch HTTPS to the setup certificate)
 *
 * Hint keys and parameters (optional parameters are omitted, never null):
 *  - proxy.not_forwarding          { proxy: ProxyKind, deployment: Deployment, hosts: string[],
 *                                    check: 'http-01' | 'https', fix: ProxyFix,
 *                                    server?: string, status?: number, certCn?: string }
 *      fix: helm_extra_hosts      traefik / ingress-nginx in kubernetes (name into ingress.extraHosts)
 *           traefik_router_rule   traefik elsewhere (Host(`…`) router rule / label traefik.http.routers.<name>.rule)
 *           nginx_server_name     nginx (and ingress-nginx outside kubernetes): server_name + proxy_pass
 *           caddy_site_block      caddy: a site block for the name with reverse_proxy
 *           haproxy_backend       haproxy: frontend acl + use_backend for the name
 *           cloudflare_dns_only   cloudflare: DNS record to "DNS only" (mail protocols do not pass Cloudflare)
 *           generic_server_header unknown: the web server named by the Server header must forward the name
 *  - standalone.port80_unreachable { hosts: string[], deployment: Deployment, check: 'http-01', fix: Port80Fix }
 *      fix: nat_port80 (bare: router / NAT / firewall port 80 → CoreMail),
 *           publish_port80 (docker / synology: compose ports "80:80"),
 *           service_port80 (kubernetes: mailService ports.http / LoadBalancer)
 *  - front.standalone              {}
 *  - front.terminated              { proxy: ProxyKind, issuer: string, expiresAt: string, hosts: string[], server?: string }
 *  - front.passthrough             { proxy?: ProxyKind }
 *  - front.https_assigned_but_proxy_answers { proxy: ProxyKind, certName: string }
 */
import { existsSync } from 'node:fs';

export type ProxyKind = 'traefik' | 'ingress-nginx' | 'nginx' | 'caddy' | 'haproxy' | 'cloudflare' | 'unknown';
export type Deployment = 'kubernetes' | 'docker' | 'synology' | 'bare';
export type FrontMode = 'standalone' | 'terminated' | 'passthrough' | 'unknown';
export type ProxyCheck = 'http-01' | 'https';

export const PROXY_KINDS: readonly ProxyKind[] = ['traefik', 'ingress-nginx', 'nginx', 'caddy', 'haproxy', 'cloudflare', 'unknown'];
export const DEPLOYMENTS: readonly Deployment[] = ['kubernetes', 'docker', 'synology', 'bare'];

/**
 * One recorded answer on port 80 (HTTP) or 443 (TLS handshake and/or HTTP over TLS).
 * Every string is sanitised (printable ASCII, whitespace collapsed, ≤ 120 chars);
 * a redirect target (Location) is never recorded, a 3xx answer carries no body snippet.
 */
export interface ProxyEvidence {
  port: 80 | 443;
  /** HTTP status of the answer. */
  status?: number;
  /** Server header (null: the answer had none). */
  server?: string | null;
  /** Subject CN of the certificate presented on 443. */
  certCn?: string | null;
  /** Issuer CN of that certificate. */
  issuerCn?: string | null;
  /** Start of the body, HTML tags and URLs removed. */
  bodySnippet?: string | null;
  /** The answer carried a cf-ray header (Cloudflare). */
  cfRay?: boolean;
  /** Content-Type header. */
  contentType?: string | null;
  /** Via header. */
  via?: string | null;
  /**
   * true: the answer carries CoreMail's own security headers (it reached a CoreMail);
   * false: headers were recorded and they are not CoreMail's; absent: no headers recorded.
   */
  coremail?: boolean;
}

export type ProxyHintKey =
  | 'proxy.not_forwarding'
  | 'standalone.port80_unreachable'
  | 'front.standalone'
  | 'front.terminated'
  | 'front.passthrough'
  | 'front.https_assigned_but_proxy_answers';

export type HintParam = string | number | boolean | string[];

/** An i18n template key plus its parameters — rendered by the admin panel. */
export interface ProxyHint { key: ProxyHintKey; params: Record<string, HintParam> }

export type ProxyFix =
  | 'helm_extra_hosts' | 'traefik_router_rule' | 'nginx_server_name' | 'caddy_site_block'
  | 'haproxy_backend' | 'cloudflare_dns_only' | 'generic_server_header';
export type Port80Fix = 'nat_port80' | 'publish_port80' | 'service_port80';

/** How HTTPS reaches clients (PublicHttpsResult.front, the certificates API). */
export interface FrontInfo {
  mode: FrontMode;
  /** The proxy in front (terminated / passthrough when recognisable), else null. */
  proxy: ProxyKind | null;
  deployment: Deployment;
  hint: ProxyHint | null;
  /** What the decision is based on (port 443), null in standalone / unknown. */
  evidence: ProxyEvidence | null;
}

/** HTTPS is terminated by a proxy: who, and the certificate it presents. */
export interface HttpsProvidedBy {
  proxy: ProxyKind;
  /** Issuer CN (else the full issuer) of the presented certificate. */
  issuer: string | null;
  /** ISO end of validity of the presented certificate. */
  expiresAt: string | null;
}

// ── deployment ────────────────────────────────────────────────────────────────

/**
 * Where CoreMail runs. An explicit COREMAIL_DEPLOYMENT (kubernetes | docker | synology |
 * bare) wins; else KUBERNETES_SERVICE_HOST → kubernetes, /.dockerenv → docker, else bare.
 * (The Synology compose file sets COREMAIL_DEPLOYMENT=synology.)
 */
export function detectDeployment(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fsExists: (path: string) => boolean = existsSync,
): Deployment {
  const explicit = (env['COREMAIL_DEPLOYMENT'] ?? '').trim().toLowerCase();
  if ((DEPLOYMENTS as readonly string[]).includes(explicit)) return explicit as Deployment;
  if ((env['KUBERNETES_SERVICE_HOST'] ?? '').trim()) return 'kubernetes';
  try {
    if (fsExists('/.dockerenv')) return 'docker';
  } catch { /* not readable → bare */ }
  return 'bare';
}

let deploymentCache: Deployment | null = null;

/** detectDeployment() of this process, cached. */
export function currentDeployment(): Deployment {
  if (!deploymentCache) deploymentCache = detectDeployment();
  return deploymentCache;
}

/** Tests: fix the cached deployment (null: detect again). */
export function setDeploymentForTests(d: Deployment | null): void {
  deploymentCache = d;
}

// ── evidence ──────────────────────────────────────────────────────────────────

/** Printable ASCII only, whitespace collapsed, ≤ max chars; empty → null. */
export function sanitizeSnippet(s: string | null | undefined, max = 120): string | null {
  if (typeof s !== 'string') return null;
  const out = s.replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
  return out || null;
}

/** Body → snippet: first 200 bytes, tags and URLs removed (a redirect target is never echoed). */
export function bodySnippetOf(body: string | null | undefined): string | null {
  if (typeof body !== 'string') return null;
  const head = Buffer.from(body, 'utf8').subarray(0, 200).toString('utf8');
  return sanitizeSnippet(head.replace(/<[^>]*>?/g, ' ').replace(/\b(?:https?|ftp):\/\/\S*/gi, ' ').replace(/\bwww\.\S+/gi, ' '));
}

/** CoreMail's own answers carry its helmet CSP (middleware/security.ts). */
function isCoreMailAnswer(h: Readonly<Record<string, string | undefined>>): boolean {
  const csp = (h['content-security-policy'] ?? '').toLowerCase();
  return csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'");
}

function lowerHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  return out;
}

/** Evidence of one HTTP answer; `headers` absent = not recorded (no CoreMail / foreign decision). */
export function evidenceFromHttp(
  port: 80 | 443,
  res: { status: number; headers?: Readonly<Record<string, string | string[] | undefined>> | null; body?: string | null },
): ProxyEvidence {
  const ev: ProxyEvidence = { port, status: res.status };
  ev.bodySnippet = res.status >= 300 && res.status < 400 ? null : bodySnippetOf(res.body);
  if (res.headers) {
    const h = lowerHeaders(res.headers);
    ev.server = sanitizeSnippet(h['server']);
    ev.contentType = sanitizeSnippet(h['content-type']);
    ev.via = sanitizeSnippet(h['via']);
    ev.cfRay = !!(h['cf-ray'] ?? '').trim();
    ev.coremail = isCoreMailAnswer(h);
  }
  return ev;
}

/** Evidence of the certificate presented on 443. */
export function evidenceFromTls(peer: { certCn?: string | null; issuerCn?: string | null }): ProxyEvidence {
  return { port: 443, certCn: sanitizeSnippet(peer.certCn), issuerCn: sanitizeSnippet(peer.issuerCn) };
}

/** Two recordings of the same port → one (a value of `b` fills what `a` lacks). */
export function mergeEvidence(a: ProxyEvidence | null, b: ProxyEvidence | null): ProxyEvidence | null {
  if (!a) return b;
  if (!b) return a;
  const out: ProxyEvidence = { ...a };
  for (const [k, v] of Object.entries(b) as Array<[keyof ProxyEvidence, unknown]>) {
    if (v !== undefined && (out[k] === undefined || out[k] === null)) (out as unknown as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** CN=… of a distinguished name ("C=US, O=Let's Encrypt, CN=R11" / multi-line). */
export function cnOf(dn: string | null | undefined): string | null {
  return /(?:^|\n|,\s*)CN=([^,\n]+)/i.exec(dn ?? '')?.[1]?.trim() ?? null;
}

// ── fingerprint ───────────────────────────────────────────────────────────────

const TRAEFIK_CERT = 'traefik default cert';
const INGRESS_NGINX_CERT = 'kubernetes ingress controller fake certificate';
const HAPROXY_BODY = /no server is available to handle this request|the server didn't respond in time|the server returned an invalid or incomplete response/i;

/**
 * The proxy that produced these recordings, or null: no recording of a foreign
 * server (CoreMail answered directly, or nothing answered). CoreMail's own answer
 * (no Server header, its CSP, "Not found") never matches a proxy; a CoreMail answer
 * relayed by a proxy is attributed to that proxy (its Server header / certificate).
 */
export function fingerprintProxy(evidence: ProxyEvidence | readonly ProxyEvidence[] | null | undefined): ProxyKind | null {
  const list = (Array.isArray(evidence) ? evidence : evidence ? [evidence] : []) as readonly ProxyEvidence[];
  if (list.length === 0) return null;
  const servers = list.map((e) => (e.server ?? '').toLowerCase()).filter(Boolean);
  const vias = list.map((e) => (e.via ?? '').toLowerCase()).filter(Boolean);
  const certs = list.map((e) => (e.certCn ?? '').toLowerCase()).filter(Boolean);
  const bodies = list.map((e) => (e.bodySnippet ?? '').trim()).filter(Boolean);
  const hasServer = (re: RegExp) => servers.some((s) => re.test(s));
  const hasBody = (re: RegExp) => bodies.some((b) => re.test(b));

  if (list.some((e) => e.cfRay) || hasServer(/^cloudflare/)) return 'cloudflare';
  if (certs.includes(TRAEFIK_CERT)) return 'traefik';
  if (certs.includes(INGRESS_NGINX_CERT) || hasBody(/default backend - 404/i)) return 'ingress-nginx';
  // Traefik's own 404: "404 page not found", text/plain, no Server header (Go net/http)
  if (list.some((e) => !e.server && e.coremail !== true && /^404 page not found$/i.test((e.bodySnippet ?? '').trim())
    && (e.contentType === undefined || /^text\/plain/i.test(e.contentType ?? '')))) return 'traefik';
  if (hasServer(/^caddy/) || vias.some((v) => v.includes('caddy'))) return 'caddy';
  if (hasServer(/haproxy/) || hasBody(HAPROXY_BODY)) return 'haproxy';
  if (hasServer(/^(nginx|openresty)/) || hasBody(/^(?:\d{3} [a-z -]+ )+nginx(?:\/[\d.]+)?$/i)) return 'nginx';
  if (hasServer(/traefik/) || vias.some((v) => v.includes('traefik'))) return 'traefik';
  if (servers.length > 0 || vias.length > 0) return 'unknown';
  if (list.some((e) => e.coremail === false && e.status !== undefined)) return 'unknown';
  return null;
}

/** English name for messages and logs (the BCP renders its own text from the key). */
export function proxyLabel(kind: ProxyKind): string {
  switch (kind) {
    case 'traefik': return 'Traefik';
    case 'ingress-nginx': return 'ingress-nginx';
    case 'nginx': return 'nginx';
    case 'caddy': return 'Caddy';
    case 'haproxy': return 'HAProxy';
    case 'cloudflare': return 'Cloudflare';
    default: return 'another web server';
  }
}

// ── hints ─────────────────────────────────────────────────────────────────────

/** Fix sub-key of proxy.not_forwarding: by proxy × deployment. */
export function proxyFix(proxy: ProxyKind, deployment: Deployment): ProxyFix {
  switch (proxy) {
    case 'traefik': return deployment === 'kubernetes' ? 'helm_extra_hosts' : 'traefik_router_rule';
    case 'ingress-nginx': return deployment === 'kubernetes' ? 'helm_extra_hosts' : 'nginx_server_name';
    case 'nginx': return 'nginx_server_name';
    case 'caddy': return 'caddy_site_block';
    case 'haproxy': return 'haproxy_backend';
    case 'cloudflare': return 'cloudflare_dns_only';
    default: return 'generic_server_header';
  }
}

/** Fix sub-key of standalone.port80_unreachable: by deployment. */
export function port80Fix(deployment: Deployment): Port80Fix {
  if (deployment === 'kubernetes') return 'service_port80';
  if (deployment === 'docker' || deployment === 'synology') return 'publish_port80';
  return 'nat_port80';
}

/** One failing name of a check (Let's Encrypt HTTP-01 on port 80 or HTTPS on 443). */
export interface ProxyFinding {
  host: string;
  check: ProxyCheck;
  /** fingerprintProxy of the recordings; null = no foreign server recognised. */
  proxy: ProxyKind | null;
  evidence?: ProxyEvidence | null;
  /** Nothing answered (timeout, refused, unreachable) — not a private-address skip. */
  unreachable?: boolean;
}

/**
 * The hints for failing names, grouped per (proxy, check) so that several names are
 * listed together; nothing answered (no proxy) on HTTP-01 → standalone.port80_unreachable
 * (one group). A finding without proxy that did answer gives no hint (the check's
 * message covers it). Order: first appearance.
 */
export function buildProxyHints(findings: readonly ProxyFinding[], deployment: Deployment): ProxyHint[] {
  const groups = new Map<string, { hint: ProxyHint; hosts: string[] }>();
  for (const f of findings) {
    const host = f.host.trim().toLowerCase();
    if (!host) continue;
    let groupKey: string;
    let make: () => ProxyHint;
    if (f.proxy) {
      const proxy = f.proxy;
      groupKey = `proxy|${proxy}|${f.check}`;
      make = () => ({
        key: 'proxy.not_forwarding',
        params: { proxy, deployment, hosts: [], check: f.check, fix: proxyFix(proxy, deployment) },
      });
    } else if (f.unreachable && f.check === 'http-01') {
      groupKey = 'standalone|http-01';
      make = () => ({
        key: 'standalone.port80_unreachable',
        params: { hosts: [], deployment, check: 'http-01', fix: port80Fix(deployment) },
      });
    } else {
      continue;
    }
    let g = groups.get(groupKey);
    if (!g) {
      const hint = make();
      g = { hint, hosts: hint.params['hosts'] as string[] };
      groups.set(groupKey, g);
    }
    if (!g.hosts.includes(host)) g.hosts.push(host);
    if (f.proxy && f.evidence) {
      const p = g.hint.params;
      if (p['server'] === undefined && f.evidence.server) p['server'] = f.evidence.server;
      if (p['status'] === undefined && typeof f.evidence.status === 'number') p['status'] = f.evidence.status;
      if (p['certCn'] === undefined && f.evidence.certCn) p['certCn'] = f.evidence.certCn;
    }
  }
  return [...groups.values()].map((g) => g.hint);
}

export interface FrontHintInput {
  mode: FrontMode;
  proxy: ProxyKind | null;
  server?: string | null;
  /** Issuer of the certificate the proxy presents (terminated). */
  issuer?: string | null;
  /** Its end of validity (ISO). */
  expiresAt?: string | null;
  hosts?: readonly string[];
  /** A CoreMail certificate (not the self-signed default) holds HTTPS. */
  httpsAssignedCertName?: string | null;
}

/** The front.* hint of a mode (unknown → null). */
export function buildFrontHint(i: FrontHintInput): ProxyHint | null {
  switch (i.mode) {
    case 'standalone':
      return { key: 'front.standalone', params: {} };
    case 'passthrough':
      return { key: 'front.passthrough', params: i.proxy ? { proxy: i.proxy } : {} };
    case 'terminated': {
      const proxy = i.proxy ?? 'unknown';
      if (i.httpsAssignedCertName) {
        return { key: 'front.https_assigned_but_proxy_answers', params: { proxy, certName: i.httpsAssignedCertName } };
      }
      return {
        key: 'front.terminated',
        params: {
          proxy, issuer: i.issuer ?? '', expiresAt: i.expiresAt ?? '', hosts: [...(i.hosts ?? [])],
          ...(i.server ? { server: i.server } : {}),
        },
      };
    }
    default:
      return null;
  }
}

/** FrontInfo with front.https_assigned_but_proxy_answers when terminated and `certName` holds HTTPS. */
export function withHttpsAssignment(front: FrontInfo, certName: string | null | undefined): FrontInfo {
  if (front.mode !== 'terminated' || !certName) return front;
  return { ...front, hint: buildFrontHint({ mode: 'terminated', proxy: front.proxy, httpsAssignedCertName: certName }) };
}
