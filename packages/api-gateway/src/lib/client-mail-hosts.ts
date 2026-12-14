/**
 * 10.8.3: protocol host names per mail domain for the client setup data
 * (webmail → Einstellungen → Externe Clients, Apple profile).
 *
 * When `imap.<domain>` / `smtp.<domain>` exist for the mailbox's domain (the
 * domain the mailbox is assigned to, else the domain of its address),
 * clients are shown that name instead of the configured server name
 * (ServerSettings.imapHost / smtpHost). The name is used only when
 *  1. it has an A record,
 *  2. that A record points to the same server as the configured name: one
 *     shared IPv4 with the configured name's A record, or the configured IPv4
 *     literal. A wildcard or a record for another host does not count, and a
 *     configured name without A record keeps the configured name (fail closed),
 *  3. the protocol server serves a certificate naming it — 10.9.9: its default
 *     (loadProtocolTls) or a certificate switched on for that protocol and served
 *     by SNI (loadSniCandidates), the same selection as the mail servers —
 *     otherwise clients would get a certificate error.
 * 10.9.9: POP3 (pop.<domain>) too, and when <protocol>.<domain> does not qualify,
 * the host name the user is logged in at (request Host) under the mailbox's
 * domain, by the same checks — for HTTPS (CalDAV / CardDAV / ActiveSync URLs)
 * against the certificate the HTTPS server serves for it.
 * Anything else keeps the configured name. Results are cached for 5 minutes
 * (DNS errors 30 s), so the display follows DNS and certificate changes by
 * itself. DNS goes to the server's own resolver (no public resolvers: no
 * domain names leave the network, split DNS works).
 *
 * DNS and the certificate lookup are injected — unit-testable.
 */
import { X509Certificate } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { Resolver } from 'node:dns/promises';
import { decryptPrivateKey, loadProtocolTls, loadSniCandidates, prisma } from '@coremail/storage';
import { matchSni, planSni } from '@coremail/core';
import { servedProxyCert } from './cert-lifecycle.js';

export type MailProtocol = 'imap' | 'smtp' | 'pop3';
export type ClientProtocol = MailProtocol | 'https';

export interface ClientHostDeps {
  resolve4(name: string): Promise<string[]>;
  /** 10.9.9: the server of `protocol` serves a trusted certificate naming `host` (its default or by SNI). */
  serves(protocol: ClientProtocol, host: string): Promise<boolean>;
  now(): number;
}

export const CLIENT_HOST_TTL_MS = 5 * 60_000;
export const CLIENT_HOST_ERROR_TTL_MS = 30_000;
const MAX_CACHE = 1_000;

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** Answers that mean "no such record" — anything else is a lookup error. */
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ENONAME']);

/** A DNS domain name, lowercase without trailing dot; null when it is not a public DNS name. */
export function normalizeDomain(name: string | null | undefined): string | null {
  const domain = (name ?? '').trim().toLowerCase().replace(/\.$/, '');
  return DOMAIN_RE.test(domain) ? domain : null;
}

/** The mailbox's domain: the assigned domain, else the domain of the address. */
export function mailboxDomain(assignedDomain: string | null | undefined, email: string): string | null {
  return normalizeDomain(assignedDomain) ?? normalizeDomain(email.slice(email.lastIndexOf('@') + 1));
}

/** Pure: the protocol host name (imap. / smtp. / pop.<domain>) for a mail domain; null when it is not a public DNS name. */
export function protocolHostName(protocol: MailProtocol, domainName: string | null | undefined): string | null {
  const domain = normalizeDomain(domainName);
  return domain ? `${protocol === 'pop3' ? 'pop' : protocol}.${domain}` : null;
}

/**
 * Pure (10.9.9): the host the user is logged in at (request Host, port dropped) when it
 * is the mailbox's domain or a name under it; null otherwise — a Host header is never
 * shown to clients unchecked.
 */
export function loginHostIn(host: string | null | undefined, domainName: string | null | undefined): string | null {
  const domain = normalizeDomain(domainName);
  const h = normalizeDomain((host ?? '').replace(/:\d+$/, ''));
  return domain && h && (h === domain || h.endsWith(`.${domain}`)) ? h : null;
}

type Pick = (name: string) => { trusted: boolean } | undefined;

