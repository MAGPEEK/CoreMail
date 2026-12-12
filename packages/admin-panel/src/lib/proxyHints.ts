/**
 * 10.9: what stands in front of CoreMail — the admin panel's renderer of the
 * structured proxy hints (api-gateway lib/proxy-detect.ts). The server never
 * sends a finished sentence: every hint is a template key plus parameters, and
 * this module builds the DE / EN sentence from the i18n templates
 * (i18n/translations.ts, keys `proxy_*` / `front_*`).
 *
 * Pure (texts through the passed translator) so node:test can load it. An
 * unknown hint key renders to null — the caller then shows the server's
 * English `message`.
 *
 * Where the hints appear (see the contract at the top of proxy-detect.ts):
 *  - preflight: report.hints[] and checks[id='public'].hint / evidence / evidence443
 *  - GET /served: front (FrontInfo); POST /https-check: result.front
 *  - GET /certificates: the row holding HTTPS carries `front`
 *  - acme-suggestions / setup-state: httpsProvidedBy
 */

export type ProxyKind = 'traefik' | 'ingress-nginx' | 'nginx' | 'caddy' | 'haproxy' | 'cloudflare' | 'unknown';
export type Deployment = 'kubernetes' | 'docker' | 'synology' | 'bare';
export type FrontMode = 'standalone' | 'terminated' | 'passthrough' | 'unknown';

export type HintParam = string | number | boolean | string[];

export interface ProxyHint { key: string; params: Record<string, HintParam> }

export interface ProxyEvidence {
  port: 80 | 443;
  status?: number;
  server?: string | null;
  certCn?: string | null;
  issuerCn?: string | null;
  bodySnippet?: string | null;
  cfRay?: boolean;
  contentType?: string | null;
  via?: string | null;
  coremail?: boolean;
}

export interface FrontInfo {
  mode: FrontMode;
  proxy: ProxyKind | null;
  deployment: Deployment;
  hint: ProxyHint | null;
  evidence: ProxyEvidence | null;
}

export interface HttpsProvidedBy {
  proxy: ProxyKind;
  issuer: string | null;
  expiresAt: string | null;
}

/** Translator: key → text (the BCP's useT()). */
export type Translate = (key: string) => string;

/** "15.03.2027" / "15/03/2027" — date only (also used by lib/publicHttps.ts). */
export function shortDate(iso: string | null | undefined, lang: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(lang === 'en' ? 'en-GB' : 'de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/** "{name}" placeholders → values; unknown placeholders stay as they are. */
export function formatTemplate(text: string, vars: Readonly<Record<string, string | number>>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (vars[k] !== undefined ? String(vars[k]) : m));
}

const PROXY_NAMES: Record<Exclude<ProxyKind, 'unknown'>, string> = {
  traefik: 'Traefik',
  'ingress-nginx': 'ingress-nginx',
  nginx: 'nginx',
  caddy: 'Caddy',
  haproxy: 'HAProxy',
  cloudflare: 'Cloudflare',
};

const str = (v: HintParam | undefined): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const list = (v: HintParam | undefined): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).filter((x) => typeof x === 'string' && x !== '');
const capitalize = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** Subject at the start of a sentence: generic names are capitalised, product names (ingress-nginx, nginx) stay as they are. */
const subject = (proxy: string | null, t: Translate, server?: string): string =>
  (proxy && proxy in PROXY_NAMES ? proxyName(proxy, t, 'nom') : capitalize(proxyName(proxy, t, 'nom', server)));

