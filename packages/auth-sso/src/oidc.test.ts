/**
 * OIDC SSO flow tests (infra-free): fake Prisma/Redis + a fake IdP on loopback
 * issuing RS256 ID tokens (generated key, JWKS).
 * Run: node --import tsx --test src/oidc.test.ts  (in packages/auth-sso)
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

const { createFakePrisma, createFakeRedis } = await import('@coremail/storage/auth/testing');
const db = createFakePrisma();
const redis = createFakeRedis();
(globalThis as Record<string, unknown>)['__prisma'] = db;
(globalThis as Record<string, unknown>)['__authRedis'] = redis;

const sso = await import('./index.js');
const { FakeIdp } = await import('./testing.js');
const core = await import('@coremail/core');
const storageAuth = await import('@coremail/storage/auth');

const BASE = 'https://mail.example.com';
const CLIENT = { ip: '198.51.100.7', userAgent: 'test' };
const idp = new FakeIdp('coremail-client', 'client-secret-123');
let providerId = '';
let domainId = '';

before(async () => { await idp.start(); });
after(async () => { await idp.stop(); });

beforeEach(async () => {
  for (const t of ['user', 'userMfa', 'session', 'domain', 'oidcProvider', 'mailbox', 'folder', 'calendar', 'serverSettings'] as const) db[t].rows = [];
  redis.store.clear();
  sso.invalidateOidcClient();
  sso.setProvisioningAddressGuard(async () => true); // 10.14.0: the api-gateway registers the real check
  storageAuth.invalidateMfaEnforcementCache(); // 10.6: the MFA policy is cached 15 s
  domainId = (await db.domain.create({ data: { name: 'example.com' } }))['id'] as string;
  await db.domain.create({ data: { name: 'other.org' } });
  providerId = (await db.oidcProvider.create({
    data: { domainId, name: 'Keycloak', discoveryUrl: idp.discoveryUrl, clientId: idp.clientId, clientSecret: idp.clientSecret },
  }))['id'] as string;
});

const verifiedAlice = { sub: 'sub-alice', claims: { email: 'alice@example.com', email_verified: true, name: 'Alice' } };

async function begin() {
  const r = await sso.startSso(providerId, 'mwa', BASE);
  assert.ok(r.ok, JSON.stringify(r));
  return r as { ok: true; url: string; cookie: string };
}

/** start → IdP login → callback */
async function flow(login: Parameters<typeof idp.authorize>[1], mutate?: (p: Record<string, string>) => void) {
  const s = await begin();
  const back = idp.authorize(s.url, login);
  const params: Record<string, string> = { code: back.code, state: back.state };
  mutate?.(params);
  const cb = await sso.completeSsoCallback(providerId, params, s.cookie, CLIENT);
  return { s, back, cb };
}

test('start: state, nonce and PKCE S256 stored server-side, bound to the cookie', async () => {
  const s = await begin();
  const q = new URL(s.url).searchParams;
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.equal(q.get('redirect_uri'), `${BASE}/auth/sso/${providerId}/callback`);
  assert.equal(q.get('scope'), 'openid email profile');
  const state = q.get('state')!;
  assert.ok(state.length >= 43 && q.get('nonce')!.length >= 43);
  const key = `auth:sso:state:${createHash('sha256').update(state).digest('hex')}`;
  const rec = JSON.parse((await redis.get(key))!) as Record<string, string>;
  assert.equal(rec['nonce'], q.get('nonce'));
  assert.equal(createHash('sha256').update(rec['codeVerifier']!).digest('base64url'), q.get('code_challenge'));
  assert.equal(rec['binding'], createHash('sha256').update(s.cookie).digest('hex'));
  assert.ok(!JSON.stringify(rec).includes(s.cookie), 'raw cookie not stored');
  const ttl = redis.store.get(key)!.exp! - Date.now();
  assert.ok(ttl > 9 * 60_000 && ttl <= 10 * 60_000);
  // unknown/inactive provider
  assert.deepEqual(await sso.startSso('nope', 'mwa', BASE), { ok: false, error: 'provider_unavailable' });
});