/** The mail servers' choice (core MailSni.pick) for a name: the default when it covers it, else the first covering candidate. */
function mailPick(
  defaultPem: string | null, candidates: ReadonlyArray<{ id: string; certPem: string }>, now: Date,
): Pick {
  const trust = (pem: string): boolean => {
    try {
      const x = new X509Certificate(pem);
      return x.issuer !== x.subject && new Date(x.validFrom) <= now && now <= new Date(x.validTo);
    } catch { return false; }
  };
  const entries = candidates.map((c) => ({ plan: planSni([{ id: c.id, certPem: c.certPem, domains: [] }]), trusted: trust(c.certPem) }));
  const def = defaultPem ? { plan: planSni([{ id: 'default', certPem: defaultPem, domains: [] }]), trusted: trust(defaultPem) } : null;
  return (name) => (def && matchSni(def.plan, name) ? def : entries.find((e) => matchSni(e.plan, name)));
}

/**
 * 10.9.8: per client host name (imap./smtp./pop.<domain> of every mail domain),
 * whether a mail port serves a trusted certificate for it. Fed with exactly what
 * the mail servers load — `defaultPem` = loadProtocolTls (assigned certificate,
 * legacy copy or the self-signed replacement for an unreadable key; it may be
 * expired), `candidates` = loadSniCandidates (readable keys, valid now, switched on
 * for the protocol, priority order) — and their rule (core MailSni.pick). Trusted =
 * valid now and not self-issued (the same notion as servedCertProblem: the chain
 * itself is not verified).
 */
export function mailNameCoverage(
  defaultPem: string | null,
  candidates: ReadonlyArray<{ id: string; certPem: string }>,
  now: Date = new Date(),
): (name: string) => boolean {
  const pick = mailPick(defaultPem, candidates, now);
  return (name) => pick(name)?.trusted === true;
}

/** What the mail server of `service` (SMTP / IMAP / POP3) serves per name — loaded as that server loads it. */
export async function loadMailPick(service: string): Promise<{ defaultPem: string | null; candidates: Array<{ id: string; certPem: string }> }> {
  const [def, candidates] = await Promise.all([
    loadProtocolTls(service).catch(() => null),
    loadSniCandidates(service).catch(() => []),
  ]);
  return { defaultPem: def?.certPem ?? null, candidates };
}

/**
 * Pure (10.9.2): every protocol host name `clientMailHost` may show for
 * `protocol` over the given mail domains — sorted, without duplicates. The
 * candidates only, no DNS (GET /admin/certificates/served judges the served
 * certificate against them).
 */
export function protocolHostCandidates(protocol: MailProtocol, domainNames: Iterable<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const d of domainNames) {
    const host = protocolHostName(protocol, d);
    if (host) out.add(host);
  }
  return [...out].sort();
}

/**
 * Pure (10.9.2): the POP3 host names GET /admin/certificates/served accepts —
 * pop.<domain> and pop3.<domain> per mail domain, sorted, without duplicates.
 * For the served-certificate check only: clientMailHost never shows them.
 */
export function pop3HostCandidates(domainNames: Iterable<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const d of domainNames) {
    const domain = normalizeDomain(d);
    if (domain) { out.add(`pop.${domain}`); out.add(`pop3.${domain}`); }
  }
  return [...out].sort();
}

/** Pure: the certificate (PEM, leaf first) names `host` in its SAN (exact or wildcard; CN ignored). */
export function certCoversHost(certPem: string, host: string): boolean {
  try {
    return new X509Certificate(certPem).checkHost(host, { subject: 'never' }) !== undefined;
  } catch {
    return false;
  }
}

interface Lookup { ips: string[]; error: boolean }

async function addresses(deps: ClientHostDeps, name: string): Promise<Lookup> {
  if (isIPv4(name)) return { ips: [name], error: false };
  try {
    return { ips: await deps.resolve4(name), error: false };
  } catch (err) {
    return { ips: [], error: !NO_RECORD.has(String((err as { code?: string })?.code ?? '')) };
  }
}

interface Decision { host: string; error: boolean }

const cache = new Map<string, { host: string; until: number }>();
const inflight = new Map<string, Promise<Decision>>();

/** Test hook: forget all cached decisions. */
export function clearClientHostCache(): void { cache.clear(); inflight.clear(); snapshots.clear(); }

/**
 * The host name to show for `protocol`: `<protocol>.<domain>` when the checks
 * above pass, 10.9.9: else the login host under the mailbox's domain (loginHostIn)
 * by the same checks, else `configured`.
 */
export async function clientMailHost(
  protocol: MailProtocol, domainName: string | null, configured: string,
  loginHost: string | null = null, deps: ClientHostDeps = activeDeps(),
): Promise<string> {
  return pickHost(protocol, [protocolHostName(protocol, domainName), loginHostIn(loginHost, domainName)], configured, deps);
}

/**
 * 10.9.9: the host name for the web URLs (CalDAV / CardDAV / ActiveSync): the login
 * host under the mailbox's domain when it points to this server and HTTPS serves a
 * certificate naming it, else `configured` (the public host name).
 */
