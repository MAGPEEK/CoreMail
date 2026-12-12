/**
 * 10.9: rendering of the structured proxy hints (api-gateway lib/proxy-detect.ts).
 * Run: node --test src/lib/proxyHints.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deploymentLabel, evidenceText, formatTemplate, hintEvidence, hintTone, httpsByProxyText, joinList, providedByText,
  proxyName, renderProxyHint, renderProxyHints, type Deployment, type ProxyHint, type ProxyKind,
} from './proxyHints.ts';
import { translations } from '../i18n/translations.ts';

const tDe = (k: string) => (translations.de as Record<string, string>)[k] ?? `!${k}`;
const tEn = (k: string) => (translations.en as Record<string, string>)[k] ?? `!${k}`;

const H = 'imap.heybuddy.fit';
const PROXIES: ProxyKind[] = ['traefik', 'ingress-nginx', 'nginx', 'caddy', 'haproxy', 'cloudflare', 'unknown'];
const DEPLOYMENTS: Deployment[] = ['kubernetes', 'docker', 'synology', 'bare'];
/** Same table as proxyFix() in the gateway. */
const fixOf = (proxy: ProxyKind, d: Deployment): string => {
  switch (proxy) {
    case 'traefik': return d === 'kubernetes' ? 'helm_extra_hosts' : 'traefik_router_rule';
    case 'ingress-nginx': return d === 'kubernetes' ? 'helm_extra_hosts' : 'nginx_server_name';
    case 'nginx': return 'nginx_server_name';
    case 'caddy': return 'caddy_site_block';
    case 'haproxy': return 'haproxy_backend';
    case 'cloudflare': return 'cloudflare_dns_only';
    default: return 'generic_server_header';
  }
};
const nf = (proxy: ProxyKind, deployment: Deployment, hosts: string[] = [H], extra: Record<string, string | number> = {}): ProxyHint => ({
  key: 'proxy.not_forwarding', params: { proxy, deployment, hosts, check: 'http-01', fix: fixOf(proxy, deployment), ...extra },
});

test('formatTemplate fills placeholders and leaves unknown ones', () => {
  assert.equal(formatTemplate('{a} und {b} {c}', { a: 'x', b: 2 }), 'x und 2 {c}');
});

test('host lists: "a", "a und b", "a, b und c" / "and"', () => {
  assert.equal(joinList([], tDe), '');
  assert.equal(joinList(['a'], tDe), 'a');
  assert.equal(joinList(['a', 'b'], tDe), 'a und b');
  assert.equal(joinList(['a', 'b', 'c'], tDe), 'a, b und c');
  assert.equal(joinList(['a', 'b', 'c'], tEn), 'a, b and c');
});

test('display names and deployment labels', () => {
  assert.deepEqual(['traefik', 'ingress-nginx', 'nginx', 'caddy', 'haproxy', 'cloudflare'].map((p) => proxyName(p, tDe)),
    ['Traefik', 'ingress-nginx', 'nginx', 'Caddy', 'HAProxy', 'Cloudflare']);
  assert.equal(proxyName('unknown', tDe), 'ein unbekannter Proxy');
  assert.equal(proxyName('unknown', tDe, 'nom', 'Apache'), 'ein unbekannter Proxy (Server: Apache)');
  assert.equal(proxyName('unknown', tDe, 'dat', 'Apache'), 'einem unbekannten Proxy (Server: Apache)');
  assert.equal(proxyName('unknown', tEn, 'nom', 'Apache'), 'an unknown proxy (Server: Apache)');
  assert.equal(proxyName('unknown', tEn), 'an unknown proxy');
  assert.deepEqual(DEPLOYMENTS.map((d) => deploymentLabel(d, tDe)), ['Kubernetes-Ingress', 'Docker', 'Synology', 'Server']);
  assert.deepEqual(DEPLOYMENTS.map((d) => deploymentLabel(d, tEn)), ['Kubernetes ingress', 'Docker', 'Synology', 'server']);
});

