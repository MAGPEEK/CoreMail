/**
 * Audit F11: backup-service bearer auth checks revocation, the active flag and
 * the database role / admin scope — not only the token signature.
 * Run: node --import tsx --test src/auth.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { JwtPayload } from '@coremail/core';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
// every lookup is injected below; the stub keeps @coremail/storage from connecting
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const { authenticateBackupRequest, mayUseBackupAdmin } = await import('./auth.js');
type AuthDeps = Parameters<typeof authenticateBackupRequest>[1] & object;

const TOKEN_ROLE = 'ORGANIZATION_MANAGEMENT';
const payload = { sub: 'u1', role: TOKEN_ROLE, sessionId: 's1', iat: 1, mfaVerified: true } as unknown as JwtPayload;

function deps(over: Partial<AuthDeps> = {}): AuthDeps {
  return {
    verify: (t) => (t === 'good' ? payload : null),
    isRevoked: async () => false,
    loadUser: async () => ({ active: true, role: TOKEN_ROLE, scopeCount: 0 }),
    enrolmentRefusal: async () => null,
    ...over,
  };
}

test('a valid token of an active, unrevoked account is accepted with the database role', async () => {
  const r = await authenticateBackupRequest('Bearer good', deps());
  assert.deepEqual(r, { ok: true, caller: { userId: 'u1', role: TOKEN_ROLE, scoped: false } });
});

test('missing or forged tokens get 401', async () => {
  assert.equal((await authenticateBackupRequest('', deps())).ok, false);
  const r = await authenticateBackupRequest('Bearer forged', deps());
  assert.ok(!r.ok && r.status === 401);
});

test('a token of a revoked session gets 401', async () => {
  const r = await authenticateBackupRequest('Bearer good', deps({ isRevoked: async () => true }));
  assert.ok(!r.ok && r.status === 401);
});

test('a token of a deactivated or deleted account gets 401', async () => {
  for (const loadUser of [async () => ({ active: false, role: TOKEN_ROLE, scopeCount: 0 }), async () => null]) {
    const r = await authenticateBackupRequest('Bearer good', deps({ loadUser }));
    assert.ok(!r.ok && r.status === 401);
  }
});

test('a demoted admin is refused the admin routes (role from the database, not the token) → 403', async () => {
  const r = await authenticateBackupRequest('Bearer good', deps({ loadUser: async () => ({ active: true, role: 'USER', scopeCount: 0 }) }));
  assert.ok(r.ok);
  assert.equal(r.caller.role, 'USER');
  assert.equal(mayUseBackupAdmin(r.caller, 'POST', '/backup/admin/full'), false);
});

test('a domain-scoped admin never reaches the (organisation-wide) backup admin routes', async () => {
  const r = await authenticateBackupRequest('Bearer good', deps({ loadUser: async () => ({ active: true, role: 'COMPLIANCE_MANAGEMENT', scopeCount: 1 }) }));
  assert.ok(r.ok && r.caller.scoped);
  assert.equal(mayUseBackupAdmin(r.caller, 'GET', '/backup/admin/download/j1'), false);
  assert.equal(mayUseBackupAdmin({ ...r.caller, scoped: false }, 'GET', '/backup/admin/download/j1'), true);
  // ORGANIZATION_MANAGEMENT is always organisation-wide, even with leftover scope rows
  const org = await authenticateBackupRequest('Bearer good', deps({ loadUser: async () => ({ active: true, role: TOKEN_ROLE, scopeCount: 2 }) }));
  assert.ok(org.ok && !org.caller.scoped);
});

test('a session that must enrol a second factor first is refused (403)', async () => {
  const r = await authenticateBackupRequest('Bearer good', deps({
    enrolmentRefusal: async () => ({ status: 403, body: { code: 'MFA_ENROLMENT_REQUIRED' } }),
  }));
  assert.ok(!r.ok && r.status === 403);
});

test('database errors fail closed (503)', async () => {
  const r = await authenticateBackupRequest('Bearer good', deps({ loadUser: async () => { throw new Error('db down'); } }));
  assert.ok(!r.ok && r.status === 503);
});
