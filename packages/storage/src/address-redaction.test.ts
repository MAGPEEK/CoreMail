/**
 * Pseudonymised addresses of the audit log export: stable HMAC, exempt message
 * ids, no key, key derivation unchanged across versions.
 * Run: node --import tsx --test src/address-redaction.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] = 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] = 'test-pepper-test-pepper-test-pepper-1234';
delete process.env['MFA_ENCRYPTION_KEY'];

const { addressHmacKey, hmacAddress, redactAddresses, REDACTED_ADDRESS } = await import('./address-redaction.js');
const KEY = Buffer.alloc(32, 7);

test('hmac: stable per address (case/space-insensitive), everywhere in the document', () => {
  const a = redactAddresses({ user: { email: 'Alice@Example.org' }, list: 'Bob <bob@example.org>, alice@example.org ', n: 1, none: null }, KEY);
  const h = hmacAddress('alice@example.org', KEY);
  assert.match(h, /^hmac:[0-9a-f]{32}$/);
  assert.deepEqual(a, { user: { email: h }, list: `Bob <${hmacAddress('bob@example.org', KEY)}>, ${h} `, n: 1, none: null });
  assert.notEqual(hmacAddress('bob@example.org', KEY), h);
  assert.notEqual(hmacAddress('alice@example.org', Buffer.alloc(32, 8)), h, 'another key gives other values');
});

test('message ids are exempt; without a key addresses become [redacted]', () => {
  assert.deepEqual(redactAddresses({ message_id: '<abc@mx.example.org>', to: { address: ['x@y.de'] } }, null),
    { message_id: '<abc@mx.example.org>', to: { address: [REDACTED_ADDRESS] } });
});

test('the key derivation never changes (pseudonyms exported by 10.13–10.26 stay valid)', () => {
  assert.equal(hmacAddress('alice@example.org', addressHmacKey()!), 'hmac:5df4f6b16948ffaad7d38ae87c7142cc');
});
