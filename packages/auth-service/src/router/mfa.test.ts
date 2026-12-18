/**
 * auth-service MFA endpoints (v7.0.0): delegated login + /auth/mfa/verify
 * (TOTP / backup code), re-authentication for MFA changes, WebAuthn auth start
 * bound to the MFA challenge, separate registration/authentication keys.
 * Infra-free: Prisma via globalThis.__prisma, Redis via globalThis.__authRedis.
 * Run: node --import tsx --test src/router/mfa.test.ts  (in packages/auth-service)
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
delete process.env['WEBAUTHN_RP_ID'];
delete process.env['WEBAUTHN_ORIGIN'];

const { createFakePrisma, createFakeRedis } = await import('@coremail/storage/auth/testing');
const db = createFakePrisma();
const redis = createFakeRedis();
(globalThis as Record<string, unknown>)['__prisma'] = db;
(globalThis as Record<string, unknown>)['__authRedis'] = redis;

const core = await import('@coremail/core');
const sauth = await import('@coremail/storage/auth');
const { createApp } = await import('../app.js');

const PW = 'correct horse battery';
let pwHash = '';
let server: Server;
let base = '';

before(async () => {
  pwHash = await core.hashPassword(PW);
  await new Promise<void>((resolve) => { server = createApp().listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

beforeEach(async () => {
  for (const t of ['user', 'userMfa', 'session', 'appPassword', 'passwordResetToken', 'serverSettings', 'webAuthnCredential'] as const) db[t].rows = [];
  redis.store.clear();
  await db.serverSettings.create({ data: { id: 'singleton', publicHostname: 'mail.example.org' } });
});

async function call(method: string, path: string, body?: unknown, token?: string) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
}

async function userWithSession(email = 'alice@example.com') {
  const u = await db.user.create({ data: { email, passwordHash: pwHash } });
  const r = await call('POST', '/auth/login', { email, password: PW });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { id: u['id'] as string, token: String(r.body['accessToken']) };
}

test('TOTP setup / disable / backup codes / WebAuthn registration require re-authentication', async () => {
  const { id, token } = await userWithSession();
  assert.equal((await call('POST', '/auth/mfa/totp/setup', {}, token)).body['code'], 'REAUTH_REQUIRED');
  const wrongPw = await call('POST', '/auth/mfa/totp/setup', { currentPassword: 'wrong' }, token);
  assert.equal(wrongPw.body['code'], 'REAUTH_FAILED');
  assert.equal(wrongPw.status, 403, 'wrong re-auth is 403 so the frontend does not refresh + log out');
  const setup = await call('POST', '/auth/mfa/totp/setup', { currentPassword: PW }, token);
  assert.equal(setup.status, 200);
  const secret = String(setup.body['secret']);
  assert.match(String(db.userMfa.rows[0]!['totpSecret']), /^v1:/, 'secret encrypted at rest');

  assert.equal((await call('POST', '/auth/mfa/totp/confirm', { code: '000000' }, token)).status, 400);
  assert.equal((await call('POST', '/auth/mfa/totp/confirm', { code: sauth.totpCode(secret) }, token)).status, 200);
  assert.equal(db.userMfa.rows[0]!['totpEnabled'], true);

  // An active TOTP is never overwritten silently
  const again = await call('POST', '/auth/mfa/totp/setup', { currentPassword: PW }, token);
  assert.equal(again.status, 409);
  assert.equal(again.body['code'], 'TOTP_ALREADY_ENABLED');

  assert.equal((await call('POST', '/auth/mfa/backup-codes/generate', {}, token)).status, 403);
  const codes = await call('POST', '/auth/mfa/backup-codes/generate', { currentPassword: PW }, token);
  assert.equal((codes.body['codes'] as string[]).length, 10);

  assert.equal((await call('POST', '/auth/mfa/webauthn/register/start', { email: 'alice@example.com' }, token)).status, 403);
  const reg = await call('POST', '/auth/mfa/webauthn/register/start', { email: 'alice@example.com', mfaCode: (codes.body['codes'] as string[])[0] }, token);
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.equal((reg.body['rp'] as { id: string }).id, 'mail.example.org', 'RP ID from publicHostname');
  // 10.6: the registration challenge is a single-use auth:passkey:chal:* key
  assert.ok([...redis.store.values()].some((e) => JSON.parse(e.v)['purpose'] === 'security_key_register' && JSON.parse(e.v)['userId'] === id));

  assert.equal((await call('DELETE', '/auth/mfa/totp', {}, token)).status, 403);
  assert.equal(db.userMfa.rows[0]!['totpEnabled'], true);
  assert.equal((await call('DELETE', '/auth/mfa/totp', { currentPassword: PW }, token)).status, 200);
  assert.equal(db.userMfa.rows[0]!['totpEnabled'], false);
});

test('10.5: enrolment required — /auth/mfa and /auth/sessions stay reachable, app passwords only after enrolment (revoke always)', async () => {
  await db.serverSettings.update({ where: { id: 'singleton' }, data: { requireMfaForAllUsers: true, mfaEnforcementGraceDays: 0 } });
  sauth.invalidateMfaEnforcementCache();
  try {
    const { id, token } = await userWithSession();
    await db.appPassword.create({ data: { id: 'ap-old', userId: id, name: 'old phone', hash: 'x' } });
    const list = await call('GET', '/auth/app-passwords', undefined, token);
    assert.equal(list.status, 403);
    assert.equal(list.body['code'], 'MFA_ENROLMENT_REQUIRED');
    assert.equal((await call('POST', '/auth/app-passwords', { name: 'x', currentPassword: PW }, token)).body['code'], 'MFA_ENROLMENT_REQUIRED');
    assert.equal((await call('GET', '/auth/sessions', undefined, token)).status, 200, 'sessions list reachable');
    assert.equal((await call('DELETE', '/auth/app-passwords/ap-old', undefined, token)).status, 200, 'revoking stays possible');

    // enrolment through /auth/mfa works while blocked
    assert.equal((await call('GET', '/auth/mfa/status', undefined, token)).status, 200);
    const setup = await call('POST', '/auth/mfa/totp/setup', { currentPassword: PW }, token);
    assert.equal(setup.status, 200);
    assert.equal((await call('POST', '/auth/mfa/totp/confirm', { code: sauth.totpCode(String(setup.body['secret'])) }, token)).status, 200);
    // confirming publishes mfa-change → the cached state is dropped; app passwords work now
    assert.equal((await call('GET', '/auth/app-passwords', undefined, token)).status, 200);
  } finally {
    sauth.invalidateMfaEnforcementCache();
  }
});

test('10.8.2: a second setup replaces the pending one — reported (replacedPending), the old QR code is refused as replaced', async () => {
  const { token } = await userWithSession('dave@example.com');
  const first = await call('POST', '/auth/mfa/totp/setup', { currentPassword: PW }, token);
  assert.equal(first.status, 200);
  assert.equal(first.body['replacedPending'], false, 'first setup replaces nothing');
  assert.match(String(first.body['setupId']), /^[0-9a-f]{16}$/);
  // the QR code carries the same secret as the text
  assert.match(String(first.body['otpauthUrl']), new RegExp(`[?&]secret=${String(first.body['secret'])}(&|$)`));
  assert.ok(!String(first.body['setupId']).includes(String(first.body['secret']).slice(0, 8)), 'the setup id does not reveal the secret');

  const second = await call('POST', '/auth/mfa/totp/setup', { currentPassword: PW }, token);
  assert.equal(second.status, 200);
  assert.equal(second.body['replacedPending'], true, 'the pending secret of the first setup is replaced');
  assert.notEqual(second.body['setupId'], first.body['setupId']);

  // a code from the entry scanned from the FIRST QR code, sent with its setup id
  const stale = await call('POST', '/auth/mfa/totp/confirm', { code: sauth.totpCode(String(first.body['secret'])), setupId: first.body['setupId'] }, token);
  assert.equal(stale.status, 409);
  assert.equal(stale.body['code'], 'TOTP_SETUP_REPLACED');
  // without a setup id (older clients) it is a plain wrong code — with a code now
  const staleNoId = await call('POST', '/auth/mfa/totp/confirm', { code: sauth.totpCode(String(first.body['secret'])) }, token);
  assert.equal(staleNoId.status, 400);
  assert.equal(staleNoId.body['code'], 'TOTP_INVALID_CODE');
  assert.equal(db.userMfa.rows[0]!['totpEnabled'], false);

  const wrong = await call('POST', '/auth/mfa/totp/confirm', { code: '000000', setupId: second.body['setupId'] }, token);
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body['code'], 'TOTP_INVALID_CODE');
  const ok = await call('POST', '/auth/mfa/totp/confirm', { code: sauth.totpCode(String(second.body['secret'])), setupId: second.body['setupId'] }, token);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(db.userMfa.rows[0]!['totpEnabled'], true);
});

test('10.8.2: confirm without a pending setup → TOTP_NO_SETUP; malformed code → TOTP_INVALID_CODE', async () => {
  const { token } = await userWithSession('erin@example.com');
  const none = await call('POST', '/auth/mfa/totp/confirm', { code: '123456' }, token);
  assert.equal(none.status, 409);
  assert.equal(none.body['code'], 'TOTP_NO_SETUP');
  const bad = await call('POST', '/auth/mfa/totp/confirm', { code: '12 34' }, token);
  assert.equal(bad.status, 400);
  assert.equal(bad.body['code'], 'TOTP_INVALID_CODE');
  // surrounding blanks (pasted codes) are accepted
  const setup = await call('POST', '/auth/mfa/totp/setup', { currentPassword: PW }, token);
  const ok = await call('POST', '/auth/mfa/totp/confirm', { code: ` ${sauth.totpCode(String(setup.body['secret']))} ` }, token);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('TOTP setup publishes no mfa-change event; the confirmation does (8.0.0)', async () => {
  const { id, token } = await userWithSession('carol@example.com');
  const events: string[] = [];
  const off = core.onAuthInvalidation((e) => { if (e.userId === id) events.push(String(e.reason)); });
  try {
    const setup = await call('POST', '/auth/mfa/totp/setup', { currentPassword: PW }, token);
    assert.equal(setup.status, 200);
    assert.deepEqual(events, [], 'a pending (unconfirmed) secret ends no live connection');
    const ok = await call('POST', '/auth/mfa/totp/confirm', { code: sauth.totpCode(String(setup.body['secret'])) }, token);
    assert.equal(ok.status, 200);
    assert.deepEqual(events, ['mfa-change']);
  } finally {
    off();
  }
});

test('POST /auth/mfa/verify accepts {challengeToken, code} with a backup code; session is mfaVerified', async () => {
  const { id } = await userWithSession();
  await db.userMfa.upsert({ where: { userId: id }, create: { userId: id, totpSecret: sauth.encryptMfaSecret('JBSWY3DPEHPK3PXP'), totpEnabled: true }, update: {} });
  const codes = await sauth.regenerateBackupCodes(id);
  const ch = await call('POST', '/auth/login', { email: 'alice@example.com', password: PW });
  assert.equal(ch.body['mfaRequired'], true);
  assert.deepEqual(ch.body['methods'], ['totp', 'backup_code']);
  const ok = await call('POST', '/auth/mfa/verify', { challengeToken: ch.body['challengeToken'], code: codes[4]!.toLowerCase() });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(core.verifyAccessToken(String(ok.body['accessToken']))!.mfaVerified, true);
  const reuse = await call('POST', '/auth/mfa/verify', { challengeToken: ch.body['challengeToken'], code: codes[5] });
  assert.equal(reuse.status, 401, 'challenge consumed');
});

test('POST /auth/mfa/verify: attempt limit per challenge', async () => {
  const { id } = await userWithSession();
  await db.userMfa.upsert({ where: { userId: id }, create: { userId: id, totpSecret: sauth.encryptMfaSecret('JBSWY3DPEHPK3PXP'), totpEnabled: true }, update: {} });
  const ch = await call('POST', '/auth/login', { email: 'alice@example.com', password: PW });
  let last = { status: 0, body: {} as Record<string, unknown> };
  for (let i = 0; i < 5; i++) last = await call('POST', '/auth/mfa/verify', { challengeToken: ch.body['challengeToken'], code: '123456' });
  assert.equal(last.body['code'], 'MFA_CHALLENGE_EXHAUSTED');
  const right = await call('POST', '/auth/mfa/verify', { challengeToken: ch.body['challengeToken'], code: sauth.totpCode('JBSWY3DPEHPK3PXP') });
  assert.equal(right.status, 401);
});

test('POST /auth/mfa/webauthn/auth/start requires a valid MFA challengeToken (not a userId)', async () => {
  const { id } = await userWithSession();
  // 10.6: credentials live in the WebAuthnCredential table
  await db.webAuthnCredential.create({
    data: { userId: id, credentialId: 'Y3JlZDE', publicKey: Buffer.from('AAAA', 'base64'), algorithm: -7, rpId: 'mail.example.org', kind: 'security_key', name: 'key' },
  });
  assert.equal((await call('POST', '/auth/mfa/webauthn/auth/start', { userId: id })).status, 400);
  const expired = await call('POST', '/auth/mfa/webauthn/auth/start', { challengeToken: 'a'.repeat(64) });
  assert.equal(expired.status, 401);
  assert.equal(expired.body['code'], 'MFA_CHALLENGE_EXPIRED', '10.14.0: a code, not only an English message');

  const ch = await call('POST', '/auth/login', { email: 'alice@example.com', password: PW });
  assert.equal(ch.body['method'], 'webauthn');
  const token = String(ch.body['challengeToken']);
  const start = await call('POST', '/auth/mfa/webauthn/auth/start', { challengeToken: token });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.equal(start.body['rpId'], 'mail.example.org');
  // 10.6: one single-use challenge under auth:passkey:chal:<sha256(flow)>, bound to the MFA challenge
  const keys = [...redis.store.keys()].filter((k) => k.startsWith('auth:passkey:chal:'));
  assert.equal(keys.length, 1);
  assert.equal(JSON.parse(String(redis.store.get(keys[0]!)?.v))['purpose'], 'second_factor');
  assert.equal(start.body['userVerification'], 'discouraged', 'G1: no user verification required for a second factor');

  // A TOTP-only challenge cannot start WebAuthn
  db.webAuthnCredential.rows = [];
  db.userMfa.rows = [];
  await db.userMfa.create({ data: { userId: id, totpSecret: sauth.encryptMfaSecret('JBSWY3DPEHPK3PXP'), totpEnabled: true } });
  const ch2 = await call('POST', '/auth/login', { email: 'alice@example.com', password: PW });
  const noKey = await call('POST', '/auth/mfa/webauthn/auth/start', { challengeToken: ch2.body['challengeToken'] });
  assert.equal(noKey.status, 401);
  assert.equal(noKey.body['code'], 'WEBAUTHN_UNAVAILABLE');
});

test('10.14.0: /auth/mfa/verify on an expired challenge → 401 MFA_CHALLENGE_EXPIRED; a wrong password → INVALID_CREDENTIALS', async () => {
  const { id } = await userWithSession();
  await db.userMfa.upsert({ where: { userId: id }, create: { userId: id, totpSecret: sauth.encryptMfaSecret('JBSWY3DPEHPK3PXP'), totpEnabled: true }, update: {} });
  const ch = await call('POST', '/auth/login', { email: 'alice@example.com', password: PW });
  redis.store.delete(`${sauth.MFA_CHALLENGE_PREFIX}${String(ch.body['challengeToken'])}`);
  const r = await call('POST', '/auth/mfa/verify', { challengeToken: ch.body['challengeToken'], code: sauth.totpCode('JBSWY3DPEHPK3PXP') });
  assert.equal(r.status, 401);
  assert.equal(r.body['code'], 'MFA_CHALLENGE_EXPIRED');
  const wrong = await call('POST', '/auth/login', { email: 'alice@example.com', password: 'nope' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body['code'], 'INVALID_CREDENTIALS');
});

test('10.14.0: disabling TOTP ends the other sessions of the account, the calling one stays', async () => {
  const { id, token } = await userWithSession();
  const other = await call('POST', '/auth/login', { email: 'alice@example.com', password: PW });
  assert.equal(db.session.rows.length, 2);
  await db.userMfa.upsert({ where: { userId: id }, create: { userId: id, totpSecret: sauth.encryptMfaSecret('JBSWY3DPEHPK3PXP'), totpEnabled: true }, update: {} });
  const events: string[] = [];
  const off = core.onAuthInvalidation((e) => { if (e.userId === id) events.push(String(e.reason)); });
  try {
    assert.equal((await call('DELETE', '/auth/mfa/totp', { currentPassword: PW }, token)).status, 200);
  } finally {
    off();
  }
  const keep = core.verifyAccessToken(token)!.sessionId;
  assert.deepEqual(db.session.rows.map((s) => s['id']), [keep]);
  assert.ok(events.includes('mfa-change') && events.includes('totp-disabled'), JSON.stringify(events));
  assert.equal((await call('GET', '/auth/mfa/status', undefined, String(other.body['accessToken']))).status, 401, 'the other session is refused');
  assert.equal((await call('GET', '/auth/mfa/status', undefined, token)).status, 200, 'the calling session stays');
});

test('auth-service /auth/login, /auth/refresh, /auth/logout delegate to the shared login service', async () => {
  await db.user.create({ data: { email: 'bob@example.com', passwordHash: pwHash } });
  assert.equal((await call('POST', '/auth/login', { email: 'bob@example.com', password: 'x' })).status, 401);
  const t = await call('POST', '/auth/login', { email: 'bob@example.com', password: PW });
  assert.equal(db.session.rows[0]!['tokenHash'], sauth.hashRefreshToken(String(t.body['refreshToken'])));
  const r = await call('POST', '/auth/refresh', { refreshToken: t.body['refreshToken'] });
  assert.equal(r.status, 200);
  assert.equal((await call('POST', '/auth/refresh', { refreshToken: t.body['refreshToken'] })).status, 401);
  await call('POST', '/auth/logout', { refreshToken: r.body['refreshToken'] });
  assert.equal(db.session.rows.length, 0);
});

test('v8.1: /auth/mfa/verify for a browser client sets the refresh cookie (cm_rt / cm_rt_bcp), no body token', async () => {
  const u = await db.user.create({ data: { email: 'dora@example.com', passwordHash: pwHash } });
  await db.userMfa.create({ data: { userId: u['id'], totpSecret: sauth.encryptMfaSecret('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'), totpEnabled: true } });
  const verify = async (headers: Record<string, string>, at = Date.now()) => {
    const ch = await call('POST', '/auth/login', { email: 'dora@example.com', password: PW });
    assert.equal(ch.body['mfaRequired'], true);
    const r = await fetch(`${base}/auth/mfa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ challengeToken: ch.body['challengeToken'], code: sauth.totpCode('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', at) }),
    });
    return { status: r.status, setCookie: r.headers.getSetCookie(), body: (await r.json()) as Record<string, unknown> };
  };
  const web = await verify({ 'X-CoreMail-Client': 'web', Origin: 'https://mail.example.org' });
  assert.equal(web.status, 200, JSON.stringify(web.body));
  assert.ok(web.body['accessToken']);
  assert.equal(web.body['refreshToken'], undefined);
  const c = web.setCookie.find((s) => s.startsWith('cm_rt='))!;
  assert.match(c, /; Path=\/auth;.*; HttpOnly; SameSite=Strict; Secure$/);

  const bcp = await verify({ 'X-CoreMail-Client': 'web', 'X-CoreMail-App': 'bcp' }, Date.now() + 30_000);
  assert.ok(bcp.setCookie.some((s) => s.startsWith('cm_rt_bcp=')));
  assert.ok(!bcp.setCookie.some((s) => /Secure/.test(s)), 'plain http → no Secure');

  await db.userMfa.update({ where: { userId: u['id'] }, data: { totpLastUsedStep: null } }); // allow the current step again
  const cli = await verify({});
  assert.ok(cli.body['refreshToken'], 'non-browser clients keep the body token');
  assert.equal(cli.setCookie.length, 0);
});
