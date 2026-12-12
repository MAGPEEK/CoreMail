import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acmeDomains, existingOrderId, cardHost, cardVariant, pollOutcome, preflightProblems, runCertificateCard, type CardApi, type CardPhase } from './certificateCard.ts';
import { isLocalHostname } from './localHostname.ts';

test('10.5: a local / private host name gets "Eigene Domain hinzufügen", never Let\'s Encrypt', () => {
  for (const host of ['mail.example.local', 'mail.box.lan', 'mx.corp.internal', 'mail.home.arpa', 'mail.example.test', 'srv.localdomain', '192.168.1.5', '::1']) {
    assert.equal(cardVariant({ publicHostname: null, hostname: host }), 'add-domain', host);
    assert.equal(cardHost({ publicHostname: null, hostname: host }), host);
    // even if an older server still reported the name as public
    assert.equal(cardVariant({ publicHostname: host, hostname: host }), 'add-domain', host);
    assert.equal(isLocalHostname(host), true, host);
  }
});

test('10.5: a public host name keeps the Let\'s Encrypt card (also from servers without the hostname field)', () => {
  assert.equal(cardVariant({ publicHostname: 'mail.firma.de', hostname: 'mail.firma.de' }), 'letsencrypt');
  assert.equal(cardVariant({ publicHostname: 'mail.firma.de' }), 'letsencrypt');
  assert.equal(cardHost({ publicHostname: 'mail.firma.de' }), 'mail.firma.de');
  assert.equal(isLocalHostname('mail.firma.de'), false);
});

type Call = [method: 'GET' | 'POST', path: string, body?: unknown];

/** A scripted fake of the admin API: answers by "METHOD path", records every call. */
function fakeApi(answers: Record<string, unknown | ((n: number) => unknown)>): { api: CardApi; calls: Call[] } {
  const calls: Call[] = [];
  const counts: Record<string, number> = {};
  const answer = (key: string) => {
    counts[key] = (counts[key] ?? 0) + 1;
    if (!(key in answers)) throw new Error(`unexpected ${key}`);
    const a = answers[key];
    const v = typeof a === 'function' ? (a as (n: number) => unknown)(counts[key]!) : a;
    if (v instanceof Error) throw v;
    return v;
  };
  return {
    calls,
    api: {
      get: async <T>(path: string) => { calls.push(['GET', path]); return answer(`GET ${path}`) as T; },
      post: async <T>(path: string, body?: unknown) => { calls.push(['POST', path, body]); return answer(`POST ${path}`) as T; },
    },
  };
}

const SUGGEST = {
  publicHostname: 'mail.example.com',
  sans: [{ name: 'autodiscover.example.com', resolvesHere: true }, { name: 'autoconfig.example.com', resolvesHere: false }],
  preselectServices: ['SMTP', 'IMAP', 'POP3'],
};
const OK_REPORT = { ok: true, domains: [], external: { status: 'ok', message: 'ok' } };
const noSleep = async () => undefined;

test('order names: host name first, suggestions only when their DNS points here', () => {
  assert.deepEqual(acmeDomains('Mail.example.com.', [
    { name: 'autodiscover.example.com', resolvesHere: true },
    { name: 'autoconfig.example.com', resolvesHere: false },
    { name: 'mail.example.com', resolvesHere: true },
  ]), ['mail.example.com', 'autodiscover.example.com']);
});

test('poll outcome and preflight problems', () => {
  assert.equal(pollOutcome('PENDING'), 'waiting');
  assert.equal(pollOutcome('RENEWING'), 'waiting');
  assert.equal(pollOutcome('ACTIVE'), 'done');
  assert.equal(pollOutcome('ERROR'), 'failed');
  assert.deepEqual(preflightProblems({
    ok: false,
    domains: [{ domain: 'mail.example.com', checks: [{ status: 'ok', message: 'fine' }, { status: 'error', message: 'A record points elsewhere' }] }],
    external: { status: 'error', message: 'staging validation failed' },
  }), ['mail.example.com: A record points elsewhere', 'staging validation failed']);
});

