/**
 * Building and opening of S/MIME messages (cms-build.ts, cms-open.ts), against each other,
 * against the verifier (verify.ts) and against the local openssl (skipped without one).
 * Run: node --import tsx --test src/smime/cms.test.ts  (in packages/storage)
 */
import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto, { createCipheriv, createHash, createPrivateKey, generateKeyPairSync, randomBytes, X509Certificate, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectIdentifier } from 'asn1js';
import { testCertificate, type TestCert } from '../test-support/smime-cert.js';
import { createSmimeFake } from '../test-support/smime-fake.js';
import type { OwnKey, RecipientId } from './keys.js';

process.env['DATABASE_URL'] = 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] = 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] = 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
(globalThis as Record<string, unknown>)['__prisma'] = createSmimeFake(); // the verifier asks for the certificates of this server

const { signEntity, encryptEntity, replaceEntity, messageEntity, cmsDer, cmsKek, CMS_OID } = await import('./cms-build.js');
const { SmimeOpenError, recipientIds, openEnveloped, unwrapSigned, rsaV15SelfTest } = await import('./cms-open.js');
const { verifyIncomingSmime } = await import('./verify.js');
const { parseCert, readTlv, verifySignedData } = await import('./cms-verify.js');
const { parseRawMessage } = await import('../mime/index.js');
const { buildCrlfMime } = await import('../mime/crlf.js');
const { cmsKind } = await import('../smime-content.js');
const { issuerSerialId } = await import('./keys.js');

const ownKey = (c: TestCert): OwnKey => {
  const x = new X509Certificate(c.certDer);
  return {
    ...c, id: 'k', owner: { kind: 'user', id: 'u' }, addresses: [], chainDer: [], fingerprint: '', source: 'ISSUED', status: 'ACTIVE',
    notBefore: new Date(x.validFrom), notAfter: new Date(x.validTo), revokedAt: null, exportedAt: null, hasKey: true,
  };
};
const ecKey = (namedCurve: string): KeyObject => generateKeyPairSync('ec', { namedCurve }).privateKey;
const A = 'a@own.example';
const issuer = testCertificate({ cn: 'Issuer' });
const rsa = ownKey(testCertificate({ addresses: [A], issuer }));
const rsa2 = ownKey(testCertificate({ issuer }));
const p256 = ownKey(testCertificate({ addresses: [A], privateKey: ecKey('prime256v1'), issuer }));
const p384 = ownKey(testCertificate({ addresses: [A], privateKey: ecKey('secp384r1'), issuer }));
const KEYS = { rsa, rsa2, p256, p384 };

const lines = (...l: string[]): Buffer => Buffer.from(l.join('\r\n'), 'latin1');
const ENTITY = lines('Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', Buffer.from('Grüße ').toString('latin1'), '');
/** The CMS object of an entity or message whose content is one base64 part. */
const cmsOf = (entity: Buffer): Buffer => Buffer.from(entity.toString('latin1').split('\r\n\r\n')[1]!, 'base64');
const idOf = (key: OwnKey, kind: 'serial' | 'ski' = 'serial'): RecipientId => {
  const c = parseCert(key.certDer)!;
  return kind === 'ski' ? { subjectKeyId: c.ski!.toString('hex') } : { issuerSerial: issuerSerialId(c.issuerDer, Buffer.from(c.serialHex, 'hex')) };
};
const open = (cms: Buffer, key: OwnKey): Buffer => {
  const ids = recipientIds(cms);
  const id = ids.find((i) => [idOf(key), idOf(key, 'ski')].some((k) => JSON.stringify(k) === JSON.stringify(i)));
  assert.ok(id, 'an entry for this certificate');
  return openEnveloped(cms, key, id);
};
/** The one error, without anything that tells the reason. */
const theError = (e: unknown): true => {
  assert.ok(e instanceof SmimeOpenError, String(e));
  assert.deepEqual([e.code, e.message, e.cause, Object.keys(e).sort()], ['failed', 'S/MIME object cannot be opened', undefined, ['code', 'name']]);
  return true;
};
const refused = (f: () => unknown, message?: string): void => assert.throws(f, theError, message);

// ── entities ─────────────────────────────────────────────────────────────────

test('messageEntity: the Content-* fields and the body, canonical', () => {
  const entity = (raw: Buffer): string => messageEntity(raw).toString('latin1');
  assert.equal(entity(lines('From: a@x', 'Bcc: secret@x', 'content-type: text/plain;', '\tcharset=utf-8', 'MIME-Version: 1.0', 'Content-Language: de', 'Subject: s', '', ' body  ', '')),
    'content-type: text/plain;\r\n\tcharset=utf-8\r\nContent-Language: de\r\n\r\n body  \r\n');
  assert.equal(entity(lines('Content-Type: text/plain', 'Content-Type: text/html', 'CONTENT-TYPE : text/x', '', 'x')), 'Content-Type: text/plain\r\n\r\nx', 'duplicates: the first');
  assert.equal(entity(Buffer.from('Subject: s\nContent-Type: text/plain;\n charset=x\n\na\nb\r\nc\rd\n')), 'Content-Type: text/plain;\r\n charset=x\r\n\r\na\r\nb\r\nc\r\nd\r\n');
  assert.equal(entity(lines('Subject: s', '', 'x')), '\r\nx', 'no Content-* field');
  assert.equal(entity(lines('', 'Content-Type: text/html', '', 'x')), '\r\nContent-Type: text/html\r\n\r\nx', 'no header at all');
  assert.equal(entity(Buffer.from('Subject: s\r\nContent-Type: text/plain')), 'Content-Type: text/plain\r\n\r\n', 'no body');
  assert.equal(entity(Buffer.alloc(0)), '\r\n');
});