test('callback + exchange: auto-provisioned user and mailbox, single-use code', async () => {
  const { s, cb } = await flow(verifiedAlice);
  assert.ok(cb.ok, JSON.stringify(cb));
  const u = db.user.rows.find((r) => r['email'] === 'alice@example.com')!;
  assert.equal(u['authSource'], 'OIDC');
  assert.equal(u['externalId'], `oidc:${providerId}:sub-alice`);
  assert.ok(db.mailbox.rows.some((m) => m['userId'] === u['id']));
  assert.equal(db.folder.rows.length, 6);

  const code = (cb as { code: string }).code;
  assert.equal((await sso.exchangeSsoCode(code, 'wrong-cookie', CLIENT)).kind, 'invalid', 'cookie-bound');
  // the failed attempt consumed the code (single use, also on failure)
  assert.equal((await sso.exchangeSsoCode(code, s.cookie, CLIENT)).kind, 'invalid');

  const { s: s2, cb: cb2 } = await flow(verifiedAlice);
  const ex = await sso.exchangeSsoCode((cb2 as { code: string }).code, s2.cookie, CLIENT);
  assert.equal(ex.kind, 'tokens');
  const payload = core.verifyAccessToken((ex as { tokens: { accessToken: string } }).tokens.accessToken)!;
  assert.equal(payload.sub, u['id']);
  assert.equal(payload.mfaVerified, false, 'no amr → not MFA-verified');
  assert.equal(db.session.rows.length, 1);
  assert.equal((await sso.exchangeSsoCode((cb2 as { code: string }).code, s2.cookie, CLIENT)).kind, 'invalid', 'replay');
});

test('callback rejects mismatched state, missing/wrong cookie and state replay', async () => {
  const tokenRequestsBefore = idp.tokenRequests;
  const s = await begin();
  const back = idp.authorize(s.url, verifiedAlice);
  assert.deepEqual(await sso.completeSsoCallback(providerId, { code: back.code, state: 'forged' }, s.cookie, CLIENT),
    { ok: false, error: 'invalid_state', target: 'mwa' });
  // wrong cookie → refused, and the state is burned
  assert.equal((await sso.completeSsoCallback(providerId, { code: back.code, state: back.state }, 'other-browser', CLIENT) as { error: string }).error, 'invalid_state');
  assert.equal((await sso.completeSsoCallback(providerId, { code: back.code, state: back.state }, s.cookie, CLIENT) as { error: string }).error, 'invalid_state');
  assert.equal(idp.tokenRequests, tokenRequestsBefore, 'no code exchange without a valid state');

  // a successfully used state cannot be replayed
  const { s: s2, back: b2, cb } = await flow(verifiedAlice);
  assert.ok(cb.ok);
  assert.equal((await sso.completeSsoCallback(providerId, { code: b2.code, state: b2.state }, s2.cookie, CLIENT) as { error: string }).error, 'invalid_state');
  // state of another provider
  const other = (await db.oidcProvider.create({ data: { domainId, name: 'X', discoveryUrl: idp.discoveryUrl, clientId: 'x', clientSecret: 'y' } }))['id'] as string;
  const s3 = await begin();
  const b3 = idp.authorize(s3.url, verifiedAlice);
  assert.equal((await sso.completeSsoCallback(other, { code: b3.code, state: b3.state }, s3.cookie, CLIENT) as { error: string }).error, 'invalid_state');
});

