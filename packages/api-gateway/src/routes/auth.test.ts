/**
 * Gateway auth HTTP contract (v7.0.0): /auth/login, /auth/refresh, /auth/logout,
 * password reset, revocation hooks (password change, admin reset/deactivate)
 * and requireAdmin MFA enforcement (fail closed).
 * Express app on an ephemeral loopback port; Prisma via globalThis.__prisma,
 * Redis via globalThis.__authRedis.
 * Run: node --import tsx --test src/routes/auth.test.ts  (in packages/api-gateway)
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
// audit() target (not part of the auth fake)
const auditRows: Record<string, unknown>[] = [];
(db as unknown as Record<string, unknown>)['auditLog'] = {
  create: async (a: { data: Record<string, unknown> }) => { auditRows.push(a.data); return a.data; },
};
(globalThis as Record<string, unknown>)['__prisma'] = db;
// PUT /admin/mailboxes/:id locks and writes in one transaction (lib/role-assignment.ts)
Object.assign(db, { $queryRaw: async () => [], $transaction: (fn: (tx: unknown) => unknown) => fn(db) });
(globalThis as Record<string, unknown>)['__authRedis'] = redis;

const express = (await import('express')).default;
const core = await import('@coremail/core');
const sauth = await import('@coremail/storage/auth');
const { authRouter } = await import('./auth.js');
const { userRouter } = await import('./user.js');
const { adminMailboxesRouter } = await import('./admin/mailboxes.js');
const { requireAdmin } = await import('../middleware/auth.js');

const PW = 'correct horse battery';
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
let pwHash = '';
let server: Server;
let base = '';

before(async () => {
  pwHash = await core.hashPassword(PW);
  const app = express();
  app.use(express.json());
  app.use('/auth', authRouter);
  app.use('/api/v1/user', userRouter);
  app.use('/api/v1/admin/mailboxes', adminMailboxesRouter);
  app.get('/api/v1/admin/ping', requireAdmin, (_req, res) => { res.json({ ok: true }); });
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

beforeEach(() => {
  for (const t of ['user', 'userMfa', 'session', 'appPassword', 'passwordResetToken', 'serverSettings', 'mfaTrustedDevice', 'recoveryEmail', 'webAuthnCredential'] as const) db[t].rows = [];
  redis.store.clear();
  sauth.invalidateMfaEnforcementCache(); // 10.6: the MFA policy is cached 15 s
});

async function post(path: string, body: unknown, token?: string, method = 'POST') {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
}

async function addUser(email: string, extra: Record<string, unknown> = {}) {
  return db.user.create({ data: { email, passwordHash: pwHash, displayName: email, ...extra } });
}

async function loginOk(email: string) {
  const r = await post('/auth/login', { email, password: PW });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { accessToken: string; refreshToken: string };
}

test('POST /auth/login: 400 / 401 / 200 tokens / MFA challenge / 503 maintenance', async () => {
  const u = await addUser('alice@example.com');
  await addUser('admin@example.com', { role: 'SERVER_MANAGEMENT' });
  assert.equal((await post('/auth/login', { email: 'nope' })).status, 400);
  assert.equal((await post('/auth/login', { email: 'alice@example.com', password: 'bad' })).status, 401);
  assert.equal((await post('/auth/login', { email: 'ghost@example.com', password: PW })).status, 401);
  const ok = await loginOk('alice@example.com');
  assert.ok(ok.accessToken && ok.refreshToken);
  assert.equal(db.session.rows[0]!['tokenHash'], sauth.hashRefreshToken(ok.refreshToken));

  await db.userMfa.create({ data: { userId: u['id'], totpSecret: sauth.encryptMfaSecret(SECRET), totpEnabled: true } });
  const mfa = await post('/auth/login', { email: 'alice@example.com', password: PW });
  assert.equal(mfa.status, 200);
  assert.equal(mfa.body['mfaRequired'], true);
  assert.match(String(mfa.body['challengeToken']), /^[0-9a-f]{64}$/);
  assert.equal(mfa.body['accessToken'], undefined);

  await db.serverSettings.create({ data: { id: 'singleton', maintenanceMode: true, maintenanceMessage: 'later' } });
  const m = await post('/auth/login', { email: 'alice@example.com', password: PW });
  assert.equal(m.status, 503);
  assert.deepEqual(m.body, { error: 'maintenance', message: 'later' });
  assert.equal((await post('/auth/login', { email: 'admin@example.com', password: PW })).status, 200);
});

test('POST /auth/refresh: rotation, reuse revokes, inactive user rejected', async () => {
  const u = await addUser('alice@example.com');
  const t = await loginOk('alice@example.com');
  const r1 = await post('/auth/refresh', { refreshToken: t.refreshToken });
  assert.equal(r1.status, 200);
  assert.ok(r1.body['refreshToken'] && r1.body['refreshToken'] !== t.refreshToken);
  const reuse = await post('/auth/refresh', { refreshToken: t.refreshToken });
  assert.equal(reuse.status, 401);
  assert.equal(reuse.body['code'], 'REFRESH_REUSED');
  assert.equal((await post('/auth/refresh', { refreshToken: r1.body['refreshToken'] })).status, 401, 'family revoked');

  const t2 = await loginOk('alice@example.com');
  await db.user.update({ where: { id: u['id'] }, data: { active: false } });
  const inactive = await post('/auth/refresh', { refreshToken: t2.refreshToken });
  assert.equal(inactive.status, 401);
  assert.equal(inactive.body['code'], 'REFRESH_INACTIVE');
});

test('POST /auth/logout: revokes the session, refresh then fails', async () => {
  await addUser('alice@example.com');
  const t = await loginOk('alice@example.com');
  assert.deepEqual((await post('/auth/logout', { refreshToken: t.refreshToken })).body, { ok: true });
  assert.equal(db.session.rows.length, 0);
  assert.equal((await post('/auth/refresh', { refreshToken: t.refreshToken })).status, 401);
  assert.equal((await post('/auth/logout', {})).status, 200);
});

test('change-password: min length from settings, other sessions revoked, current kept', async () => {
  await db.serverSettings.create({ data: { id: 'singleton', minPasswordLength: 14 } });
  await addUser('alice@example.com');
  const current = await loginOk('alice@example.com');
  const other = await loginOk('alice@example.com');
  const short = await post('/api/v1/user/change-password', { currentPassword: PW, newPassword: 'twelve-chars' }, current.accessToken);
  assert.equal(short.status, 400);
  const ok = await post('/api/v1/user/change-password', { currentPassword: PW, newPassword: 'a-much-longer-password' }, current.accessToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(db.session.rows.length, 1);
  assert.equal((await post('/auth/refresh', { refreshToken: other.refreshToken })).status, 401);
  assert.equal((await post('/auth/refresh', { refreshToken: current.refreshToken })).status, 200);
  // The other session's access token is rejected immediately
  const r = await fetch(`${base}/api/v1/admin/ping`, { headers: { Authorization: `Bearer ${other.accessToken}` } });
  assert.equal(r.status, 401);
});

test('10.9.6 change-password: app passwords and the recovery address are removed (an intruder keeps neither)', async () => {
  const alice = await addUser('alice@example.com');
  const t = await loginOk('alice@example.com');
  await db.appPassword.create({ data: { userId: alice['id'], name: 'intruder', hash: 'h' } });
  await db.recoveryEmail.create({ data: { userId: alice['id'], address: 'intruder@example.net', verifiedAt: new Date() } });
  const ok = await post('/api/v1/user/change-password', { currentPassword: PW, newPassword: 'a-much-longer-password' }, t.accessToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body, { ok: true, appPasswordsRevoked: 1, recoveryEmailRemoved: true });
  assert.equal(db.appPassword.rows.length, 0);
  assert.equal(db.recoveryEmail.rows.length, 0);
});

test('10.9.4 change-password: wrong current password counts towards the re-auth lockout', async () => {
  const alice = await addUser('alice@example.com');
  const t = await loginOk('alice@example.com');
  const wrong = await post('/api/v1/user/change-password', { currentPassword: 'wrong', newPassword: 'a-much-longer-password' }, t.accessToken);
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body['code'], 'REAUTH_FAILED');
  // The correct password still works before the lockout (9 failures so far)
  for (let i = 0; i < 8; i++) {
    assert.equal((await post('/api/v1/user/change-password', { currentPassword: 'wrong', newPassword: 'a-much-longer-password' }, t.accessToken)).status, 403);
  }
  const ok = await post('/api/v1/user/change-password', { currentPassword: PW, newPassword: 'a-much-longer-password' }, t.accessToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  await db.user.update({ where: { id: alice['id'] }, data: { passwordHash: pwHash } });
  // 10th failure, then locked — even the correct password is refused
  assert.equal((await post('/api/v1/user/change-password', { currentPassword: 'wrong', newPassword: 'a-much-longer-password' }, t.accessToken)).status, 403);
  const locked = await post('/api/v1/user/change-password', { currentPassword: PW, newPassword: 'another-long-password' }, t.accessToken);
  assert.equal(locked.status, 429);
  assert.equal(locked.body['code'], 'REAUTH_LOCKED');
  assert.ok(await core.verifyPassword(PW, String(db.user.rows.find((u) => u['id'] === alice['id'])!['passwordHash'])), 'password unchanged');
});

test('10.9.4 change-password: a passkey-only account cannot confirm with its password', async () => {
  const alice = await addUser('alice@example.com');
  const t = await loginOk('alice@example.com');
  await db.user.update({ where: { id: alice['id'] }, data: { passwordLoginDisabled: true } });
  const r = await post('/api/v1/user/change-password', { currentPassword: PW, newPassword: 'a-much-longer-password' }, t.accessToken);
  assert.equal(r.status, 403);
  assert.equal(r.body['code'], 'REAUTH_FAILED');
});

test('password change and admin reset remove every passkey (an intruder\'s passkey must not sign in without the password)', async () => {
  const alice = await addUser('alice@example.com');
  const t = await loginOk('alice@example.com');
  const cred = (id: string, userId: unknown) => db.webAuthnCredential.create({
    data: { id, userId, credentialId: `cred-${id}`, publicKey: Buffer.from('k'), name: id, userHandle: 'h' },
  });
  await cred('intruder', alice['id']);
  await cred('own-key', alice['id']);
  const ok = await post('/api/v1/user/change-password', { currentPassword: PW, newPassword: 'a-much-longer-password' }, t.accessToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(db.webAuthnCredential.rows.length, 0);
  await new Promise((r) => setTimeout(r, 50)); // audit() is fire-and-forget
  assert.match(JSON.stringify(auditRows.filter((a) => a['action'] === 'auth.password-change').pop()?.['changes']), /"passkeysRemoved":2/);

  // admin reset of a passkey-only account: passkeys go, password sign-in comes back
  await addUser('admin@example.com', { role: 'ORGANIZATION_MANAGEMENT' });
  const bob = await addUser('bob@example.com', { passwordLoginDisabled: true });
  const admin = await loginOk('admin@example.com');
  await cred('bob-key', bob['id']);
  const reset = await post(`/api/v1/admin/mailboxes/${bob['id']}`, { password: 'new-secure-password' }, admin.accessToken, 'PUT');
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal(db.webAuthnCredential.rows.length, 0);
  assert.equal(db.user.rows.find((u) => u['id'] === bob['id'])!['passwordLoginDisabled'], false);
  await new Promise((r) => setTimeout(r, 50));
  assert.match(JSON.stringify(auditRows.filter((a) => a['action'] === 'auth.password-reset.admin').pop()?.['changes']), /"passkeysRemoved":1/);
});

test('admin: password reset and deactivation revoke the target user sessions; min length enforced', async () => {
  await addUser('admin@example.com', { role: 'ORGANIZATION_MANAGEMENT' });
  const target = await addUser('bob@example.com');
  const admin = await loginOk('admin@example.com');
  const bob = await loginOk('bob@example.com');
  const tooShort = await post(`/api/v1/admin/mailboxes/${target['id']}`, { password: 'short' }, admin.accessToken, 'PUT');
  assert.equal(tooShort.status, 400);
  const reset = await post(`/api/v1/admin/mailboxes/${target['id']}`, { password: 'new-secure-password' }, admin.accessToken, 'PUT');
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal(db.session.rows.filter((s) => s['userId'] === target['id']).length, 0);
  assert.equal((await post('/auth/refresh', { refreshToken: bob.refreshToken })).status, 401);

  await db.user.update({ where: { id: target['id'] }, data: { passwordHash: pwHash } });
  const bob2 = await loginOk('bob@example.com');
  await db.appPassword.create({ data: { userId: target['id'], name: 'phone', hash: 'h' } });
  const deact = await post(`/api/v1/admin/mailboxes/${target['id']}`, { active: false }, admin.accessToken, 'PUT');
  assert.equal(deact.status, 200);
  assert.equal((await post('/auth/refresh', { refreshToken: bob2.refreshToken })).status, 401);
  assert.equal(db.appPassword.rows.length, 1, 'app passwords are kept on deactivation');
});

test('v8.1: POST /admin/mailboxes/:id/revoke-sessions signs the user out everywhere (role guards)', async () => {
  await addUser('admin@example.com', { role: 'ORGANIZATION_MANAGEMENT' });
  await addUser('hd@example.com', { role: 'HELP_DESK' });
  await addUser('srv@example.com', { role: 'SERVER_MANAGEMENT' });
  const bob = await addUser('bob@example.com');
  const boss = await addUser('boss@example.com', { role: 'RECIPIENT_MANAGEMENT' });
  const admin = await loginOk('admin@example.com');
  const hd = await loginOk('hd@example.com');
  const srv = await loginOk('srv@example.com');
  const b1 = await loginOk('bob@example.com');
  const b2 = await loginOk('bob@example.com');
  await loginOk('boss@example.com');
  const revoke = (id: unknown, tok: string) => post(`/api/v1/admin/mailboxes/${String(id)}/revoke-sessions`, {}, tok);

  assert.equal((await revoke(bob['id'], b1.accessToken)).status, 403, 'plain users are not admins');
  assert.equal((await revoke(bob['id'], srv.accessToken)).status, 403, 'no recipients area');
  assert.equal((await revoke(boss['id'], hd.accessToken)).status, 403, 'help desk may not sign out admin accounts');
  assert.equal((await revoke('nope', admin.accessToken)).status, 404);

  const ok = await revoke(bob['id'], hd.accessToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body['sessionsRevoked'], 2);
  assert.equal(db.session.rows.filter((s) => s['userId'] === bob['id']).length, 0);
  assert.equal((await post('/auth/refresh', { refreshToken: b2.refreshToken })).status, 401);
  const after = await fetch(`${base}/api/v1/user/profile`, { headers: { Authorization: `Bearer ${b1.accessToken}` } });
  assert.equal(after.status, 401, 'access token rejected right away');
  await new Promise((r) => setTimeout(r, 20)); // audit() is fire-and-forget
  const entry = auditRows.find((a) => a['action'] === 'mailbox.sessions.revoke' && a['targetId'] === bob['id']);
  assert.ok(entry, 'audit entry written');
  assert.equal(entry!['actorEmail'], 'hd@example.com');

  assert.equal((await revoke(boss['id'], admin.accessToken)).status, 200, 'ORG management may sign out admins');
});

test('requireAdmin: requireMfaForAdmins needs enrolment AND an MFA-verified session; fails closed', async () => {
  const a = await addUser('admin@example.com', { role: 'ORGANIZATION_MANAGEMENT' });
  const ping = (tok: string) => fetch(`${base}/api/v1/admin/ping`, { headers: { Authorization: `Bearer ${tok}` } })
    .then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }));
  const t = await loginOk('admin@example.com');
  assert.equal((await ping(t.accessToken)).status, 200);

  // 10.6: the admin rule starts with a grace period (default 14 days, at most 14):
  // the admin API keeps working and names the deadline for the BCP prompt
  await db.serverSettings.create({ data: { id: 'singleton', requireMfaForAdmins: true } });
  sauth.invalidateMfaEnforcementCache();
  const inGrace = await fetch(`${base}/api/v1/admin/ping`, { headers: { Authorization: `Bearer ${t.accessToken}` } });
  assert.equal(inGrace.status, 200, 'within the admin grace period');
  const until = Date.parse(inGrace.headers.get('x-coremail-mfa-grace-until') ?? '');
  assert.ok(until > Date.now() + 13 * 86_400_000 && until <= Date.now() + 14 * 86_400_000, 'deadline ≤ 14 days ahead');
  // after the grace period: the existing MFA_REQUIRED block
  db.user.rows.find((u) => u['id'] === a['id'])!['mfaGraceStartedAt'] = new Date(Date.now() - 15 * 86_400_000);
  sauth.invalidateMfaEnforcementCache();
  const blocked = await ping(t.accessToken);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body['code'], 'MFA_REQUIRED');
  assert.ok(typeof blocked.body['deadline'] === 'string', 'the passed deadline is named');

  await db.userMfa.create({ data: { userId: a['id'], totpSecret: sauth.encryptMfaSecret(SECRET), totpEnabled: true } });
  sauth.invalidateMfaEnforcementCache();
  assert.equal((await ping(t.accessToken)).body['code'], 'MFA_NOT_VERIFIED');

  const ch = await post('/auth/login', { email: 'admin@example.com', password: PW });
  const verified = await sauth.completeMfaLogin(
    { challengeToken: String(ch.body['challengeToken']), code: sauth.totpCode(SECRET) },
    { ip: '127.0.0.1', userAgent: 't' },
  );
  assert.equal(verified.kind, 'tokens');
  if (verified.kind !== 'tokens') return;
  assert.equal((await ping(verified.tokens.accessToken)).status, 200);
  // mfaVerified survives refresh
  const r = await post('/auth/refresh', { refreshToken: verified.tokens.refreshToken });
  assert.equal((await ping(String(r.body['accessToken']))).status, 200);

  const orig = db.serverSettings.findUnique;
  db.serverSettings.findUnique = async () => { throw new Error('db down'); };
  sauth.invalidateMfaEnforcementCache();
  try {
    assert.equal((await ping(verified.tokens.accessToken)).status, 503);
  } finally {
    db.serverSettings.findUnique = orig;
  }
});

test('10.6 admin grace: 0 days blocks at once; an admin\'s own "required" override is capped at 14 days', async () => {
  const a = await addUser('admin@example.com', { role: 'HELP_DESK' });
  const t = await loginOk('admin@example.com');
  const ping = (tok: string) => fetch(`${base}/api/v1/admin/ping`, { headers: { Authorization: `Bearer ${tok}` } });
  await db.serverSettings.create({ data: { id: 'singleton', mfaAdminPolicy: 'REQUIRED', requireMfaForAdmins: true, mfaAdminGraceDays: 0 } });
  sauth.invalidateMfaEnforcementCache();
  assert.equal((await ping(t.accessToken)).status, 403);

  db.serverSettings.rows = [];
  await db.serverSettings.create({ data: { id: 'singleton', mfaAdminPolicy: 'AS_USERS', mfaAdminGraceDays: 14 } });
  db.user.rows.find((u) => u['id'] === a['id'])!['mfaPolicy'] = 'REQUIRED';
  db.user.rows.find((u) => u['id'] === a['id'])!['mfaGraceStartedAt'] = null;
  sauth.invalidateMfaEnforcementCache();
  const r = await ping(t.accessToken);
  assert.equal(r.status, 200);
  assert.ok(Date.parse(r.headers.get('x-coremail-mfa-grace-until') ?? '') <= Date.now() + 14 * 86_400_000);
});

test('10.6 remembered device: POST /auth/login with the device cookie of this browser skips the MFA step', async () => {
  const u = await addUser('dev@example.com');
  await db.userMfa.create({ data: { userId: u['id'], totpSecret: sauth.encryptMfaSecret(SECRET), totpEnabled: true } });
  await db.serverSettings.create({ data: { id: 'singleton', mfaRememberDays: 30 } });
  sauth.invalidateMfaEnforcementCache();
  const web = { 'X-CoreMail-Client': 'web', Origin: base };
  const loginWeb = (cookie?: string) => fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...web, ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ email: 'dev@example.com', password: PW }),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown>, setCookie: r.headers.getSetCookie() }));

  const first = await loginWeb();
  assert.equal(first.body['mfaRequired'], true);
  assert.deepEqual(first.body['rememberDevice'], { days: 30 }, 'the MFA step offers remembering');
  const done = await sauth.completeMfaLogin(
    { challengeToken: String(first.body['challengeToken']), code: sauth.totpCode(SECRET), rememberDevice: true },
    { ip: '127.0.0.1', userAgent: 't', surface: 'webmail', deviceSurface: 'webmail' },
  );
  if (done.kind !== 'tokens' || !done.trustedDevice) throw new Error('no device');
  const skipped = await loginWeb(`cm_mfa_dev=${done.trustedDevice.token}`);
  assert.equal(skipped.status, 200);
  assert.ok(typeof skipped.body['accessToken'] === 'string', 'tokens without a challenge');
  assert.equal(core.verifyAccessToken(String(skipped.body['accessToken']))!.mfaVerified, true);
  // the BCP cookie name does not count for the webmail, and a revoked device stops working
  assert.equal((await loginWeb(`cm_mfa_dev_bcp=${done.trustedDevice.token}`)).body['mfaRequired'], true);
  await sauth.revokeAllSessions(String(u['id']), { reason: 'password-change' });
  assert.equal((await loginWeb(`cm_mfa_dev=${done.trustedDevice.token}`)).body['mfaRequired'], true);
});

test('password reset: single use over HTTP', async () => {
  const u = await addUser('alice@example.com');
  const raw = await sauth.createPasswordResetToken(u['id'] as string, 'ip');
  // v8.1: POST /verify with the token in the body; GET ?token= still works (deprecated)
  const v = await post('/auth/reset-password/verify', { token: raw });
  assert.equal(v.status, 200);
  assert.equal(v.body['valid'], true);
  assert.equal((await post('/auth/reset-password/verify', {})).status, 400);
  const legacy = await fetch(`${base}/auth/reset-password/verify?token=${raw}`);
  assert.equal(legacy.headers.get('deprecation'), 'true');
  assert.equal(((await legacy.json()) as { valid: boolean }).valid, true);
  assert.equal((await post('/auth/reset-password', { token: raw, newPassword: 'another-good-password' })).status, 200);
  assert.equal((await post('/auth/reset-password/verify', { token: raw })).body['valid'], false, 'used token');
  assert.equal((await post('/auth/reset-password', { token: raw, newPassword: 'another-good-password' })).status, 400);
});

// ── v8.1: shared lockout over HTTP + refresh-token cookie for browser clients ──

const WEB = { 'X-CoreMail-Client': 'web' };

async function rawPost(path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: r.status,
    headers: r.headers,
    setCookie: r.headers.getSetCookie(),
    body: (await r.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

function cookieValue(setCookie: string[], name: string): string | undefined {
  const c = setCookie.find((s) => s.startsWith(`${name}=`));
  return c ? decodeURIComponent(c.slice(name.length + 1).split(';')[0]!) : undefined;
}

test('POST /auth/login: 10 failures → 429 ACCOUNT_LOCKED with Retry-After (shared lockout)', async () => {
  await addUser('alice@example.com');
  for (let i = 0; i < 10; i++) assert.equal((await post('/auth/login', { email: 'alice@example.com', password: `bad${i}` })).status, 401);
  const r = await rawPost('/auth/login', { email: 'alice@example.com', password: PW });
  assert.equal(r.status, 429);
  assert.equal(r.body['code'], 'ACCOUNT_LOCKED');
  assert.ok(Number(r.headers.get('retry-after')) > 0);
});

test('cookie: web login sets an HttpOnly SameSite=Strict cm_rt cookie on /auth; body has no refresh token', async () => {
  await addUser('alice@example.com');
  const r = await rawPost('/auth/login', { email: 'alice@example.com', password: PW }, WEB);
  assert.equal(r.status, 200);
  assert.ok(r.body['accessToken']);
  assert.equal(r.body['refreshToken'], undefined, 'never in the body for browsers');
  const c = r.setCookie.find((s) => s.startsWith('cm_rt='))!;
  assert.ok(c, JSON.stringify(r.setCookie));
  assert.match(c, /; Path=\/auth;/);
  assert.match(c, /; HttpOnly/);
  assert.match(c, /; SameSite=Strict/);
  assert.match(c, /Max-Age=\d{4,}/);
  assert.doesNotMatch(c, /Secure/, 'plain-http page → no Secure flag');
  assert.equal(db.session.rows[0]!['tokenHash'], sauth.hashRefreshToken(cookieValue(r.setCookie, 'cm_rt')!));

  // https page (TLS terminated in front) → Secure
  const s = await rawPost('/auth/login', { email: 'alice@example.com', password: PW }, { ...WEB, Origin: 'https://mail.example.com' });
  assert.match(s.setCookie.find((x) => x.startsWith('cm_rt='))!, /; Secure/);

  // CLI / API clients keep the body token and get no cookie
  const cli = await rawPost('/auth/login', { email: 'alice@example.com', password: PW });
  assert.ok(cli.body['refreshToken']);
  assert.equal(cli.setCookie.length, 0);
});

test('cookie: refresh rotates the cookie (same-origin); the old value is reuse → 401 + cookie cleared', async () => {
  await addUser('alice@example.com');
  const login = await rawPost('/auth/login', { email: 'alice@example.com', password: PW }, WEB);
  const rt1 = cookieValue(login.setCookie, 'cm_rt')!;
  const r1 = await rawPost('/auth/refresh', {}, { ...WEB, Origin: base, Cookie: `cm_rt=${encodeURIComponent(rt1)}` });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.ok(r1.body['accessToken']);
  assert.equal(r1.body['refreshToken'], undefined);
  const rt2 = cookieValue(r1.setCookie, 'cm_rt')!;
  assert.ok(rt2 && rt2 !== rt1, 'rotated');

  const reuse = await rawPost('/auth/refresh', {}, { ...WEB, Origin: base, Cookie: `cm_rt=${encodeURIComponent(rt1)}` });
  assert.equal(reuse.status, 401);
  assert.equal(reuse.body['code'], 'REFRESH_REUSED');
  assert.match(reuse.setCookie.find((s) => s.startsWith('cm_rt='))!, /Max-Age=0/);

  const none = await rawPost('/auth/refresh', {}, WEB);
  assert.equal(none.status, 401);
  assert.equal(none.body['code'], 'REFRESH_MISSING');
});

test('cookie: refresh/logout with the cookie need a same-origin Origin or Referer (CSRF)', async () => {
  await addUser('alice@example.com');
  const login = await rawPost('/auth/login', { email: 'alice@example.com', password: PW }, WEB);
  const cookie = `cm_rt=${encodeURIComponent(cookieValue(login.setCookie, 'cm_rt')!)}`;

  for (const h of [{ Origin: 'https://evil.example' }, {}, { Referer: 'https://evil.example/page' }, { Origin: 'null' }]) {
    const r = await rawPost('/auth/refresh', {}, { ...WEB, ...h, Cookie: cookie });
    assert.equal(r.status, 403, JSON.stringify(h));
    assert.equal(r.body['code'], 'ORIGIN_MISMATCH');
  }
  const lo = await rawPost('/auth/logout', {}, { ...WEB, Origin: 'https://evil.example', Cookie: cookie });
  assert.equal(lo.status, 403);
  assert.equal(db.session.rows.length, 1, 'cross-origin logout revoked nothing');

  // the own page's Referer works when no Origin is sent
  const viaReferer = await rawPost('/auth/refresh', {}, { ...WEB, Referer: `${base}/mail`, Cookie: cookie });
  assert.equal(viaReferer.status, 200);

  // the configured public hostname counts as same origin (a reverse proxy rewrote Host)
  await db.serverSettings.create({ data: { id: 'singleton', publicHostname: 'mail.example.com' } });
  const next = `cm_rt=${encodeURIComponent(cookieValue(viaReferer.setCookie, 'cm_rt')!)}`;
  const viaPublic = await rawPost('/auth/refresh', {}, { ...WEB, Origin: 'https://mail.example.com', Cookie: next });
  assert.equal(viaPublic.status, 200);
  assert.match(viaPublic.setCookie[0]!, /; Secure/);
});

test('cookie: logout revokes the cookie session and clears the cookie', async () => {
  await addUser('alice@example.com');
  const login = await rawPost('/auth/login', { email: 'alice@example.com', password: PW }, WEB);
  const cookie = `cm_rt=${encodeURIComponent(cookieValue(login.setCookie, 'cm_rt')!)}`;
  const lo = await rawPost('/auth/logout', {}, { ...WEB, Origin: base, Cookie: cookie });
  assert.deepEqual(lo.body, { ok: true });
  assert.equal(db.session.rows.length, 0);
  assert.match(lo.setCookie.find((s) => s.startsWith('cm_rt='))!, /Max-Age=0/);
  assert.equal((await rawPost('/auth/refresh', {}, { ...WEB, Origin: base, Cookie: cookie })).status, 401);
});

test('cookie: migration — a web client presents its old body token once; the answer moves it into the cookie', async () => {
  await addUser('alice@example.com');
  const old = await loginOk('alice@example.com'); // pre-8.1 client: body tokens
  const r = await rawPost('/auth/refresh', { refreshToken: old.refreshToken }, WEB);
  assert.equal(r.status, 200);
  assert.equal(r.body['refreshToken'], undefined);
  assert.ok(cookieValue(r.setCookie, 'cm_rt'));
  // CLI keeps the body contract
  const cli = await loginOk('alice@example.com');
  const c = await rawPost('/auth/refresh', { refreshToken: cli.refreshToken });
  assert.ok(c.body['refreshToken']);
  assert.equal(c.setCookie.length, 0);
});

test('cookie: the BCP has its own cookie (cm_rt_bcp) — MWA and BCP sessions do not overwrite each other', async () => {
  await addUser('alice@example.com');
  await addUser('admin@example.com', { role: 'SERVER_MANAGEMENT' });
  const mwa = await rawPost('/auth/login', { email: 'alice@example.com', password: PW }, WEB);
  const bcp = await rawPost('/auth/login', { email: 'admin@example.com', password: PW }, { ...WEB, 'X-CoreMail-App': 'bcp' });
  const mwaRt = cookieValue(mwa.setCookie, 'cm_rt')!;
  const bcpRt = cookieValue(bcp.setCookie, 'cm_rt_bcp')!;
  assert.ok(mwaRt && bcpRt);
  assert.equal(cookieValue(bcp.setCookie, 'cm_rt'), undefined);
  const both = `cm_rt=${encodeURIComponent(mwaRt)}; cm_rt_bcp=${encodeURIComponent(bcpRt)}`;
  const r = await rawPost('/auth/refresh', {}, { ...WEB, 'X-CoreMail-App': 'bcp', Origin: base, Cookie: both });
  assert.equal(r.status, 200);
  assert.equal(core.verifyAccessToken(String(r.body['accessToken']))!.email, 'admin@example.com');
  assert.ok(cookieValue(r.setCookie, 'cm_rt_bcp'));
  const m = await rawPost('/auth/refresh', {}, { ...WEB, Origin: base, Cookie: both });
  assert.equal(core.verifyAccessToken(String(m.body['accessToken']))!.email, 'alice@example.com');
});
