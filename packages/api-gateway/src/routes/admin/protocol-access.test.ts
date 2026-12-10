/**
 * 9.4: admin API of the per-protocol access switches — levels, inherit/effective
 * view, RBAC (server/domain: servers area, user: recipients area, admin accounts
 * ORGANIZATION_MANAGEMENT only), validation, audit with before/after, change
 * events for the affected users, the JMAP server level = ServerSettings.jmapEnabled.
 * Loopback Express app, in-memory Prisma (@coremail/storage/auth/testing).
 * Run: node --import tsx --test --test-force-exit src/routes/admin/protocol-access.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import forge from 'node-forge';
import { setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();
const { createFakePrisma, FakeTable } = await import('@coremail/storage/auth/testing');
const db = createFakePrisma();
db['auditLog'] = new FakeTable(() => ({ createdAt: new Date(), success: true }));
(globalThis as Record<string, unknown>)['__prisma'] = db;

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { mountAdminRoutes } = await import('./index.js');

const events: Array<{ userId: string; reason: string; disabledProtocols?: string[] }> = [];
core.onAuthInvalidation((e) => { events.push(e); });

const tokens: Record<string, string> = {};
let server: Server;
let base = '';
before(async () => {
  await db.domain.create({ data: { id: 'd1', name: 'one.test' } });
  for (const [id, role] of [['org', 'ORGANIZATION_MANAGEMENT'], ['srv', 'SERVER_MANAGEMENT'], ['rcp', 'RECIPIENT_MANAGEMENT'],
    ['help', 'HELP_DESK'], ['bob', 'USER']] as const) {
    await db.user.create({ data: { id, email: `${id}@one.test`, role, domainId: 'd1' } });
    tokens[id] = core.signAccessToken({ sub: id, email: `${id}@one.test`, role, domainId: 'd1', sessionId: `s-${id}`, mfaVerified: true });
  }
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  mountAdminRoutes(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/admin/protocol-access`;
});
after(() => server?.close());

async function call(method: string, path: string, as: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[as]}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: await r.json() as Record<string, any> };
}

test('server level: two-state with the built-in defaults, MAPI off, JMAP = ServerSettings.jmapEnabled', async () => {
  const r = await call('GET', '', 'srv');
  assert.equal(r.status, 200);
  assert.equal(r.body['level'], 'global');
  assert.deepEqual(r.body['protocols'], ['imap', 'pop3', 'smtp', 'activesync', 'jmap', 'dav', 'webmail', 'mapi']);
  assert.equal(r.body['settings'].imap, 'on', 'a never-written server switch shows its default');
  assert.equal(r.body['settings'].mapi, 'off');
  assert.equal(r.body['settings'].jmap, 'on');
  assert.equal(r.body['effective'].mapi, false);
  assert.equal(r.body['inherited'].imap, true, 'inherited = built-in defaults on the server level');

  const off = await call('PUT', '', 'srv', { jmap: 'off' });
  assert.equal(off.status, 200);
  assert.equal(db.serverSettings.rows[0]?.['jmapEnabled'], false);
  assert.equal(off.body['settings'].jmap, 'off');
  assert.equal(off.body['effective'].jmap, false);
  const inherit = await call('PUT', '', 'srv', { jmap: 'inherit' });
  assert.equal(inherit.status, 400, 'no inherit on the server level');
  assert.equal(db.serverSettings.rows[0]?.['jmapEnabled'], false, 'nothing written');
  assert.equal((await call('PUT', '', 'srv', { jmap: 'on' })).body['settings'].jmap, 'on');
});

test('domain level: change events for the domain users, audit with before/after', async () => {
  events.length = 0;
  const r = await call('PUT', '/domains/d1', 'srv', { imap: 'off', pop3: 'off' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body['level'], 'domain');
  assert.equal(r.body['settings'].imap, 'off');
  assert.equal(r.body['inherited'].imap, true);
  assert.equal(r.body['effective'].imap, false);
  assert.equal(r.body['changedUsers'], 5);
  const bob = events.find((e) => e.userId === 'bob');
  assert.equal(bob?.reason, 'protocol-access-change');
  assert.deepEqual(bob?.disabledProtocols, ['imap', 'pop3', 'mapi']);
  await new Promise((resolve) => setTimeout(resolve, 20)); // audit() is fire-and-forget
  const row = (db['auditLog'] as InstanceType<typeof FakeTable>).rows.at(-1)!;
  assert.equal(row['action'], 'settings.protocol-access.update');
  assert.equal(row['targetId'], 'd1');
  assert.equal(row['targetName'], 'one.test');
  assert.deepEqual((row['changes'] as Record<string, any>)['switches'], {
    imap: { before: 'inherit', after: 'off' }, pop3: { before: 'inherit', after: 'off' },
  });
});

test('user level: overrides the domain, inherit shows the domain value', async () => {
  const r = await call('PUT', '/users/bob', 'rcp', { imap: 'on' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body['settings'].imap, 'on');
  assert.equal(r.body['inherited'].imap, false, 'the domain switched IMAP off');
  assert.equal(r.body['effective'].imap, true);
  assert.equal(r.body['effective'].pop3, false);
  const view = await call('GET', '/users/bob', 'help');
  assert.equal(view.status, 200, 'HELP_DESK reads recipients');
  assert.equal(view.body['settings'].pop3, 'inherit');
  assert.equal((await call('GET', '/users/nobody', 'rcp')).status, 404);
});

test('RBAC: domain writes need servers, admin accounts need ORGANIZATION_MANAGEMENT, users get 403', async () => {
  assert.equal((await call('PUT', '/domains/d1', 'rcp', { imap: 'on' })).status, 403);
  assert.equal((await call('GET', '/domains/d1', 'rcp')).status, 200, 'domain readers see the domain level');
  assert.equal((await call('PUT', '', 'rcp', { imap: 'on' })).status, 403);
  const admin = await call('PUT', '/users/help', 'rcp', { webmail: 'off' });
  assert.equal(admin.status, 403);
  assert.equal(admin.body['code'], 'FORBIDDEN_ROLE');
  assert.equal((await call('PUT', '/users/help', 'org', { webmail: 'off' })).status, 200);
  assert.equal((await call('GET', '', 'bob')).status, 403);
  assert.equal((await call('PUT', '/users/bob', 'bob', { imap: 'on' })).status, 403);
});

test('validation: unknown protocols, unknown values and empty bodies are refused', async () => {
  assert.equal((await call('PUT', '', 'org', {})).status, 400);
  assert.equal((await call('PUT', '', 'org', { imap: 'maybe' })).status, 400);
  assert.equal((await call('PUT', '', 'org', { ews: 'off' })).status, 400);
  assert.equal((await call('PUT', '/domains/nope', 'org', { imap: 'off' })).status, 404);
});

test('level views name where inherit takes its value from (inheritedFrom)', async () => {
  const user = await call('GET', '/users/bob', 'rcp');
  assert.equal(user.body['inheritedFrom'].imap, 'domain', 'one.test sets IMAP');
  assert.equal(user.body['inheritedFrom'].jmap, 'server');
  assert.equal((await call('GET', '/domains/d1', 'srv')).body['inheritedFrom'].imap, 'server');
  assert.equal((await call('GET', '', 'srv')).body['inheritedFrom'].imap, 'default');
});

test('overview (w2b): ports, overrides and warnings in one answer; servers area only', async () => {
  const listeners = new FakeTable(() => ({ address: '0.0.0.0', allowLegacyTls: false, active: true }));
  const certificates = new FakeTable(() => ({ acmeStaging: false, status: 'ACTIVE', certPem: null }));
  db['serviceListener'] = listeners;
  db['certificate'] = certificates;
  for (const [port, service, ssl, active] of [[25, 'SMTP_RECEIVE', false, true], [587, 'SMTP_RECEIVE', false, true],
    [993, 'IMAP', true, true], [110, 'POP3', false, false]] as const) {
    await listeners.create({ data: { service, port, ssl, active } });
  }
  await certificates.create({ data: { name: 'self', type: 'SELF_SIGNED', isActiveHttps: true } });
  const r = await call('GET', '/overview', 'srv');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = (p: string) => (r.body['protocols'] as Array<Record<string, any>>).find((x) => x['protocol'] === p)!;
  assert.deepEqual(row('imap')['activePorts'], [993]);
  assert.deepEqual(row('smtp')['activePorts'], [587]);
  assert.deepEqual(r.body['smtpInbound'].activePorts, [25]);
  assert.equal(row('imap')['overrides'].domains.total, 1, 'one.test switched IMAP off (domain test above)');
  assert.equal(row('imap')['overrides'].users.differing, 1, 'bob switched IMAP back on');
  assert.equal(r.body['https'].active, false);
  assert.equal(r.body['https'].cert, null, 'a certificate without PEM and key is not served');
  const codes = (r.body['warnings'] as Array<Record<string, string>>).map((w) => `${w['protocol']}:${w['code']}`);
  assert.ok(codes.includes('pop3:no-active-port'), codes.join(', '));

  // SERVER_MANAGEMENT reads domains but not recipients: mailbox addresses stay hidden, counts stay.
  assert.deepEqual(row('imap')['overrides'].users.entries, []);
  assert.equal(row('imap')['overrides'].users.namesHidden, true);
  assert.equal(row('imap')['overrides'].domains.entries[0].name, 'one.test');
  assert.ok(!JSON.stringify(r.body).includes('bob@one.test'), 'no mailbox address for SERVER_MANAGEMENT');

  const org = await call('GET', '/overview', 'org');
  assert.equal(org.status, 200);
  const orgImap = (org.body['protocols'] as Array<Record<string, any>>).find((x) => x['protocol'] === 'imap')!;
  assert.equal(orgImap['overrides'].users.entries[0].name, 'bob@one.test');
  assert.equal(orgImap['overrides'].users.namesHidden, undefined);
  assert.equal((await call('GET', '/overview', 'rcp')).status, 403, 'recipients admins do not read the server view');
  assert.equal((await call('GET', '/overview', 'help')).status, 403);
  assert.equal((await call('GET', '/overview', 'bob')).status, 403);
});

// ── 9.5.1: the HTTPS card / mapi-https warning use the certificate served for the public host name ──

const TEST_KEY = forge.pki.rsa.generateKeyPair(1024);
const TEST_KEY_PEM = forge.pki.privateKeyToPem(TEST_KEY.privateKey);

/** A certificate for `names` issued by `issuer` (= names[0] → self-issued). */
function pem(names: string[], issuer: string): string {
  const cert = forge.pki.createCertificate();
  cert.publicKey = TEST_KEY.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 60 * 86_400_000);
  cert.setSubject([{ name: 'commonName', value: names[0]! }]);
  cert.setIssuer([{ name: 'commonName', value: issuer }]);
  cert.setExtensions([{ name: 'subjectAltName', altNames: names.map((value) => ({ type: 2, value })) }]);
  cert.sign(TEST_KEY.privateKey, forge.md.sha256.create());
  return forge.pki.certificateToPem(cert);
}