test('ID token validation: nonce, audience, issuer, expiry, signature', async () => {
  const cases: Parameters<typeof idp.authorize>[1][] = [
    { ...verifiedAlice, tokenOverride: { nonce: 'other-nonce' } },
    { ...verifiedAlice, tokenOverride: { aud: 'someone-else' } },
    { ...verifiedAlice, tokenOverride: { iss: 'https://evil.example' } },
    { ...verifiedAlice, tokenOverride: { exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 } },
    { ...verifiedAlice, badSignature: true },
  ];
  for (const login of cases) {
    const { cb } = await flow(login);
    assert.deepEqual(cb, { ok: false, error: 'token_invalid', target: 'mwa' }, JSON.stringify(login.tokenOverride ?? 'badSig'));
  }
  assert.equal(db.user.rows.length, 0);
});

test('PKCE: a wrong code_verifier is rejected by the IdP', async () => {
  const s = await begin();
  const back = idp.authorize(s.url, verifiedAlice);
  const key = `auth:sso:state:${createHash('sha256').update(back.state).digest('hex')}`;
  const rec = JSON.parse((await redis.get(key))!) as Record<string, string>;
  rec['codeVerifier'] = 'x'.repeat(43);
  await redis.setex(key, 600, JSON.stringify(rec));
  const cb = await sso.completeSsoCallback(providerId, { code: back.code, state: back.state }, s.cookie, CLIENT);
  assert.deepEqual(cb, { ok: false, error: 'token_invalid', target: 'mwa' });
});

test('email_verified required by default; per-provider opt-out', async () => {
  for (const ev of [false, undefined, 'false']) {
    const { cb } = await flow({ sub: 's1', claims: { email: 'alice@example.com', ...(ev === undefined ? {} : { email_verified: ev }) } });
    assert.equal((cb as { error?: string }).error, 'email_unverified');
  }
  await db.oidcProvider.update({ where: { id: providerId }, data: { requireEmailVerified: false } });
  const { cb } = await flow({ sub: 's1', claims: { email: 'alice@example.com' } });
  assert.ok(cb.ok);
});

test('foreign / non-allowed e-mail domains are rejected', async () => {
  for (const email of ['bob@evil.net', 'bob@other.org']) {
    const { cb } = await flow({ sub: 's2', claims: { email, email_verified: true } });
    assert.equal((cb as { error?: string }).error, 'domain_not_allowed', email);
  }
  // explicit allow-list including other.org
  await db.oidcProvider.update({ where: { id: providerId }, data: { forcedDomains: ['example.com', 'other.org'] } });
  assert.ok((await flow({ sub: 's2', claims: { email: 'bob@other.org', email_verified: true } })).cb.ok);
  assert.equal(((await flow({ sub: 's3', claims: { email: 'x@evil.net', email_verified: true } })).cb as { error?: string }).error, 'domain_not_allowed');
});

test('account mapping: LOCAL needs allowLinking, OIDC bound to its subject, inactive, autoProvision off', async () => {
  await db.user.create({ data: { email: 'alice@example.com', authSource: 'LOCAL', passwordHash: 'h', domainId } });
  assert.equal(((await flow(verifiedAlice)).cb as { error?: string }).error, 'account_not_linked');
  await db.oidcProvider.update({ where: { id: providerId }, data: { allowLinking: true } });
  assert.ok((await flow(verifiedAlice)).cb.ok);
  assert.equal(db.user.rows[0]!['authSource'], 'LOCAL', 'linking does not convert the account');

  await db.user.create({ data: { email: 'bob@example.com', authSource: 'OIDC', externalId: `oidc:${providerId}:sub-bob`, domainId } });
  const asBob = (sub: string) => ({ sub, claims: { email: 'bob@example.com', email_verified: true } });
  assert.equal(((await flow(asBob('sub-attacker'))).cb as { error?: string }).error, 'account_mismatch');
  assert.ok((await flow(asBob('sub-bob'))).cb.ok);

  await db.user.create({ data: { email: 'carol@example.com', authSource: 'OIDC', active: false, domainId } });
  assert.equal(((await flow({ sub: 'c', claims: { email: 'carol@example.com', email_verified: true } })).cb as { error?: string }).error, 'account_inactive');

  await db.oidcProvider.update({ where: { id: providerId }, data: { autoProvision: false } });
  assert.equal(((await flow({ sub: 'd', claims: { email: 'dave@example.com', email_verified: true } })).cb as { error?: string }).error, 'no_account');
});

