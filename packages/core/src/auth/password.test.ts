import { test } from 'node:test';
import assert from 'node:assert/strict';

// @coremail/core validates the environment on import.
process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

const { hashPassword, verifyPassword, verifyOneTimeSecret } = await import('./password.js');

test('10.9.6: native bcrypt reads $2a$ hashes written by bcryptjs (OpenBSD test vector)', async () => {
  assert.equal(await verifyOneTimeSecret('U*U', '$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'), true);
  assert.equal(await verifyOneTimeSecret('U*V', '$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'), false);
});

test('hashPassword / verifyPassword round trip (peppered)', async () => {
  const hash = await hashPassword('correct horse');
  assert.equal(await verifyPassword('correct horse', hash), true);
  assert.equal(await verifyPassword('wrong horse', hash), false);
});