export async function clientWebHost(
  domainName: string | null, configured: string, loginHost: string | null, deps: ClientHostDeps = activeDeps(),
): Promise<string> {
  return pickHost('https', [loginHostIn(loginHost, domainName)], configured, deps);
}

async function pickHost(
  protocol: ClientProtocol, candidates: ReadonlyArray<string | null>, configured: string, deps: ClientHostDeps,
): Promise<string> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate === configured.toLowerCase()) return configured;
    if (await decideCached(protocol, candidate, configured, deps) === candidate) return candidate;
  }
  return configured;
}

async function decideCached(protocol: ClientProtocol, candidate: string, configured: string, deps: ClientHostDeps): Promise<string> {
  const key = `${protocol}|${candidate}|${configured.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && hit.until > deps.now()) return hit.host;

  let pending = inflight.get(key);
  if (!pending) {
    pending = decide(protocol, candidate, configured, deps).finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  const { host, error } = await pending;
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!); // oldest first
  cache.set(key, { host, until: deps.now() + (error ? CLIENT_HOST_ERROR_TTL_MS : CLIENT_HOST_TTL_MS) });
  return host;
}

async function decide(protocol: ClientProtocol, candidate: string, configured: string, deps: ClientHostDeps): Promise<Decision> {
  const [cand, conf] = await Promise.all([addresses(deps, candidate), addresses(deps, configured)]);
  const error = cand.error || conf.error;
  if (cand.ips.length === 0 || conf.ips.length === 0) return { host: configured, error };
  if (!cand.ips.some((ip) => conf.ips.includes(ip))) return { host: configured, error };
  if (!await deps.serves(protocol, candidate).catch(() => false)) return { host: configured, error };
  return { host: candidate, error };
}

let resolver: Resolver | null = null;
const defaultDeps: ClientHostDeps = {
  resolve4: (name) => {
    resolver ??= new Resolver({ timeout: 2_000, tries: 1 });
    return resolver.resolve4(name);
  },
  // What the server serves for the name: mail — assigned certificate (legacy copy, self-signed
  // replacement) or an SNI candidate switched on for it; HTTPS — the HTTPS proxy's selection.
  // Trusted = CA-issued (not self-issued, not Let's Encrypt staging) and valid now — a name with
  // a certificate error is never shown to clients. The certificate snapshot is reused for 30 s.
  serves: async (protocol, host) => (await servesSnapshot(protocol))(host),
  now: () => Date.now(),
};

const SNAPSHOT_TTL_MS = 30_000;
const snapshots = new Map<ClientProtocol, { until: number; serves: Promise<(host: string) => boolean> }>();

function servesSnapshot(protocol: ClientProtocol): Promise<(host: string) => boolean> {
  const hit = snapshots.get(protocol);
  if (hit && hit.until > Date.now()) return hit.serves;
  const serves = loadServes(protocol);
  snapshots.set(protocol, { until: Date.now() + SNAPSHOT_TTL_MS, serves });
  serves.catch(() => snapshots.delete(protocol));
  return serves;
}

async function loadServes(protocol: ClientProtocol): Promise<(host: string) => boolean> {
  if (protocol === 'https') {
    const rows = await prisma.certificate.findMany({
      where: { certPem: { not: null }, keyPem: { not: null } },
      select: {
        id: true, name: true, type: true, acmeStaging: true, isActiveHttps: true, createdAt: true,
        certPem: true, keyPem: true, chainPem: true, domains: true, sniDisabled: true,
      },
    });
    // a row whose key cannot be read is not served by the HTTPS proxy (served-https-cert withReadableKey)
    const readable = rows.map((r) => { try { decryptPrivateKey(r.keyPem!); return r; } catch { return { ...r, keyPem: null }; } });
    return (host) => {
      const cert = servedProxyCert(readable, host); // valid now (selectProxyCerts)
      if (!cert || cert.type === 'SELF_SIGNED' || cert.acmeStaging || !certCoversHost(cert.certPem, host)) return false;
      try { const x = new X509Certificate(cert.certPem); return x.issuer !== x.subject; } catch { return false; }
    };
  }
  const { defaultPem, candidates } = await loadMailPick(protocol.toUpperCase());
  const pick = mailPick(defaultPem, candidates, new Date());
  return (host) => pick(host)?.trusted === true;
}

/** Route tests replace DNS and the certificate lookup (test seam: globalThis.__clientHostDeps). */
function activeDeps(): ClientHostDeps {
  return (globalThis as { __clientHostDeps?: ClientHostDeps }).__clientHostDeps ?? defaultDeps;
}
