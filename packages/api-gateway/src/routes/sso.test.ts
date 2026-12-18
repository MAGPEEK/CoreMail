/**
 * SSO HTTP contract, end to end over loopback: gateway routes (/auth/sso/*,
 * admin SSO + LDAP responses) against a fake IdP issuing RS256 ID tokens.
 * Run: node --import tsx --test src/routes/sso.test.ts  (in packages/api-gateway)
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

const { createFakePrisma, createFakeRedis } = await import('@coremail/storage/auth/testing');
const db = createFakePrisma();
const redis = createFakeRedis();
(globalThis as Record<string, unknown>)['__prisma'] = db;
(globalThis as Record<string, unknown>)['__authRedis'] = redis;

const express = (await import('express')).default;
const core = await import('@coremail/core');
const sauth = await import('@coremail/storage/auth');
const { FakeIdp } = await import('@coremail/auth-sso/testing');
const { invalidateOidcClient } = await import('@coremail/auth-sso');
const { ssoRouter } = await import('./sso.js');
const { adminSsoRouter } = await import('./admin/sso.js');
const { adminLdapRouter } = await import('./admin/ldap.js');

const idp = new FakeIdp('gw-client', 'gw-secret-xyz');
let server: Server;
let base = '';
let providerId = '';
let domainId = '';

before(async () => {
  await idp.start();
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/auth/sso', ssoRouter);
  app.use('/api/v1/admin/sso', adminSsoRouter);
  app.use('/api/v1/admin/ldap', adminLdapRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env['COREMAIL_PUBLIC_URL'] = base;
});
after(async () => { server.close(); await idp.stop(); });

beforeEach(async () => {
  for (const t of ['user', 'userMfa', 'session', 'domain', 'oidcProvider', 'ldapConfig', 'mailbox', 'folder', 'calendar', 'serverSettings'] as const) db[t].rows = [];
  redis.store.clear();
  invalidateOidcClient();
  // 10.13.1: the auto-provisioning address check reads shared mailboxes and aliases (none by default)
  Object.assign(db as unknown as Record<string, unknown>, {
    sharedMailbox: { findUnique: async () => null },
    emailAlias: { findUnique: async () => null },
  });
  domainId = (await db.domain.create({ data: { name: 'example.com' } }))['id'] as string;
  providerId = (await db.oidcProvider.create({
    data: { domainId, name: 'Entra ID', discoveryUrl: idp.discoveryUrl, clientId: idp.clientId, clientSecret: idp.clientSecret },
  }))['id'] as string;
});

const get = (path: string, cookie?: string) =>
  fetch(`${base}${path}`, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown>, headers: r.headers };
}

/** Browser-side SSO login up to the redirect back into the SPA. */
async function browserLogin(target: 'mwa' | 'bcp', claims: Record<string, unknown>) {
  const start = await get(`/auth/sso/${providerId}/start?target=${target}`);
  assert.equal(start.status, 302);
  const setCookie = start.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /^cm_sso=[A-Za-z0-9_-]{43}; Path=\/auth\/sso; HttpOnly; SameSite=Lax; Max-Age=600$/);
  const cookie = setCookie.split(';')[0]!;
  const back = idp.authorize(start.headers.get('location')!, { sub: 'sub-1', claims });
  assert.equal(back.redirectUri, `${base}/auth/sso/${providerId}/callback`);
  const cb = await get(`/auth/sso/${providerId}/callback?code=${back.code}&state=${back.state}`, cookie);
  assert.equal(cb.status, 302);
  return { cookie, location: cb.headers.get('location')!, back };
}

