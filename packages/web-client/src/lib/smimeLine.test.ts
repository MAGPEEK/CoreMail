import { test } from 'node:test';
import assert from 'node:assert/strict';
import { smimeLine } from './smimeLine.ts';
import type { SmimeInfo } from '../api/types.ts';

const signed: SmimeInfo = {
  encrypted: false, signed: true, status: 'trusted', reason: null, signerName: 'Erika Muster',
  signerEmail: 'erika@example.com', fromMatches: true, checkedAt: '2026-12-29T10:00:00Z',
};
const untrusted: SmimeInfo = { ...signed, status: 'valid-untrusted', signerName: null };
const show = (info: SmimeInfo) => {
  const l = smimeLine(info)!;
  return [l.textKey.replace('mlx_smime_', ''), l.tone, l.address];
};

test('smime line: nothing without S/MIME (null, absent field, plain mail)', () => {
  assert.equal(smimeLine(null), null);
  assert.equal(smimeLine(undefined), null);
  assert.equal(smimeLine({ ...signed, signed: false, status: null }), null);
});

test('smime line: every row of the table', () => {
  const address = 'erika@example.com';
  assert.deepEqual(show(signed), ['signed', 'success', address]); // the address, never the name
  assert.deepEqual(show({ ...untrusted, reason: 'untrusted-issuer' }), ['untrusted', 'neutral', address]);
  assert.deepEqual(show({ ...untrusted, reason: 'expired' }), ['not_valid', 'neutral', null]);
  assert.deepEqual(show({ ...untrusted, reason: 'not-yet-valid' }), ['not_valid', 'neutral', null]);
  assert.deepEqual(show({ ...untrusted, reason: 'weak' }), ['not_accepted', 'neutral', null]);
  assert.deepEqual(show({ ...untrusted, reason: 'not-for-email' }), ['not_accepted', 'neutral', null]);
  assert.deepEqual(show({ ...untrusted, reason: 'address-mismatch', fromMatches: false }), ['mismatch', 'neutral', address]);
  assert.deepEqual(show({ ...signed, status: 'invalid', reason: 'altered' }), ['altered', 'neutral', null]);
  assert.deepEqual(show({ ...signed, status: 'invalid', reason: 'unsupported' }), ['unchecked', 'neutral', null]);
  assert.deepEqual(show({ ...signed, status: null, reason: null }), ['unchecked', 'neutral', null]);
  assert.deepEqual(show({ ...signed, status: null, reason: 'unsupported' }), ['format', 'neutral', null]);
});

test('smime line: encrypted wins', () => {
  assert.deepEqual(show({ ...signed, encrypted: true }), ['encrypted', 'neutral', null]);
  assert.deepEqual(show({ ...signed, encrypted: true, signed: false, status: null }), ['encrypted', 'neutral', null]);
  assert.deepEqual(show({ ...signed, encrypted: true, status: null, reason: 'unsupported' }), ['encrypted', 'neutral', null]);
});

test('smime line: the positive line needs trusted, a matching sender and an address', () => {
  for (const info of [
    { ...signed, fromMatches: false }, { ...signed, fromMatches: null }, { ...signed, signerEmail: null },
    { ...signed, signerEmail: ' \u200B ' }, { ...signed, reason: 'weak' as const },
    { ...signed, reason: 'new-reason' as never }, { ...signed, status: 'new-status' as never },
    { ...untrusted, reason: 'new-reason' as never }, { ...untrusted, reason: null },
    { ...signed, status: 'invalid' as const, reason: 'new-reason' as never },
    { ...signed, status: null, reason: 'new-reason' as never },
  ]) assert.deepEqual(show(info), ['unchecked', 'neutral', null]);
  assert.deepEqual(show({ ...untrusted, reason: 'untrusted-issuer', signerEmail: null }), ['not_accepted', 'neutral', null]);
});

test('smime line: the address is cleaned and cut in the middle', () => {
  assert.equal(smimeLine({ ...signed, signerEmail: ' a\u202E\u200B\u00AD@b \n\t c ' })!.address, 'a@b c');
  const address = smimeLine({ ...signed, signerEmail: `${'x'.repeat(200)}@example.org` })!.address!;
  assert.equal([...address].length, 65);
  assert.ok(address.endsWith('@example.org'));
});
