/**
 * SSL/TLS page: the certificate list, grouped by domain (pure, unit-tested).
 * `groupDomains` comes from GET /admin/certificates (first = the group).
 */
import { isStaleInProgress, type RetryableCert } from './certStatus.ts';
import { filterRows } from './dataTable.ts';
import { CERT_PROTOCOLS, isCertUsable, isStagingCert, protocolsOf, sniOf, type CertProtocol, type LockableCert } from './mailProtocols.ts';

export type CertState = 'failed' | 'expired' | 'expiring' | 'running' | 'ok';

export interface GroupCert extends RetryableCert {
  name: string;
  domains: readonly string[];
  services: readonly string[];
  groupDomains: readonly string[];
}

export interface CertGroup<C> {
  domain: string;
  /** The certificates shown (all, or those matching the search). */
  certs: C[];
  /** state, counts and total are of ALL certificates of the group, so a search never hides a problem. */
  total: number;
  state: CertState;
  counts: Array<{ state: CertState; n: number }>;
}

const RANK: Record<CertState, number> = { failed: 0, expired: 0, expiring: 1, running: 2, ok: 3 };
const PROBLEMS: readonly CertState[] = ['failed', 'expired', 'expiring', 'running'];

export function certState(cert: RetryableCert, now: number = Date.now()): CertState {
  switch (cert.status) {
    // a run older than the server allows is gone, not running
    case 'PENDING': case 'RENEWING': return isStaleInProgress(cert, now) ? 'failed' : 'running';
    case 'ERROR': return 'failed';
    case 'EXPIRED': return 'expired';
    case 'EXPIRING': return 'expiring';
    default: return 'ok';
  }
}

export function groupCerts<C extends GroupCert>(certs: readonly C[], query: string, now: number = Date.now()): CertGroup<C>[] {
  const hits = new Set(filterRows(certs, query, (c) => [c.name, c.type, c.status, ...c.domains, ...c.services, ...c.groupDomains]));
  const byDomain = new Map<string, C[]>();
  for (const c of certs) {
    const domain = c.groupDomains[0] ?? c.name;
    byDomain.set(domain, [...(byDomain.get(domain) ?? []), c]);
  }
  const rank = (c: C) => RANK[certState(c, now)];
  return [...byDomain]
    .map(([domain, all]) => {
      const states = all.map((c) => certState(c, now));
      const counts = PROBLEMS.map((state) => ({ state, n: states.filter((s) => s === state).length })).filter((x) => x.n > 0);
      return {
        domain,
        certs: all.filter((c) => hits.has(c)).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)),
        total: all.length,
        state: counts[0]?.state ?? ('ok' as const),
        counts,
      };
    })
    .filter((g) => g.certs.length > 0)
    .sort((a, b) => RANK[a.state] - RANK[b.state] || a.domain.localeCompare(b.domain));
}

type ServingCert = LockableCert & { domains: readonly string[]; issuedAt?: string | null; createdAt?: string };

/** Does `cert` carry the name itself (`exact`), or a wildcard for it (one label)? */
const carries = (cert: ServingCert, name: string, exact: boolean): boolean => (exact
  ? cert.domains.includes(name)
  : !name.startsWith('*.') && cert.domains.includes(`*.${name.slice(name.indexOf('.') + 1)}`));

/**
 * Which certificate a client asking for `name` gets on `p`, mirroring the servers: the default
 * first, then CA-issued before self-signed, newest first (core usableSniCerts, selectProxyCerts).
 * HTTPS prefers an exact name over a wildcard, the mail ports take the first that covers it.
 */
function winner(p: CertProtocol, name: string, all: ReadonlyArray<ServingCert>, now: number): ServingCert | undefined {
  const rank = (c: ServingCert) => [
    Number(!protocolsOf(c).includes(p)), Number(isStagingCert(c)), Number(c.type === 'SELF_SIGNED'),
    -Date.parse(c.issuedAt ?? '') || 0, -Date.parse(c.createdAt ?? '') || 0,
  ];
  const ordered = all
    .filter((c) => c.status !== 'PENDING' && isCertUsable(c.status, c.expiresAt, now)
      && (protocolsOf(c).includes(p) || (sniOf(c).includes(p) && !(p !== 'HTTPS' && isStagingCert(c)))))
    .sort((a, b) => {
      const y = rank(b);
      return rank(a).reduce((diff, v, i) => diff || v - y[i]!, 0);
    });
  if (p === 'HTTPS') return ordered.find((c) => carries(c, name, true)) ?? ordered.find((c) => carries(c, name, false));
  return ordered.find((c) => carries(c, name, true) || carries(c, name, false));
}

/**
 * The protocols the certificate serves now: the defaults it holds (not while still waiting for
 * its first issuance) and those for which it wins at least one of its names (SNI).
 */
export function servedProtocols(cert: ServingCert, all: ReadonlyArray<ServingCert> = [cert], now: number = Date.now()): CertProtocol[] {
  const held = protocolsOf(cert);
  return CERT_PROTOCOLS.filter((p) => {
    if (held.includes(p)) return cert.expiresAt !== null && cert.status !== 'PENDING';
    return cert.domains.some((name) => winner(p, name, all, now)?.id === cert.id);
  });
}