test('required DE sentences, literally', () => {
  assert.equal(renderProxyHint(nf('traefik', 'kubernetes'), tDe, 'de'),
    'Traefik (Kubernetes-Ingress) leitet imap.heybuddy.fit nicht an CoreMail weiter — Host in ingress.extraHosts eintragen');
  assert.equal(renderProxyHint(nf('nginx', 'bare'), tDe, 'de'),
    'nginx leitet imap.heybuddy.fit nicht an CoreMail weiter — server_name imap.heybuddy.fit und proxy_pass zu CoreMail ergänzen');
  assert.equal(renderProxyHint(nf('traefik', 'docker'), tDe, 'de'),
    'Traefik (Docker) leitet imap.heybuddy.fit nicht an CoreMail weiter — Router-Regel Host(`imap.heybuddy.fit`) für den CoreMail-Container ergänzen (Label traefik.http.routers.<name>.rule)');
  assert.equal(renderProxyHint(nf('caddy', 'bare'), tDe, 'de'),
    'Caddy leitet imap.heybuddy.fit nicht an CoreMail weiter — Site-Block für imap.heybuddy.fit mit reverse_proxy zu CoreMail anlegen');
  assert.equal(renderProxyHint(nf('haproxy', 'bare'), tDe, 'de'),
    'HAProxy leitet imap.heybuddy.fit nicht an CoreMail weiter — im frontend acl (hdr(host) -i imap.heybuddy.fit) und use_backend zum CoreMail-Backend ergänzen');
  assert.equal(renderProxyHint(nf('cloudflare', 'docker'), tDe, 'de'),
    'Cloudflare leitet imap.heybuddy.fit nicht an CoreMail weiter — DNS-Eintrag imap.heybuddy.fit auf „DNS only“ stellen (graue Wolke) — Mail-Protokolle laufen nicht über Cloudflare');
  assert.equal(renderProxyHint(nf('unknown', 'bare', [H], { server: 'Apache/2.4.57 (Debian)', status: 404 }), tDe, 'de'),
    'Ein unbekannter Proxy (Server: Apache/2.4.57 (Debian)) leitet imap.heybuddy.fit nicht an CoreMail weiter — den Webserver mit dem Server-Header „Apache/2.4.57 (Debian)“ so einrichten, dass er imap.heybuddy.fit an CoreMail weiterleitet');
  assert.equal(renderProxyHint(nf('unknown', 'docker'), tDe, 'de'),
    'Ein unbekannter Proxy leitet imap.heybuddy.fit nicht an CoreMail weiter — den vorgeschalteten Webserver so einrichten, dass er imap.heybuddy.fit an CoreMail weiterleitet');
});

test('every proxy × deployment renders in DE and EN with a fix and without placeholders', () => {
  for (const proxy of PROXIES) {
    for (const d of DEPLOYMENTS) {
      for (const [t, lang, verb] of [[tDe, 'de', 'nicht an CoreMail weiter — '], [tEn, 'en', 'does not forward']] as const) {
        const text = renderProxyHint(nf(proxy, d), t, lang);
        assert.ok(text, `${proxy}/${d}/${lang}`);
        assert.ok(text.includes(verb), `${proxy}/${d}/${lang}: ${text}`);
        assert.ok(text.includes(' — '), `${proxy}/${d}/${lang} has a fix: ${text}`);
        assert.doesNotMatch(text, /\{\w+\}|!proxy_|!front_/, `${proxy}/${d}/${lang}: ${text}`);
        assert.ok(text.includes(H));
        // the deployment is named for a recognised proxy (not Cloudflare) outside a plain server
        const label = deploymentLabel(d, t);
        const named = proxy !== 'unknown' && proxy !== 'cloudflare' && d !== 'bare';
        assert.equal(text.includes(`(${label})`), named, `${proxy}/${d}/${lang}: ${text}`);
      }
    }
  }
});

