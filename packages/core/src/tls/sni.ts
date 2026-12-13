/**
 * SNI certificate selection — shared by the HTTPS proxy (api-gateway tls-proxy.ts)
 * and, since 10.9.5, the mail TLS listeners (SMTP/IMAP/POP3, implicit TLS and
 * STARTTLS).
 *
 * Host names of a certificate are its CN + DNS SANs from the PEM plus the DB
 * `domains[]`; a `*.` wildcard covers exactly one label.
 *
 * Mail ports: the certificate assigned to the protocol stays the default and
 * keeps every name it covers. Only for a requested name it does not cover is
 * another usable certificate served (e.g. `mail.example.com` next to an
 * assigned `imap.example.com` certificate) — clients that reject a name
 * mismatch (TLS alert 42) then get a matching certificate.
 */
import { X509Certificate } from 'node:crypto';
import * as tls from 'node:tls';
import { tlsProtocolOptions } from './legacy-tls.js';

/** Extracts DNS names (CN + SAN DNS entries), lowercased, without duplicates. */
export function extractCertHostnames(certPem: string): string[] {
  try {
    const x509 = new X509Certificate(certPem);
    const hostnames = new Set<string>();
    const cnMatch = /CN=([^,/\n]+)/i.exec(x509.subject);
    if (cnMatch?.[1]) hostnames.add(cnMatch[1].trim().toLowerCase());
    const san = x509.subjectAltName;
    if (san) {
      for (const part of san.split(',')) {
        const [type, value] = part.trim().split(':');
        if (type?.trim().toUpperCase() === 'DNS' && value) hostnames.add(value.trim().toLowerCase());
      }
    }
    return Array.from(hostnames);
  } catch {
    return [];
  }
}

/**
 * A self-signed (self-issued) certificate row: by the row type; for uploaded /
 * unknown rows, issuer = subject in the PEM.
 */
export function isSelfSignedRow(r: { type?: string | null; certPem: string }): boolean {
  if (r.type === 'SELF_SIGNED') return true;
  if (r.type === 'LETSENCRYPT') return false;
  try {
    const x = new X509Certificate(r.certPem);
    return x.issuer === x.subject;
  } catch {
    return false;
  }
}

export interface SniPlan {
  /** exact hostname → cert id */
  exact: Map<string, string>;
  /** wildcard suffix ('.example.com') → cert id, in priority order */
  wildcards: Array<{ suffix: string; certId: string }>;
  /** default cert id (isActiveHttps, else the first in priority order) */
  defaultId: string | null;
}

/**
 * Builds the SNI assignment from certificates in priority order: the first
 * certificate claiming a hostname wins.
 */
export function planSni(certs: Array<{ id: string; certPem: string; domains: string[]; isActiveHttps?: boolean }>): SniPlan {
  const exact = new Map<string, string>();
  const wildcards: SniPlan['wildcards'] = [];
  const seenWildcards = new Set<string>();
  let defaultId: string | null = null;

  for (const cert of certs) {
    const names = new Set<string>([
      ...extractCertHostnames(cert.certPem),
      ...cert.domains.map(d => d.toLowerCase()),
    ]);
    for (const name of names) {
      if (name.startsWith('*.')) {
        const suffix = name.slice(1);
        if (!seenWildcards.has(suffix)) { seenWildcards.add(suffix); wildcards.push({ suffix, certId: cert.id }); }
      } else if (!exact.has(name)) {
        exact.set(name, cert.id);
      }
    }
    if (cert.isActiveHttps && !defaultId) defaultId = cert.id;
  }
  if (!defaultId && certs[0]) defaultId = certs[0].id;
  return { exact, wildcards, defaultId };
}

/** The certificate a plan names for an SNI server name: exact → wildcard (one label); null without a match. */
export function matchSni(plan: SniPlan, servername: string): string | null {
  const lower = servername.toLowerCase();
  const exact = plan.exact.get(lower);
  if (exact) return exact;
  for (const w of plan.wildcards) {
    if (lower.endsWith(w.suffix)) {
      const prefix = lower.slice(0, -w.suffix.length);
      if (prefix.length > 0 && !prefix.includes('.')) return w.certId;
    }
  }
  return null;
}

/** Resolves an SNI server name against a plan: exact → wildcard (one label) → default. */
export function resolveSni(plan: SniPlan, servername: string): string | null {
  return matchSni(plan, servername) ?? plan.defaultId;
}

// ── Mail ports ───────────────────────────────────────────────────────────────

/** A certificate row as read for the mail SNI candidates (key may still be encrypted). */
export interface SniCandidateRow {
  id: string;
  name: string;
  status: string;
  type?: string | null;
  acmeStaging?: boolean | null;
  certPem: string | null;
  keyPem: string | null;
  chainPem?: string | null;
  domains: string[];
  createdAt?: Date;
}

