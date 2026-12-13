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
 *  3. the certificate the protocol server really serves (loadProtocolTls, the
 *     same selection as the IMAP / SMTP servers) names it in its SAN —
 *     otherwise clients would get a certificate error.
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
import { loadProtocolTls } from '@coremail/storage';

export type MailProtocol = 'imap' | 'smtp';

export interface ClientHostDeps {
  resolve4(name: string): Promise<string[]>;
  /** PEM (leaf first) of the certificate the protocol server serves, null when none. */
  protocolCertPem(protocol: MailProtocol): Promise<string | null>;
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

/** Pure: the protocol host name `<protocol>.<domain>` for a mail domain; null when it is not a public DNS name. */
export function protocolHostName(protocol: MailProtocol, domainName: string | null | undefined): string | null {
  const domain = normalizeDomain(domainName);
  return domain ? `${protocol}.${domain}` : null;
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
export function clearClientHostCache(): void { cache.clear(); inflight.clear(); }

/**
 * The host name to show for `protocol`: `<protocol>.<domain>` when the checks
 * above pass, else `configured`.
 */
export async function clientMailHost(
  protocol: MailProtocol, domainName: string | null, configured: string, deps: ClientHostDeps = activeDeps(),
): Promise<string> {
  const candidate = protocolHostName(protocol, domainName);
  if (!candidate) return configured;
  if (candidate === configured.toLowerCase()) return configured;

  const key = `${protocol}|${candidate}|${configured.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && hit.until > deps.now()) return hit.host;

  let pending = inflight.get(key);
  if (!pending) {
    pending = decide(protocol, candidate, configured, deps).finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  const { host, error } = await pending;
  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(key, { host, until: deps.now() + (error ? CLIENT_HOST_ERROR_TTL_MS : CLIENT_HOST_TTL_MS) });
  return host;
}

async function decide(protocol: MailProtocol, candidate: string, configured: string, deps: ClientHostDeps): Promise<Decision> {
  const [cand, conf] = await Promise.all([addresses(deps, candidate), addresses(deps, configured)]);
  const error = cand.error || conf.error;
  if (cand.ips.length === 0 || conf.ips.length === 0) return { host: configured, error };
  if (!cand.ips.some((ip) => conf.ips.includes(ip))) return { host: configured, error };
  const pem = await deps.protocolCertPem(protocol).catch(() => null);
  if (!pem || !certCoversHost(pem, candidate)) return { host: configured, error };
  return { host: candidate, error };
}

let resolver: Resolver | null = null;
const defaultDeps: ClientHostDeps = {
  resolve4: (name) => {
    resolver ??= new Resolver({ timeout: 2_000, tries: 1 });
    return resolver.resolve4(name);
  },
  // What the IMAP / SMTP server serves: assigned certificate, legacy copy or
  // the self-signed replacement (null: nothing configured yet).
  protocolCertPem: async (protocol) => (await loadProtocolTls(protocol.toUpperCase()))?.certPem ?? null,
  now: () => Date.now(),
};

/** Route tests replace DNS and the certificate lookup (test seam: globalThis.__clientHostDeps). */
function activeDeps(): ClientHostDeps {
  return (globalThis as { __clientHostDeps?: ClientHostDeps }).__clientHostDeps ?? defaultDeps;
}
