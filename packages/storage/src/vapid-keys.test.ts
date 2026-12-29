import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { vapidKeys } from './vapid-keys.js';

const base = { JWT_SECRET: 'j'.repeat(40), PEPPER: 'p'.repeat(40) };

test('derived pair: stable, bound to both secrets, a valid P-256 pair that signs', () => {
  const k = vapidKeys(base)!;
  assert.deepEqual(vapidKeys({ ...base }), k);
  assert.notEqual(vapidKeys({ ...base, PEPPER: 'q'.repeat(40) })!.publicKey, k.publicKey);
  assert.notEqual(vapidKeys({ ...base, JWT_SECRET: 'q'.repeat(40) })!.publicKey, k.publicKey);
  const pub = Buffer.from(k.publicKey, 'base64url');
  assert.equal(pub.length, 65);
  assert.equal(Buffer.from(k.privateKey, 'base64url').length, 32);
  const jwk = { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') };
  const data = Buffer.from('x');
  const sig = sign('sha256', data, createPrivateKey({ key: { ...jwk, d: k.privateKey }, format: 'jwk' }));
  assert.ok(verify('sha256', data, createPublicKey({ key: jwk, format: 'jwk' }), sig));
});

test('the configured pair wins; half a pair or missing secrets give none', () => {
  assert.deepEqual(vapidKeys({ ...base, VAPID_PUBLIC_KEY: 'a', VAPID_PRIVATE_KEY: 'b' }), { publicKey: 'a', privateKey: 'b' });
  assert.equal(vapidKeys({ ...base, VAPID_PUBLIC_KEY: 'a', VAPID_PRIVATE_KEY: '' }), null);
  assert.equal(vapidKeys({ JWT_SECRET: base.JWT_SECRET }), null);
  assert.ok(vapidKeys({ ...base, VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' }), 'empty values of the compose file count as unset');
});