/** "a", "a und b", "a, b und c" / "a, b and c". */
export function joinList(items: readonly string[], t: Translate): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} ${t('proxy_list_and')} ${items[items.length - 1]}`;
}

/**
 * Display name of a proxy. `form`: 'nom' (subject, "ein unbekannter Proxy") or
 * 'dat' (after "von", "einem unbekannten Proxy"); the English forms are equal.
 * Unknown with a Server header names it: "ein unbekannter Proxy (Server: Apache)".
 */
export function proxyName(proxy: string | null | undefined, t: Translate, form: 'nom' | 'dat' = 'nom', server?: string): string {
  if (proxy && proxy in PROXY_NAMES) return PROXY_NAMES[proxy as keyof typeof PROXY_NAMES];
  if (!proxy) return t(`proxy_generic_${form}`);
  return server
    ? formatTemplate(t(`proxy_unknown_${form}_server`), { server })
    : t(`proxy_unknown_${form}`);
}

/** Kubernetes-Ingress / Docker / Synology / Server. */
export function deploymentLabel(deployment: string | null | undefined, t: Translate): string {
  switch (deployment) {
    case 'kubernetes': return t('proxy_deploy_kubernetes');
    case 'docker': return 'Docker';
    case 'synology': return 'Synology';
    case 'bare': return t('proxy_deploy_bare');
    default: return '';
  }
}

/** Look of a hint: warnings for what blocks an order, info for a proxy in front, neutral otherwise. */
export function hintTone(hint: ProxyHint | null | undefined): 'warning' | 'info' | 'neutral' {
  switch (hint?.key) {
    case 'proxy.not_forwarding':
    case 'standalone.port80_unreachable':
    case 'front.https_assigned_but_proxy_answers':
      return 'warning';
    case 'front.terminated':
      return 'info';
    default:
      return 'neutral';
  }
}

function notForwarding(p: Record<string, HintParam>, t: Translate): string | null {
  const hosts = list(p['hosts']);
  if (!hosts.length) return null;
  const proxy = str(p['proxy']) || 'unknown';
  const server = str(p['server']);
  const deployment = str(p['deployment']);
  const known = proxy in PROXY_NAMES;
  // The deployment names where the proxy runs (not for Cloudflare, an unknown proxy or a plain server).
  const where = known && proxy !== 'cloudflare' && deployment !== 'bare' ? deploymentLabel(deployment, t) : '';
  const who = subject(proxy, t, server) + (where ? ` (${where})` : '');
  const many = hosts.length > 1;
  const vars = {
    hosts: joinList(hosts, t),
    hostsSpace: hosts.join(' '),
    host: hosts[0]!,
    rule: hosts.map((h) => `Host(\`${h}\`)`).join(' || '),
    server,
  };
  const fixKey = (() => {
    switch (str(p['fix'])) {
      case 'helm_extra_hosts': return many ? 'proxy_fix_helm_extra_hosts_many' : 'proxy_fix_helm_extra_hosts';
      case 'traefik_router_rule': return 'proxy_fix_traefik_router_rule';
      case 'nginx_server_name': return 'proxy_fix_nginx_server_name';
      case 'caddy_site_block': return 'proxy_fix_caddy_site_block';
      case 'haproxy_backend': return 'proxy_fix_haproxy_backend';
      case 'cloudflare_dns_only': return many ? 'proxy_fix_cloudflare_dns_only_many' : 'proxy_fix_cloudflare_dns_only';
      case 'generic_server_header': return server ? 'proxy_fix_generic_server_header' : 'proxy_fix_generic';
      default: return null;
    }
  })();
  const head = formatTemplate(t('proxy_not_forwarding'), { who, hosts: vars.hosts });
  return fixKey ? `${head} — ${formatTemplate(t(fixKey), vars)}` : head;
}

function port80Unreachable(p: Record<string, HintParam>, t: Translate): string | null {
  const hosts = list(p['hosts']);
  if (!hosts.length) return null;
  const fix = str(p['fix']);
  const fixKey = fix === 'nat_port80' || fix === 'publish_port80' || fix === 'service_port80' ? `proxy_fix_${fix}` : null;
  const head = formatTemplate(t(hosts.length > 1 ? 'proxy_port80_unreachable_many' : 'proxy_port80_unreachable'), { hosts: joinList(hosts, t) });
  return fixKey ? `${head} — ${formatTemplate(t(fixKey), { deployment: deploymentLabel(str(p['deployment']), t) })}` : head;
}

/** "(Zertifikat von R11, gültig bis 01.03.2027)" — '' when neither is known. */
function certNote(issuer: string, expiresAt: string, t: Translate, lang: string): string {
  const until = shortDate(expiresAt || null, lang);
  if (issuer && until) return formatTemplate(t('front_cert_issuer_until'), { issuer, until });
  if (issuer) return formatTemplate(t('front_cert_issuer'), { issuer });
  if (until) return formatTemplate(t('front_cert_until'), { until });
  return '';
}

function terminated(p: Record<string, HintParam>, t: Translate, lang: string): string {
  const proxy = str(p['proxy']) || 'unknown';
  const head = formatTemplate(t('front_terminated'), { proxy: proxyName(proxy, t, 'dat', str(p['server'])) });
  const note = certNote(str(p['issuer']), str(p['expiresAt']), t, lang);
  return note ? `${head} ${note}` : head;
}

