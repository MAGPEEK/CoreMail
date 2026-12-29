import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attachmentPath, groupFingerprint, isCertificateFile, modeToSend, needsRecipientStates, parseSmimeMode, preselect, presetMode, type CertCandidate, stateAddresses, withoutAddresses,
  isSafeStopAction, recipientMark, smimeStopOf, stopActions, type SmimeSettings,
} from './smime.ts';

const settings: SmimeSettings = { sign: 'default', signDefault: 'internal', autoEncrypt: false, verifyIncoming: true };
const states = (...s: string[]) => ({ own: true, recipients: s.map((state, i) => ({ address: `r${i}@x.test`, state, internal: state === 'organisation' })) });
const preset = (o: Partial<Parameters<typeof presetMode>[0]>) =>
  presetMode({ replyToEncrypted: false, settings, addresses: ['r0@x.test'], states: states('organisation'), ...o });

test('preset: reply to encrypted, defaults, and "none" while something is unknown', () => {
  assert.equal(preset({ replyToEncrypted: true, settings: undefined, states: undefined }), 'encrypt');
  assert.equal(preset({}), 'sign');
  assert.equal(preset({ states: states('accepted') }), 'none', 'internal only: an outside recipient');
  assert.equal(preset({ states: { own: true, recipients: [{ address: 'r0@x.test', state: 'missing', internal: true }] } }), 'sign', 'signing needs no certificate of a colleague');
  assert.equal(preset({ settings: { ...settings, sign: 'all' }, states: states('missing') }), 'sign');
  assert.equal(preset({ settings: { ...settings, sign: 'off' } }), 'none');
  assert.equal(preset({ settings: { ...settings, autoEncrypt: true }, states: states('verified') }), 'encrypt');
  assert.equal(preset({ settings: { ...settings, autoEncrypt: true }, states: states('expired') }), 'none');
  assert.equal(preset({ states: { own: false, recipients: [] } }), 'none');
  assert.equal(preset({ states: undefined }), 'none');
  assert.equal(preset({ addresses: [] }), 'none');
  const auto = { ...settings, autoEncrypt: true };
  assert.equal(preset({ settings: auto, noAutoEncrypt: true }), 'sign', 'Bcc or unchecked recipients');
  assert.equal(preset({ replyToEncrypted: true, noAutoEncrypt: true }), 'encrypt');
});

test('what is sent: the choice, else only a shown encryption', () => {
  assert.equal(modeToSend('none', 'encrypt'), 'none');
  assert.equal(modeToSend(undefined, 'encrypt'), 'encrypt');
  assert.equal(modeToSend(undefined, 'sign'), undefined);
  assert.equal(parseSmimeMode('sign'), 'sign');
  assert.equal(parseSmimeMode('other'), undefined);
});

test('no recipient request when "Not protected"', () => {
  assert.equal(needsRecipientStates('none', true, settings), false);
  assert.equal(needsRecipientStates('sign', false, settings), false);
  assert.equal(needsRecipientStates('encrypt', false, undefined), true);
  assert.equal(needsRecipientStates(undefined, false, settings), true);
  assert.equal(needsRecipientStates(undefined, false, { ...settings, sign: 'off' }), false);
});

test('recipient marks: only a known certificate is positive', () => {
  assert.equal(recipientMark('organisation'), 'ok');
  assert.equal(recipientMark('expired'), 'expired');
  assert.equal(recipientMark('new-state'), 'missing');
  assert.equal(recipientMark(undefined), undefined);
});

test('stops: every 409 code of the contract and its choices', () => {
  const stop = (code: string, extra = {}) => smimeStopOf({ code, status: 409, ...extra });
  assert.deepEqual(stopActions(stop('SMIME_NO_OWN_CERT')!, true), ['sendUnprotected']);
  assert.deepEqual(stopActions(stop('SMIME_RECIPIENT_CERT_MISSING', { missing: ['a@b.test', 3] })!, true), ['signOnly', 'removeMissing']);
  assert.deepEqual(stopActions(stop('SMIME_RECIPIENT_CERT_MISSING', { missing: ['a@b.test'] })!, false), ['signOnly'], 'nobody would be left');
  assert.deepEqual(stop('SMIME_RECIPIENT_CERT_MISSING', { missing: ['a@b.test', 3] })!.missing, ['a@b.test']);
  assert.deepEqual(stopActions(stop('SMIME_BCC')!, true), ['signOnly']);
  assert.deepEqual(stopActions(stop('SMIME_REPLY_PLAIN')!, true), ['sendPlain', 'sendEncrypted']);
  // the highlighted button is never one that lowers the protection
  assert.deepEqual((['signOnly', 'removeMissing', 'sendPlain', 'sendEncrypted', 'sendUnprotected'] as const).filter(isSafeStopAction), ['removeMissing', 'sendEncrypted']);
  assert.deepEqual(stopActions(stop('SMIME_KEYS_UNREADABLE')!, true), []);
  assert.equal(smimeStopOf({ code: 'SMIME_BCC', status: 500 }), null);
  assert.equal(smimeStopOf({ code: 'OTHER', status: 409 }), null);
  assert.equal(smimeStopOf(null), null);
});

test('attachment paths, certificate files, fingerprints', () => {
  assert.equal(attachmentPath('/mail', 'm1', 'abc'), '/mail/attachments/abc');
  assert.equal(attachmentPath('/mail/shared/s', 'm1', 'smime:2'), '/mail/shared/s/messages/m1/smime-parts/2');
  assert.equal(attachmentPath('/mail', 'm1', 'smime:../x'), '/mail/attachments/smime:../x');
  assert.equal(isCertificateFile('a.P7B '), true);
  assert.equal(isCertificateFile('a.pem.exe'), false);
  assert.equal(groupFingerprint('ab'.repeat(32)).split(' ').length, 16);
  assert.equal(groupFingerprint('ab'), '');
});

test('accept dialog starts with the certificate and address of the reader line', () => {
  const c = (fingerprint: string, addresses: string[]) => ({ fingerprint, addresses }) as CertCandidate;
  const list = [c('aa', ['x@a.test']), c('bb', ['y@a.test', 'Z@a.test'])];
  assert.deepEqual(preselect(list, 'BB', 'z@a.test'), { index: 1, address: 'Z@a.test' });
  assert.deepEqual(preselect(list, 'cc', null), { index: 0, address: undefined });
  assert.deepEqual(preselect([], undefined, undefined), { index: 0, address: undefined });
});

test('recipient addresses for the state request and "remove these"', () => {
  assert.deepEqual(stateAddresses(['Ann <A@x.test>', 'a@x.test', 'nonsense']), ['a@x.test']);
  assert.deepEqual(withoutAddresses(['Ann <A@x.test>', 'b@x.test'], ['a@X.test']), ['b@x.test']);
});
