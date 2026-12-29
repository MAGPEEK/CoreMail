import { test } from 'node:test';
import assert from 'node:assert/strict';
import { smimeLine } from './smimeLine.ts';
import type { SmimeInfo } from '../api/types.ts';

const signed: SmimeInfo = {
  encrypted: false, signed: true, status: 'trusted', reason: null, signerName: 'Erika Muster',
  signerEmail: 'erika@example.com', fromMatches: true, checkedAt: '2026-12-29T10:00:00Z',
};
const untrusted: SmimeInfo = { ...signed, status: 'valid-untrusted', signerName: null };
const opened: SmimeInfo = { ...signed, encrypted: true, decrypted: true };
const show = (info: SmimeInfo) => {
  const l = smimeLine(info)!;
  return [`${l.encrypted ? 'enc+' : ''}${l.textKey.replace('mlx_smime_', '')}`, l.tone, l.address, l.action];
};
const address = 'erika@example.com';

test('smime line: nothing without S/MIME (null, absent field, plain mail)', () => {
  assert.equal(smimeLine(null), null);
  assert.equal(smimeLine(undefined), null);
  assert.equal(smimeLine({ ...signed, signed: false, status: null }), null);
});

test('smime line: signature states', () => {
  assert.deepEqual(show(signed), ['signed', 'success', address, null]); // the address, never the name
  assert.deepEqual(show({ ...untrusted, reason: 'untrusted-issuer' }), ['untrusted', 'neutral', address, null]);
  assert.deepEqual(show({ ...untrusted, reason: 'expired' }), ['not_valid', 'neutral', null, null]);
  assert.deepEqual(show({ ...untrusted, reason: 'not-yet-valid' }), ['not_valid', 'neutral', null, null]);
  assert.deepEqual(show({ ...untrusted, reason: 'weak' }), ['not_accepted', 'neutral', null, null]);
  assert.deepEqual(show({ ...untrusted, reason: 'not-for-email' }), ['not_accepted', 'neutral', null, null]);
  assert.deepEqual(show({ ...untrusted, reason: 'revoked' }), ['revoked', 'neutral', null, null]);
  assert.deepEqual(show({ ...untrusted, reason: 'address-mismatch', fromMatches: false }), ['mismatch', 'neutral', address, null]);
  assert.deepEqual(show({ ...signed, status: 'invalid', reason: 'altered' }), ['altered', 'neutral', null, null]);
  assert.deepEqual(show({ ...signed, status: 'invalid', reason: 'unsupported' }), ['unchecked', 'neutral', null, null]);
  assert.deepEqual(show({ ...signed, status: null, reason: null }), ['unchecked', 'neutral', null, null]);
  assert.deepEqual(show({ ...signed, status: null, reason: 'unsupported' }), ['format', 'neutral', null, null]);
});

test('smime line: the contact certificate decides the one action, only for an unknown issuer', () => {
  const by = (state: string) => ({ ...untrusted, reason: 'untrusted-issuer' as const, cert: { fingerprint: 'a', state: state as 'new' } });
  assert.deepEqual(show(by('new')), ['untrusted', 'neutral', address, 'accept']);
  assert.deepEqual(show(by('changed')), ['changed', 'neutral', address, 'review']);
  assert.deepEqual(show(by('accepted')), ['accepted', 'neutral', address, null]);
  for (const state of ['verified', 'organisation', 'anything']) assert.deepEqual(show(by(state)), ['untrusted', 'neutral', address, null]);
  for (const reason of ['expired', 'weak', 'revoked', 'address-mismatch'] as const) assert.equal(smimeLine({ ...by('new'), reason })!.action, null);
});

test('smime line: encrypted', () => {
  assert.deepEqual(show(opened), ['enc_signed', 'success', address, null]);
  assert.deepEqual(show({ ...opened, signed: false, status: null }), ['enc_unsigned', 'neutral', null, null]);
  assert.deepEqual(show({ ...opened, ...untrusted, encrypted: true, reason: 'expired' }), ['enc+not_valid', 'neutral', null, null]);
  const closed = { ...opened, decrypted: false };
  assert.deepEqual(show({ ...closed, decryptError: 'no-key' }), ['enc_no_key', 'neutral', null, null]);
  assert.deepEqual(show({ ...closed, decryptError: 'busy' }), ['enc_busy', 'neutral', null, null]);
  for (const decryptError of ['failed', 'too-large', null, 'new' as never] as const) {
    assert.deepEqual(show({ ...closed, decryptError }), ['enc_failed', 'neutral', null, null]);
  }
  // a server that says nothing about decryption never reads as opened
  assert.deepEqual(show({ ...signed, encrypted: true }), ['enc_failed', 'neutral', null, null]);
  assert.equal(smimeLine({ ...opened, attachmentsBlocked: true })!.blocked, true);
});

test('smime line: the positive line needs trusted, a matching sender and an address', () => {
  for (const info of [
    { ...signed, fromMatches: false }, { ...signed, fromMatches: null }, { ...signed, signerEmail: null },
    { ...signed, signerEmail: ' \u200B ' }, { ...signed, reason: 'weak' as const },
    { ...signed, reason: 'new-reason' as never }, { ...signed, status: 'new-status' as never },
    { ...untrusted, reason: 'new-reason' as never }, { ...untrusted, reason: null },
    { ...signed, status: 'invalid' as const, reason: 'new-reason' as never },
    { ...signed, status: null, reason: 'new-reason' as never },
  ]) assert.deepEqual(show(info), ['unchecked', 'neutral', null, null]);
  assert.deepEqual(show({ ...untrusted, reason: 'untrusted-issuer', signerEmail: null }), ['not_accepted', 'neutral', null, null]);
});

test('smime line: the address is cleaned and cut in the middle', () => {
  assert.equal(smimeLine({ ...signed, signerEmail: ' a\u202E\u200B\u00AD@b \n\t c ' })!.address, 'a@b c');
  const long = smimeLine({ ...signed, signerEmail: `${'x'.repeat(200)}@example.org` })!.address!;
  assert.equal([...long].length, 65);
  assert.ok(long.endsWith('@example.org'));
});