test('MFA policy: IdP trusted by default; requireMfa → CoreMail challenge; amr → mfaVerified', async () => {
  const u = await db.user.create({ data: { email: 'alice@example.com', authSource: 'OIDC', domainId } });
  await db.userMfa.create({ data: { userId: u['id'], totpEnabled: true, totpSecret: 'x', backupCodes: [] } });

  let { s, cb } = await flow({ ...verifiedAlice, claims: { ...verifiedAlice.claims, amr: ['pwd', 'mfa'] } });
  let ex = await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT);
  assert.equal(ex.kind, 'tokens', 'default: no CoreMail MFA prompt');
  assert.equal(core.verifyAccessToken((ex as { tokens: { accessToken: string } }).tokens.accessToken)!.mfaVerified, true);

  await db.oidcProvider.update({ where: { id: providerId }, data: { requireMfa: true } });
  ({ s, cb } = await flow(verifiedAlice));
  ex = await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT);
  assert.equal(ex.kind, 'mfa');
  assert.deepEqual((ex as { methods: string[] }).methods, ['totp']);
  assert.ok((ex as { challengeToken: string }).challengeToken);
});

test('audit F13: a linked account with CoreMail MFA enrolled needs its second factor (unless the IdP amr reports MFA)', async () => {
  await db.oidcProvider.update({ where: { id: providerId }, data: { allowLinking: true } }); // requireMfa stays off (default)
  const u = await db.user.create({ data: { email: 'alice@example.com', authSource: 'LOCAL', passwordHash: 'h', domainId } });
  await db.userMfa.create({ data: { userId: u['id'], totpEnabled: true, totpSecret: 'x', backupCodes: [] } });

  let { s, cb } = await flow(verifiedAlice);
  let ex = await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT);
  assert.equal(ex.kind, 'mfa', 'enrolled factor required');
  assert.deepEqual((ex as { methods: string[] }).methods, ['totp']);

  ({ s, cb } = await flow({ ...verifiedAlice, claims: { ...verifiedAlice.claims, amr: ['pwd', 'mfa'] } }));
  ex = await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT);
  assert.equal(ex.kind, 'tokens', 'IdP MFA (amr) satisfies it');
  assert.equal(core.verifyAccessToken((ex as { tokens: { accessToken: string } }).tokens.accessToken)!.mfaVerified, true);

  // a linked account without an enrolled factor signs in as before
  db.userMfa.rows = [];
  ({ s, cb } = await flow(verifiedAlice));
  assert.equal((await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT)).kind, 'tokens');
});

test('linking (v8.1): a LOCAL account is bound to the first IdP subject; another subject is refused', async () => {
  await db.oidcProvider.update({ where: { id: providerId }, data: { allowLinking: true } });
  const u = await db.user.create({ data: { email: 'alice@example.com', authSource: 'LOCAL', passwordHash: 'h', domainId } });
  assert.ok((await flow(verifiedAlice)).cb.ok);
  const row = db.user.rows.find((r) => r['id'] === u['id'])!;
  assert.equal(row['oidcSubject'], `oidc:${providerId}:sub-alice`);
  assert.equal(row['externalId'] ?? null, null, 'externalId stays free for a later LDAP takeover');
  assert.equal(row['authSource'], 'LOCAL', 'still a LOCAL account');
  // a second IdP identity that also claims the (verified) address
  const attacker = { sub: 'sub-mallory', claims: { email: 'alice@example.com', email_verified: true } };
  assert.equal(((await flow(attacker)).cb as { error?: string }).error, 'account_mismatch');
  assert.ok((await flow(verifiedAlice)).cb.ok, 'the bound subject keeps working');
});

