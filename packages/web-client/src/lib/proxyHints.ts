/**
 * 10.9: what stands in front of CoreMail — the setup wizard's renderer of the
 * structured proxy hints (api-gateway lib/proxy-detect.ts; the BCP has the full
 * renderer in admin-panel lib/proxyHints.ts, the two packages share no code).
 * Covers the keys the wizard can receive: proxy.not_forwarding and
 * standalone.port80_unreachable (pre-flight) and front.terminated
 * (httpsProvidedBy of GET /setup/certificate/status). Texts come from the
 * i18n templates `wiz_proxy_*` / `wiz_front_*` (DE + EN); an unknown key
 * renders to null and the caller keeps the server's message.
 *
 * Pure (texts through the passed translator) so node:test can load it.
 */

export type ProxyKind = 'traefik' | 'ingress-nginx' | 'nginx' | 'caddy' | 'haproxy' | 'cloudflare' | 'unknown';
export type HintParam = string | number | boolean | string[];
export interface ProxyHint { key: string; params: Record<string, HintParam> }
export interface ProxyEvidence { port: 80 | 443; status?: number; server?: string | null; certCn?: string | null }
export interface HttpsProvidedBy { proxy: ProxyKind; issuer: string | null; expiresAt: string | null }

/** Translator: key → text (the wizard's useT()). */
export type Translate = (key: string) => string;

const fill = (text: string, vars: Readonly<Record<string, string | number>>): string =>
  text.replace(/\{(\w+)\}/g, (m, k: string) => (vars[k] !== undefined ? String(vars[k]) : m));

const PROXY_NAMES: Record<Exclude<ProxyKind, 'unknown'>, string> = {
  traefik: 'Traefik', 'ingress-nginx': 'ingress-nginx', nginx: 'nginx', caddy: 'Caddy', haproxy: 'HAProxy', cloudflare: 'Cloudflare',
};

const str = (v: HintParam | undefined): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const list = (v: HintParam | undefined): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).filter((x) => typeof x === 'string' && x !== '');
const capitalize = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const known = (p: string): p is keyof typeof PROXY_NAMES => p in PROXY_NAMES;

/** "15.03.2027" / "15/03/2027". */
export function shortDate(iso: string | null | undefined, lang: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(lang === 'de' ? 'de-DE' : 'en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/** "a", "a und b", "a, b und c" / "and". */
export function joinList(items: readonly string[], t: Translate): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} ${t('wiz_proxy_list_and')} ${items[items.length - 1]}`;
}

/** Display name; 'nom' = subject ("ein unbekannter Proxy"), 'dat' = after "von" ("einem unbekannten Proxy"). */
export function proxyName(proxy: string | null | undefined, t: Translate, form: 'nom' | 'dat' = 'nom', server?: string): string {
  if (proxy && known(proxy)) return PROXY_NAMES[proxy];
  return server ? fill(t(`wiz_proxy_unknown_${form}_server`), { server }) : t(`wiz_proxy_unknown_${form}`);
}

export function deploymentLabel(deployment: string, t: Translate): string {
  switch (deployment) {
    case 'kubernetes': return t('wiz_proxy_deploy_kubernetes');
    case 'docker': return 'Docker';
    case 'synology': return 'Synology';
    case 'bare': return t('wiz_proxy_deploy_bare');
    default: return '';
  }
}

const FIXES = ['helm_extra_hosts', 'traefik_router_rule', 'nginx_server_name', 'caddy_site_block', 'haproxy_backend', 'cloudflare_dns_only'];

function notForwarding(p: Record<string, HintParam>, t: Translate): string | null {
  const hosts = list(p['hosts']);
  if (!hosts.length) return null;
  const proxy = str(p['proxy']) || 'unknown';
  const server = str(p['server']);
  const deployment = str(p['deployment']);
  const where = known(proxy) && proxy !== 'cloudflare' && deployment !== 'bare' ? deploymentLabel(deployment, t) : '';
  const who = (known(proxy) ? PROXY_NAMES[proxy] : capitalize(proxyName(proxy, t, 'nom', server))) + (where ? ` (${where})` : '');
  const many = hosts.length > 1;
  const fix = str(p['fix']);
  const fixKey = fix === 'generic_server_header'
    ? (server ? 'wiz_proxy_fix_generic_server_header' : 'wiz_proxy_fix_generic')
    : FIXES.includes(fix)
      ? `wiz_proxy_fix_${fix}${many && (fix === 'helm_extra_hosts' || fix === 'cloudflare_dns_only') ? '_many' : ''}`
      : null;
  const vars = {
    hosts: joinList(hosts, t), hostsSpace: hosts.join(' '), rule: hosts.map((h) => `Host(\`${h}\`)`).join(' || '), server,
  };
  const head = fill(t('wiz_proxy_not_forwarding'), { who, hosts: vars.hosts });
  return fixKey ? `${head} — ${fill(t(fixKey), vars)}` : head;
}

