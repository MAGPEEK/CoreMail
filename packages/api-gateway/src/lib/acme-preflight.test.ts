/**
 * Let's Encrypt pre-flight checks (BCP "Check prerequisites"): DNS, IPv6,
 * same address as the server host name, CAA, local token serving, public
 * fetch (warning only — hairpin NAT), external staging validation gating.
 * Fake resolver / serving — no network.
 * Run: node --import tsx --test src/lib/acme-preflight.test.ts  (in packages/api-gateway)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCaa, definiteDnsProblem, runPreflight, type PreflightResolver, type CaaRecordLike } from './acme-preflight.js';
import { makeFakeServing } from '../test-support/fake-acme.js';

const err = (code: string) => Object.assign(new Error(code), { code });

function resolver(zone: {
  a?: Record<string, string[]>; aaaa?: Record<string, string[]>;
  caa?: Record<string, CaaRecordLike[] | string>; nx?: string[];
}): PreflightResolver {
  const lookup = <T>(map: Record<string, T> | undefined, n: string): Promise<T> => {
    if (zone.nx?.includes(n)) return Promise.reject(err('ENOTFOUND'));
    const v = map?.[n];
    if (v === undefined) return Promise.reject(err('ENODATA'));
    if (typeof v === 'string') return Promise.reject(err(v));
    return Promise.resolve(v);
  };
  return {
    resolve4: (n) => lookup(zone.a, n),
    resolve6: (n) => lookup(zone.aaaa, n),
    resolveCaa: (n) => lookup(zone.caa as Record<string, CaaRecordLike[] | string> | undefined, n) as Promise<CaaRecordLike[]>,
  };
}

test('CAA: closest record set decides; letsencrypt.org allowed, other CAs only = error, lookup failure = warning', async () => {
  assert.equal((await checkCaa('mail.example.com', resolver({}))).status, 'ok');
  assert.equal((await checkCaa('mail.example.com', resolver({ caa: { 'example.com': [{ critical: 0, issue: 'letsencrypt.org' }] } }))).status, 'ok');
  const other = await checkCaa('mail.example.com', resolver({ caa: { 'example.com': [{ critical: 0, issue: 'sectigo.com' }, { critical: 0, iodef: 'mailto:x@example.com' }] } }));
  assert.equal(other.status, 'error');
  assert.match(other.message, /sectigo\.com/);
  assert.match(other.message, /letsencrypt\.org/);
  // closer set wins over the parent
  assert.equal((await checkCaa('mail.example.com', resolver({ caa: {
    'mail.example.com': [{ critical: 0, issue: 'letsencrypt.org; validationmethods=http-01' }],
    'example.com': [{ critical: 0, issue: 'sectigo.com' }],
  } }))).status, 'ok');
  assert.equal((await checkCaa('mail.example.com', resolver({ caa: { 'example.com': [{ critical: 0, issuewild: 'sectigo.com' }] } }))).status, 'ok', 'issuewild does not restrict normal names');
  assert.equal((await checkCaa('mail.example.com', resolver({ caa: { 'example.com': [{ critical: 128, foo: 'bar' }] } }))).status, 'error');
  assert.equal((await checkCaa('mail.example.com', resolver({ caa: { 'mail.example.com': 'ESERVFAIL' } }))).status, 'warn');
});

test('definite DNS problems (checked before ordering): NXDOMAIN and CAA exclusion, but not lookup timeouts', async () => {
  assert.equal((await definiteDnsProblem('mail.example.com', resolver({ nx: ['mail.example.com'] })))?.code, 'dns');
  assert.equal((await definiteDnsProblem('mail.example.com', resolver({ a: { 'mail.example.com': ['203.0.113.10'] }, caa: { 'example.com': [{ critical: 0, issue: 'digicert.com' }] } })))?.code, 'caa');
  assert.equal(await definiteDnsProblem('mail.example.com', resolver({ a: { 'mail.example.com': 'ETIMEOUT' } as unknown as Record<string, string[]> })), null);
  assert.equal(await definiteDnsProblem('mail.example.com', resolver({ a: { 'mail.example.com': ['203.0.113.10'] } })), null);
});

test('report: DNS/IPv6/server address/CAA/local/public per domain; public failure is only a warning; external test runs', async () => {
  const { serving, served } = makeFakeServing({ public: 'hang' });
  let externalCalled: string[] | null = null;
  const report = await runPreflight(['mail.example.com', 'autodiscover.example.com'], {
    resolver: resolver({
      a: { 'mail.example.com': ['203.0.113.10'], 'autodiscover.example.com': ['198.51.100.7'] },
      aaaa: { 'mail.example.com': ['2001:db8::1'] },
    }),
    serving,
    fetchTimeoutMs: 50,
    serverHost: { hostname: 'mx.example.com', ipv4: ['203.0.113.10'] },
    external: async (d) => { externalCalled = d; return { status: 'ok', message: 'validated' }; },
  });
  const mail = report.domains[0]!;
  const byId = (d: typeof mail, id: string) => d.checks.find(c => c.id === id);
  assert.equal(byId(mail, 'dns')?.status, 'ok');
  assert.equal(byId(mail, 'ipv6')?.status, 'warn');
  assert.equal(byId(mail, 'server-ip')?.status, 'ok');
  assert.equal(byId(mail, 'caa')?.status, 'ok');
  assert.equal(byId(mail, 'local')?.status, 'ok');
  assert.equal(byId(mail, 'public')?.status, 'warn');
  assert.match(byId(mail, 'public')!.message, /own public address/);
  const ad = report.domains[1]!;
  assert.equal(byId(ad, 'server-ip')?.status, 'warn');
  assert.match(byId(ad, 'server-ip')!.message, /198\.51\.100\.7/);
  assert.deepEqual(externalCalled, ['mail.example.com', 'autodiscover.example.com']);
  assert.equal(report.external.status, 'ok');
  assert.equal(report.ok, true, 'warnings do not block');
  assert.equal(served.size, 0, 'self-test tokens removed');
});

test('errors block: missing DNS or a broken local path → external test skipped, ok=false; external failure → ok=false', async () => {
  const { serving } = makeFakeServing({ local: 404, public: 'refused' });
  let called = false;
  const r1 = await runPreflight(['mail.example.com'], {
    resolver: resolver({ a: { 'mail.example.com': ['203.0.113.10'] } }), serving,
    external: async () => { called = true; return { status: 'ok', message: '' }; },
  });
  assert.equal(r1.domains[0]!.checks.find(c => c.id === 'local')?.status, 'error');
  assert.equal(r1.external.status, 'skip');
  assert.equal(called, false);
  assert.equal(r1.ok, false);

  const r2 = await runPreflight(['nx.example.com'], { resolver: resolver({ nx: ['nx.example.com'] }), serving: makeFakeServing().serving });
  assert.equal(r2.domains[0]!.checks.find(c => c.id === 'dns')?.status, 'error');
  assert.equal(r2.ok, false);

  const r3 = await runPreflight(['mail.example.com'], {
    resolver: resolver({ a: { 'mail.example.com': ['203.0.113.10'] } }), serving: makeFakeServing().serving,
    external: async () => ({ status: 'error', code: 'connection', message: 'Let\'s Encrypt could not connect … Connection refused' }),
  });
  assert.equal(r3.external.status, 'error');
  assert.equal(r3.external.code, 'connection');
  assert.equal(r3.ok, false);
});

// ── 10.9: proxy in front ─────────────────────────────────────────────────────

const COREMAIL_CSP = "default-src 'self';frame-ancestors 'none'";
const zone2 = resolver({ a: { 'imap.example.com': ['203.0.113.10'], 'pop3.example.com': ['203.0.113.10'] } });

test('10.9 public check: Traefik answers instead of CoreMail → warn with proxy, evidence, hint; names grouped in report.hints', async () => {
  const base = makeFakeServing();
  const peeked: string[] = [];
  const report = await runPreflight(['imap.example.com', 'pop3.example.com'], {
    resolver: zone2,
    deployment: 'kubernetes',
    serving: {
      ...base.serving,
      checkPublic: async () => ({ status: 404, body: '404 page not found\n', headers: { 'content-type': 'text/plain; charset=utf-8' } }),
      peekTls: async (d) => { peeked.push(d); return { certCn: 'TRAEFIK DEFAULT CERT', issuerCn: 'TRAEFIK DEFAULT CERT' }; },
    },
  });
  assert.equal(report.deployment, 'kubernetes');
  const pub = report.domains[0]!.checks.find((c) => c.id === 'public')!;
  assert.equal(pub.status, 'warn');
  assert.equal(pub.proxy, 'traefik');
  assert.match(pub.message, /Traefik/);
  assert.match(pub.message, /does not forward imap\.example\.com/);
  assert.deepEqual(pub.evidence, { port: 80, status: 404, bodySnippet: '404 page not found', server: null, contentType: 'text/plain; charset=utf-8', via: null, cfRay: false, coremail: false });
  assert.equal(pub.evidence443?.certCn, 'TRAEFIK DEFAULT CERT');
  assert.equal(pub.hint?.key, 'proxy.not_forwarding');
  assert.deepEqual(peeked, ['imap.example.com', 'pop3.example.com'], 'only the requested names');
  assert.deepEqual(report.hints, [{ key: 'proxy.not_forwarding', params: {
    proxy: 'traefik', deployment: 'kubernetes', hosts: ['imap.example.com', 'pop3.example.com'], check: 'http-01',
    fix: 'helm_extra_hosts', status: 404,
  } }]);
  assert.equal(report.ok, true, 'still only a warning');
});

test('10.9 public check: CoreMail\'s own answer (another token store) is no proxy; no headers recorded → as before', async () => {
  const base = makeFakeServing();
  let peeked = false;
  const own = await runPreflight(['imap.example.com'], {
    resolver: zone2, deployment: 'docker',
    serving: {
      ...base.serving,
      checkPublic: async () => ({ status: 404, body: 'Not found', headers: { 'content-security-policy': COREMAIL_CSP, 'content-type': 'text/html' } }),
      peekTls: async () => { peeked = true; return { certCn: 'TRAEFIK DEFAULT CERT', issuerCn: null }; },
    },
  });
  const pub = own.domains[0]!.checks.find((c) => c.id === 'public')!;
  assert.equal(pub.proxy, undefined);
  assert.equal(pub.hint, undefined);
  assert.equal(pub.evidence?.coremail, true);
  assert.match(pub.message, /different web server/);
  assert.equal(peeked, false, 'a CoreMail answered — no 443 peek');
  assert.deepEqual(own.hints, []);

  const legacy = await runPreflight(['imap.example.com'], { resolver: zone2, deployment: 'docker', serving: makeFakeServing({ public: 404 }).serving });
  const l = legacy.domains[0]!.checks.find((c) => c.id === 'public')!;
  assert.equal(l.proxy, undefined);
  assert.deepEqual(legacy.hints, []);
});

test('10.9 public check: nothing on port 80 → standalone.port80_unreachable (deployment fix); not when a proxy terminates; 443 names a proxy', async () => {
  const refused = makeFakeServing({ public: 'refused' }).serving;
  for (const [deployment, fix] of [['bare', 'nat_port80'], ['docker', 'publish_port80'], ['synology', 'publish_port80'], ['kubernetes', 'service_port80']] as const) {
    const r = await runPreflight(['imap.example.com', 'pop3.example.com'], { resolver: zone2, deployment, serving: refused });
    assert.deepEqual(r.hints, [{ key: 'standalone.port80_unreachable', params: { hosts: ['imap.example.com', 'pop3.example.com'], deployment, check: 'http-01', fix } }], deployment);
    const pub = r.domains[0]!.checks.find((c) => c.id === 'public')!;
    assert.equal(pub.status, 'warn');
    assert.equal(pub.hint?.key, 'standalone.port80_unreachable');
  }
  const terminated = await runPreflight(['imap.example.com'], { resolver: zone2, deployment: 'bare', frontMode: 'terminated', serving: refused });
  assert.deepEqual(terminated.hints, []);
  assert.equal(terminated.domains[0]!.checks.find((c) => c.id === 'public')?.hint, undefined);

  const behind = await runPreflight(['imap.example.com'], {
    resolver: zone2, deployment: 'kubernetes',
    serving: { ...refused, peekTls: async () => ({ certCn: 'Kubernetes Ingress Controller Fake Certificate', issuerCn: 'Kubernetes Ingress Controller Fake Certificate' }) },
  });
  const pub = behind.domains[0]!.checks.find((c) => c.id === 'public')!;
  assert.equal(pub.proxy, 'ingress-nginx');
  assert.match(pub.message, /connection refused/);
  assert.deepEqual(behind.hints, [{ key: 'proxy.not_forwarding', params: {
    proxy: 'ingress-nginx', deployment: 'kubernetes', hosts: ['imap.example.com'], check: 'http-01', fix: 'helm_extra_hosts',
    certCn: 'Kubernetes Ingress Controller Fake Certificate',
  } }]);

  // a failing 443 peek is never fatal
  const peekFails = await runPreflight(['imap.example.com'], {
    resolver: zone2, deployment: 'bare',
    serving: { ...refused, peekTls: async () => { throw Object.assign(new Error('x'), { code: 'EPRIVATE' }); } },
  });
  assert.equal(peekFails.hints[0]?.key, 'standalone.port80_unreachable');
});

test('10.9 public check: redirect from nginx — proxy named, the redirect target never echoed', async () => {
  const base = makeFakeServing();
  const r = await runPreflight(['imap.example.com'], {
    resolver: zone2, deployment: 'bare',
    serving: { ...base.serving, checkPublic: async () => ({ status: 301, body: '<a href="http://10.0.0.1/secret">moved</a>', location: 'http://10.0.0.1/secret', headers: { server: 'nginx/1.25.3' } }) },
  });
  const pub = r.domains[0]!.checks.find((c) => c.id === 'public')!;
  assert.equal(pub.proxy, 'nginx');
  assert.match(pub.message, /HTTP 301 \(redirect\)/);
  assert.doesNotMatch(JSON.stringify(r), /10\.0\.0\.1|secret/);
  assert.deepEqual(r.hints[0]?.params['fix'], 'nginx_server_name');
});
