/**
 * DKIM signature of signed and encrypted mail: judged by mailauth, as a recipient would.
 * Run: node --import tsx --test src/outbound/dkim-sign.test.ts  (in packages/smtp-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import nodemailer from 'nodemailer';
import { dkimVerify } from 'mailauth/lib/dkim/verify.js';
import { signProtectedMail } from './dkim-sign.js';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const key = { domainName: 'x.test', keySelector: 'k1', privateKey };
const verdict = async (raw: Buffer, domain = 'x.test'): Promise<string | undefined> => {
  const r = await dkimVerify(raw, { resolver: async (name: string) => { assert.equal(name, `k1._domainkey.${domain}`); return [[`v=DKIM1; k=rsa; p=${publicKey.toString('base64')}`]]; } } as never) as unknown as { results: { status: { result: string } }[] };
  return r.results[0]?.status.result;
};
const mail = (type = 'multipart/signed; protocol="application/pkcs7-signature";\r\n boundary=b', extra = '') =>
  `From: Alice <alice@x.test>\r\nTo: bob@ext.test,\r\n\tcarol@ext.test\r\nSubject: =?utf-8?B?w6Q=?=  two  spaces \r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n${extra}MIME-Version: 1.0\r\nContent-Type: ${type}\r\n\r\n`
  + '--b\r\n\r\nline with  spaces \t \r\n.dot\r\n \r\n--b--\r\n\r\n\r\n';

test('the signature is valid, and any added field that a reader acts on breaks it', async () => {
  for (const raw of [mail(), mail('application/pkcs7-mime; smime-type=enveloped-data'), mail().replaceAll('\r\n', '\n'), mail().trimEnd(), `${mail().split('\r\n\r\n')[0]!}\r\n\r\n`, mail(undefined, 'Reply-To: a@x.test\r\nReply-To: b@x.test\r\n')]) {
    const signed = signProtectedMail(Buffer.from(raw), key)!;
    assert.equal(await verdict(signed), 'pass', raw.slice(0, 400));
    for (const field of ['Reply-To', 'Disposition-Notification-To', 'Return-Receipt-To', 'Sender', 'From', 'Subject', 'Cc', 'Content-Type']) {
      assert.notEqual(await verdict(Buffer.concat([Buffer.from(`${field}: eve@evil.test\r\n`), signed])), 'pass', field);
    }
    assert.equal(await verdict(Buffer.concat([Buffer.from('Received: by relay\r\nList-Id: <l.test>\r\n'), signed])), 'pass');
  }
  assert.notEqual(await verdict(Buffer.from(signProtectedMail(Buffer.from(mail()), key)!.toString('latin1').replace('.dot', '.dog'), 'latin1')), 'pass');
});

test('blank bodies, header bytes, an international domain, an unusable key', async () => {
  const head = mail().split('\r\n\r\n')[0]!;
  for (const body of ['\r\n', ' \r\n\r\n', '\r\n\r\n\r\n', ' \r\n', 'x \r\n \r\n']) {
    assert.equal(await verdict(signProtectedMail(Buffer.from(`${head}\r\n\r\n${body}`), key)!), 'pass', JSON.stringify(body));
  }
  // by hand, the bytes of RFC 6376 3.4.2: mailauth itself drops the last byte (0xA0) of this field
  const [header, value] = signProtectedMail(Buffer.from('From: a@x.test\r\nCc:  voilà \r\nContent-Type: multipart/signed\r\n\r\n'), key)!.toString('latin1').split(/(?<=\r\n b=)/);
  const own = header!.replace(/\r\n/g, '').replace(/ +/g, ' ').replace('DKIM-Signature: ', 'dkim-signature:');
  assert.ok(verify('sha256', Buffer.from(`from:a@x.test\r\ncc:${Buffer.from('voilà').toString('latin1')}\r\ncontent-type:multipart/signed\r\n${own}`, 'latin1'),
    createPublicKey(privateKey), Buffer.from(value!.split(/\r\n(?! )/)[0]!, 'base64')));
  assert.equal(await verdict(signProtectedMail(Buffer.from(mail()), { ...key, domainName: 'bücher.test' })!, 'xn--bcher-kva.test'), 'pass');
  assert.equal(signProtectedMail(Buffer.from(mail()), { ...key, privateKey: 'broken' }), null);
});

test('only signed and encrypted mail; the transport sends it unchanged', async () => {
  for (const type of ['text/plain', 'multipart/mixed; boundary=b; x="multipart/signed"']) assert.equal(signProtectedMail(Buffer.from(mail(type)), key), null);
  const signed = signProtectedMail(Buffer.from(mail()), key)!;
  const { message } = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' }).sendMail({ envelope: { from: 'a@x.test', to: ['b@ext.test'] }, raw: signed }) as unknown as { message: Buffer };
  assert.ok(message.equals(signed));
});

test('relayMessage: one signature, from here or from the transport', async () => {
  const { relayMessage } = await import('./relay.js');
  const sent = async (raw: string) => {
    let seen: { raw: Buffer; dkim: unknown } | undefined;
    await relayMessage(Buffer.from(raw), 'alice@x.test', ['bob@ext.test'], { dkimDomain: 'x.test', dkimSelector: 'k1', dkimPrivateKey: privateKey }, {
      config: async () => ({ mode: 'mx', heloName: 'mail.x.test' }) as never,
      resolveMx: async () => [{ exchange: 'mx.ext.test', priority: 10 }],
      send: async (o, _e, r) => { seen = { raw: r, dkim: o['dkim'] }; return { accepted: ['bob@ext.test'], rejected: [] }; },
    });
    return seen!;
  };
  const protectedMail = await sent(mail());
  assert.deepEqual([await verdict(protectedMail.raw), protectedMail.dkim], ['pass', undefined]);
  const plain = await sent(mail('text/plain'));
  assert.equal(plain.raw.toString(), mail('text/plain'));
  assert.deepEqual(plain.dkim, key);
});
