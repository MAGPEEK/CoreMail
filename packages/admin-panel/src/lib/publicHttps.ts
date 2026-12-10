/**
 * 10.8.2: HTTPS as clients see it — the public HTTPS check of the server (GET
 * /admin/certificates/served → publicHttps / httpsTrust / httpsHint / httpsSuggestedCert,
 * POST /admin/certificates/https-check = "Jetzt prüfen"; api-gateway
 * lib/public-https-check.ts). Pure helpers (texts through the passed translator) so
 * node:test can load them; the SSL/TLS page and the dashboard warning render them.
 *
 * Rules: the warning appears only when HTTPS is known to be broken for clients
 * (httpsTrust 'problem'); it names the real reason and the presented certificate and
 * never tells the admin to switch on a certificate that is already switched on, nor
 * to touch CoreMail's certificates when a proxy / ingress in front serves HTTPS.
 * Servers before 10.8.2 (no httpsTrust): the integrated server's probe decides, as before.
 */
import type { ServedPort, ServedReport, ServiceChip } from './servedCert.ts';

export type PublicHttpsOutcome = 'valid' | 'invalid' | 'unverifiable';

export interface PublicHttpsPeer {
  subject: string;
  issuer: string;
  commonName: string | null;
  validTo: string;
  selfSigned: boolean;
}

export interface PublicHttpsResult {
  hostname: string;
  port: number;
  checkedAt: string;
  outcome: PublicHttpsOutcome;
  reason: string | null;
  detail: string | null;
  peer: PublicHttpsPeer | null;
  servedBy: 'coremail' | 'upstream' | null;
  certId: string | null;
  certName: string | null;
}

export type HttpsFixHint = 'upstream' | 'switch-on' | 'not-served-yet' | 'replace' | 'order';

/** The fields GET /served adds in 10.8.2 (absent on older servers). */
export interface PublicHttpsFields {
  publicHttps?: PublicHttpsResult | null;
  httpsTrust?: 'ok' | 'problem' | 'unknown';
  httpsHint?: HttpsFixHint | null;
  httpsSuggestedCert?: { id: string; name: string; isActiveHttps: boolean } | null;
}

/** Translator: key → text (the BCP's useT()). */
export type Translate = (key: string) => string;

const fill = (text: string, vars: Record<string, string>) => text.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);