test('GET /auth/sso/providers is public and hides client data', async () => {
  await db.oidcProvider.create({ data: { domainId, name: 'Hidden', discoveryUrl: 'https://x', clientId: 'c', clientSecret: 's', active: false } });
  const r = await fetch(`${base}/auth/sso/providers`);
  const list = await r.json() as Record<string, unknown>[];
  assert.deepEqual(list, [{ id: providerId, name: 'Entra ID' }]);
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('end to end: start → IdP → callback → exchange (MWA), tokens never in a URL', async () => {
  const { cookie, location } = await browserLogin('mwa', { email: 'Alice@Example.com', email_verified: true });
  const url = new URL(location, base);
  assert.equal(url.pathname, '/sso/callback');
  assert.deepEqual([...url.searchParams.keys()], ['code']);
  assert.ok(!/token/i.test(location));

  const code = url.searchParams.get('code')!;
  const noCookie = await postJson('/auth/sso/exchange', { code });
  assert.equal(noCookie.status, 401, 'exchange is bound to the browser cookie');

  // fresh login (the failed exchange consumed the code)
  const again = await browserLogin('mwa', { email: 'alice@example.com', email_verified: true });
  const code2 = new URL(again.location, base).searchParams.get('code')!;
  const ex = await postJson('/auth/sso/exchange', { code: code2 }, { Cookie: again.cookie });
  assert.equal(ex.status, 200, JSON.stringify(ex.body));
  assert.ok(typeof ex.body['accessToken'] === 'string' && typeof ex.body['refreshToken'] === 'string');
  assert.match(ex.headers.get('set-cookie') ?? '', /cm_sso=; .*Max-Age=0/);
  const payload = core.verifyAccessToken(ex.body['accessToken'] as string)!;
  assert.equal(payload.email, 'alice@example.com');
  assert.equal((await postJson('/auth/sso/exchange', { code: code2 }, { Cookie: again.cookie })).status, 401, 'single use');
  // the session is a normal CoreMail session: refresh works
  const rot = await sauth.rotateSession(ex.body['refreshToken'] as string, { ip: '127.0.0.1', userAgent: 't' });
  assert.equal(rot.ok, true);
});

test('v8.1: exchange for browser clients sets the refresh cookie (cm_rt / cm_rt_bcp), no refresh token in the body', async () => {
  for (const [target, headers, cookieName] of [
    ['mwa', { 'X-CoreMail-Client': 'web' }, 'cm_rt'],
    ['bcp', { 'X-CoreMail-Client': 'web', 'X-CoreMail-App': 'bcp' }, 'cm_rt_bcp'],
  ] as const) {
    const login = await browserLogin(target, { email: 'alice@example.com', email_verified: true });
    const code = new URL(login.location, base).searchParams.get('code')!;
    const ex = await postJson('/auth/sso/exchange', { code }, { Cookie: login.cookie, ...headers });
    assert.equal(ex.status, 200, JSON.stringify(ex.body));
    assert.equal(typeof ex.body['accessToken'], 'string');
    assert.equal(ex.body['refreshToken'], undefined, 'refresh token only in the HttpOnly cookie');
    const cookies = ex.headers.getSetCookie();
    const rt = cookies.find((c) => c.startsWith(`${cookieName}=`));
    assert.ok(rt, `${cookieName} set (${cookies.join(' | ')})`);
    assert.match(rt!, /HttpOnly/);
    assert.ok(cookies.some((c) => /^cm_sso=;/.test(c)), 'binding cookie still cleared');
  }
});

test('BCP target redirects into /bcp; errors land on the login page', async () => {
  const ok = await browserLogin('bcp', { email: 'boss@example.com', email_verified: true });
  assert.match(ok.location, /^\/bcp\/sso\/callback\?code=/);

  const bad = await browserLogin('bcp', { email: 'boss@example.com', email_verified: false });
  assert.equal(bad.location, '/bcp/login?sso_error=email_unverified');

  // callback without the cookie / with a used state
  const start = await get(`/auth/sso/${providerId}/start`);
  const back = idp.authorize(start.headers.get('location')!, { sub: 's', claims: { email: 'a@example.com', email_verified: true } });
  const noCookie = await get(`/auth/sso/${providerId}/callback?code=${back.code}&state=${back.state}`);
  assert.equal(noCookie.headers.get('location'), '/login?sso_error=invalid_state');
  const replay = await get(`/auth/sso/${providerId}/callback?code=${ok.back.code}&state=${ok.back.state}`, ok.cookie);
  assert.equal(replay.headers.get('location'), '/login?sso_error=invalid_state');

  const unknown = await get('/auth/sso/does-not-exist/start');
  assert.equal(unknown.headers.get('location'), '/login?sso_error=provider_unavailable');
});

test('admin SSO + LDAP responses never contain secrets', async () => {
  const admin = await db.user.create({ data: { email: 'root@example.com', role: 'ORGANIZATION_MANAGEMENT', domainId } });
  const { accessToken } = await sauth.issueSession(
    { id: admin['id'] as string, email: 'root@example.com', role: 'ORGANIZATION_MANAGEMENT', domainId },
    { ip: '127.0.0.1', userAgent: 't', mfaVerified: true },
  );
  const auth = { Authorization: `Bearer ${accessToken}` };

  const r = await fetch(`${base}/api/v1/admin/sso/providers`, { headers: auth });
  const text = await r.text();
  assert.equal(r.status, 200);
  assert.ok(!text.includes(idp.clientSecret) && !text.includes('clientSecret"'));
  const p = (JSON.parse(text) as Record<string, unknown>[])[0]!;
  assert.equal(p['hasClientSecret'], true);
  assert.equal(p['redirectUri'], `${base}/auth/sso/${providerId}/callback`);

  const disc = await postJson('/api/v1/admin/sso/test-discovery', { discoveryUrl: idp.discoveryUrl }, auth);
  assert.equal(disc.body['success'], true);
  assert.equal(disc.body['pkceS256'], true);

  // empty secret on update keeps the stored one
  const put = await fetch(`${base}/api/v1/admin/sso/providers/${providerId}`, {
    method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ clientSecret: '', allowLinking: true }),
  });
  assert.equal(put.status, 200);
  assert.equal(db.oidcProvider.rows[0]!['clientSecret'], idp.clientSecret);
  assert.equal(db.oidcProvider.rows[0]!['allowLinking'], true);

  const ldapBody = {
    host: 'dc.example.com', port: 636, ssl: true, baseDN: 'dc=example,dc=com', bindDN: 'cn=svc', bindPassword: 'ldap-bind-secret',
    userDN: 'ou=people,dc=example,dc=com', userFilter: '(sAMAccountName={{username}})',
  };
  const saved = await fetch(`${base}/api/v1/admin/ldap/${domainId}`, {
    method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(ldapBody),
  });
  const savedText = await saved.text();
  assert.equal(saved.status, 200, savedText);
  assert.ok(!savedText.includes('ldap-bind-secret'));
  const one = await (await fetch(`${base}/api/v1/admin/ldap/${domainId}`, { headers: auth })).text();
  assert.ok(!one.includes('ldap-bind-secret') && one.includes('"hasBindPassword":true'));
  // update without a password keeps it
  await fetch(`${base}/api/v1/admin/ldap/${domainId}`, {
    method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...ldapBody, bindPassword: '' }),
  });
  // 10.13: stored encrypted at rest, decrypts to the saved password
  const stored = db.ldapConfig.rows[0]!['bindPassword'] as string;
  assert.ok(stored.startsWith('enc:v1:') && !stored.includes('ldap-bind-secret'));
  const { readBindPassword } = await import('@coremail/auth-ldap');
  assert.equal(readBindPassword(stored).password, 'ldap-bind-secret');
  assert.ok(!one.includes('enc:v1:'));
  // a value that looks like ciphertext is refused (it would be stored unencrypted)
  const looksEncrypted = await fetch(`${base}/api/v1/admin/ldap/${domainId}`, {
    method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...ldapBody, bindPassword: 'enc:v1:x' }),
  });
  assert.equal(looksEncrypted.status, 400);
  assert.equal(db.ldapConfig.rows[0]!['bindPassword'], stored);
});