/** The sentence of one hint, or null for an unknown key (the caller shows the English message). */
export function renderProxyHint(hint: ProxyHint | null | undefined, t: Translate, lang: string): string | null {
  if (!hint || typeof hint.key !== 'string') return null;
  const p = hint.params ?? {};
  switch (hint.key) {
    case 'proxy.not_forwarding':
      return notForwarding(p, t);
    case 'standalone.port80_unreachable':
      return port80Unreachable(p, t);
    case 'front.standalone':
      return t('front_standalone');
    case 'front.terminated':
      return terminated(p, t, lang);
    case 'front.passthrough':
      return formatTemplate(t('front_passthrough'), { proxy: subject(str(p['proxy']) || null, t) });
    case 'front.https_assigned_but_proxy_answers': {
      const proxy = str(p['proxy']) || 'unknown';
      return formatTemplate(t('front_https_assigned_but_proxy_answers'), {
        certName: str(p['certName']), proxyDat: proxyName(proxy, t, 'dat'), proxy: proxyName(proxy, t, 'nom'),
      });
    }
    default:
      return null;
  }
}

/** One line per hint (grouped by the server already); unknown keys are left out. */
export function renderProxyHints(
  hints: readonly ProxyHint[] | null | undefined, t: Translate, lang: string,
): Array<{ hint: ProxyHint; text: string; tone: 'warning' | 'info' | 'neutral' }> {
  return (hints ?? []).flatMap((hint) => {
    const text = renderProxyHint(hint, t, lang);
    return text ? [{ hint, text, tone: hintTone(hint) }] : [];
  });
}

/** The front.terminated hint of acme-suggestions / setup-state `httpsProvidedBy`. */
export function providedByHint(p: HttpsProvidedBy): ProxyHint {
  return { key: 'front.terminated', params: { proxy: p.proxy, issuer: p.issuer ?? '', expiresAt: p.expiresAt ?? '', hosts: [] } };
}

/** "HTTPS wird von Traefik bereitgestellt (…)" for httpsProvidedBy, '' for null. */
export function providedByText(p: HttpsProvidedBy | null | undefined, t: Translate, lang: string): string {
  return p ? renderProxyHint(providedByHint(p), t, lang) ?? '' : '';
}

/**
 * Compact evidence: "HTTP 404 · Server: nginx · Zertifikat: TRAEFIK DEFAULT CERT".
 * Accepts recorded evidence (port 80 / 443) and the status / server / certCn of a hint.
 */
export function evidenceText(
  items: ReadonlyArray<Partial<Pick<ProxyEvidence, 'status' | 'server' | 'certCn'>> | null | undefined>, t: Translate,
): string {
  let status: number | undefined;
  let server = '';
  let certCn = '';
  for (const e of items) {
    if (!e) continue;
    if (status === undefined && typeof e.status === 'number') status = e.status;
    if (!server && e.server) server = e.server;
    if (!certCn && e.certCn) certCn = e.certCn;
  }
  return [
    status !== undefined ? formatTemplate(t('proxy_ev_status'), { status }) : '',
    server ? formatTemplate(t('proxy_ev_server'), { server }) : '',
    certCn ? formatTemplate(t('proxy_ev_cert'), { cn: certCn }) : '',
  ].filter(Boolean).join(' · ');
}

/** The evidence parameters of a hint (status / server / certCn), as evidenceText input. */
export function hintEvidence(hint: ProxyHint | null | undefined): Partial<Pick<ProxyEvidence, 'status' | 'server' | 'certCn'>> | null {
  if (!hint) return null;
  const p = hint.params ?? {};
  return {
    ...(typeof p['status'] === 'number' ? { status: p['status'] } : {}),
    ...(typeof p['server'] === 'string' ? { server: p['server'] } : {}),
    ...(typeof p['certCn'] === 'string' ? { certCn: p['certCn'] } : {}),
  };
}

/** The HTTPS badge text while a proxy terminates HTTPS: "HTTPS wird von Traefik bereitgestellt". */
export function httpsByProxyText(front: FrontInfo | null | undefined, t: Translate): string | null {
  if (!front || front.mode !== 'terminated') return null;
  const server = front.hint?.key === 'front.terminated' ? str(front.hint.params['server']) : '';
  return formatTemplate(t('front_https_badge'), { proxy: proxyName(front.proxy ?? 'unknown', t, 'dat', server) });
}