test('replaceEntity: outer header kept, content fields only from the entity, nothing injected', async () => {
  const outer = lines('From: Alice <a@x>', 'Subject: long', ' folded', 'MIME-Version: 1.0', 'Content-Type: application/pkcs7-mime', 'Mime-version: 1.0', 'Content-Transfer-Encoding: base64', 'To: b@x', '', 'AAAA');
  assert.equal(replaceEntity(outer, lines('Content-Type: text/plain', '', 'a\nb')).toString('latin1'),
    'From: Alice <a@x>\r\nSubject: long\r\n folded\r\nTo: b@x\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\na\nb', 'the body of the entity as it is');

  for (const evil of [
    'From: boss@x\r\nSubject: evil\r\nContent-Type: text/plain\r\n\r\nx',
    'Content-Type: text/plain\rFrom: boss@x\rSubject: evil\r\n\r\nx',
    'Content-Type: text/plain\nFrom: boss@x\nSubject: evil\n\nx',
    'Content-Type: text/plain\r\nstray\rFrom: boss@x\r\n\r\nx',
    'Content-X\rFrom: boss@x\r\nContent-Type: text/plain\r\n\r\nx',
    'Content-X\r\nFrom: boss@x\r\nContent-Type: text/plain\r\n\r\nx',
    ' Content-Type: text/plain\r\n From: boss@x\r\n\r\nx',
    'Content-Type: text/plain\r\n \r\n\rFrom: boss@x\r\n\r\nx',
  ]) {
    const out = replaceEntity(outer, Buffer.from(evil));
    const header = out.toString('latin1').split('\r\n\r\n')[0]!;
    assert.ok(!/(^|[\r\n])(From: boss|Subject: evil)/.test(header) && !/\r(?!\n)|(?<!\r)\n/.test(header), JSON.stringify(header));
    const shown = await parseRawMessage(out);
    assert.deepEqual([shown.fromAddr, shown.subject], ['a@x', 'long folded'], evil);
  }
  // 200,000 different fields: no stall
  const many = Buffer.from(`${Array.from({ length: 200_000 }, (_, i) => `Content-${i}: x`).join('\r\n')}\r\n\r\nx`);
  const t = performance.now();
  replaceEntity(outer, many);
  replaceEntity(Buffer.from(`From: a@x\r\n${' y\r\n'.repeat(5e6)}\r\nx`), outer);
  assert.ok(performance.now() - t < 3000);
});

// ── signing ──────────────────────────────────────────────────────────────────

const HEAD = ['From: A <a@own.example>', 'To: b@x', 'Subject: s', 'MIME-Version: 1.0'];
const signMessage = (raw: Buffer, key: OwnKey, extra: Buffer[] = [], at = new Date()): Buffer => replaceEntity(raw, signEntity(messageEntity(raw), key, extra, at));
const shown = async (raw: Buffer) => {
  const p = await parseRawMessage(raw);
  const attachments = p.attachments.filter((a) => a.filename !== 'smime.p7s');
  return [p.subject, p.fromAddr, p.bodyText.trimEnd(), p.bodyHtml.trimEnd(), attachments.map((a) => [a.filename, a.mimeType, a.contentId, a.sha256])];
};
/** What relays are known to change on the way. */
const relay = (raw: Buffer): Buffer => Buffer.from(raw.toString('latin1')
  .replace(/[ \t]+(?=\r\n)/g, '').replace(/^From /gm, '>From ').replace(/[\x80-\xff]/g, '?').replace(/.{998}(?=.)/g, '$&\r\n'), 'latin1');

