/**
 * 10.9: front detection — deployment, proxy fingerprints from recorded answers
 * (port 80 HTTP, port 443 TLS default certificates), sanitising, and the dynamic
 * hint builder (each proxy × each deployment, grouping, standalone, front modes).
 * Pure — no network.
 * Run: node --import tsx --test src/lib/proxy-detect.test.ts  (in packages/api-gateway)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFrontHint, buildProxyHints, bodySnippetOf, cnOf, DEPLOYMENTS, detectDeployment, evidenceFromHttp,
  evidenceFromTls, fingerprintProxy, mergeEvidence, port80Fix, PROXY_KINDS, proxyFix, sanitizeSnippet,
  withHttpsAssignment, type Deployment, type FrontInfo, type ProxyKind,
} from './proxy-detect.js';

/** CoreMail's own helmet CSP (middleware/security.ts). */
const COREMAIL_CSP = "default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';frame-ancestors 'none'";

// ── recorded answers ─────────────────────────────────────────────────────────

const REC = {
  /** Traefik without a router for the name (Kubernetes ingress, the real case on imap.heybuddy.fit). */
  traefik80: { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' }, body: '404 page not found\n' },
  traefik443: { certCn: 'TRAEFIK DEFAULT CERT', issuerCn: 'TRAEFIK DEFAULT CERT' },
  ingressNginx80: { status: 404, headers: { server: 'nginx', 'content-type': 'text/plain' }, body: 'default backend - 404' },
  ingressNginx443: { certCn: 'Kubernetes Ingress Controller Fake Certificate', issuerCn: 'Kubernetes Ingress Controller Fake Certificate' },
  nginxPage: '<html>\r\n<head><title>404 Not Found</title></head>\r\n<body>\r\n<center><h1>404 Not Found</h1></center>\r\n<hr><center>nginx/1.25.3</center>\r\n</body>\r\n</html>\r\n',
  caddy80: { status: 404, headers: { server: 'Caddy' }, body: '' },
  haproxy80: {
    status: 503, headers: { 'content-type': 'text/html', 'cache-control': 'no-cache' },
    body: '<html><body><h1>503 Service Unavailable</h1>\nNo server is available to handle this request.\n</body></html>\n',
  },
  cloudflare80: { status: 521, headers: { server: 'cloudflare', 'cf-ray': '8f1c2d3e4a5b6c7d-FRA', 'content-type': 'text/html' }, body: '<!DOCTYPE html><title>Web server is down</title>' },
  apache80: { status: 404, headers: { server: 'Apache/2.4.57 (Debian)', 'content-type': 'text/html; charset=iso-8859-1' }, body: '<!DOCTYPE HTML><html><head><title>404 Not Found</title></head><body><h1>Not Found</h1></body></html>' },
  /** CoreMail's own answers on its challenge route (server.ts) — never a proxy. */
  coremailNotFound: { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': COREMAIL_CSP, 'x-content-type-options': 'nosniff' }, body: 'Not found' },
  coremailInvalid: { status: 400, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': COREMAIL_CSP }, body: 'Invalid token' },
};

test('deployment: explicit COREMAIL_DEPLOYMENT wins, then Kubernetes, /.dockerenv, bare', () => {
  const none = () => false;
  const docker = (p: string) => p === '/.dockerenv';
  assert.equal(detectDeployment({}, none), 'bare');
  assert.equal(detectDeployment({}, docker), 'docker');
  assert.equal(detectDeployment({ KUBERNETES_SERVICE_HOST: '10.96.0.1' }, docker), 'kubernetes');
  assert.equal(detectDeployment({ COREMAIL_DEPLOYMENT: 'synology' }, docker), 'synology');
  assert.equal(detectDeployment({ COREMAIL_DEPLOYMENT: 'Bare', KUBERNETES_SERVICE_HOST: '10.96.0.1' }, docker), 'bare', 'explicit overrides');
  assert.equal(detectDeployment({ COREMAIL_DEPLOYMENT: 'docker' }, none), 'docker');
  assert.equal(detectDeployment({ COREMAIL_DEPLOYMENT: 'nonsense' }, none), 'bare', 'unknown value ignored');
  assert.equal(detectDeployment({ KUBERNETES_SERVICE_HOST: '  ' }, none), 'bare', 'blank is not set');
  assert.equal(detectDeployment({}, () => { throw new Error('EACCES'); }), 'bare', 'unreadable file system → bare');
});

test('fingerprint: Traefik (404 page not found text/plain, no Server; TRAEFIK DEFAULT CERT)', () => {
  const ev = evidenceFromHttp(80, REC.traefik80);
  assert.equal(ev.coremail, false);
  assert.equal(ev.server, null);
  assert.equal(ev.bodySnippet, '404 page not found');
  assert.equal(fingerprintProxy(ev), 'traefik');
  assert.equal(fingerprintProxy(evidenceFromTls(REC.traefik443)), 'traefik');
  assert.equal(fingerprintProxy([ev, evidenceFromTls(REC.traefik443)]), 'traefik');
  // the same body with a Server header is not Traefik's own answer
  assert.notEqual(fingerprintProxy(evidenceFromHttp(80, { ...REC.traefik80, headers: { ...REC.traefik80.headers, server: 'gunicorn' } })), 'traefik');
});

test('fingerprint: ingress-nginx (default backend body; fake certificate beats Server: nginx)', () => {
  assert.equal(fingerprintProxy(evidenceFromHttp(80, REC.ingressNginx80)), 'ingress-nginx');
  const nginxPage = evidenceFromHttp(80, { status: 404, headers: { server: 'nginx' }, body: REC.nginxPage });
  assert.equal(fingerprintProxy(nginxPage), 'nginx', 'the plain nginx page alone');
  assert.equal(fingerprintProxy([nginxPage, evidenceFromTls(REC.ingressNginx443)]), 'ingress-nginx', 'with the fake certificate');
});

test('fingerprint: nginx (Server header, or its error page when the header is hidden)', () => {
  assert.equal(fingerprintProxy(evidenceFromHttp(80, { status: 404, headers: { server: 'nginx/1.25.3' }, body: REC.nginxPage })), 'nginx');
  assert.equal(fingerprintProxy(evidenceFromHttp(80, { status: 502, headers: { server: 'openresty' }, body: '' })), 'nginx');
  const hidden = evidenceFromHttp(80, { status: 404, headers: {}, body: REC.nginxPage });
  assert.equal(hidden.bodySnippet, '404 Not Found 404 Not Found nginx/1.25.3', 'tags stripped');
  assert.equal(fingerprintProxy(hidden), 'nginx');
});

test('fingerprint: Caddy, HAProxy, Cloudflare', () => {
  assert.equal(fingerprintProxy(evidenceFromHttp(80, REC.caddy80)), 'caddy');
  assert.equal(fingerprintProxy(evidenceFromHttp(80, { status: 502, headers: { via: '1.1 Caddy' }, body: '' })), 'caddy');
  assert.equal(fingerprintProxy(evidenceFromHttp(80, REC.haproxy80)), 'haproxy');
  assert.equal(fingerprintProxy(evidenceFromHttp(80, { status: 504, headers: {}, body: '<html><body><h1>504 Gateway Time-out</h1>\nThe server didn\'t respond in time.\n</body></html>' })), 'haproxy');
  const cf = evidenceFromHttp(80, REC.cloudflare80);
  assert.equal(cf.cfRay, true);
  assert.equal(fingerprintProxy(cf), 'cloudflare');
  assert.equal(fingerprintProxy(evidenceFromHttp(80, { status: 403, headers: { 'cf-ray': 'x-AMS', server: 'nginx' }, body: '' })), 'cloudflare', 'cf-ray wins');
});

test('fingerprint: unknown carries the Server header; a foreign answer without one is unknown too', () => {
  const ev = evidenceFromHttp(80, REC.apache80);
  assert.equal(fingerprintProxy(ev), 'unknown');
  assert.equal(ev.server, 'Apache/2.4.57 (Debian)');
  assert.equal(fingerprintProxy(evidenceFromHttp(80, { status: 404, headers: { 'content-type': 'text/html' }, body: 'Nothing here' })), 'unknown');
});

test('fingerprint: CoreMail\'s own answer is never a proxy; a CoreMail answer relayed by a proxy names the proxy', () => {
  for (const rec of [REC.coremailNotFound, REC.coremailInvalid]) {
    const ev = evidenceFromHttp(80, rec);
    assert.equal(ev.coremail, true);
    assert.equal(fingerprintProxy(ev), null);
  }
  assert.equal(fingerprintProxy(evidenceFromHttp(80, { status: 200, headers: { 'content-security-policy': COREMAIL_CSP }, body: '404 page not found' })), null, 'CoreMail serving that text is not Traefik');
  // nothing recorded but the body (old serving without headers): no decision
  assert.equal(fingerprintProxy(evidenceFromHttp(80, { status: 404, body: 'Not found' })), null);
  assert.equal(fingerprintProxy([]), null);
  assert.equal(fingerprintProxy(null), null);
  // own certificate on 443 is no evidence of a proxy
  assert.equal(fingerprintProxy(evidenceFromTls({ certCn: 'mail.example.com', issuerCn: 'R11' })), null);
  // terminated in front: nginx relays CoreMail's answer
  assert.equal(fingerprintProxy(evidenceFromHttp(443, { status: 200, headers: { server: 'nginx', 'content-security-policy': COREMAIL_CSP }, body: '<!doctype html>' })), 'nginx');
});

test('evidence: sanitised, ≤ 120 chars, no redirect target, no URLs; merge fills gaps', () => {
  assert.equal(sanitizeSnippet('a\u0000b\r\n\tcéd'), 'a b c d');
  assert.equal(sanitizeSnippet('x'.repeat(500))!.length, 120);
  assert.equal(sanitizeSnippet('   '), null);
  assert.equal(sanitizeSnippet(undefined), null);
  const redirect = evidenceFromHttp(80, { status: 301, headers: { server: 'nginx', location: 'http://10.0.0.1/secret' }, body: '<a href="http://10.0.0.1/secret">moved</a>' });
  assert.equal(redirect.bodySnippet, null, 'a redirect carries no body snippet');
  assert.doesNotMatch(JSON.stringify(redirect), /10\.0\.0\.1|secret|location/i);
  assert.equal(bodySnippetOf('Moved to https://internal.example/x and www.internal.example'), 'Moved to and');
  assert.equal(bodySnippetOf('y'.repeat(1000))!.length, 120);
  const long = evidenceFromHttp(80, { status: 404, headers: { server: 'S'.repeat(300) }, body: '' });
  assert.equal(long.server!.length, 120);
  const merged = mergeEvidence(evidenceFromTls(REC.traefik443), evidenceFromHttp(443, { status: 404, headers: {}, body: 'x' }));
  assert.deepEqual([merged?.certCn, merged?.status, merged?.bodySnippet], ['TRAEFIK DEFAULT CERT', 404, 'x']);
  assert.equal(cnOf('C=US, O=Let\'s Encrypt, CN=R11'), 'R11');
  assert.equal(cnOf('C=US\nO=Let\'s Encrypt\nCN=E6'), 'E6');
  assert.equal(cnOf('O=No CN'), null);
});

// ── hints ─────────────────────────────────────────────────────────────────────

const EXPECTED_FIX: Record<ProxyKind, Record<Deployment, string>> = {
  traefik: { kubernetes: 'helm_extra_hosts', docker: 'traefik_router_rule', synology: 'traefik_router_rule', bare: 'traefik_router_rule' },
  'ingress-nginx': { kubernetes: 'helm_extra_hosts', docker: 'nginx_server_name', synology: 'nginx_server_name', bare: 'nginx_server_name' },
  nginx: { kubernetes: 'nginx_server_name', docker: 'nginx_server_name', synology: 'nginx_server_name', bare: 'nginx_server_name' },
  caddy: { kubernetes: 'caddy_site_block', docker: 'caddy_site_block', synology: 'caddy_site_block', bare: 'caddy_site_block' },
  haproxy: { kubernetes: 'haproxy_backend', docker: 'haproxy_backend', synology: 'haproxy_backend', bare: 'haproxy_backend' },
  cloudflare: { kubernetes: 'cloudflare_dns_only', docker: 'cloudflare_dns_only', synology: 'cloudflare_dns_only', bare: 'cloudflare_dns_only' },
  unknown: { kubernetes: 'generic_server_header', docker: 'generic_server_header', synology: 'generic_server_header', bare: 'generic_server_header' },
};

test('hints: proxy.not_forwarding for each proxy × each deployment (fix sub-key, params)', () => {
  for (const proxy of PROXY_KINDS) {
    for (const deployment of DEPLOYMENTS) {
      assert.equal(proxyFix(proxy, deployment), EXPECTED_FIX[proxy][deployment], `${proxy}/${deployment}`);
      const hints = buildProxyHints([{ host: 'imap.heybuddy.fit', check: 'http-01', proxy }], deployment);
      assert.deepEqual(hints, [{
        key: 'proxy.not_forwarding',
        params: { proxy, deployment, hosts: ['imap.heybuddy.fit'], check: 'http-01', fix: EXPECTED_FIX[proxy][deployment] },
      }], `${proxy}/${deployment}`);
    }
  }
});

test('hints: several names of one proxy are grouped; checks and proxies stay apart; evidence fills server/status/certCn', () => {
  const traefik = evidenceFromHttp(80, REC.traefik80);
  const hints = buildProxyHints([
    { host: 'imap.heybuddy.fit', check: 'http-01', proxy: 'traefik', evidence: mergeEvidence(traefik, { port: 80, certCn: 'TRAEFIK DEFAULT CERT' }) },
    { host: 'POP3.heybuddy.fit', check: 'http-01', proxy: 'traefik', evidence: traefik },
    { host: 'imap.heybuddy.fit', check: 'http-01', proxy: 'traefik', evidence: traefik },
    { host: 'mail.heybuddy.fit', check: 'https', proxy: 'traefik' },
    { host: 'smtp.heybuddy.fit', check: 'http-01', proxy: 'unknown', evidence: evidenceFromHttp(80, REC.apache80) },
  ], 'kubernetes');
  assert.deepEqual(hints, [
    { key: 'proxy.not_forwarding', params: { proxy: 'traefik', deployment: 'kubernetes', hosts: ['imap.heybuddy.fit', 'pop3.heybuddy.fit'], check: 'http-01', fix: 'helm_extra_hosts', status: 404, certCn: 'TRAEFIK DEFAULT CERT' } },
    { key: 'proxy.not_forwarding', params: { proxy: 'traefik', deployment: 'kubernetes', hosts: ['mail.heybuddy.fit'], check: 'https', fix: 'helm_extra_hosts' } },
    { key: 'proxy.not_forwarding', params: { proxy: 'unknown', deployment: 'kubernetes', hosts: ['smtp.heybuddy.fit'], check: 'http-01', fix: 'generic_server_header', server: 'Apache/2.4.57 (Debian)', status: 404 } },
  ]);
});

test('hints: Cloudflare → DNS only', () => {
  const hints = buildProxyHints([
    { host: 'mail.example.com', check: 'http-01', proxy: 'cloudflare', evidence: evidenceFromHttp(80, REC.cloudflare80) },
    { host: 'autodiscover.example.com', check: 'http-01', proxy: 'cloudflare' },
  ], 'docker');
  assert.deepEqual(hints, [{ key: 'proxy.not_forwarding', params: {
    proxy: 'cloudflare', deployment: 'docker', hosts: ['mail.example.com', 'autodiscover.example.com'], check: 'http-01',
    fix: 'cloudflare_dns_only', server: 'cloudflare', status: 521,
  } }]);
});

test('hints: standalone — nothing on port 80 → port80_unreachable per deployment; an answer without proxy → no hint', () => {
  const fixes: Record<Deployment, string> = { bare: 'nat_port80', docker: 'publish_port80', synology: 'publish_port80', kubernetes: 'service_port80' };
  for (const deployment of DEPLOYMENTS) {
    assert.equal(port80Fix(deployment), fixes[deployment]);
    assert.deepEqual(buildProxyHints([
      { host: 'mail.example.com', check: 'http-01', proxy: null, unreachable: true },
      { host: 'autodiscover.example.com', check: 'http-01', proxy: null, unreachable: true },
      { host: 'autoconfig.example.com', check: 'http-01', proxy: null },
      { host: 'mail.example.com', check: 'https', proxy: null, unreachable: true },
    ], deployment), [{ key: 'standalone.port80_unreachable', params: {
      hosts: ['mail.example.com', 'autodiscover.example.com'], deployment, check: 'http-01', fix: fixes[deployment],
    } }]);
  }
  assert.deepEqual(buildProxyHints([], 'bare'), []);
  // mixed: one name behind Traefik, one unreachable
  assert.deepEqual(buildProxyHints([
    { host: 'a.example.com', check: 'http-01', proxy: null, unreachable: true },
    { host: 'b.example.com', check: 'http-01', proxy: 'traefik' },
  ], 'docker').map((h) => h.key), ['standalone.port80_unreachable', 'proxy.not_forwarding']);
});

test('front hints: standalone, terminated, passthrough, assigned-while-terminated, unknown', () => {
  assert.deepEqual(buildFrontHint({ mode: 'standalone', proxy: null }), { key: 'front.standalone', params: {} });
  assert.deepEqual(buildFrontHint({ mode: 'passthrough', proxy: null }), { key: 'front.passthrough', params: {} });
  assert.deepEqual(buildFrontHint({ mode: 'passthrough', proxy: 'haproxy' }), { key: 'front.passthrough', params: { proxy: 'haproxy' } });
  assert.deepEqual(buildFrontHint({ mode: 'terminated', proxy: 'traefik', issuer: 'R11', expiresAt: '2027-03-01T00:00:00.000Z', hosts: ['mail.heybuddy.fit'] }), {
    key: 'front.terminated', params: { proxy: 'traefik', issuer: 'R11', expiresAt: '2027-03-01T00:00:00.000Z', hosts: ['mail.heybuddy.fit'] },
  });
  assert.deepEqual(buildFrontHint({ mode: 'terminated', proxy: 'nginx', server: 'nginx', issuer: 'E6', expiresAt: 'x', hosts: [] })?.params['server'], 'nginx');
  assert.deepEqual(buildFrontHint({ mode: 'terminated', proxy: null, httpsAssignedCertName: 'mail.heybuddy.fit (LE)' }), {
    key: 'front.https_assigned_but_proxy_answers', params: { proxy: 'unknown', certName: 'mail.heybuddy.fit (LE)' },
  });
  assert.equal(buildFrontHint({ mode: 'unknown', proxy: null }), null);

  const terminated: FrontInfo = { mode: 'terminated', proxy: 'traefik', deployment: 'kubernetes', hint: buildFrontHint({ mode: 'terminated', proxy: 'traefik' }), evidence: null };
  assert.equal(withHttpsAssignment(terminated, 'le')?.hint?.key, 'front.https_assigned_but_proxy_answers');
  assert.equal(withHttpsAssignment(terminated, null).hint?.key, 'front.terminated');
  const standalone: FrontInfo = { mode: 'standalone', proxy: null, deployment: 'bare', hint: buildFrontHint({ mode: 'standalone', proxy: null }), evidence: null };
  assert.equal(withHttpsAssignment(standalone, 'le'), standalone, 'never in standalone');
});