/** "15.03.2027" / "15/03/2027" — date only. */
export function shortDate(iso: string | null | undefined, lang: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(lang === 'en' ? 'en-GB' : 'de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/** "CN=…" of a distinguished name (Node prints "CN=x, O=y" or multi-line). */
export function dnName(dn: string | null | undefined): string {
  if (!dn) return '';
  return /(?:^|[\n,]\s*)CN=([^,\n]+)/.exec(dn)?.[1]?.trim() ?? dn;
}

export interface HttpsProblemView {
  /** Headline + reason line. */
  reason: string;
  /** The certificate the endpoint presented ("CN=… · issuer … · valid until …"), '' when unknown. */
  presented: string;
  /** What to do. */
  hint: string;
}

const REASON_KEYS: Record<string, string> = {
  'self-signed': 'https_reason_self_signed',
  'wrong-name': 'https_reason_wrong_name',
  expired: 'https_reason_expired',
  'not-yet-valid': 'https_reason_not_yet_valid',
  'incomplete-chain': 'https_reason_incomplete_chain',
  'untrusted-chain': 'https_reason_untrusted_chain',
  // in-process probe problems (integrated server = public endpoint, public check unverifiable)
  'hostname-mismatch': 'https_reason_wrong_name',
};

/**
 * The HTTPS warning, or null when there is none to show. Servers before 10.8.2:
 * `legacy` = the integrated server's own problem (httpsServedProblem), kept as is.
 */
export function httpsProblemView(
  report: (ServedReport & PublicHttpsFields) | null | undefined, t: Translate, lang: string,
): HttpsProblemView | null {
  if (!report || report.httpsTrust !== 'problem') return null;
  const host = report.hostname;
  const pub = report.publicHttps?.outcome === 'invalid' ? report.publicHttps : null;
  const local: ServedPort | null = !pub ? report.https ?? null : null;
  const reasonCode = pub?.reason ?? local?.problem ?? (local && !local.ok ? 'not-listening' : null);
  const reasonText = reasonCode === 'not-listening'
    ? t('https_reason_not_listening')
    : t(REASON_KEYS[reasonCode ?? ''] ?? 'https_reason_untrusted_chain');
  const peer = pub?.peer ?? (local?.cert ? {
    commonName: local.cert.commonName, issuer: local.cert.issuer, validTo: local.cert.validTo,
  } : null);
  const presented = peer
    ? fill(t('https_presented'), {
      cn: peer.commonName ?? '?', issuer: dnName(peer.issuer), until: shortDate(peer.validTo, lang),
    })
    : '';
  const suggested = report.httpsSuggestedCert?.name ?? '';
  const hintKey = {
    upstream: 'https_hint_upstream',
    'switch-on': 'https_hint_switch_on',
    'not-served-yet': 'https_hint_not_served_yet',
    replace: 'https_hint_replace',
    order: 'https_hint_order',
  }[report.httpsHint ?? 'order'];
  return {
    reason: fill(t('https_problem_head'), { host, reason: reasonText }),
    presented,
    hint: fill(t(hintKey), { host, name: suggested }),
  };
}

export type PublicHttpsLine =
  | { kind: 'valid'; text: string }
  | { kind: 'unverifiable'; text: string }
  | { kind: 'pending'; text: string }
  | null;

/** The status line of the SSL/TLS page (the problem itself is the warning banner). */
export function publicHttpsLine(
  report: (ServedReport & PublicHttpsFields) | null | undefined, t: Translate, lang: string,
): PublicHttpsLine {
  if (!report || report.publicHttps === undefined) return null; // server before 10.8.2
  const r = report.publicHttps;
  if (!r) return { kind: 'pending', text: fill(t('https_check_pending'), { host: report.hostname }) };
  if (r.outcome === 'valid') {
    const base = fill(t('https_check_valid'), {
      host: r.hostname, issuer: dnName(r.peer?.issuer), until: shortDate(r.peer?.validTo, lang),
    });
    return { kind: 'valid', text: r.servedBy === 'upstream' ? `${base} ${t('https_check_upstream')}` : base };
  }
  if (r.outcome === 'unverifiable') {
    const why = t(`https_unverifiable_${(r.reason ?? 'handshake').replace(/-/g, '_')}`);
    return { kind: 'unverifiable', text: fill(t('https_check_unverifiable'), { host: r.hostname, why }) };
  }
  return null;
}

/**
 * The HTTPS chip of a certificate row (switched on for HTTPS) from the public check,
 * or null to keep the integrated server's chip (servers before 10.8.2, not checked
 * yet, the integrated server is the public endpoint and presents another certificate).
 *  - valid, this certificate presented       → ok;
 *  - valid, a proxy / ingress in front serves → neutral (no warning: HTTPS works, but
 *    this row is not what clients see);
 *  - not verifiable from the server           → neutral;
 *  - invalid                                  → warning with the reason and the hint.
 */
export function publicHttpsChip(
  certId: string, report: (ServedReport & PublicHttpsFields) | null | undefined, t: Translate, lang: string,
): ServiceChip | null {
  if (!report || report.httpsTrust === undefined || !report.publicHttps) return null;
  const r = report.publicHttps;
  if (r.outcome === 'unverifiable') {
    if (report.httpsTrust !== 'unknown') return null; // the integrated server is the public endpoint: its own probe
    return { service: 'HTTPS', state: 'unknown', stateText: t('https_chip_unverifiable'), details: [publicHttpsLine(report, t, lang)?.text ?? ''] };
  }
  if (r.outcome === 'valid') {
    const line = publicHttpsLine(report, t, lang)?.text ?? '';
    if (r.servedBy === 'upstream') return { service: 'HTTPS', state: 'unknown', stateText: t('https_cert_upstream'), details: [line] };
    return r.certId === certId ? { service: 'HTTPS', state: 'ok', stateText: t('https_chip_ok'), details: [line] } : null;
  }
  const view = httpsProblemView(report, t, lang);
  return view
    ? { service: 'HTTPS', state: 'warning', stateText: t('https_chip_warning'), details: [view.reason, view.presented, view.hint].filter(Boolean) }
    : null;
}
