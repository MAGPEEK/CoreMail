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
import { proxyName, renderProxyHint, shortDate, type FrontInfo } from './proxyHints.ts';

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
  /** 10.9: front mode of the public endpoint (absent on older servers). */
  front?: FrontInfo | null;
}

export type HttpsFixHint = 'upstream' | 'switch-on' | 'not-served-yet' | 'replace' | 'order';

/** The fields GET /served adds in 10.8.2 (absent on older servers). */
export interface PublicHttpsFields {
  publicHttps?: PublicHttpsResult | null;
  /** 10.9.9: one public HTTPS check per host name of the mail domains (may be empty while the checks run). */
  httpsNames?: PublicHttpsResult[];
  /** 10.9.9: all HTTPS names of the mail domains (checked in turns of 100). */
  httpsNamesTotal?: number;
  httpsTrust?: 'ok' | 'problem' | 'unknown';
  httpsHint?: HttpsFixHint | null;
  httpsSuggestedCert?: { id: string; name: string; isActiveHttps: boolean } | null;
  /** 10.9: front mode incl. front.https_assigned_but_proxy_answers (absent on older servers). */
  front?: FrontInfo | null;
}

/** 10.9: the front of the last public check — top-level `front` first, else publicHttps.front. */
export function reportFront(report: PublicHttpsFields | null | undefined): FrontInfo | null {
  return report?.front ?? report?.publicHttps?.front ?? null;
}

/** Translator: key → text (the BCP's useT()). */
export type Translate = (key: string) => string;

const fill = (text: string, vars: Record<string, string>) => text.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);

export { shortDate };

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
  // 10.9: a proxy terminates HTTPS — its certificate is what clients see: the problem is the proxy's
  const front = reportFront(report);
  if (front?.mode === 'terminated' && pub) {
    const proxy = proxyName(front.proxy ?? 'unknown', t, 'nom');
    return {
      reason: fill(t('front_https_problem_head'), { host, reason: reasonText, proxy }),
      presented,
      hint: fill(t('front_https_problem_hint'), { proxy }),
    };
  }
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
 *  - valid, CoreMail presents another certificate for the public name (SNI) and this
 *    one (`holderTrusted`) is trusted and valid → ok with the info line https_sni_other
 *    (10.9.2; an untrusted holder keeps the integrated server's chip);
 *  - valid, a proxy / ingress in front serves → neutral (no warning: HTTPS works, but
 *    this row is not what clients see);
 *  - not verifiable from the server           → neutral;
 *  - invalid                                  → warning with the reason and the hint.
 */
export function publicHttpsChip(
  certId: string, report: (ServedReport & PublicHttpsFields) | null | undefined, t: Translate, lang: string,
  holderTrusted = false,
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
    if (r.certId === certId) return { service: 'HTTPS', state: 'ok', stateText: t('https_chip_ok'), details: [line] };
    // 10.9.2: the integrated server picks the certificate per SNI — the HTTPS holder is the default
    // for clients without SNI; another certificate serving the public name is no warning for it
    if (!holderTrusted) return null;
    const other = r.certName ?? r.peer?.commonName ?? '?';
    return {
      service: 'HTTPS', state: 'ok', stateText: t('https_chip_ok_sni'), details: [line],
      notes: [fill(t('https_sni_other'), { host: r.hostname, name: other })],
    };
  }
  const view = httpsProblemView(report, t, lang);
  return view
    ? { service: 'HTTPS', state: 'warning', stateText: t('https_chip_warning'), details: [view.reason, view.presented, view.hint].filter(Boolean) }
    : null;
}

export type FrontStatus =
  | { kind: 'standalone' | 'passthrough'; text: string }
  | { kind: 'terminated'; text: string; mail: string }
  | null;

/**
 * 10.9: what stands in front of CoreMail, for the SSL/TLS page: standalone and
 * passthrough → one neutral line; terminated → the front.terminated text plus the
 * note that SMTP / IMAP / POP3 still need a CoreMail certificate; unknown /
 * older servers → null.
 */
export function frontStatus(report: PublicHttpsFields | null | undefined, t: Translate, lang: string): FrontStatus {
  const front = reportFront(report);
  if (!front) return null;
  if (front.mode === 'standalone' || front.mode === 'passthrough') {
    const text = renderProxyHint(front.hint ?? { key: `front.${front.mode}`, params: front.proxy ? { proxy: front.proxy } : {} }, t, lang);
    return text ? { kind: front.mode, text } : null;
  }
  if (front.mode !== 'terminated') return null;
  // the top-level front may carry front.https_assigned_but_proxy_answers — the box names the proxy's certificate
  const hint = [report?.publicHttps?.front?.hint, front.hint].find((h) => h?.key === 'front.terminated')
    ?? { key: 'front.terminated', params: { proxy: front.proxy ?? 'unknown', issuer: '', expiresAt: '', hosts: [] } };
  return { kind: 'terminated', text: renderProxyHint(hint, t, lang) ?? '', mail: t('front_mail_direct') };
}