test('10.6 review: a self-registered account is never linked; the first link of a LOCAL account ends its sessions and app passwords', async () => {
  db.selfRegistration.rows = [];
  await db.oidcProvider.update({ where: { id: providerId }, data: { allowLinking: true } });
  // an anonymous visitor registered the address before its owner arrived via the IdP
  const squat = await db.user.create({ data: { email: 'alice@example.com', authSource: 'LOCAL', passwordHash: 'h', domainId } });
  await db.selfRegistration.create({ data: { userId: squat['id'], domainId, status: 'IMMEDIATE' } });
  assert.equal(((await flow(verifiedAlice)).cb as { error?: string }).error, 'account_not_linked');
  assert.equal(db.user.rows.find((r) => r['id'] === squat['id'])!['oidcSubject'] ?? null, null, 'never bound');

  // a normal LOCAL account: the first link voids sessions + app passwords issued before
  const bob = await db.user.create({ data: { email: 'bob@example.com', authSource: 'LOCAL', passwordHash: 'h', domainId } });
  await db.session.create({ data: { userId: bob['id'], tokenHash: 'old', expiresAt: new Date(Date.now() + 1e6) } });
  await db.appPassword.create({ data: { userId: bob['id'], name: 'phone', hash: 'h' } });
  const asBob = { sub: 'sub-bob', claims: { email: 'bob@example.com', email_verified: true } };
  assert.ok((await flow(asBob)).cb.ok);
  assert.equal(db.session.rows.filter((r) => r['userId'] === bob['id']).length, 0);
  assert.equal(db.appPassword.rows.filter((r) => r['userId'] === bob['id']).length, 0);
  // later sign-ins of the bound subject do not revoke again
  await db.appPassword.create({ data: { userId: bob['id'], name: 'phone 2', hash: 'h' } });
  assert.ok((await flow(asBob)).cb.ok);
  assert.equal(db.appPassword.rows.filter((r) => r['userId'] === bob['id']).length, 1);
});

test('linking (v8.1): an LDAP account keeps its directory id; the IdP binding is the oidcSubject column', async () => {
  await db.oidcProvider.update({ where: { id: providerId }, data: { allowLinking: true } });
  const u = await db.user.create({ data: { email: 'alice@example.com', authSource: 'LDAP', externalId: 'ldap:guid-1', domainId } });
  assert.ok((await flow(verifiedAlice)).cb.ok);
  const row = db.user.rows.find((r) => r['id'] === u['id'])!;
  assert.equal(row['externalId'], 'ldap:guid-1', 'directory id untouched');
  assert.equal(row['oidcSubject'], `oidc:${providerId}:sub-alice`);
  assert.equal(((await flow({ sub: 'sub-mallory', claims: { email: 'alice@example.com', email_verified: true } })).cb as { error?: string }).error, 'account_mismatch');
  assert.ok((await flow(verifiedAlice)).cb.ok);
});

test('linking (v8.1): legacy bindings (LOCAL externalId oidc:…, Redis key) stay bound and move to oidcSubject', async () => {
  await db.oidcProvider.update({ where: { id: providerId }, data: { allowLinking: true } });
  const mallory = { sub: 'sub-mallory', claims: { email: 'alice@example.com', email_verified: true } };
  // LOCAL account bound by an older build in externalId
  const local = await db.user.create({ data: { email: 'alice@example.com', authSource: 'LOCAL', passwordHash: 'h', domainId, externalId: `oidc:${providerId}:sub-alice` } });
  assert.equal(((await flow(mallory)).cb as { error?: string }).error, 'account_mismatch', 'old binding honoured');
  let row = db.user.rows.find((r) => r['id'] === local['id'])!;
  assert.equal(row['oidcSubject'], `oidc:${providerId}:sub-alice`, 'migrated');
  assert.equal(row['externalId'] ?? null, null);
  assert.ok((await flow(verifiedAlice)).cb.ok);

  // LDAP account bound by an older build in Redis
  db.user.rows = [];
  const ldap = await db.user.create({ data: { email: 'alice@example.com', authSource: 'LDAP', externalId: 'ldap:guid-1', domainId } });
  await redis.set(`${sso.SSO_LINK_PREFIX}${String(ldap['id'])}`, `oidc:${providerId}:sub-alice`);
  assert.equal(((await flow(mallory)).cb as { error?: string }).error, 'account_mismatch');
  row = db.user.rows.find((r) => r['id'] === ldap['id'])!;
  assert.equal(row['oidcSubject'], `oidc:${providerId}:sub-alice`);
  assert.equal(row['externalId'], 'ldap:guid-1');
  assert.equal(await redis.get(`${sso.SSO_LINK_PREFIX}${String(ldap['id'])}`), null, 'Redis key removed after migration');
  assert.ok((await flow(verifiedAlice)).cb.ok);
});