test('EN equivalents', () => {
  assert.equal(renderProxyHint(nf('traefik', 'kubernetes'), tEn, 'en'),
    'Traefik (Kubernetes ingress) does not forward imap.heybuddy.fit to CoreMail — add the host to ingress.extraHosts');
  assert.equal(renderProxyHint(nf('nginx', 'bare'), tEn, 'en'),
    'nginx does not forward imap.heybuddy.fit to CoreMail — add server_name imap.heybuddy.fit and proxy_pass to CoreMail');
  assert.equal(renderProxyHint(nf('cloudflare', 'bare'), tEn, 'en'),
    'Cloudflare does not forward imap.heybuddy.fit to CoreMail — set the DNS record imap.heybuddy.fit to “DNS only” (grey cloud) — mail protocols do not pass through Cloudflare');
  assert.equal(renderProxyHint(nf('unknown', 'bare', [H], { server: 'Apache' }), tEn, 'en'),
    'An unknown proxy (Server: Apache) does not forward imap.heybuddy.fit to CoreMail — configure the web server with the Server header “Apache” to forward imap.heybuddy.fit to CoreMail');
});

test('several hosts are grouped in one sentence', () => {
  const hosts = ['imap.heybuddy.fit', 'pop3.heybuddy.fit', 'smtp.heybuddy.fit'];
  assert.equal(renderProxyHint(nf('traefik', 'kubernetes', hosts), tDe, 'de'),
    'Traefik (Kubernetes-Ingress) leitet imap.heybuddy.fit, pop3.heybuddy.fit und smtp.heybuddy.fit nicht an CoreMail weiter — Hosts in ingress.extraHosts eintragen');
  assert.equal(renderProxyHint(nf('nginx', 'bare', hosts.slice(0, 2)), tDe, 'de'),
    'nginx leitet imap.heybuddy.fit und pop3.heybuddy.fit nicht an CoreMail weiter — server_name imap.heybuddy.fit pop3.heybuddy.fit und proxy_pass zu CoreMail ergänzen');
  assert.match(renderProxyHint(nf('traefik', 'docker', hosts.slice(0, 2)), tDe, 'de')!,
    /Host\(`imap\.heybuddy\.fit`\) \|\| Host\(`pop3\.heybuddy\.fit`\)/);
  assert.match(renderProxyHint(nf('cloudflare', 'bare', hosts.slice(0, 2)), tDe, 'de')!, /DNS-Einträge imap\.heybuddy\.fit und pop3\.heybuddy\.fit/);
  assert.match(renderProxyHint(nf('caddy', 'bare', hosts), tEn, 'en')!, /a site block for imap\.heybuddy\.fit, pop3\.heybuddy\.fit and smtp\.heybuddy\.fit/);
});

test('standalone.port80_unreachable per fix', () => {
  const p80 = (deployment: Deployment, fix: string, hosts = [H]): ProxyHint => ({
    key: 'standalone.port80_unreachable', params: { hosts, deployment, check: 'http-01', fix },
  });
  assert.equal(renderProxyHint(p80('bare', 'nat_port80'), tDe, 'de'),
    'Port 80 von imap.heybuddy.fit ist aus dem Internet nicht erreichbar — im Router bzw. in der Firewall Port 80 (TCP) per NAT an CoreMail weiterleiten');
  assert.equal(renderProxyHint(p80('docker', 'publish_port80'), tDe, 'de'),
    'Port 80 von imap.heybuddy.fit ist aus dem Internet nicht erreichbar — Port 80 des CoreMail-Containers veröffentlichen (Docker: ports "80:80") und im Router an diesen Server weiterleiten');
  assert.match(renderProxyHint(p80('synology', 'publish_port80'), tDe, 'de')!, /\(Synology: ports "80:80"\)/);
  assert.equal(renderProxyHint(p80('kubernetes', 'service_port80', [H, 'mail.heybuddy.fit']), tDe, 'de'),
    'Port 80 von imap.heybuddy.fit und mail.heybuddy.fit ist aus dem Internet nicht erreichbar — Port 80 über den mailService freigeben (ports.http im Helm-Chart, Service-Typ LoadBalancer)');
  assert.equal(renderProxyHint(p80('bare', 'nat_port80'), tEn, 'en'),
    'Port 80 of imap.heybuddy.fit cannot be reached from the internet — forward port 80 (TCP) to CoreMail in the router or firewall (NAT)');
  assert.equal(renderProxyHint(p80('bare', 'other'), tDe, 'de'), 'Port 80 von imap.heybuddy.fit ist aus dem Internet nicht erreichbar', 'unknown fix: sentence only');
});