// ── 10.13.1 review fixes ──────────────────────────────────────────────────────

async function adminAuth(): Promise<Record<string, string>> {
  const admin = await db.user.create({ data: { email: 'root@example.com', role: 'ORGANIZATION_MANAGEMENT', domainId } });
  const { accessToken } = await sauth.issueSession(
    { id: admin['id'] as string, email: 'root@example.com', role: 'ORGANIZATION_MANAGEMENT', domainId },
    { ip: '127.0.0.1', userAgent: 't', mfaVerified: true },
  );
  return { Authorization: `Bearer ${accessToken}` };
}

test('10.13.1: admin API refuses multi-tenant and non-https discovery URLs with a German message', async () => {
  const auth = await adminAuth();
  const body = (discoveryUrl: string) => ({ domainId, name: 'X', discoveryUrl, clientId: 'c', clientSecret: 's' });
  for (const seg of ['common', 'organizations', 'consumers']) {
    const r = await postJson('/api/v1/admin/sso/providers', body(`https://login.microsoftonline.com/${seg}/v2.0/.well-known/openid-configuration`), auth);
    assert.equal(r.status, 400, seg);
    assert.match(String(r.body['error']), /Mehrmandanten-Endpunkte .*mandantenspezifische Discovery-URL/);
  }
  const http = await postJson('/api/v1/admin/sso/providers', body('http://idp.example.com/.well-known/openid-configuration'), auth);
  assert.equal(http.status, 400);
  assert.match(String(http.body['error']), /HTTPS/);
  const put = await fetch(`${base}/api/v1/admin/sso/providers/${providerId}`, {
    method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ discoveryUrl: 'https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration' }),
  });
  assert.equal(put.status, 400);
  assert.equal(db.oidcProvider.rows.length, 1, 'nothing saved');

  // the discovered document is checked too (issuer {tenantid}, http endpoints)
  for (const override of [{ issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0' }, { jwks_uri: 'http://idp.example.com/jwks' }]) {
    idp.discoveryOverride = override;
    try {
      const saved = await postJson('/api/v1/admin/sso/providers', body(idp.discoveryUrl), auth);
      assert.equal(saved.status, 400, JSON.stringify(override));
      const disc = await postJson('/api/v1/admin/sso/test-discovery', { discoveryUrl: idp.discoveryUrl }, auth);
      assert.equal(disc.body['success'], false);
      assert.match(String(disc.body['message']), /Mehrmandanten|HTTPS/);
    } finally {
      idp.discoveryOverride = {};
    }
  }
  assert.equal(db.oidcProvider.rows.length, 1);
  // a loopback http IdP stays allowed (same machine)
  assert.equal((await postJson('/api/v1/admin/sso/providers', body(idp.discoveryUrl), auth)).status, 201);
});