test('admin MFA (v8.1): with requireMfaForAdmins the IdP amr does not make an admin session MFA-verified', async () => {
  await db.serverSettings.create({ data: { id: 'singleton', requireMfaForAdmins: true } });
  const admin = await db.user.create({ data: { email: 'alice@example.com', authSource: 'OIDC', role: 'ORGANIZATION_MANAGEMENT', domainId } });
  const withAmr = { ...verifiedAlice, claims: { ...verifiedAlice.claims, amr: ['pwd', 'mfa'] } };

  // no CoreMail MFA enrolled → session, but NOT verified (admin API: MFA_REQUIRED / MFA_NOT_VERIFIED)
  let { s, cb } = await flow(withAmr);
  let ex = await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT);
  assert.equal(ex.kind, 'tokens');
  assert.equal(core.verifyAccessToken((ex as { tokens: { accessToken: string } }).tokens.accessToken)!.mfaVerified, false);

  // enrolled → CoreMail challenge even though the provider does not require MFA
  await db.userMfa.create({ data: { userId: admin['id'], totpEnabled: true, totpSecret: 'x', backupCodes: [] } });
  ({ s, cb } = await flow(withAmr));
  ex = await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT);
  assert.equal(ex.kind, 'mfa');

  // explicit operator opt-in (and provider requireMfa=false) → amr trusted again
  process.env['OIDC_TRUST_IDP_MFA_FOR_ADMINS'] = 'true';
  try {
    ({ s, cb } = await flow(withAmr));
    ex = await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT);
    assert.equal(ex.kind, 'tokens');
    assert.equal(core.verifyAccessToken((ex as { tokens: { accessToken: string } }).tokens.accessToken)!.mfaVerified, true);
    // … but never when the provider itself requires CoreMail MFA
    await db.oidcProvider.update({ where: { id: providerId }, data: { requireMfa: true } });
    ({ s, cb } = await flow(withAmr));
    assert.equal((await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT)).kind, 'mfa');
  } finally {
    delete process.env['OIDC_TRUST_IDP_MFA_FOR_ADMINS'];
  }
});

test('admin MFA (v8.1): plain users keep the amr behaviour; admins without requireMfaForAdmins too', async () => {
  const withAmr = { ...verifiedAlice, claims: { ...verifiedAlice.claims, amr: ['otp'] } };
  await db.user.create({ data: { email: 'alice@example.com', authSource: 'OIDC', role: 'SERVER_MANAGEMENT', domainId } });
  const { s, cb } = await flow(withAmr);
  const ex = await sso.exchangeSsoCode((cb as { code: string }).code, s.cookie, CLIENT);
  assert.equal(core.verifyAccessToken((ex as { tokens: { accessToken: string } }).tokens.accessToken)!.mfaVerified, true);
});

test('public provider list hides secrets and inactive providers', async () => {
  await db.oidcProvider.create({ data: { domainId, name: 'Off', discoveryUrl: 'https://x', clientId: 'c', clientSecret: 's', active: false } });
  const list = await sso.listPublicProviders();
  assert.deepEqual(list, [{ id: providerId, name: 'Keycloak' }]);
  assert.ok(!JSON.stringify(list).includes('client-secret-123'));
});