test('success: preflight → order with the mail services → poll → HTTPS assigned after the issuance', async () => {
  const { api, calls } = fakeApi({
    'GET /admin/certificates/acme-suggestions': SUGGEST,
    'POST /admin/certificates/preflight': OK_REPORT,
    'POST /admin/certificates/letsencrypt': { id: 'c1' },
    'GET /admin/certificates/c1': (n: number) => ({ status: n < 3 ? 'PENDING' : 'ACTIVE' }),
    'POST /admin/certificates/c1/activate-https': { certId: 'c1' },
  });
  const phases: CardPhase[] = [];
  const r = await runCertificateCard(api, { email: 'admin@example.com', sleep: noSleep, onPhase: (p) => phases.push(p) });
  assert.deepEqual(r, { kind: 'done', certificateId: 'c1', domains: ['mail.example.com', 'autodiscover.example.com'] });
  assert.deepEqual(phases, ['preflight', 'ordering', 'waiting', 'activating', 'done']);
  assert.deepEqual(calls.find((c) => c[1] === '/admin/certificates/preflight')?.[2], {
    domains: ['mail.example.com', 'autodiscover.example.com'], external: true,
  });
  assert.deepEqual(calls.find((c) => c[1] === '/admin/certificates/letsencrypt')?.[2], {
    name: 'mail.example.com', domains: ['mail.example.com', 'autodiscover.example.com'], email: 'admin@example.com',
    services: ['SMTP', 'IMAP', 'POP3'], autoRenew: true,
  });
  const activate = calls.findIndex((c) => c[1] === '/admin/certificates/c1/activate-https');
  const lastPoll = calls.map((c) => c[1]).lastIndexOf('/admin/certificates/c1');
  assert.ok(activate > lastPoll, 'HTTPS is assigned only after the certificate is ACTIVE');
  assert.equal(calls.filter((c) => c[1].endsWith('/activate-https')).length, 1);
});

test('10.8.2: a certificate for these names exists (409) — no second order, the existing one is switched on for HTTPS', async () => {
  const exists = Object.assign(new Error('exists'), { code: 'CERTIFICATE_EXISTS', status: 409, existingId: 'c-old' });
  const { api, calls } = fakeApi({
    'GET /admin/certificates/acme-suggestions': SUGGEST,
    'POST /admin/certificates/preflight': OK_REPORT,
    'POST /admin/certificates/letsencrypt': exists,
    'GET /admin/certificates/c-old': { status: 'ACTIVE' },
    'POST /admin/certificates/c-old/activate-https': { certId: 'c-old' },
  });
  const r = await runCertificateCard(api, { email: 'a@example.com', sleep: noSleep });
  assert.deepEqual(r, { kind: 'done', certificateId: 'c-old', domains: ['mail.example.com', 'autodiscover.example.com'] });
  assert.equal(calls.filter((c) => c[1] === '/admin/certificates/letsencrypt').length, 1, 'exactly one order request');
});

test('10.8.2: an order in progress (409) is waited for; other errors still fail', async () => {
  const busy = Object.assign(new Error('busy'), { code: 'ORDER_IN_PROGRESS', status: 409, existingId: 'c-run' });
  const { api } = fakeApi({
    'GET /admin/certificates/acme-suggestions': SUGGEST,
    'POST /admin/certificates/preflight': OK_REPORT,
    'POST /admin/certificates/letsencrypt': busy,
    'GET /admin/certificates/c-run': (n: number) => ({ status: n < 2 ? 'PENDING' : 'ACTIVE' }),
    'POST /admin/certificates/c-run/activate-https': { certId: 'c-run' },
  });
  assert.equal((await runCertificateCard(api, { email: 'a@example.com', sleep: noSleep })).kind, 'done');
  assert.equal(existingOrderId(Object.assign(new Error('x'), { code: 'CERTIFICATE_EXISTS' })), null, 'no id → no reuse');
  assert.equal(existingOrderId(Object.assign(new Error('x'), { code: 'OTHER', existingId: 'c' })), null);
});