export type UsableSniCert = SniCandidateRow & { certPem: string; keyPem: string };

/**
 * Certificates a mail port may serve by SNI, in priority order: issued (not
 * PENDING), with PEM and key, not a Let's Encrypt staging certificate (the same
 * exclusions as storage loadProtocolCert), PEM currently valid; CA-issued before
 * self-signed, then newest first.
 */
export function usableSniCerts<T extends SniCandidateRow>(rows: T[], now: Date = new Date()): Array<T & UsableSniCert> {
  const t = now.getTime();
  const out: Array<{ cert: T & UsableSniCert; from: number; selfSigned: boolean }> = [];
  for (const r of rows) {
    if (r.status === 'PENDING' || !r.certPem || !r.keyPem) continue;
    if (r.type === 'LETSENCRYPT' && r.acmeStaging) continue;
    let from: number, to: number;
    try {
      const x = new X509Certificate(r.certPem);
      from = new Date(x.validFrom).getTime();
      to = new Date(x.validTo).getTime();
    } catch { continue; }
    if (!(from <= t && t <= to)) continue;
    const cert = { ...r, certPem: r.certPem, keyPem: r.keyPem };
    out.push({ cert, from, selfSigned: isSelfSignedRow(cert) });
  }
  out.sort((a, b) => (Number(a.selfSigned) - Number(b.selfSigned)) || (b.from - a.from) ||
    ((b.cert.createdAt?.getTime() ?? 0) - (a.cert.createdAt?.getTime() ?? 0)));
  return out.map((o) => o.cert);
}

/** A candidate with plain key material and full chain, ready for a SecureContext. */
export interface MailSniCert {
  id: string;
  name: string;
  certPem: string;
  keyPem: string;
  domains: string[];
}

export type SniCallback = (servername: string, cb: (err: Error | null, ctx?: tls.SecureContext) => void) => void;

const EMPTY_PLAN: SniPlan = { exact: new Map(), wildcards: [], defaultId: null };

/**
 * SNI state of one mail server process. One instance per process, updated on
 * every TLS reload; listeners keep their SNICallback (tls.Server cannot swap it)
 * and read the current state per handshake. SecureContexts are built in
 * setCandidates (once per reload, for both TLS policies), never per handshake.
 */
export class MailSni {
  private defaultPlan: SniPlan = EMPTY_PLAN;
  /** One plan per candidate, in priority order (PEM names only: the DB domains[] are not proof of coverage). */
  private plans: Array<{ id: string; plan: SniPlan }> = [];
  /** `${legacy ? 1 : 0}:${certId}` → context */
  private contexts = new Map<string, tls.SecureContext>();

  /** The protocol's assigned certificate — served by default and for every name it covers. */
  setDefault(certPem: string): void {
    this.defaultPlan = planSni([{ id: 'default', certPem, domains: [] }]);
  }

  /**
   * Replaces the other usable certificates (priority order, usableSniCerts).
   * A certificate whose context cannot be built is skipped and returned.
   */
  setCandidates(certs: MailSniCert[]): Array<{ cert: MailSniCert; error: unknown }> {
    const contexts = new Map<string, tls.SecureContext>();
    const ok: MailSniCert[] = [];
    const failed: Array<{ cert: MailSniCert; error: unknown }> = [];
    for (const cert of certs) {
      try {
        for (const legacy of [false, true]) {
          contexts.set(`${legacy ? 1 : 0}:${cert.id}`,
            tls.createSecureContext({ cert: cert.certPem, key: cert.keyPem, ...tlsProtocolOptions(legacy) }));
        }
        ok.push(cert);
      } catch (error) {
        failed.push({ cert, error });
      }
    }
    this.plans = ok.map((c) => ({ id: c.id, plan: planSni([{ id: c.id, certPem: c.certPem, domains: [] }]) }));
    this.contexts = contexts;
    return failed;
  }

  /** Id of the candidate to serve for `servername`; null = the assigned (default) certificate. */
  pick(servername: string | undefined): string | null {
    if (!servername || matchSni(this.defaultPlan, servername)) return null;
    // first covering candidate in priority order, so a CA wildcard beats a self-signed exact name
    return this.plans.find((p) => matchSni(p.plan, servername))?.id ?? null;
  }

  /** SNICallback for a listener with the given TLS policy; no context = the server's default certificate. */
  callback(allowLegacy: boolean): SniCallback {
    return (servername, cb) => {
      const id = this.pick(servername);
      cb(null, id ? this.contexts.get(`${allowLegacy ? 1 : 0}:${id}`) : undefined);
    };
  }
}