test('describeDiscovery summarizes the discovery document', async () => {
  const d = await sso.describeDiscovery(idp.discoveryUrl);
  assert.equal(d.issuer, idp.issuer);
  assert.equal(d.pkceS256, true);
  assert.equal(d.jwksUri, `${idp.issuer}/jwks`);
});

// ── 10.14.0 review fixes ──────────────────────────────────────────────────────

test('10.14.0: discovery policy — multi-tenant URLs/issuers and non-https endpoints are refused', () => {
  const ms = 'https://login.microsoftonline.com';
  for (const seg of ['common', 'organizations', 'consumers', 'Common']) {
    assert.equal(sso.discoveryProblem(`${ms}/${seg}/v2.0/.well-known/openid-configuration`), 'multi_tenant', seg);
  }
  assert.equal(sso.discoveryProblem(`${ms}/0b8f2a5e-1111-2222-3333-444455556666/v2.0/.well-known/openid-configuration`), null);
  assert.equal(sso.discoveryProblem('https://kc.example.com/realms/common/.well-known/openid-configuration'), null, 'only the first path segment');
  assert.equal(sso.discoveryProblem('https://idp.example.com/.well-known/openid-configuration', { issuer: `${ms}/{tenantid}/v2.0` }), 'multi_tenant');
  assert.equal(sso.discoveryProblem('http://idp.example.com/.well-known/openid-configuration'), 'insecure_url');
  assert.equal(sso.discoveryProblem('ftp://idp.example.com/x'), 'insecure_url');
  for (const loop of ['http://127.0.0.1:8080/x', 'http://localhost/x', 'http://[::1]:9/x']) assert.equal(sso.discoveryProblem(loop), null, loop);
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    assert.equal(sso.discoveryProblem('https://idp.example.com/d', { issuer: 'https://idp.example.com', [k]: 'http://idp.example.com/x' }), 'insecure_url', k);
  }
});