test('preflight problems: nothing ordered, nothing assigned', async () => {
  const { api, calls } = fakeApi({
    'GET /admin/certificates/acme-suggestions': SUGGEST,
    'POST /admin/certificates/preflight': {
      ok: false, domains: [{ domain: 'mail.example.com', checks: [{ status: 'error', message: 'no A record' }] }],
      external: { status: 'skip', message: '' },
    },
  });
  const r = await runCertificateCard(api, { email: 'a@example.com', sleep: noSleep });
  assert.deepEqual(r, { kind: 'preflight-failed', problems: ['mail.example.com: no A record'] });
  assert.ok(!calls.some((c) => c[1] === '/admin/certificates/letsencrypt'));
  assert.ok(!calls.some((c) => c[1].endsWith('/activate-https')));
});

test('failed issuance: the CA error is reported, HTTPS stays untouched', async () => {
  const { api, calls } = fakeApi({
    'GET /admin/certificates/acme-suggestions': SUGGEST,
    'POST /admin/certificates/preflight': OK_REPORT,
    'POST /admin/certificates/letsencrypt': { id: 'c2' },
    'GET /admin/certificates/c2': { status: 'ERROR', lastError: 'urn:ietf:params:acme:error:dns' },
  });
  const r = await runCertificateCard(api, { email: 'a@example.com', sleep: noSleep });
  assert.deepEqual(r, { kind: 'issuance-failed', message: 'urn:ietf:params:acme:error:dns', certificateId: 'c2' });
  assert.ok(!calls.some((c) => c[1].endsWith('/activate-https')));
});

test('timeout while waiting: no HTTPS assignment', async () => {
  let t = 0;
  const { api, calls } = fakeApi({
    'GET /admin/certificates/acme-suggestions': SUGGEST,
    'POST /admin/certificates/preflight': OK_REPORT,
    'POST /admin/certificates/letsencrypt': { id: 'c3' },
    'GET /admin/certificates/c3': { status: 'PENDING' },
  });
  const r = await runCertificateCard(api, {
    email: 'a@example.com', pollMs: 1000, pollLimitMs: 5000, now: () => t, sleep: async (ms) => { t += ms; },
  });
  assert.deepEqual(r, { kind: 'timeout', certificateId: 'c3' });
  assert.ok(!calls.some((c) => c[1].endsWith('/activate-https')));
});

test('no usable public host name → error before anything is ordered', async () => {
  const { api, calls } = fakeApi({ 'GET /admin/certificates/acme-suggestions': { publicHostname: null, sans: [] } });
  const r = await runCertificateCard(api, { email: 'a@example.com', sleep: noSleep });
  assert.deepEqual(r, { kind: 'error', message: null });
  assert.equal(calls.length, 1);
});

test('10.9: a proxy terminates HTTPS — the new certificate is not switched on for HTTPS', async () => {
  const { api, calls } = fakeApi({
    'GET /admin/certificates/acme-suggestions': { ...SUGGEST, httpsProvidedBy: { proxy: 'traefik', issuer: 'R11', expiresAt: null } },
    'POST /admin/certificates/preflight': OK_REPORT,
    'POST /admin/certificates/letsencrypt': { id: 'c9' },
    'GET /admin/certificates/c9': { status: 'ACTIVE' },
  });
  const phases: CardPhase[] = [];
  const r = await runCertificateCard(api, { email: 'a@example.com', sleep: noSleep, onPhase: (p) => phases.push(p) });
  assert.deepEqual(r, { kind: 'done', certificateId: 'c9', domains: ['mail.example.com', 'autodiscover.example.com'] });
  assert.ok(!calls.some((c) => c[1].endsWith('/activate-https')));
  assert.ok(!phases.includes('activating'));
});

test('10.9: preflight hints travel with the failure', async () => {
  const hints = [{ key: 'proxy.not_forwarding', params: { proxy: 'traefik', deployment: 'kubernetes', hosts: ['mail.example.com'], check: 'http-01', fix: 'helm_extra_hosts' } }];
  const { api } = fakeApi({
    'GET /admin/certificates/acme-suggestions': SUGGEST,
    'POST /admin/certificates/preflight': {
      ok: false, domains: [{ domain: 'mail.example.com', checks: [{ status: 'error', message: 'not forwarded' }] }],
      external: { status: 'skip', message: '' }, hints,
    },
  });
  const r = await runCertificateCard(api, { email: 'a@example.com', sleep: noSleep });
  assert.deepEqual(r, { kind: 'preflight-failed', problems: ['mail.example.com: not forwarded'], hints });
});