test('signEntity: every kind of content verifies, also after a relay, and shows the same', async () => {
  const long = 'x'.repeat(1200);
  const attached = lines('From: c@x', 'Subject: inner', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', '\xc3\xbc', '');
  const attached7bit = lines('From: c@x', 'Subject: inner', '', 'text', '-- ', 'From here', '');
  const mails: Record<string, Buffer> = {
    'plain 7-bit': lines(...HEAD, 'Content-Type: text/plain', '', 'text', ''),
    'no content type': lines(...HEAD, '', 'text', ''),
    '8-bit, trailing blanks, From, long line': lines(...HEAD, 'Content-Transfer-Encoding: 8bit', 'Content-Type: text/plain; charset=utf-8', '', '\xc3\xbc  ', '-- ', 'From me', long, 'end\t'),
    'quoted-printable with From': lines(...HEAD, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', `From From ${'y'.repeat(60)}=`, 'From =C3=BC', ''),
    'bare line feeds': Buffer.from([...HEAD, 'Content-Type: text/plain', '', 'a ', 'b'].join('\n')),
    'multipart, attached message, nested signed part': lines(...HEAD, 'Content-Type: multipart/mixed; boundary=M', '', 'preamble',
      '--M', 'Content-Type: multipart/alternative; boundary=A', '', '--A', '', 'plain ', '--A', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', '<p>\xc3\xbc</p>', '--A--',
      '--M', 'Content-Type: message/rfc822', 'Content-Transfer-Encoding: 8bit', 'Content-Disposition: attachment; filename="m.eml"', '', attached.toString('latin1'),
      '--M', 'Content-Type: message/rfc822', 'Content-Disposition: attachment; filename="n.eml"', '', attached7bit.toString('latin1'),
      '--M', 'Content-Type: application/pdf; name="a.pdf"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="a.pdf"', '', 'JVBERi0xLjQ=',
      '--M--', ''),
    'built by nodemailer': await buildCrlfMime({
      from: 'A <a@own.example>', to: 'b@x', bcc: 'hidden@x', subject: 'Grüße', text: `Grüße \n-- \nFrom me ${long}`, html: '<p>Grüße <img src="cid:i"></p>',
      attachments: [{ filename: 'Ä.bin', content: randomBytes(5000) }, { filename: 'i.png', content: randomBytes(300), cid: 'i' }, { filename: 'm.eml', contentType: 'message/rfc822', contentDisposition: 'attachment', content: attached }],
    }),
  };
  for (const [name, raw] of Object.entries(mails)) {
    for (const key of [rsa, p256, p384]) {
      const signed = signMessage(raw, key, [issuer.certDer, key.certDer]);
      assert.ok(signed.toString('latin1').split('\r\n').every((l) => l.length <= 998 && !/[^\x01-\x7f]|[ \t]$|^From /.test(l)), `${name}: safe for relays`);
      assert.deepEqual(await shown(signed), await shown(raw), name);
      for (const m of [signed, relay(signed), Buffer.from(signed.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')]) {
        const v = await verifyIncomingSmime(m);
        assert.deepEqual([v.status, v.reason, v.signerEmail, v.fromMatches, v.digestAlgorithm], ['valid-untrusted', 'untrusted-issuer', A, true, 'sha256'], `${name}: ${v.detail}`);
      }
      const altered = Buffer.from(signed);
      const at = altered.indexOf('--=_smime_') + 80;
      altered[at] = altered[at]! ^ 1;
      assert.equal((await verifyIncomingSmime(altered)).status, 'invalid', name);
    }
    assert.ok(!messageEntity(raw).includes('hidden@x'));
  }
});

test('signEntity: a signed or encrypted part inside stays byte for byte', () => {
  const inner = lines('Content-Type: multipart/signed; boundary=S', '', '--S', 'Content-Type: text/plain', '', 'x  ', '--S', 'Content-Type: application/pkcs7-signature', '', 'AA', '--S--');
  const entity = Buffer.concat([lines('Content-Type: multipart/mixed; boundary=M', '', '--M', '', 'y ', '--M', ''), inner, lines('', '--M--', '')]);
  assert.ok(signEntity(entity, rsa, [], new Date()).includes(inner));
});

test('signEntity: signed attributes in DER order, certificates once', () => {
  const at = new Date('2027-01-02T03:04:05.678Z');
  for (const [time, expected] of [[at, '170d3237303130323033303430355a'], [new Date('2050-01-02T03:04:05Z'), '180f32303530303130323033303430355a']] as const) {
    const out = signEntity(ENTITY, rsa, [issuer.certDer, rsa.certDer, issuer.certDer], time).toString('latin1');
    const cms = Buffer.from(out.slice(out.lastIndexOf('\r\n\r\n')).split('--')[0]!, 'base64');
    assert.equal(cmsKind(cms), 'signed');
    const sd = readTlv(cms, 0).children![1]!.children![0]!.children!;
    assert.equal(sd[3]!.children!.length, 2, 'own certificate and the CA certificate');
    const attributes = sd[4]!.children![0]!.children![3]!.children!.map((t) => cms.subarray(t.start, t.end));
    assert.deepEqual(attributes, [...attributes].sort(Buffer.compare));
    assert.equal(attributes.length, 5);
    assert.ok(attributes.some((a) => a.includes(Buffer.from(expected, 'hex'))), 'signing time');
    const oids = ['2a864886f70d01090f', '60864801650304012e', '608648016503040106', '60864801650304012a', '608648016503040102', '2a864886f70d010107']; // capabilities, 3.1
    const capabilities = attributes.find((a) => a.includes(Buffer.from(oids[0]!, 'hex')))!;
    const positions = oids.map((o) => capabilities.indexOf(Buffer.from(o, 'hex')));
    assert.ok(positions[0]! > 0 && positions.every((p, i) => i === 0 || p > positions[i - 1]!), String(positions));
    assert.ok(attributes.some((a) => a.includes(Buffer.from('2a864886f70d010910020b', 'hex'))), 'encryption key preference');
  }
});

// ── encrypting and opening ───────────────────────────────────────────────────

test('round trip: every cipher, key transport and mix of recipients', () => {
  const names = Object.keys(KEYS) as Array<keyof typeof KEYS>;
  for (const to of [...names.map((n) => [n]), ['rsa', 'rsa2'], ['p256', 'p384'], names] as typeof names[]) {
    for (const gcm of [true, false]) {
      for (const oaep of [true, false]) {
        const entity = encryptEntity(ENTITY, to.map((n) => ({ certDer: KEYS[n].certDer, gcm, oaep })));
        const text = entity.toString('latin1');
        assert.ok(text.startsWith(`Content-Type: application/pkcs7-mime; smime-type=${gcm ? 'authEnveloped-data' : 'enveloped-data'};\r\n name="smime.p7m"\r\n`));
        assert.ok(text.endsWith('\r\n') && text.split('\r\n').every((l) => l.length <= 78));
        const cms = cmsOf(entity);
        assert.deepEqual(recipientIds(cms).map((i) => JSON.stringify(i)).sort(), to.map((n) => JSON.stringify(idOf(KEYS[n]))).sort());
        for (const n of names) {
          if (to.includes(n)) assert.deepEqual(open(cms, KEYS[n]), ENTITY, `${to} ${gcm} ${oaep} ${n}`);
          else refused(() => openEnveloped(cms, KEYS[n], idOf(KEYS[n])), 'not a recipient');
        }
      }
    }
  }
});

test('encryptEntity: GCM only when every recipient reads it, one entry per certificate, fresh keys and nonces', () => {
  const cbc = { certDer: rsa2.certDer, gcm: false, oaep: false };
  const both = encryptEntity(ENTITY, [{ certDer: rsa.certDer, gcm: true, oaep: true }, cbc, cbc]);
  assert.ok(both.includes('smime-type=enveloped-data'));
  assert.equal(recipientIds(cmsOf(both)).length, 2);
  const one = [{ certDer: rsa.certDer, gcm: true, oaep: true }];
  const nonces = Array.from({ length: 50 }, () => /3011040c(.{24})020110/.exec(cmsOf(encryptEntity(ENTITY, one)).toString('hex'))![1]);
  assert.equal(new Set(nonces).size, 50, 'nonce of 12 bytes, tag of 16');
  assert.throws(() => encryptEntity(ENTITY, []), /no recipient/);
  const other = testCertificate({ privateKey: ecKey('secp521r1'), issuer });
  assert.throws(() => encryptEntity(ENTITY, [{ certDer: other.certDer, gcm: true, oaep: true }]), /unsupported key/);
  assert.deepEqual(open(cmsOf(encryptEntity(Buffer.alloc(0), one)), rsa), Buffer.alloc(0));
});

test('signed, then encrypted: opens into a message the verifier accepts', async () => {
  const raw = lines(...HEAD, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', 'secret \xc3\xbc ', '');
  const sent = replaceEntity(raw, encryptEntity(signEntity(messageEntity(raw), rsa, [], new Date()), [rsa, p256].map((k) => ({ certDer: k.certDer, gcm: true, oaep: true }))));
  assert.ok(!sent.includes('secret') && sent.includes('Subject: s\r\n'));
  const at = new Date('2026-11-02T10:00:00Z');
  assert.equal((await verifyIncomingSmime(sent, { now: at })).checkedAt, at.toISOString(), 'the arrival, for the check when it is opened');
  assert.deepEqual([(await verifyIncomingSmime(sent)).encrypted, (await parseRawMessage(sent)).attachments[0]?.filename], [true, 'smime.p7m']);
  for (const key of [rsa, p256]) {
    const opened = replaceEntity(sent, open((await parseRawMessage(sent)).attachments[0]!.buffer, key));
    assert.deepEqual([(await verifyIncomingSmime(opened)).reason, await shown(opened)], ['untrusted-issuer', await shown(raw)]);
  }
});

test('altered bytes: the one error, never other text (GCM); the one error or unauthenticated text (CBC)', () => {
  for (const key of [rsa, p256]) {
    for (const [gcm, oaep] of [[true, true], [true, false], [false, true], [false, false]] as const) {
      if (key === p256 && oaep) continue;
      const cms = cmsOf(encryptEntity(ENTITY, [{ certDer: key.certDer, gcm, oaep }]));
      const id = idOf(key);
      const failures = new Set<string>();
      for (let i = 0; i < cms.length; i++) {
        const bad = Buffer.from(cms);
        bad[i] = bad[i]! ^ (1 << (i % 8));
        try {
          recipientIds(bad);
          const out = openEnveloped(bad, key, id);
          if (gcm) assert.deepEqual(out, ENTITY, `byte ${i}: only what does not matter, such as a version number`);
        } catch (e) {
          theError(e);
          failures.add(String(e));
        }
      }
      assert.equal(failures.size, 1);
      for (let n = 0; n < cms.length; n += 7) refused(() => openEnveloped(cms.subarray(0, n), key, id), `cut at ${n}`);
    }
  }
});

test('damaged key block: 40 tries each give the one error, the content step always runs', () => {
  const gcm = cmsOf(encryptEntity(ENTITY, [{ certDer: rsa.certDer, gcm: true, oaep: false }]));
  const cbc = cmsOf(encryptEntity(ENTITY, [{ certDer: rsa.certDer, gcm: false, oaep: false }]));
  let texts = 0;
  for (const cms of [gcm, cbc]) {
    const block = cms.indexOf(Buffer.from('04820100', 'hex')) + 4;
    for (let i = 0; i < 40; i++) {
      const bad = Buffer.from(cms);
      bad[block + 100 + i] = bad[block + 100 + i]! ^ 0x55;
      try { // CBC: a made-up key gives a valid padding once in 256 tries
        const out = openEnveloped(bad, rsa, idOf(rsa));
        assert.ok(cms === cbc && !out.includes('Content-Type'));
        texts++;
      } catch (e) { theError(e); }
    }
  }
  assert.ok(texts < 5);
  refused(() => openEnveloped(gcm, rsa2, idOf(rsa)), 'the key of somebody else');
  refused(() => openEnveloped(gcm, p256, idOf(rsa)), 'a key of another kind');
});

test('a content key of the wrong length fails like any other', () => {
  const cms = cmsOf(encryptEntity(ENTITY, [{ certDer: rsa.certDer, gcm: true, oaep: false }]));
  const block = cms.indexOf(Buffer.from('04820100', 'hex')) + 4;
  for (const length of [0, 16, 31, 33, 100]) {
    const wrapped = crypto.publicEncrypt({ key: new X509Certificate(rsa.certDer).publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, randomBytes(length));
    refused(() => openEnveloped(Buffer.concat([cms.subarray(0, block), wrapped, cms.subarray(block + 256)]), rsa, idOf(rsa)));
  }
});

test('hostile structures: the one error within the limits', () => {
  const one = cmsOf(encryptEntity(ENTITY, [{ certDer: rsa.certDer, gcm: true, oaep: true }]));
  const info = readTlv(one, 0);
  const part = (t: { start: number; end: number }) => one.subarray(t.start, t.end);
  const [version, recipients, ...rest] = info.children![1]!.children![0]!.children!;
  const withRecipients = (n: number): Buffer => cmsDer(0x30, part(info.children![0]!), cmsDer(0xa0, cmsDer(0x30, part(version!),
    cmsDer(0x31, ...Array.from({ length: n }, () => part(recipients!.children![0]!))), ...rest.map(part))));
  assert.equal(recipientIds(withRecipients(500)).length, 500);
  assert.deepEqual(openEnveloped(withRecipients(500), rsa, idOf(rsa)), ENTITY);
  let nested: Buffer = Buffer.from('0400', 'hex');
  for (let i = 0; i < 60; i++) nested = cmsDer(0x24, nested);
  const hostile: Record<string, Buffer> = {
    'too many recipients': withRecipients(501), '5000 recipients': withRecipients(5000), 'no recipient': withRecipients(0),
    'too many elements': cmsDer(0x30, Buffer.alloc(600_000, Buffer.from('0500', 'hex'))),
    'deep nesting': nested, 'endless opening': Buffer.alloc(100_000, Buffer.from('3080', 'hex')),
    empty: Buffer.alloc(0), noise: randomBytes(1000), 'length beyond the end': Buffer.from('3084ffffffff06', 'hex'),
    'signed data': cmsDer(0x30, Buffer.from('06092a864886f70d010702', 'hex'), cmsDer(0xa0, cmsDer(0x30))),
  };
  for (const [name, cms] of Object.entries(hostile)) {
    const t = performance.now();
    if (name !== 'no recipient') refused(() => recipientIds(cms), name);
    refused(() => openEnveloped(cms, rsa, idOf(rsa)), name);
    refused(() => unwrapSigned(cms), name);
    assert.ok(performance.now() - t < 2000, name);
  }
});

test('key derivation with user keying material: ECC-CMS-SharedInfo of RFC 5753 7.2', () => {
  const [secret, wrap, ukm] = [randomBytes(32), Buffer.from('300b060960864801650304012d', 'hex'), Buffer.from('aabbccdd', 'hex')];
  const kek = (info: string) => createHash('sha256').update(secret).update(Buffer.from([0, 0, 0, 1])).update(Buffer.from(info, 'hex')).digest();
  assert.deepEqual(cmsKek(secret, 'sha256', wrap, 32), kek(`3015${wrap.toString('hex')}a206040400000100`));
  assert.deepEqual(cmsKek(secret, 'sha256', wrap, 32, ukm), kek(`301d${wrap.toString('hex')}a0060404aabbccdda206040400000100`));
  assert.equal(cmsKek(secret, 'sha1', wrap, 32).length, 32);
});

test('user keying material and authenticated attributes, which openssl does not write', () => {
  const oid = (id: string) => Buffer.from(new ObjectIdentifier({ value: id }).toBER());
  const integer = (n: number) => cmsDer(0x02, Buffer.from([n]));
  const [contentKey, nonce, ukm] = [randomBytes(32), randomBytes(12), Buffer.from('party A')];
  const { publicKey } = new X509Certificate(p256.certDer);
  const ephemeral = crypto.createECDH('prime256v1');
  const point = ephemeral.generateKeys();
  const own = Buffer.concat(['x', 'y'].map((c) => Buffer.from(publicKey.export({ format: 'jwk' })[c as 'x']!, 'base64url')));
  const wrapAlgorithm = cmsDer(0x30, oid(CMS_OID.aes256Wrap));
  const kek = cmsKek(ephemeral.computeSecret(Buffer.concat([Buffer.from([4]), own])), 'sha256', wrapAlgorithm, 32, ukm);
  const wrap = createCipheriv('id-aes256-wrap', kek, Buffer.alloc(8, 0xa6));
  const recipient = cmsDer(0xa1, integer(3),
    cmsDer(0xa0, cmsDer(0xa1, cmsDer(0x30, oid(CMS_OID.ecPublicKey)), cmsDer(0x03, Buffer.from([0]), point))),
    cmsDer(0xa1, cmsDer(0x04, ukm)), cmsDer(0x30, oid('1.3.132.1.11.1'), wrapAlgorithm),
    cmsDer(0x30, cmsDer(0x30, cmsDer(0xa0, cmsDer(0x04, parseCert(p256.certDer)!.ski!)), cmsDer(0x04, wrap.update(contentKey), wrap.final()))));
  const attribute = cmsDer(0x30, oid(CMS_OID.contentType), cmsDer(0x31, oid(CMS_OID.data)));
  const cipher = createCipheriv('aes-256-gcm', contentKey, nonce).setAAD(cmsDer(0x31, attribute));
  const encrypted = Buffer.concat([cipher.update(ENTITY), cipher.final()]);
  const tag = cipher.getAuthTag();
  const withTag = (mac: Buffer) => cmsDer(0x30, oid(CMS_OID.authEnvelopedData), cmsDer(0xa0, cmsDer(0x30, integer(0), cmsDer(0x31, recipient),
    cmsDer(0x30, oid(CMS_OID.data), cmsDer(0x30, oid(CMS_OID.aes256Gcm), cmsDer(0x30, cmsDer(0x04, nonce), integer(mac.length))), cmsDer(0x80, encrypted)),
    cmsDer(0xa1, attribute), cmsDer(0x04, mac))));
  const cms = withTag(tag);
  assert.deepEqual(recipientIds(cms), [idOf(p256, 'ski')]);
  assert.deepEqual(open(cms, p256), ENTITY);
  assert.deepEqual(open(withTag(tag.subarray(0, 12)), p256), ENTITY);
  refused(() => open(withTag(tag.subarray(0, 8)), p256)); // correct, but short enough to be guessed
  for (const part of [ukm, attribute]) {
    const bad = Buffer.from(cms);
    const at = cms.indexOf(part) + part.length - 1;
    bad[at] = bad[at]! ^ 1;
    refused(() => open(bad, p256));
  }
});

test('opaque signed mail: what is shown is what was signed', () => {
  const signed = signEntity(ENTITY, rsa, [], new Date()).toString('latin1');
  const boundary = /boundary="(.+)"/.exec(signed)![1]!;
  const content = Buffer.from(signed.split(`--${boundary}\r\n`)[1]!.slice(0, -2), 'latin1');
  const detached = Buffer.from(signed.slice(signed.lastIndexOf('\r\n\r\n')).split('--')[0]!, 'base64');
  const [type, wrapped] = readTlv(detached, 0).children!;
  const parts = wrapped!.children![0]!.children!.map((t) => detached.subarray(t.start, t.end));
  const data = readTlv(parts[2]!, 0).children![0]!;
  const opaque = (...inside: Buffer[]): Buffer => cmsDer(0x30, detached.subarray(type!.start, type!.end), cmsDer(0xa0,
    cmsDer(0x30, parts[0]!, parts[1]!, cmsDer(0x30, parts[2]!.subarray(data.start, data.end), ...inside), ...parts.slice(3))));
  const text = (b: Buffer): Buffer => cmsDer(0x04, b);
  const [a, b, c] = [content.subarray(0, 5), content.subarray(5, 9), content.subarray(9)];
  for (const value of [text(content), cmsDer(0x24, text(a), text(b), text(c)), cmsDer(0x24, text(a), cmsDer(0x24, text(b), text(c))),
    Buffer.concat([Buffer.from([0x24, 0x80]), text(a), text(Buffer.concat([b, c])), Buffer.alloc(2)])]) {
    const cms = opaque(cmsDer(0xa0, value));
    assert.deepEqual([unwrapSigned(cms), verifySignedData(cms, null).ok], [content, true]);
  }
  const evil = text(Buffer.from('evil'));
  for (const inside of [[cmsDer(0xa0, text(content), evil)], [cmsDer(0xa0, evil, text(content))], [cmsDer(0xa0, text(content)), cmsDer(0xa0, evil)],
    [cmsDer(0xa1, text(content))], [text(content)], [cmsDer(0xa0, cmsDer(0x24, text(content), cmsDer(0x0c, evil)))], [cmsDer(0xa0, cmsDer(0x30, text(content)))], [cmsDer(0xa0)], []]) {
    refused(() => unwrapSigned(opaque(...inside)));
    assert.equal(verifySignedData(opaque(...inside), null).ok, false);
  }
});

test('self-test: this runtime hides wrong padding; one that does not is found and v1.5 is refused', async () => {
  assert.equal(rsaV15SelfTest(), true);
  const { privateDecrypt } = crypto;
  const v15 = cmsOf(encryptEntity(ENTITY, [{ certDer: rsa.certDer, gcm: true, oaep: false }]));
  const oaep = cmsOf(encryptEntity(ENTITY, [{ certDer: rsa.certDer, gcm: true, oaep: true }]));
  let calls = 0;
  const runtimes: Record<string, (o: { key: KeyObject; padding: number }, b: Buffer) => Buffer> = {
    'throws on wrong padding': (o, b) => {
      if (o.padding !== crypto.constants.RSA_PKCS1_PADDING) return privateDecrypt(o, b);
      calls++;
      const block = privateDecrypt({ ...o, padding: crypto.constants.RSA_NO_PADDING }, b);
      const end = block.indexOf(0, 2);
      if (block[1] !== 2 || end < 10) throw new Error('padding check failed');
      return block.subarray(end + 1);
    },
    'random value each time': (o, b) => (o.padding === crypto.constants.RSA_PKCS1_PADDING ? randomBytes(32) : privateDecrypt(o, b)),
    'refuses v1.5': (o, b) => { if (o.padding === crypto.constants.RSA_PKCS1_PADDING) throw new TypeError('no longer supported'); return privateDecrypt(o, b); },
  };
  for (const [name, runtime] of Object.entries(runtimes)) {
    const m = mock.method(crypto, 'privateDecrypt', runtime as never);
    syncBuiltinESMExports();
    try {
      const fresh = await import(`./cms-open.js?${encodeURIComponent(name)}`) as typeof import('./cms-open.js');
      assert.equal(fresh.rsaV15SelfTest(), false, name);
      calls = 0;
      assert.throws(() => fresh.openEnveloped(v15, rsa, idOf(rsa)), { code: 'failed' }, name);
      assert.equal(calls, 0, 'the key is not used');
      assert.deepEqual(fresh.openEnveloped(oaep, rsa, idOf(rsa)), ENTITY, 'OAEP still opens');
    } finally {
      m.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

// ── openssl ──────────────────────────────────────────────────────────────────

const BIN = process.env['OPENSSL_BIN'] ?? 'openssl';
const noOpenssl = /^OpenSSL [3-9]/.test(String(spawnSync(BIN, ['version']).stdout)) ? false : 'no openssl 3 or newer';

test('openssl: both directions', { skip: noOpenssl }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coremail-cms-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, data?: Buffer | string): Buffer => (data === undefined ? readFileSync(join(dir, name)) : (writeFileSync(join(dir, name), data), Buffer.from(data as string)));
  const ossl = (...args: string[]): Buffer => {
    const r = spawnSync(BIN, args, { cwd: dir, maxBuffer: 1 << 28 });
    assert.equal(r.status, 0, `openssl ${args.join(' ')}\n${r.stderr}`);
    return r.stdout;
  };
  ossl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '30', '-subj', '/CN=Test CA', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  const make = (name: string, serial: string, ...algorithm: string[]): OwnKey => {
    file(`${name}.ext`, `basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,${name.startsWith('rsa') ? 'keyEncipherment' : 'keyAgreement'}\nextendedKeyUsage=emailProtection\nsubjectAltName=email:${A}\nsubjectKeyIdentifier=hash\n`);
    ossl('genpkey', ...algorithm, '-out', `${name}.key`);
    ossl('req', '-new', '-key', `${name}.key`, '-subj', `/CN=${name}`, '-out', `${name}.csr`);
    ossl('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', serial, '-days', '20', '-extfile', `${name}.ext`, '-out', `${name}.pem`);
    return ownKey({ certDer: new X509Certificate(file(`${name}.pem`)).raw, privateKey: createPrivateKey(file(`${name}.key`)) });
  };
  // the first serial number needs a leading zero byte
  const keys: Record<string, OwnKey> = {
    rsa: make('rsa', '0xF0E1D2C3B4A5968778695A4B3C2D1E0F', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072'),
    rsa2: make('rsa2', '0x01', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048'),
    p256: make('p256', '0x02', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256'),
    p384: make('p384', '0x80', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-384'),
  };
  const ca = new X509Certificate(file('ca.pem'));
  const names = Object.keys(keys);
  const message = Buffer.concat([ENTITY, Buffer.from(randomBytes(3000).toString('base64').replace(/.{76}/g, '$&\r\n'))]);
  file('msg', message);

  await t.test('opens what we encrypt', () => {
    for (const gcm of [true, false]) {
      for (const oaep of [true, false]) {
        const recipients = names.map((n) => ({ certDer: keys[n]!.certDer, gcm, oaep }));
        const entity = encryptEntity(message, recipients);
        file('own.der', cmsOf(entity));
        file('own.eml', Buffer.concat([Buffer.from('From: a@x\r\nMIME-Version: 1.0\r\n'), entity]));
        for (const n of names) {
          assert.deepEqual(ossl('cms', '-decrypt', '-binary', '-inform', 'DER', '-in', 'own.der', '-recip', `${n}.pem`, '-inkey', `${n}.key`), message, `${n} ${gcm} ${oaep}`);
          assert.deepEqual(open(cmsOf(entity), keys[n]!), message);
        }
        assert.deepEqual(ossl('cms', '-decrypt', '-binary', '-in', 'own.eml', '-recip', 'rsa.pem', '-inkey', 'rsa.key'), message, 'from the mail');
      }
    }
  });

  await t.test('we open what it encrypts', () => {
    const oaep = (digest?: string, mask = digest) => ['-keyopt', 'rsa_padding_mode:oaep', ...(digest ? ['-keyopt', `rsa_oaep_md:${digest}`, '-keyopt', `rsa_mgf1_md:${mask}`] : [])];
    const kdf = (digest: string) => ['-keyopt', `ecdh_kdf_md:${digest}`];
    const cases: Array<[string, string[]]> = [];
    for (const c of ['aes-128-cbc', 'aes-192-cbc', 'aes-256-cbc', 'des-ede3-cbc', 'aes-128-gcm', 'aes-192-gcm', 'aes-256-gcm']) {
      for (const n of ['rsa', 'p256']) if (c !== 'des-ede3-cbc' || n === 'rsa') cases.push([n, [`-${c}`, '-recip', `${n}.pem`]]);
    }
    for (const c of ['-aes-256-gcm', '-aes-256-cbc']) {
      for (const o of [oaep(), oaep('sha256'), oaep('sha256', 'sha1'), oaep('sha1', 'sha256')]) cases.push(['rsa', [c, '-recip', 'rsa.pem', ...o]]);
      for (const n of ['p256', 'p384']) for (const d of ['sha1', 'sha224', 'sha256', 'sha384', 'sha512']) cases.push([n, [c, '-recip', `${n}.pem`, ...kdf(d)]]);
      for (const n of names) {
        cases.push([n, [c, ...names.flatMap((r) => ['-recip', `${r}.pem`])]], [n, [c, '-stream', ...names.flatMap((r) => ['-recip', `${r}.pem`])]],
          [n, [c, '-keyid', ...names.flatMap((r) => ['-recip', `${r}.pem`, '-keyid'])]]);
      }
    }
    for (const [n, args] of cases) {
      ossl('cms', '-encrypt', '-binary', '-in', 'msg', '-outform', 'DER', '-out', 'theirs.der', ...args);
      const cms = file('theirs.der');
      assert.deepEqual(open(cms, keys[n]!), message, args.join(' '));
      if (args.includes('rsa_mgf1_md:sha1')) { // our own padding check
        for (let i = 0; i < 40; i++) {
          const bad = Buffer.from(cms);
          const at = bad.indexOf(Buffer.from('04820180', 'hex')) + 4 + i;
          bad[at] = bad[at]! ^ 0x55;
          refused(() => open(bad, keys[n]!));
        }
      }
    }
  });

  await t.test('verifies what we sign, and we what it signs', async () => {
    const anchors = { roots: [ca] };
    const raw = Buffer.concat([lines(...HEAD, ''), message]);
    for (const n of names) {
      const signed = signMessage(raw, keys[n]!, [ca.raw]);
      file('signed.eml', signed);
      assert.ok(ossl('cms', '-verify', '-in', 'signed.eml', '-CAfile', 'ca.pem', '-purpose', 'smimesign', '-signer', 'signer.pem').length > 0);
      assert.deepEqual(new X509Certificate(file('signer.pem')).raw, keys[n]!.certDer);
      const v = await verifyIncomingSmime(signed, anchors);
      assert.deepEqual([v.status, v.signerName, v.detail], ['trusted', n, undefined]);

      ossl('cms', '-sign', '-binary', '-in', 'msg', '-signer', `${n}.pem`, '-inkey', `${n}.key`, '-crlfeol', '-out', 'theirs.eml');
      ossl('cms', '-encrypt', '-binary', '-aes-256-gcm', '-in', 'theirs.eml', '-outform', 'DER', '-recip', 'p256.pem', '-out', 'theirs.der');
      const opened = replaceEntity(raw, open(file('theirs.der'), keys['p256']!));
      assert.equal((await verifyIncomingSmime(opened, anchors)).status, 'trusted', 'signed and encrypted by openssl');

      file('own.der', cmsOf(encryptEntity(signEntity(message, keys[n]!, [], new Date()), [{ certDer: keys['rsa']!.certDer, gcm: true, oaep: true }])));
      ossl('cms', '-decrypt', '-binary', '-inform', 'DER', '-in', 'own.der', '-recip', 'rsa.pem', '-inkey', 'rsa.key', '-out', 'inner.eml');
      ossl('cms', '-verify', '-in', 'inner.eml', '-CAfile', 'ca.pem', '-purpose', 'smimesign', '-out', 'content');
    }
  });

  await t.test('content of opaque signed mail', () => {
    for (const extra of [[], ['-stream'], ['-econtent_type', 'pkcs7-data']]) {
      ossl('cms', '-sign', '-binary', '-nodetach', '-in', 'msg', '-signer', 'rsa.pem', '-inkey', 'rsa.key', '-outform', 'DER', '-out', 'opaque.der', ...extra);
      assert.deepEqual(unwrapSigned(file('opaque.der')), message);
    }
    ossl('cms', '-sign', '-binary', '-in', 'msg', '-signer', 'rsa.pem', '-inkey', 'rsa.key', '-outform', 'DER', '-out', 'detached.der');
    refused(() => unwrapSigned(file('detached.der')), 'nothing inside');
    refused(() => recipientIds(file('opaque.der')));
  });
});