test('10.14.0: a stored multi-tenant / http provider is refused at runtime (no login)', async () => {
  // discovery URL refused before any request
  await db.oidcProvider.update({ where: { id: providerId }, data: { discoveryUrl: 'https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration' } });
  assert.deepEqual(await sso.startSso(providerId, 'mwa', BASE), { ok: false, error: 'provider_unavailable' });
  await db.oidcProvider.update({ where: { id: providerId }, data: { discoveryUrl: 'http://idp.example.com/.well-known/openid-configuration' } });
  sso.invalidateOidcClient();
  assert.deepEqual(await sso.startSso(providerId, 'mwa', BASE), { ok: false, error: 'provider_unavailable' });
  await db.oidcProvider.update({ where: { id: providerId }, data: { discoveryUrl: idp.discoveryUrl } });

  // discovered document: multi-tenant issuer, http JWKS
  for (const override of [{ issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0' }, { jwks_uri: 'http://idp.example.com/jwks' }]) {
    idp.discoveryOverride = override;
    sso.invalidateOidcClient();
    try {
      assert.deepEqual(await sso.startSso(providerId, 'mwa', BASE), { ok: false, error: 'provider_unavailable' }, JSON.stringify(override));
      await assert.rejects(sso.describeDiscovery(idp.discoveryUrl), sso.DiscoveryPolicyError);
    } finally {
      idp.discoveryOverride = {};
    }
  }
  // a flow started before the provider became unusable ends at the callback
  sso.invalidateOidcClient();
  const s = await begin();
  const back = idp.authorize(s.url, verifiedAlice);
  idp.discoveryOverride = { token_endpoint: 'http://idp.example.com/token' };
  sso.invalidateOidcClient();
  try {
    assert.deepEqual(await sso.completeSsoCallback(providerId, { code: back.code, state: back.state }, s.cookie, CLIENT),
      { ok: false, error: 'provider_unavailable', target: 'mwa' });
  } finally {
    idp.discoveryOverride = {};
  }
  assert.equal(db.user.rows.length, 0);
});

test('10.14.0: auto-provisioning refuses addresses the address check rejects (and without a check)', async () => {
  const seen: string[] = [];
  sso.setProvisioningAddressGuard(async (email) => { seen.push(email); return email !== 'postmaster@example.com'; });
  const pm = { sub: 'sub-pm', claims: { email: 'postmaster@example.com', email_verified: true } };
  assert.deepEqual((await flow(pm)).cb, { ok: false, error: 'no_account', target: 'mwa' });
  assert.equal(db.user.rows.length, 0);
  assert.ok((await flow(verifiedAlice)).cb.ok);
  assert.deepEqual(seen, ['postmaster@example.com', 'alice@example.com']);
  // an existing account is not re-checked (it is mapped, not created)
  assert.ok((await flow(verifiedAlice)).cb.ok);
  assert.equal(seen.length, 2);
  // fails closed: no registered check → no account is created
  sso.setProvisioningAddressGuard(null);
  assert.equal(((await flow({ sub: 'b', claims: { email: 'bob@example.com', email_verified: true } })).cb as { error?: string }).error, 'no_account');
});

test('10.14.0: email_verified only vouches for the email claim; a mapped claim must equal a verified email', async () => {
  await db.oidcProvider.update({ where: { id: providerId }, data: { claimMap: { email: 'upn' } } });
  const upn = (claims: Record<string, unknown>) => ({ sub: 'sub-u', claims: { upn: 'alice@example.com', ...claims } });
  for (const c of [{ email_verified: true }, { email: 'mallory@example.com', email_verified: true }, { email: 'alice@example.com', email_verified: false }]) {
    assert.equal(((await flow(upn(c))).cb as { error?: string }).error, 'email_unverified', JSON.stringify(c));
  }
  assert.ok((await flow(upn({ email: 'Alice@Example.com', email_verified: true }))).cb.ok);
  // check switched off: the mapped claim is used as is (operator decision)
  db.user.rows = [];
  await db.oidcProvider.update({ where: { id: providerId }, data: { requireEmailVerified: false } });
  assert.ok((await flow(upn({}))).cb.ok);
});

test('10.14.0: a second tab reuses the binding cookie — both flows complete', async () => {
  const first = await begin();
  const second = await sso.startSso(providerId, 'mwa', BASE, first.cookie);
  assert.ok(second.ok);
  assert.equal((second as { cookie: string }).cookie, first.cookie);
  const b1 = idp.authorize(first.url, verifiedAlice);
  const b2 = idp.authorize((second as { url: string }).url, verifiedAlice);
  assert.ok((await sso.completeSsoCallback(providerId, { code: b1.code, state: b1.state }, first.cookie, CLIENT)).ok);
  assert.ok((await sso.completeSsoCallback(providerId, { code: b2.code, state: b2.state }, first.cookie, CLIENT)).ok);
  // a malformed cookie is never reused
  const fresh = await sso.startSso(providerId, 'mwa', BASE, 'short');
  assert.notEqual((fresh as { cookie: string }).cookie, 'short');
});

test('10.14.0: an unexpected error after the state check keeps the flow target (BCP → BCP login)', async () => {
  const s = await sso.startSso(providerId, 'bcp', BASE);
  assert.ok(s.ok);
  const back = idp.authorize(s.url, verifiedAlice);
  const orig = db.domain.findUnique;
  db.domain.findUnique = (() => { throw new Error('db down'); }) as typeof orig;
  try {
    assert.deepEqual(await sso.completeSsoCallback(providerId, { code: back.code, state: back.state }, s.cookie, CLIENT),
      { ok: false, error: 'token_invalid', target: 'bcp' });
  } finally {
    db.domain.findUnique = orig;
  }
});
