/**
 * DKIM key generation at domain creation + DNS record derivation.
 * Run: node --import tsx --test src/lib/dkim.test.ts  (in packages/api-gateway)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, createSign, createVerify } from 'node:crypto';
import { setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv(); // dkim.ts loads @coremail/storage (key encryption, 10.10.7)
const { dkimDnsRecord, generateDkimPrivateKey, needsDkimKey, publishedDkimKey, sameDkimKey } = await import('./dkim.js');

test('generateDkimPrivateKey returns a usable RSA-2048 PKCS#8 PEM', () => {
  const pem = generateDkimPrivateKey();
  assert.match(pem, /^-----BEGIN PRIVATE KEY-----/);
  const key = createPrivateKey(pem);
  assert.equal(key.asymmetricKeyType, 'rsa');
  assert.equal(key.asymmetricKeyDetails?.modulusLength, 2048);
  // the key signs, and its public half verifies
  const sig = createSign('sha256').update('dkim').sign(pem);
  assert.ok(createVerify('sha256').update('dkim').verify(createPublicKey(pem), sig));
  assert.equal(needsDkimKey(pem), false);
});

test('needsDkimKey flags the empty keys written by setup/EMS before the fix', () => {
  assert.equal(needsDkimKey(''), true);
  assert.equal(needsDkimKey('   \n'), true);
  assert.equal(needsDkimKey(null), true);
  assert.equal(needsDkimKey(undefined), true);
});

test('dkimDnsRecord publishes the SPKI public key; sameDkimKey matches either encoding (10.23.2)', () => {
  const pem = generateDkimPrivateKey();
  const rec = dkimDnsRecord(pem, 'coremail', 'firma.de');
  assert.equal(rec.dnsName, 'coremail._domainkey.firma.de');
  const m = /^v=DKIM1; k=rsa; p=([A-Za-z0-9+/=]+)$/.exec(rec.dnsValue);
  assert.ok(m, rec.dnsValue);
  assert.deepEqual(Buffer.from(m[1]!, 'base64'), createPublicKey(pem).export({ type: 'spki', format: 'der' }));
  const legacy = 'v=DKIM1; k=rsa; p=' + createPublicKey(pem).export({ type: 'pkcs1', format: 'der' }).toString('base64');
  // a chunked record joined with whitespace, and the old PKCS#1 form, are the same key
  assert.equal(sameDkimKey(rec.dnsValue.slice(0, 60) + ' ' + rec.dnsValue.slice(60), rec.dnsValue), true);
  assert.equal(sameDkimKey(legacy, rec.dnsValue), true);
  assert.equal(publishedDkimKey(legacy)?.legacy, true);
  assert.equal(publishedDkimKey(rec.dnsValue)?.legacy, false);
  assert.equal(sameDkimKey(dkimDnsRecord(generateDkimPrivateKey(), 'x', 'y').dnsValue, rec.dnsValue), false);
  assert.equal(publishedDkimKey('v=DKIM1; k=rsa; p='), null);
});
