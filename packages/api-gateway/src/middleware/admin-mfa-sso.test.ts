/**
 * 10.13.1: the admin MFA rule for accounts that cannot enrol a CoreMail factor
 * (SSO-only). After the grace period an MFA-verified session (IdP MFA trusted
 * for admins) satisfies the rule; without it the refusal stays; accounts with
 * a password (LOCAL) are unchanged.
 * Run: node --import tsx --test src/middleware/admin-mfa-sso.test.ts  (in packages/api-gateway)
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] ??= 'error';

const { createFakePrisma, createFakeRedis } = await import('@coremail/storage/auth/testing');
const db = createFakePrisma();
const redis = createFakeRedis();
(globalThis as Record<string, unknown>)['__prisma'] = db;
(globalThis as Record<string, unknown>)['__authRedis'] = redis;

const sauth = await import('@coremail/storage/auth');
const { adminMfaCheck } = await import('./auth.js');

const DAY = 86_400_000;
const expiredGrace = () => new Date(Date.now() - 30 * DAY);

beforeEach(async () => {
  for (const t of ['user', 'userMfa', 'serverSettings', 'webAuthnCredential'] as const) db[t].rows = [];
  sauth.invalidateMfaEnforcementCache();
  await db.serverSettings.create({ data: { id: 'singleton', requireMfaForAdmins: true, mfaAdminPolicy: 'REQUIRED', mfaAdminGraceDays: 14 } });
});

async function admin(id: string, extra: Record<string, unknown>) {
  await db.user.create({ data: { id, email: `${id}@example.com`, role: 'ORGANIZATION_MANAGEMENT', domainId: 'dom1', ...extra } });
}

test('SSO-only admin, grace over: an MFA-verified session is allowed, an unverified one is refused', async () => {
  await admin('sso', { authSource: 'OIDC', passwordHash: null, mfaGraceStartedAt: expiredGrace() });
  assert.deepEqual(await adminMfaCheck('sso', true), { refusal: null });
  const refused = await adminMfaCheck('sso', false);
  assert.equal(refused.refusal?.code, 'MFA_REQUIRED');
  // MCP tokens (no grace) follow the same rule
  assert.deepEqual(await adminMfaCheck('sso', true, { allowGrace: false }), { refusal: null });
});

test('SSO-only admin within the grace period: a verified session gets no grace prompt header', async () => {
  await admin('sso', { authSource: 'OIDC', passwordHash: null });
  assert.deepEqual(await adminMfaCheck('sso', true), { refusal: null });
  const unverified = await adminMfaCheck('sso', false);
  assert.equal(unverified.refusal, null);
  assert.ok(unverified.graceUntil instanceof Date);
});

test('LOCAL admin without a factor is unchanged: a verified session does not lift MFA_REQUIRED', async () => {
  await admin('loc', { authSource: 'LOCAL', passwordHash: 'h', mfaGraceStartedAt: expiredGrace() });
  assert.equal((await adminMfaCheck('loc', true)).refusal?.code, 'MFA_REQUIRED');
  assert.equal((await adminMfaCheck('loc', false)).refusal?.code, 'MFA_REQUIRED');
  // also a LOCAL account without a stored password: only OIDC accounts use the session path
  await admin('nopw', { authSource: 'LOCAL', passwordHash: null, mfaGraceStartedAt: expiredGrace() });
  assert.equal((await adminMfaCheck('nopw', true)).refusal?.code, 'MFA_REQUIRED');
});

test('enrolled admin: an unverified session still gets MFA_NOT_VERIFIED', async () => {
  await admin('enr', { authSource: 'LOCAL', passwordHash: 'h' });
  await db.userMfa.create({ data: { userId: 'enr', totpEnabled: true, totpSecret: 'x', backupCodes: [] } });
  assert.equal((await adminMfaCheck('enr', false)).refusal?.code, 'MFA_NOT_VERIFIED');
  assert.deepEqual(await adminMfaCheck('enr', true), { refusal: null });
});