async function httpsCertWith(certs: Array<Record<string, unknown>>): Promise<{ name: string; trusted: boolean } | null> {
  const table = new FakeTable(() => ({ acmeStaging: false, status: 'ACTIVE', isActiveHttps: false, chainPem: null, keyPem: TEST_KEY_PEM }));
  db['certificate'] = table;
  for (const c of certs) await table.create({ data: { domains: [], createdAt: new Date(), ...c } });
  const r = await call('GET', '/overview', 'srv');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body['https'].cert;
}

test('overview HTTPS cert: the certificate served for the public host name, not only isActiveHttps', async () => {
  db.serverSettings.rows[0]!['publicHostname'] = 'mail.one.test';
  const le = { name: 'le-mail', type: 'LETSENCRYPT', certPem: pem(['mail.one.test'], 'Test CA') };
  const self = { name: 'self', type: 'SELF_SIGNED', certPem: pem(['mail.one.test'], 'mail.one.test') };

  const noActive = await httpsCertWith([le]);
  assert.deepEqual([noActive?.name, noActive?.trusted], ['le-mail', true],
    'no isActiveHttps certificate: the ACTIVE LE certificate for the host name is served and trusted');

  const sni = await httpsCertWith([{ ...self, name: 'self-default', certPem: pem(['other.one.test'], 'other.one.test'), isActiveHttps: true }, le]);
  assert.equal(sni?.name, 'le-mail', 'SNI exact match wins over the isActiveHttps default');
  assert.equal(sni?.trusted, true);

  const onlySelf = await httpsCertWith([{ ...self, isActiveHttps: true }]);
  assert.equal(onlySelf?.name, 'self');
  assert.equal(onlySelf?.trusted, false, 'only self-signed → untrusted → mapi-https warning');

  const wildcard = await httpsCertWith([{ name: 'wild', type: 'UPLOADED', certPem: pem(['*.one.test'], 'Test CA') }]);
  assert.deepEqual([wildcard?.name, wildcard?.trusted], ['wild', true], 'a wildcard certificate covers the host name');

  const uncovered = await httpsCertWith([{ name: 'elsewhere', type: 'LETSENCRYPT', certPem: pem(['other.one.test'], 'Test CA') }]);
  assert.deepEqual([uncovered?.name, uncovered?.trusted], ['elsewhere', false], 'the default certificate does not cover the host name');

  const staging = await httpsCertWith([{ ...le, name: 'staging', acmeStaging: true }]);
  assert.deepEqual([staging?.name, staging?.trusted], ['staging', false]);

  assert.equal(await httpsCertWith([{ ...le, keyPem: 'enc:unreadable' }]), null, 'an unreadable key is not served');
});