test('front hints', () => {
  const exp = '2027-03-01T12:00:00.000Z';
  const term = (params: Record<string, string | string[]>): ProxyHint => ({ key: 'front.terminated', params: { hosts: [], issuer: '', expiresAt: '', ...params } });
  assert.equal(renderProxyHint(term({ proxy: 'traefik', issuer: 'R11', expiresAt: exp }), tDe, 'de'),
    'HTTPS wird von Traefik bereitgestellt (Zertifikat von R11, gültig bis 01.03.2027)');
  assert.equal(renderProxyHint(term({ proxy: 'traefik', issuer: 'R11', expiresAt: exp }), tEn, 'en'),
    'HTTPS is provided by Traefik (certificate from R11, valid until 01/03/2027)');
  assert.equal(renderProxyHint(term({ proxy: 'nginx' }), tDe, 'de'), 'HTTPS wird von nginx bereitgestellt');
  assert.equal(renderProxyHint(term({ proxy: 'caddy', issuer: 'E6' }), tDe, 'de'), 'HTTPS wird von Caddy bereitgestellt (Zertifikat von E6)');
  assert.equal(renderProxyHint(term({ proxy: 'haproxy', expiresAt: exp }), tDe, 'de'), 'HTTPS wird von HAProxy bereitgestellt (Zertifikat gültig bis 01.03.2027)');
  assert.equal(renderProxyHint(term({ proxy: 'unknown', server: 'Apache' }), tDe, 'de'),
    'HTTPS wird von einem unbekannten Proxy (Server: Apache) bereitgestellt');
  assert.equal(renderProxyHint({ key: 'front.standalone', params: {} }, tDe, 'de'), 'Kein Proxy — CoreMail bedient HTTPS direkt');
  assert.equal(renderProxyHint({ key: 'front.standalone', params: {} }, tEn, 'en'), 'No proxy — CoreMail serves HTTPS itself');
  assert.equal(renderProxyHint({ key: 'front.passthrough', params: { proxy: 'haproxy' } }, tDe, 'de'),
    'HAProxy reicht TLS an CoreMail durch — CoreMail bedient HTTPS mit eigenem Zertifikat');
  assert.equal(renderProxyHint({ key: 'front.passthrough', params: {} }, tDe, 'de'),
    'Ein Proxy reicht TLS an CoreMail durch — CoreMail bedient HTTPS mit eigenem Zertifikat');
  assert.equal(renderProxyHint({ key: 'front.passthrough', params: { proxy: 'unknown' } }, tEn, 'en'),
    'An unknown proxy passes TLS through to CoreMail — CoreMail serves HTTPS with its own certificate');
  assert.equal(renderProxyHint({ key: 'front.https_assigned_but_proxy_answers', params: { proxy: 'traefik', certName: 'mail.heybuddy.fit' } }, tDe, 'de'),
    'HTTPS ist „mail.heybuddy.fit“ zugewiesen, aber Clients erhalten das Zertifikat von Traefik, weil Traefik HTTPS beantwortet');
  assert.equal(renderProxyHint({ key: 'front.https_assigned_but_proxy_answers', params: { proxy: 'unknown', certName: 'x' } }, tDe, 'de'),
    'HTTPS ist „x“ zugewiesen, aber Clients erhalten das Zertifikat von einem unbekannten Proxy, weil ein unbekannter Proxy HTTPS beantwortet');
  assert.equal(renderProxyHint({ key: 'front.https_assigned_but_proxy_answers', params: { proxy: 'traefik', certName: 'x' } }, tEn, 'en'),
    'HTTPS is assigned to “x”, but clients get the certificate of Traefik because Traefik answers HTTPS');
});