function port80Unreachable(p: Record<string, HintParam>, t: Translate): string | null {
  const hosts = list(p['hosts']);
  if (!hosts.length) return null;
  const fix = str(p['fix']);
  const head = fill(t('wiz_proxy_port80_unreachable'), { hosts: joinList(hosts, t) });
  return ['nat_port80', 'publish_port80', 'service_port80'].includes(fix)
    ? `${head} — ${fill(t(`wiz_proxy_fix_${fix}`), { deployment: deploymentLabel(str(p['deployment']), t) })}`
    : head;
}

function terminated(p: Record<string, HintParam>, t: Translate, lang: string): string {
  const head = fill(t('wiz_front_terminated'), { proxy: proxyName(str(p['proxy']) || 'unknown', t, 'dat', str(p['server'])) });
  const issuer = str(p['issuer']);
  const until = shortDate(str(p['expiresAt']) || null, lang);
  const note = issuer && until ? fill(t('wiz_front_cert_issuer_until'), { issuer, until })
    : issuer ? fill(t('wiz_front_cert_issuer'), { issuer })
      : until ? fill(t('wiz_front_cert_until'), { until }) : '';
  return note ? `${head} ${note}` : head;
}

/** The sentence of a hint, or null for a key the wizard does not know. */
export function renderProxyHint(hint: ProxyHint | null | undefined, t: Translate, lang: string): string | null {
  if (!hint || typeof hint.key !== 'string') return null;
  const p = hint.params ?? {};
  switch (hint.key) {
    case 'proxy.not_forwarding': return notForwarding(p, t);
    case 'standalone.port80_unreachable': return port80Unreachable(p, t);
    case 'front.terminated': return terminated(p, t, lang);
    default: return null;
  }
}

/** One line per (grouped) hint; unknown keys left out. */
export function renderProxyHints(hints: readonly ProxyHint[] | null | undefined, t: Translate, lang: string): string[] {
  return (hints ?? []).flatMap((h) => {
    const text = renderProxyHint(h, t, lang);
    return text ? [text] : [];
  });
}

/** "HTTPS wird von Traefik bereitgestellt (Zertifikat von R11, gültig bis 01.03.2027)" for httpsProvidedBy; '' for null. */
export function providedByText(p: HttpsProvidedBy | null | undefined, t: Translate, lang: string): string {
  if (!p) return '';
  return renderProxyHint({ key: 'front.terminated', params: { proxy: p.proxy, issuer: p.issuer ?? '', expiresAt: p.expiresAt ?? '', hosts: [] } }, t, lang) ?? '';
}

/** "HTTP 404 · Server: nginx · Zertifikat: TRAEFIK DEFAULT CERT" — first value of each wins. */
export function evidenceText(items: ReadonlyArray<Partial<ProxyEvidence> | null | undefined>, t: Translate): string {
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
    status !== undefined ? fill(t('wiz_proxy_ev_status'), { status }) : '',
    server ? fill(t('wiz_proxy_ev_server'), { server }) : '',
    certCn ? fill(t('wiz_proxy_ev_cert'), { cn: certCn }) : '',
  ].filter(Boolean).join(' · ');
}