// ── `https.active` = the HTTPS server listens, also without an isActiveHttps certificate ──

test('overview HTTPS state: listening without isActiveHttps + trusted served cert → active, no mapi-https warning', async () => {
  db.serverSettings.rows[0]!['publicHostname'] = 'mail.example.test';
  const le = { name: 'le-mail', type: 'LETSENCRYPT', certPem: pem(['mail.example.test'], 'Test CA') };
  const other = { name: 'le-other', type: 'LETSENCRYPT', certPem: pem(['other.example.test'], 'Test CA') };
  const table = new FakeTable(() => ({ acmeStaging: false, status: 'ACTIVE', isActiveHttps: false, chainPem: null, keyPem: TEST_KEY_PEM }));
  db['certificate'] = table;
  for (const c of [other, le]) await table.create({ data: { domains: [], createdAt: new Date(), ...c } });
  assert.equal((await call('PUT', '', 'srv', { mapi: 'on' })).status, 200);

  const g = globalThis as { __httpsServerState?: { listening: boolean; port: number } };
  const codesOf = (body: Record<string, any>) =>
    (body['warnings'] as Array<Record<string, string>>).map((w) => `${w['protocol']}:${w['code']}`);
  try {
    g.__httpsServerState = { listening: true, port: 443 };
    const on = await call('GET', '/overview', 'srv');
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body['https'].active, true, 'the server listens → active, although no certificate is marked isActiveHttps');
    assert.deepEqual([on.body['https'].cert?.name, on.body['https'].cert?.trusted], ['le-mail', true]);
    assert.ok(!codesOf(on.body).includes('mapi:mapi-https'), codesOf(on.body).join(', '));

    g.__httpsServerState = { listening: false, port: 443 };
    const off = await call('GET', '/overview', 'srv');
    assert.equal(off.body['https'].active, false, 'not listening → not active');
    assert.ok(codesOf(off.body).includes('mapi:mapi-https'), codesOf(off.body).join(', '));
    assert.equal(off.body['https'].trust, 'problem', 'not checked publicly yet: the integrated server decides');

    // 10.8.2: behind an ingress the public endpoint presents a valid certificate → no warning
    const check = await import('../../lib/public-https-check.js');
    const result = (outcome: 'valid' | 'unverifiable', servedBy: 'upstream' | null) => ({
      hostname: 'mail.example.test', port: 443, checkedAt: new Date().toISOString(), outcome, reason: null, detail: null,
      peer: null, servedBy, certId: null, certName: null,
    });
    try {
      check.setPublicHttpsResultForTests(result('valid', 'upstream'));
      const ingress = await call('GET', '/overview', 'srv');
      assert.equal(ingress.body['https'].trust, 'ok');
      assert.equal(ingress.body['https'].publicCheck?.servedBy, 'upstream');
      assert.ok(!codesOf(ingress.body).includes('mapi:mapi-https'), codesOf(ingress.body).join(', '));
      check.setPublicHttpsResultForTests(result('unverifiable', null));
      const unknown = await call('GET', '/overview', 'srv');
      assert.equal(unknown.body['https'].trust, 'unknown', 'not verifiable from the server: no alarm');
      assert.ok(!codesOf(unknown.body).includes('mapi:mapi-https'));
    } finally {
      check.resetPublicHttpsCache();
    }
  } finally {
    delete g.__httpsServerState;
    await call('PUT', '', 'srv', { mapi: 'off' });
  }
});
