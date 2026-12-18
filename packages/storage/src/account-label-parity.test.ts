/**
 * 10.12.1: the SMTP session masks logins with @coremail/core safeAccountLabel
 * (it must not load storage); everything else uses this package's copy in
 * mail-auth-core.ts (kept free of @coremail/core). Both must give the same text.
 * Run: node --import tsx --test src/account-label-parity.test.ts (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

const core = await import('@coremail/core');
const { safeAccountLabel } = await import('./mail-auth-core.js');

test('core and storage safeAccountLabel agree (a password in the user name field is masked)', () => {
  const samples = [
    'alice@example.test', 'jörg@müller.example', 'Sommer2026!Geheim', 'https://evil.example/?a=@b.example',
    'x\u0000y', '<b>@x.example', `${'a'.repeat(300)}@example.test`, '', null, undefined,
  ];
  for (const s of samples) assert.equal(core.safeAccountLabel(s), safeAccountLabel(s), String(s));
  assert.equal(core.safeAccountLabel('Sommer2026!Geheim'), '(ungültige Eingabe, 17 Zeichen)');
});
