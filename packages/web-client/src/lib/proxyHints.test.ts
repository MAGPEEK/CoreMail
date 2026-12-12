/**
 * 10.9: the setup wizard's proxy-hint renderer (same sentences as the BCP's
 * admin-panel lib/proxyHints.ts). Run: node --test src/lib/proxyHints.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evidenceText, joinList, providedByText, proxyName, renderProxyHint, renderProxyHints, type ProxyHint } from './proxyHints.ts';
import { translations } from '../i18n/translations.ts';

const tDe = (k: string) => (translations.de as Record<string, string>)[k] ?? `!${k}`;
const tEn = (k: string) => (translations.en as Record<string, string>)[k] ?? `!${k}`;
const H = 'imap.heybuddy.fit';
const PROXIES = ['traefik', 'ingress-nginx', 'nginx', 'caddy', 'haproxy', 'cloudflare', 'unknown'] as const;
const DEPLOYMENTS = ['kubernetes', 'docker', 'synology', 'bare'] as const;
const fixOf = (proxy: string, d: string): string => {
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
const nf = (proxy: string, deployment: string, hosts: string[] = [H], extra: Record<string, string | number> = {}): ProxyHint => ({
  key: 'proxy.not_forwarding', params: { proxy, deployment, hosts, check: 'http-01', fix: fixOf(proxy, deployment), ...extra },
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

test('every proxy × deployment renders in DE and EN without placeholders', () => {
  for (const proxy of PROXIES) {
    for (const d of DEPLOYMENTS) {
      for (const [t, lang] of [[tDe, 'de'], [tEn, 'en']] as const) {
        const text = renderProxyHint(nf(proxy, d), t, lang);
        assert.ok(text && text.includes(' — ') && text.includes(H), `${proxy}/${d}/${lang}: ${text}`);
        assert.doesNotMatch(text, /\{\w+\}|!wiz_/, `${proxy}/${d}/${lang}: ${text}`);
      }
    }
  }
});

test('EN, several hosts, port 80 unreachable', () => {
  assert.equal(renderProxyHint(nf('traefik', 'kubernetes'), tEn, 'en'),
    'Traefik (Kubernetes ingress) does not forward imap.heybuddy.fit to CoreMail — add the host to ingress.extraHosts');
  assert.equal(renderProxyHint(nf('traefik', 'kubernetes', [H, 'pop3.heybuddy.fit', 'smtp.heybuddy.fit']), tDe, 'de'),
    'Traefik (Kubernetes-Ingress) leitet imap.heybuddy.fit, pop3.heybuddy.fit und smtp.heybuddy.fit nicht an CoreMail weiter — Hosts in ingress.extraHosts eintragen');
  assert.equal(joinList(['a', 'b', 'c'], tEn), 'a, b and c');
  const p80 = (deployment: string, fix: string): ProxyHint => ({ key: 'standalone.port80_unreachable', params: { hosts: [H], deployment, check: 'http-01', fix } });
  assert.equal(renderProxyHint(p80('bare', 'nat_port80'), tDe, 'de'),
    'Port 80 von imap.heybuddy.fit ist aus dem Internet nicht erreichbar — im Router bzw. in der Firewall Port 80 (TCP) per NAT an CoreMail weiterleiten');
  assert.match(renderProxyHint(p80('synology', 'publish_port80'), tDe, 'de')!, /\(Synology: ports "80:80"\)/);
  assert.match(renderProxyHint(p80('kubernetes', 'service_port80'), tEn, 'en')!, /ports\.http in the Helm chart, service type LoadBalancer/);
});

test('front.terminated / httpsProvidedBy', () => {
  assert.equal(providedByText({ proxy: 'traefik', issuer: 'R11', expiresAt: '2027-03-01T12:00:00.000Z' }, tDe, 'de'),
    'HTTPS wird von Traefik bereitgestellt (Zertifikat von R11, gültig bis 01.03.2027)');
  assert.equal(providedByText({ proxy: 'traefik', issuer: 'R11', expiresAt: '2027-03-01T12:00:00.000Z' }, tEn, 'en'),
    'HTTPS is provided by Traefik (certificate from R11, valid until 01/03/2027)');
  assert.equal(providedByText({ proxy: 'unknown', issuer: null, expiresAt: null }, tDe, 'de'), 'HTTPS wird von einem unbekannten Proxy bereitgestellt');
  assert.equal(providedByText(null, tDe, 'de'), '');
  assert.equal(tDe('wiz_front_mail_direct'), 'SMTP, IMAP und POP3 brauchen weiterhin ein CoreMail-Zertifikat.');
  assert.equal(proxyName('unknown', tDe, 'nom', 'Apache'), 'ein unbekannter Proxy (Server: Apache)');
});

test('unknown keys and missing hosts render nothing; evidence compact', () => {
  assert.equal(renderProxyHint({ key: 'front.standalone', params: {} }, tDe, 'de'), null);
  assert.equal(renderProxyHint({ key: 'proxy.not_forwarding', params: { proxy: 'nginx', hosts: [] } }, tDe, 'de'), null);
  assert.deepEqual(renderProxyHints([{ key: 'x', params: {} }, nf('nginx', 'bare')], tDe, 'de').length, 1);
  assert.equal(evidenceText([{ port: 80, status: 404, server: null }, { port: 443, certCn: 'TRAEFIK DEFAULT CERT' }], tDe),
    'HTTP 404 · Zertifikat: TRAEFIK DEFAULT CERT');
});

test('every wiz_proxy_ / wiz_front_ key exists in DE and EN', () => {
  for (const k of Object.keys(translations.de).filter((k) => k.startsWith('wiz_proxy_') || k.startsWith('wiz_front_'))) {
    assert.ok((translations.en as Record<string, string>)[k], k);
  }
});