test('10.13.1: SSO provider changes are always audited (like ldap.*)', async () => {
  const { ALWAYS_AUDIT, buildAction } = await import('../lib/audit.js');
  const id = 'c' + 'd'.repeat(24);
  for (const [method, path] of [['POST', '/sso/providers'], ['PUT', `/sso/providers/${id}`], ['DELETE', `/sso/providers/${id}`]] as const) {
    const { action } = buildAction(method, path);
    assert.ok(action.startsWith('sso.providers.') && ALWAYS_AUDIT.test(action), action);
  }
});

test('10.13.1: auto-provisioning refuses reserved names, aliases and shared-mailbox addresses', async () => {
  const shared = [{ id: 'sh1', email: 'team@example.com' }];
  const aliases = [{ id: 'al1', address: 'sales@example.com' }];
  const t = db as unknown as Record<string, unknown>;
  t['sharedMailbox'] = { findUnique: async (a: { where: { email: string } }) => shared.find((r) => r.email === a.where.email) ?? null };
  t['emailAlias'] = { findUnique: async (a: { where: { address: string } }) => aliases.find((r) => r.address === a.where.address) ?? null };
  for (const email of ['postmaster@example.com', 'no.reply@example.com', 'team@example.com', 'sales@example.com']) {
    const { location } = await browserLogin('mwa', { email, email_verified: true });
    assert.equal(location, '/login?sso_error=no_account', email);
  }
  assert.equal(db.user.rows.length, 0);
  const ok = await browserLogin('mwa', { email: 'alice@example.com', email_verified: true });
  assert.match(ok.location, /^\/sso\/callback\?code=/);
});

test('10.13.1: start on another host name goes to the public base URL first (once), keeping the target', async () => {
  const saved = process.env['COREMAIL_PUBLIC_URL'];
  process.env['COREMAIL_PUBLIC_URL'] = 'https://mail.example.com';
  try {
    const r = await get(`/auth/sso/${providerId}/start?target=bcp`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `https://mail.example.com/auth/sso/${providerId}/start?target=bcp&canonical=1`);
    assert.equal(r.headers.get('set-cookie'), null, 'no binding cookie on the wrong host');
    // the second hop never redirects again (a proxy hiding the host cannot loop)
    const again = await get(`/auth/sso/${providerId}/start?target=bcp&canonical=1`);
    assert.equal(again.status, 302);
    assert.match(again.headers.get('set-cookie') ?? '', /^cm_sso=/);
    assert.ok(!(again.headers.get('location') ?? '').startsWith('https://mail.example.com/auth/sso'));
  } finally {
    process.env['COREMAIL_PUBLIC_URL'] = saved;
  }
});

test('10.13.1: a second start in the same browser reuses the binding cookie', async () => {
  const first = await get(`/auth/sso/${providerId}/start`);
  const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0]!;
  const second = await get(`/auth/sso/${providerId}/start`, cookie);
  assert.equal((second.headers.get('set-cookie') ?? '').split(';')[0], cookie);
  const b1 = idp.authorize(first.headers.get('location')!, { sub: 's1', claims: { email: 'alice@example.com', email_verified: true } });
  const cb1 = await get(`/auth/sso/${providerId}/callback?code=${b1.code}&state=${b1.state}`, cookie);
  assert.match(cb1.headers.get('location') ?? '', /^\/sso\/callback\?code=/, 'the first tab still completes');
});

test('10.13.1: exchange errors carry a code (SSO_INVALID) for the login pages', async () => {
  const r = await postJson('/auth/sso/exchange', { code: 'x'.repeat(43) });
  assert.equal(r.status, 401);
  assert.equal(r.body['code'], 'SSO_INVALID');
});
