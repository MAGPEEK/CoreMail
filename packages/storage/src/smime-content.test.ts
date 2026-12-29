/** S/MIME: encrypted or signed, from the first bytes of the CMS content (smime-content.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CMS_HEAD_BYTES, cmsKind, smimeEntity } from './smime-content.js';

test('cmsKind: heads written by OpenSSL (DER and streamed BER) and garbage', () => {
  const kind = (hex: string) => cmsKind(Buffer.from(hex, 'hex').subarray(0, CMS_HEAD_BYTES));
  assert.equal(kind('308201a806092a864886f70d010703a082019930820195020100318201403082'), 'enveloped');
  assert.equal(kind('308006092a864886f70d010703a0803080020100318201403082013c02010030'), 'enveloped', 'indefinite length');
  assert.equal(kind('308201bc060b2a864886f70d0109100117a08201ab308201a702010031820140'), 'enveloped', 'authEnvelopedData (AES-GCM)');
  assert.equal(kind('3080060b2a864886f70d0109100117a0803080020100318201403082013c0201'), 'enveloped', 'authEnvelopedData, indefinite length');
  assert.equal(kind('3082053606092a864886f70d010702a082052730820523020101310d300b0609'), 'signed');
  assert.equal(kind('308201a8060b2a864886f70d0109100109a08201'), null, 'compressedData is neither');
  for (const bad of ['', '30', '3080', '30ff', '0609', '255044462d312e34']) assert.equal(kind(bad), null, bad);
});

test('smimeEntity: only a mail that consists of the pkcs7-mime part', () => {
  const p7m = { mimeType: 'application/pkcs7-mime', filename: 'smime.p7m' };
  const p7s = { mimeType: 'application/pkcs7-signature', filename: 'smime.p7s' };
  const pdf = { mimeType: 'application/pdf', filename: 'a.pdf' };
  const mail = (attachments: Array<typeof p7m>, bodyText = '', bodyHtml = '') => ({ bodyText, bodyHtml, attachments });
  assert.equal(smimeEntity(mail([p7m], '\r\n')), p7m);
  const x = { mimeType: 'application/x-pkcs7-mime', filename: 'attachment' };
  assert.equal(smimeEntity(mail([x])), x);
  const renamed = { mimeType: 'application/octet-stream', filename: 'smime.p7m' };
  assert.equal(smimeEntity(mail([renamed])), renamed);
  assert.equal(smimeEntity(mail([p7m, p7s])), null, 'the root is the signature');
  assert.equal(smimeEntity(mail([p7m], 'see the attached file')), null, 'a file attached to an ordinary mail');
  assert.equal(smimeEntity(mail([p7m], '', '<p>x</p>')), null);
  assert.equal(smimeEntity(mail([p7m, pdf])), null);
  assert.equal(smimeEntity(mail([p7s])), null);
  assert.equal(smimeEntity(mail([])), null);
});
