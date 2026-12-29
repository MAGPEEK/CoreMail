/** S/MIME: encrypted or signed, from the first bytes of the CMS content (smime-content.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CMS_HEAD_BYTES, cmsKind, hasAttachment, importedSmimeMeta, smimeEntity } from './smime-content.js';
import { parseRawMessage } from './mime/index.js';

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

test('signaturePart: only the second part of an S/MIME multipart/signed is no attachment', async () => {
  const CMS = Buffer.from('3082053606092a864886f70d010702a082052730820523020101310d300b0609', 'hex');
  const sig = (type = 'application/pkcs7-signature; name="smime.p7s"', body = CMS) =>
    `Content-Type: ${type}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7s"\r\n\r\n${body.toString('base64')}\r\n`;
  const text = 'Content-Type: text/plain\r\n\r\nhi\r\n';
  const pdf = 'Content-Type: application/pdf; name="a.pdf"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="a.pdf"\r\n\r\nJVBERi0=\r\n';
  const multi = (type: string, ...parts: string[]) => `Content-Type: multipart/${type}\r\n\r\n${parts.map((p) => `--${type.at(-1)!}\r\n${p}`).join('')}--${type.at(-1)!}--\r\n`;
  const parse = (body: string) => parseRawMessage(Buffer.from(`From: a@x.test\r\nMIME-Version: 1.0\r\n${body}`, 'latin1'));
  const sha = createHash('sha256').update(CMS).digest('hex');
  const signedType = 'signed; protocol="application/pkcs7-signature"; boundary=s';
  const own = Buffer.concat([CMS, Buffer.from('other')]); // a signature file the sender attached

  for (const [name, body, part, attached] of [
    ['signed', multi(signedType, text, sig()), sha, false],
    ['without protocol, x- type', multi('signed; boundary=s', text, sig('application/x-pkcs7-signature')), sha, false],
    ['signed with a file', multi(signedType, multi('mixed; boundary=m', text, pdf), sig()), sha, true],
    ['signed with a signature file', multi(signedType, multi('mixed; boundary=m', text, sig(undefined, own)), sig()), sha, true],
    ['a file named smime.p7s in ordinary mail', multi('mixed; boundary=m', text, sig()), undefined, true],
    ['the second part is text', multi(signedType, multi('mixed; boundary=m', text, sig()), text), undefined, true],
    ['three parts', multi(signedType, text, text, sig()), undefined, true],
    ['a part after the signature', multi(signedType, text, sig(), text), undefined, true],
    ['no CMS signature', multi(signedType, text, sig(undefined, Buffer.from('MZ program'))), undefined, true],
    ['OpenPGP', multi('signed; protocol="application/pgp-signature"; boundary=s', text, sig()), undefined, true],
    ['no attachment', text, undefined, false],
  ] as const) {
    const parsed = await parse(body);
    assert.deepEqual([parsed.signaturePart, hasAttachment(parsed)], [part, attached], name);
    const meta = JSON.parse(importedSmimeMeta(parsed).smimeMeta ?? '{}') as { signaturePart?: string };
    assert.equal(meta.signaturePart, part, name);
  }
});