test('unknown keys and missing params: nothing (the caller shows the message)', () => {
  assert.equal(renderProxyHint({ key: 'proxy.something_new', params: {} }, tDe, 'de'), null);
  assert.equal(renderProxyHint(null, tDe, 'de'), null);
  assert.equal(renderProxyHint({ key: 'proxy.not_forwarding', params: { proxy: 'nginx', hosts: [] } }, tDe, 'de'), null);
  assert.equal(renderProxyHint({ key: 'proxy.not_forwarding', params: { proxy: 'nginx', hosts: [H] } }, tDe, 'de'),
    'nginx leitet imap.heybuddy.fit nicht an CoreMail weiter', 'without fix: sentence only');
  const lines = renderProxyHints([nf('traefik', 'kubernetes'), { key: 'x.y', params: {} }, { key: 'front.standalone', params: {} }], tDe, 'de');
  assert.deepEqual(lines.map((l) => l.tone), ['warning', 'neutral']);
  assert.equal(renderProxyHints(undefined, tDe, 'de').length, 0);
});

test('tones', () => {
  assert.equal(hintTone({ key: 'proxy.not_forwarding', params: {} }), 'warning');
  assert.equal(hintTone({ key: 'standalone.port80_unreachable', params: {} }), 'warning');
  assert.equal(hintTone({ key: 'front.https_assigned_but_proxy_answers', params: {} }), 'warning');
  assert.equal(hintTone({ key: 'front.terminated', params: {} }), 'info');
  assert.equal(hintTone({ key: 'front.standalone', params: {} }), 'neutral');
  assert.equal(hintTone(null), 'neutral');
});

test('evidence: status, Server header, certificate CN; first value wins', () => {
  assert.equal(evidenceText([{ status: 404, server: 'nginx' }, { certCn: 'TRAEFIK DEFAULT CERT', server: 'x' }], tDe),
    'HTTP 404 · Server: nginx · Zertifikat: TRAEFIK DEFAULT CERT');
  assert.equal(evidenceText([{ certCn: 'TRAEFIK DEFAULT CERT' }], tEn), 'Certificate: TRAEFIK DEFAULT CERT');
  assert.equal(evidenceText([null, undefined, {}], tDe), '');
  assert.equal(evidenceText([hintEvidence(nf('traefik', 'kubernetes', [H], { status: 404, certCn: 'C' }))], tDe), 'HTTP 404 · Zertifikat: C');
});

test('httpsProvidedBy and the HTTPS badge text', () => {
  assert.equal(providedByText({ proxy: 'traefik', issuer: 'R11', expiresAt: '2027-03-01T12:00:00.000Z' }, tDe, 'de'),
    'HTTPS wird von Traefik bereitgestellt (Zertifikat von R11, gültig bis 01.03.2027)');
  assert.equal(providedByText({ proxy: 'cloudflare', issuer: null, expiresAt: null }, tEn, 'en'), 'HTTPS is provided by Cloudflare');
  assert.equal(providedByText(null, tDe, 'de'), '');
  assert.equal(httpsByProxyText({ mode: 'terminated', proxy: 'traefik', deployment: 'kubernetes', hint: null, evidence: null }, tDe),
    'HTTPS wird von Traefik bereitgestellt');
  assert.equal(httpsByProxyText({ mode: 'terminated', proxy: 'unknown', deployment: 'bare', evidence: null,
    hint: { key: 'front.terminated', params: { proxy: 'unknown', server: 'Apache', hosts: [], issuer: '', expiresAt: '' } } }, tDe),
  'HTTPS wird von einem unbekannten Proxy (Server: Apache) bereitgestellt');
  assert.equal(httpsByProxyText({ mode: 'standalone', proxy: null, deployment: 'bare', hint: null, evidence: null }, tDe), null);
  assert.equal(httpsByProxyText(null, tDe), null);
});
