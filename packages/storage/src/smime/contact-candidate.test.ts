/**
 * Certificates of people outside from a signed mail or a file (contact-candidate.ts).
 * Run: node --import tsx --test src/smime/contact-candidate.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as cryptoSign, X509Certificate, type KeyObject } from 'node:crypto';
import { NO_OPENSSL, withOpenssl } from '../test-support/openssl.js';
import { newTestKey, testCertificate, type TestCert } from '../test-support/smime-cert.js';

process.env['DATABASE_URL'] = 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] = 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] = 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
// no smimeKey: the certificates of this server must not be asked for
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const { candidateFromSignedMessage, candidatesFromFile } = await import('./contact-candidate.js');
const { parseCert } = await import('./cms-verify.js');
const { verifyIncomingSmime } = await import('./verify.js');

const DAY = 86_400_000;
const EVE = 'eve@out.example';
const KU = { sign: 1, encrypt: 4, agree: 16 }; // x509.KeyUsageFlags
const fp = (c: TestCert) => new X509Certificate(c.certDer).fingerprint256.replaceAll(':', '').toLowerCase();
const ec = (namedCurve: string): KeyObject => generateKeyPairSync('ec', { namedCurve }).privateKey;
const key = newTestKey();
const issuer = testCertificate({ cn: 'Issuer', ca: true });
const make = (o: Parameters<typeof testCertificate>[0] = {}) => testCertificate({ cn: 'Eve', addresses: [EVE], privateKey: key, ...o });

// ── a signed mail with chosen signed attributes ──────────────────────────────
const tlv = (tag: number, ...content: Buffer[]): Buffer => {
  const c = Buffer.concat(content);
  const n = c.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : [tag, 0x83, n >> 16, (n >> 8) & 255, n & 255]), c]);
};
const hex = (s: string) => Buffer.from(s, 'hex');
const OID = {
  data: hex('06092a864886f70d010701'), signedData: hex('06092a864886f70d010702'), contentType: hex('06092a864886f70d010903'), messageDigest: hex('06092a864886f70d010904'),
  capabilities: hex('06092a864886f70d01090f'), preference: hex('060b2a864886f70d010910020b'), vendorPreference: hex('06092b0601040182371004'),
  sha1: hex('06052b0e03021a'), sha256: hex('0609608648016503040201'), mgf1: hex('06092a864886f70d010108'), label: hex('06092a864886f70d010109'),
  oaep: hex('06092a864886f70d010107'), gcm: hex('060960864801650304012e'), rsa: hex('06092a864886f70d010101'),
};
const attr = (oid: Buffer, ...values: Buffer[]) => tlv(0x30, oid, tlv(0x31, ...values));
const nameOf = (c: TestCert): Buffer[] => {
  const { issuerDer, serialHex } = parseCert(c.certDer)!;
  return [issuerDer, tlv(2, hex(serialHex))];
};
const keyId = (c: TestCert) => parseCert(c.certDer)!.ski!;

const PART = 'Content-Type: text/plain\r\n\r\nhello';
function mail(signer: TestCert, o: { attributes?: Buffer[]; unsigned?: Buffer[]; certs?: TestCert[]; from?: string; shown?: string } = {}): Buffer {
  const attributes = [attr(OID.contentType, OID.data), attr(OID.messageDigest, tlv(4, createHash('sha256').update(PART).digest())), ...(o.attributes ?? [])];
  const signature = cryptoSign('sha256', tlv(0x31, ...attributes), signer.privateKey);
  const algorithm = signer.privateKey.asymmetricKeyType === 'ec' ? hex('06082a8648ce3d040302') : OID.rsa;
  const info = tlv(0x30, hex('020101'), tlv(0x30, ...nameOf(signer)), tlv(0x30, OID.sha256), tlv(0xa0, ...attributes), tlv(0x30, algorithm), tlv(4, signature),
    ...(o.unsigned ? [tlv(0xa1, ...o.unsigned)] : []));
  const cms = p7([signer, ...(o.certs ?? [])], info);
  return Buffer.from([`From: ${o.from ?? EVE}`, 'MIME-Version: 1.0', 'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary=B', '',
    '--B', o.shown ?? PART, '--B', 'Content-Type: application/pkcs7-signature; name="smime.p7s"', 'Content-Transfer-Encoding: base64', '',
    cms.toString('base64').replace(/.{76}/g, '$&\r\n'), '--B--', ''].join('\r\n'), 'latin1');
}
const p7 = (certs: TestCert[], ...signers: Buffer[]): Buffer => tlv(0x30, OID.signedData, tlv(0xa0, tlv(0x30, hex('020101'), tlv(0x31, tlv(0x30, OID.sha256)), tlv(0x30, OID.data),
  tlv(0xa0, ...certs.map((c) => c.certDer)), tlv(0x31, ...signers))));

test('from a mail: any issuer, the certificate that signed, no question about certificates of this server', async () => {
  for (const cert of [make(), make({ issuer })]) {
    const raw = mail(cert);
    const v = await verifyIncomingSmime(raw, { ownCertificate: async () => null });
    assert.deepEqual([v.status, v.reason], ['valid-untrusted', 'untrusted-issuer'], v.detail);
    const c = (await candidateFromSignedMessage(raw))!;
    assert.deepEqual([c.fingerprint, c.signFingerprint, c.addresses, c.subjectName, c.selfSigned, c.capabilities, c.problem], [fp(cert), fp(cert), [EVE], 'Eve', c.issuerName === 'Eve', [], null]);
    assert.ok(c.certDer.equals(cert.certDer));
  }
  assert.equal((await candidateFromSignedMessage(mail(make({ issuer }))))!.issuerName, 'Issuer');
  const curve = make({ privateKey: ec('prime256v1'), keyUsage: KU.sign | KU.agree });
  assert.equal((await candidateFromSignedMessage(mail(curve)))!.problem, null);
});

test('from a mail: nothing without a correct signature over what is shown', async () => {
  const cert = make();
  const good = mail(cert).toString('latin1');
  for (const [name, raw] of Object.entries({
    altered: mail(cert, { shown: PART.replace('hello', 'hallo') }),
    'another part': Buffer.from(good.replace('--B--', '--B\r\nContent-Type: text/plain\r\n\r\nUNSIGNED\r\n--B--'), 'latin1'),
    'another key': mail({ certDer: cert.certDer, privateKey: newTestKey() }),
    'not signed': Buffer.from('From: eve@out.example\r\n\r\nhello'),
    empty: Buffer.alloc(0),
  })) assert.equal(await candidateFromSignedMessage(raw), null, name);
});

test('the certificate for encryption: preference, else the signer, else the only other one of the address', async () => {
  const signs = make({ keyUsage: KU.sign, issuer });
  const encrypts = make({ keyUsage: KU.encrypt, issuer, privateKey: newTestKey() });
  const both = make({ issuer });
  const chosen = async (signer: TestCert, attributes: Buffer[], certs: TestCert[] = [encrypts], o: { from?: string; unsigned?: Buffer[] } = {}) => {
    const c = (await candidateFromSignedMessage(mail(signer, { attributes, certs: [...certs, issuer], ...o })))!;
    assert.equal(c.signFingerprint, fp(signer));
    return [c.fingerprint, c.problem];
  };
  const wanted = [fp(encrypts), null];
  for (const [name, a] of Object.entries({
    'issuer and serial': attr(OID.preference, tlv(0xa0, ...nameOf(encrypts))),
    'recipient key id': attr(OID.preference, tlv(0xa1, tlv(4, keyId(encrypts)))),
    'subject key id': attr(OID.preference, tlv(0x82, keyId(encrypts))),
    'vendor attribute': attr(OID.vendorPreference, tlv(0x30, ...nameOf(encrypts))),
  })) assert.deepEqual(await chosen(both, [a]), wanted, name);

  const preference = (c: TestCert) => attr(OID.preference, tlv(0xa0, ...nameOf(c)));
  const signer = [fp(both), null];
  assert.deepEqual(await chosen(both, []), signer, 'no preference');
  assert.deepEqual(await chosen(both, [preference(encrypts)], []), signer, 'not in the message');
  assert.deepEqual(await chosen(both, [preference(encrypts), preference(encrypts)]), signer, 'twice');
  assert.deepEqual(await chosen(both, [], [encrypts], { unsigned: [preference(encrypts)] }), signer, 'an unsigned attribute');
  assert.deepEqual(await chosen(both, [preference(signs)], [signs]), signer, 'one that cannot encrypt');
  const foreign = make({ addresses: ['mallory@evil.example'], issuer, privateKey: newTestKey() });
  assert.deepEqual(await chosen(both, [preference(foreign)], [foreign]), signer, 'another address');
  const nameless = make({ addresses: [], issuer, privateKey: newTestKey() });
  assert.deepEqual(await chosen(both, [preference(nameless)], [nameless]), [fp(nameless), null], 'no address');
  // the certificates of the message are not signed: a second one under the same key identifier
  const twins = [encrypts, testCertificate({ addresses: [EVE], privateKey: encrypts.privateKey, issuer })];
  assert.deepEqual(await chosen(both, [attr(OID.preference, tlv(0x82, keyId(encrypts)))], twins), signer, 'ambiguous');

  assert.deepEqual(await chosen(signs, []), wanted, 'the only other one');
  assert.deepEqual(await chosen(signs, [], [encrypts, foreign, nameless]), wanted, 'others of nobody or somebody else do not count');
  assert.deepEqual(await chosen(signs, [], twins), [fp(signs), 'sign-only'], 'two others');
  assert.deepEqual(await chosen(signs, [], []), [fp(signs), 'sign-only'], 'none');
  // a mailing list rewrote From: the address of the signer's certificate counts
  assert.deepEqual(await chosen(signs, [], [encrypts], { from: 'list@lists.example' }), wanted);
});

test('announced algorithms: only signed, RSA-OAEP only with SHA-256', async () => {
  const cert = make();
  const announced = async (...caps: Buffer[]) => (await candidateFromSignedMessage(mail(cert, { attributes: [attr(OID.capabilities, tlv(0x30, ...caps))] })))!.capabilities;
  const oaep = (hash: Buffer, mask: Buffer, ...more: Buffer[]) => tlv(0x30, OID.oaep, tlv(0x30, tlv(0xa0, tlv(0x30, hash)), tlv(0xa1, tlv(0x30, OID.mgf1, tlv(0x30, mask))), ...more));
  const label = (text: string) => tlv(0xa2, tlv(0x30, OID.label, tlv(4, Buffer.from(text))));
  const GCM = '2.16.840.1.101.3.4.1.46', OAEP = '1.2.840.113549.1.1.7';
  const gcm = tlv(0x30, OID.gcm);
  assert.deepEqual(await announced(gcm, oaep(OID.sha256, OID.sha256), gcm), [GCM, OAEP]);
  assert.deepEqual(await announced(oaep(OID.sha256, OID.sha256, label(''))), [OAEP]);
  for (const [name, cap] of Object.entries({
    'no parameters': tlv(0x30, OID.oaep), 'defaults (SHA-1)': tlv(0x30, OID.oaep, tlv(0x30)), 'SHA-1': oaep(OID.sha1, OID.sha1),
    'mask with SHA-1': oaep(OID.sha256, OID.sha1), 'hash only': tlv(0x30, OID.oaep, tlv(0x30, tlv(0xa0, tlv(0x30, OID.sha256)))), 'a label': oaep(OID.sha256, OID.sha256, label('x')),
  })) assert.deepEqual(await announced(gcm, cap), [GCM], name);
  assert.equal((await announced(...Array.from({ length: 5000 }, (_, i) => tlv(0x30, tlv(6, Buffer.from([0x2a, 0x80 | (i >> 7), i & 127])))))).length, 64);
  assert.deepEqual(await announced(gcm, tlv(0x30, tlv(6, Buffer.alloc(100, 1)))), [], 'an unreadable identifier: nothing, but the certificate stays');
  assert.deepEqual((await candidateFromSignedMessage(mail(cert, { unsigned: [attr(OID.capabilities, tlv(0x30, gcm))] })))!.capabilities, []);
});

test('problems', () => {
  const of = (o: Parameters<typeof testCertificate>[0]) => candidatesFromFile(make({ issuer, ...o }).certDer).map((c) => c.problem);
  const at = (d: number) => new Date(Date.now() + d * DAY);
  const usable: Array<Parameters<typeof testCertificate>[0]> = [{}, { keyUsage: null, eku: null }, { eku: ['2.5.29.37.0'] }, { privateKey: ec('prime256v1'), keyUsage: KU.agree }, { privateKey: ec('secp384r1'), keyUsage: null }];
  for (const o of usable) assert.deepEqual(of(o), [null]);
  assert.deepEqual(of({ from: at(-9), to: at(-1) }), ['expired']);
  assert.deepEqual(of({ from: at(1) }), ['not-yet-valid']);
  assert.deepEqual(of({ keyUsage: KU.sign }), ['sign-only']);
  assert.deepEqual(of({ privateKey: ec('prime256v1'), keyUsage: KU.sign | KU.encrypt }), ['sign-only'], 'an EC key agrees on a key');
  assert.deepEqual(of({ eku: ['1.3.6.1.5.5.7.3.1'] }), ['not-for-email'], 'TLS only');
  assert.deepEqual(of({ privateKey: generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey }), ['weak']);
  for (const privateKey of [ec('secp521r1'), ec('secp256k1'), generateKeyPairSync('ed25519').privateKey, generateKeyPairSync('rsa-pss', { modulusLength: 2048 }).privateKey]) {
    assert.deepEqual(of({ privateKey }), ['unsupported-key'], privateKey.asymmetricKeyType);
  }
  assert.deepEqual(of({ keyUsage: KU.sign, from: at(-9), to: at(-1) }), ['sign-only'], 'the lasting reason');
});

test('from a file: DER, PEM, .p7b; limits', () => {
  const pem = (c: Buffer, label = 'CERTIFICATE') => `-----BEGIN ${label}-----\r\n${c.toString('base64').replace(/.{64}/g, '$&\r\n')}\r\n-----END ${label}-----\r\n`;
  const [a, b] = [make({ issuer }), make({ addresses: ['bob@out.example'], issuer })];
  const read = (file: string | Buffer) => candidatesFromFile(Buffer.from(file)).map((c) => c.fingerprint);
  assert.deepEqual(read(a.certDer), [fp(a)]);
  assert.deepEqual(read(`subject=Eve\r\n${pem(a.certDer)}${pem(b.certDer)}${pem(a.certDer)}`), [fp(a), fp(b)], 'each once');
  assert.deepEqual(read(p7([a, b, issuer])), [fp(a), fp(b)], 'the authority is not a contact');
  assert.deepEqual(read(pem(p7([a]), 'PKCS7')), [fp(a)]);
  const [c] = candidatesFromFile(a.certDer);
  assert.deepEqual([c!.signFingerprint, c!.capabilities, c!.addresses, c!.issuerName, c!.selfSigned], ['', [], [EVE], 'Issuer', false]);
  // self-made certificates often call themselves an authority
  const self = make({ ca: true });
  assert.deepEqual(candidatesFromFile(self.certDer).map((x) => [x.fingerprint, x.selfSigned, x.problem]), [[fp(self), true, null]]);

  for (const bad of ['', 'hello', '-----BEGIN CERTIFICATE-----\n!!!\n-----END CERTIFICATE-----', pem(Buffer.from('3003020101', 'hex')), pem(newTestKey().export({ type: 'pkcs8', format: 'der' }), 'PRIVATE KEY'), hex('308006092a864886f70d010702a080')]) {
    assert.deepEqual(read(bad), [], bad.toString().slice(0, 40));
  }
  assert.deepEqual(read(Buffer.concat([a.certDer, Buffer.alloc(64 * 1024)])), [], 'too large');
  const many = Array.from({ length: 12 }, () => make({ issuer }));
  assert.equal(read(p7(many)).length, 10);
});

test('text of the certificate is only text', () => {
  const [c] = candidatesFromFile(make({ cn: ` Eve\u202e\u200b\u0000\r\n\u2028 <ceo@own.example> ${'x'.repeat(1000)}\ud83d\ude00`, addresses: ['Eve@M\u00fcller.example', 'EVE@xn--mller-kva.example', 'a b@x.example', 'x'.repeat(400) + '@x.example'] }).certDer);
  assert.match(c!.subjectName, /^Eve <ceo@own\.example> x+$/);
  assert.equal(c!.subjectName.length, 200);
  assert.deepEqual(c!.addresses, ['eve@xn--mller-kva.example'], 'rfc822Name is ASCII: one spelling, nothing that is no address');
  assert.deepEqual(candidatesFromFile(make({ cn: 'x emailAddress=ceo@own.example', addresses: [] }).certDer)[0]!.addresses, []);
});

test('crafted input: bounded work', async () => {
  const cert = make();
  const nest = (n: number) => Buffer.concat([Buffer.alloc(2 * n, hex('3080')), Buffer.alloc(2 * n)]);
  const files: Record<string, Buffer> = {
    nesting: nest(16_000), 'p7b of small elements': tlv(0x30, OID.signedData, tlv(0xa0, tlv(0x30, hex('0201013100'), tlv(0x30, OID.data), tlv(0xa0, Buffer.alloc(60_000, hex('3000')))))),
    'PEM headers': Buffer.from('-----BEGIN CERTIFICATE-----'.repeat(2400)), 'names': make({ addresses: Array.from({ length: 2500 }, (_, i) => `a${i}@x.example`) }).certDer,
  };
  for (const [name, file] of Object.entries(files)) {
    assert.ok(file.length <= 64 * 1024, name);
    const start = performance.now();
    const found = candidatesFromFile(file);
    assert.ok(performance.now() - start < 1000, name);
    assert.equal(found.length, name === 'names' ? 1 : 0, name);
    if (found[0]) assert.equal(found[0].addresses.length, 500);
  }
  const start = performance.now();
  await candidateFromSignedMessage(mail(cert, { certs: Array.from({ length: 31 }, () => make({ issuer })), attributes: [attr(OID.preference, tlv(0xa0, ...nameOf(cert)))] }));
  assert.ok(performance.now() - start < 1000);
});

test('openssl: a self-made certificate, its signed mail and a .p7b', { skip: NO_OPENSSL }, () => withOpenssl(async (o) => {
  o.write('part', PART);
  o.write('cnf', '[req]\ndistinguished_name=d\nprompt=no\nx509_extensions=e\n[d]\nCN=Eve\nemailAddress=other@out.example\n[e]\nsubjectAltName=email:eve@out.example\n');
  for (const args of [
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '30', '-config', 'cnf'],
    ['cms', '-sign', '-binary', '-in', 'part', '-signer', 'c.pem', '-inkey', 'k.pem', '-outform', 'DER', '-out', 'sig'],
    ['cms', '-sign', '-binary', '-nodetach', '-stream', '-in', 'part', '-signer', 'c.pem', '-inkey', 'k.pem', '-outform', 'DER', '-out', 'opaque'],
    ['crl2pkcs7', '-nocrl', '-certfile', 'c.pem', '-out', 'c.p7b'],
  ]) { const r = o.run(...args); assert.ok(r.ok, r.output); }
  const b64 = (name: string) => o.read(name).toString('base64').replace(/.{76}/g, '$&\r\n');
  const head = `From: Eve <${EVE}>\r\nMIME-Version: 1.0\r\n`;
  const detached = Buffer.from(`${head}Content-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary=B\r\n\r\n--B\r\n${PART}\r\n--B\r\nContent-Type: application/pkcs7-signature; name="smime.p7s"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64('sig')}\r\n--B--\r\n`);
  const opaque = Buffer.from(`${head}Content-Type: application/pkcs7-mime; smime-type=signed-data; name="smime.p7m"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64('opaque')}\r\n`);
  const [file] = candidatesFromFile(o.read('c.pem'));
  assert.deepEqual(candidatesFromFile(o.read('c.p7b')), [file]);
  assert.deepEqual([file!.addresses, file!.subjectName, file!.selfSigned, file!.problem], [[EVE], 'Eve, other@out.example', true, null]);
  for (const raw of [detached, opaque]) {
    const c = (await candidateFromSignedMessage(raw))!;
    assert.deepEqual([c.fingerprint, c.signFingerprint, c.problem], [file!.fingerprint, file!.fingerprint, null]);
    assert.ok(c.capabilities.includes('2.16.840.1.101.3.4.1.42'), 'AES-256-CBC');
  }
}));
