/**
 * S/MIME keys at rest (key-crypto.ts): format, binding to the row, master key change,
 * errors without key material.
 * Run: node --import tsx --test src/smime/key-crypto.test.ts  (in packages/storage)
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { inspect } from 'node:util';

const JWT_SECRET = 'test-secret-test-secret-test-secret-1234';
process.env['JWT_SECRET'] = JWT_SECRET;
process.env['PEPPER'] = 'test-pepper-test-pepper-test-pepper-1234';
delete process.env['MFA_ENCRYPTION_KEY'];

const { sealSmimeKey, openSmimeKey, currentSmimeKeyPrefix, SmimeKeyUnreadableError } = await import('./key-crypto.js');
const { encryptPrivateKey } = await import('../private-key-crypto.js');

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' });
const AAD = 'user:u1:' + 'a'.repeat(64);

afterEach(() => {
  delete process.env['MFA_ENCRYPTION_KEY'];
  process.env['JWT_SECRET'] = JWT_SECRET;
});

function refused(stored: string, code: 'wrong-key' | 'malformed', aad = AAD, purpose: 'key' | 'ca' = 'key'): void {
  assert.throws(() => openSmimeKey(stored, aad, purpose), (err: unknown) => {
    assert.ok(err instanceof SmimeKeyUnreadableError);
    assert.equal(err.code, code);
    assert.equal(err.cause, undefined);
    const shown = inspect(err, { showHidden: true, depth: 5 }) + JSON.stringify(err);
    assert.ok(!stored || !shown.includes(stored.slice(-30)), 'no stored value');
    assert.ok(!shown.includes('OpenSSL') && !shown.includes('asn1'), 'no text of the runtime about the content');
    return true;
  });
}

test('round trip, random IV, the input is left alone', () => {
  const before = Buffer.from(pkcs8);
  const a = sealSmimeKey(pkcs8, AAD);
  assert.match(a, /^smk:v1:[0-9a-f]{8}:[\w-]{16}:[\w-]{22}:[\w-]+$/);
  assert.ok(a.startsWith(currentSmimeKeyPrefix()));
  assert.notEqual(a, sealSmimeKey(pkcs8, AAD));
  assert.deepEqual(pkcs8, before);
  const { key, needsReseal } = openSmimeKey(a, AAD);
  assert.ok(key.equals(privateKey));
  assert.equal(needsReseal, false);
});

test('a value does not open in another row, for another certificate or for the other purpose', () => {
  const stored = sealSmimeKey(pkcs8, AAD);
  refused(stored, 'malformed', 'user:u2:' + 'a'.repeat(64));
  refused(stored, 'malformed', 'shared:u1:' + 'a'.repeat(64));
  refused(stored, 'malformed', 'user:u1:' + 'b'.repeat(64));
  refused(stored, 'wrong-key', AAD, 'ca');
  refused(sealSmimeKey(pkcs8, AAD, 'ca'), 'wrong-key');
});

test('damaged values, foreign formats and a shortened tag are malformed', () => {
  const stored = sealSmimeKey(pkcs8, AAD);
  const [, , kid, iv, tag, ct] = stored.split(':') as [string, string, string, string, string, string];
  const flipped = Buffer.from(ct, 'base64url');
  flipped[40]! ^= 1;
  for (const bad of [
    '', 'smk:v1:', stored.slice(0, -4), `${stored}:x`, `smk:v2:${kid}:${iv}:${tag}:${ct}`,
    `smk:v1:${kid}:${iv}:${tag}:${flipped.toString('base64url')}`,
    `smk:v1:${kid}:${iv}:${Buffer.from(tag, 'base64url').subarray(0, 4).toString('base64url')}:${ct}`,
    encryptPrivateKey('-----BEGIN PRIVATE KEY-----'),
    sealSmimeKey(Buffer.from('not a key'), AAD),
  ]) refused(bad, 'malformed');
});

test('another master key: wrong-key; derived key stays readable after MFA_ENCRYPTION_KEY is set', () => {
  const stored = sealSmimeKey(pkcs8, AAD);
  process.env['JWT_SECRET'] = 'another-secret-another-secret-12345678';
  refused(stored, 'wrong-key');
  process.env['MFA_ENCRYPTION_KEY'] = 'b'.repeat(64);
  refused(stored, 'wrong-key');

  process.env['JWT_SECRET'] = JWT_SECRET;
  const opened = openSmimeKey(stored, AAD);
  assert.ok(opened.key.equals(privateKey));
  assert.equal(opened.needsReseal, true);
  refused(stored, 'malformed', 'user:u2:x'); // the binding holds for the derived key too
  assert.equal(openSmimeKey(sealSmimeKey(pkcs8, AAD), AAD).needsReseal, false);
});
