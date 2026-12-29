/**
 * The organisation mail CA (ca.ts). openssl judges the certificates and the revocation list.
 * Run: node --import tsx --test src/smime/ca.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, X509Certificate } from 'node:crypto';
import { AsnConvert } from '@peculiar/asn1-schema';
import * as x509 from '@peculiar/asn1-x509';
import { newTestKey, testCertificate } from '../test-support/smime-cert.js';
import { createSmimeFake } from '../test-support/smime-fake.js';
import { NO_OPENSSL, withOpenssl, type OpensslDir } from '../test-support/openssl.js';

process.env['DATABASE_URL'] = 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] = 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] = 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
delete process.env['MFA_ENCRYPTION_KEY'];
(globalThis as Record<string, unknown>)['__prisma'] = createSmimeFake();

const { prisma } = await import('../prisma/index.js');
const { addressesCovered, buildCrl, generateCaCertificate, issueCertificate, loadMailCa } = await import('./ca.js');
const { parseCert } = await import('./cms-verify.js');
const { sealSmimeKey, smimeCaAad } = await import('./key-crypto.js');
type MailCa = import('./ca.js').MailCa;

const DAY = 86_400_000;
const inDays = (n: number): Date => new Date(Date.now() + n * DAY);
const code = (expected: string) => (err: unknown) => (err as { code?: string }).code === expected;
const pem = (der: Buffer): string => new X509Certificate(der).toString();
const serial = (der: Buffer): string => new X509Certificate(der).serialNumber;

const caKey = newTestKey(); // 2048 bits: the tests issue many certificates
const newCa = async (domains: string[], name = 'Prüf GmbH'): Promise<MailCa> => ({ ...await generateCaCertificate({ name, domains, key: caKey }), previous: [] });
const issue = (ca: MailCa, addresses: string[], o: { displayName?: string; organisation?: string; days?: number } = {}) =>
  issueCertificate(ca, { addresses, displayName: 'Ärger', organisation: 'Prüf GmbH', crlUrl: 'http://mail.bücher.example/pki/mail-ca.crl', ...o });

const ca = await newCa(['Example.com', 'bücher.example', 'example.com']);
const mailbox = await issue(ca, ['A@Example.com', 'b@bücher.example', 'a@example.com']);

test('a new CA: RSA-4096, ten years, made without blocking the process', async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  const { certDer, privateKey } = await generateCaCertificate({ name: 'Firma', domains: ['example.com'] });
  clearInterval(timer);
  assert.ok(ticks > 1);
  const cert = new X509Certificate(certDer);
  assert.equal(cert.publicKey.asymmetricKeyDetails?.modulusLength, 4096);
  assert.ok(cert.ca && cert.checkPrivateKey(privateKey) && cert.verify(cert.publicKey));
  assert.equal(cert.subject, 'CN=Firma Mail CA\nO=Firma');
  assert.equal(new Date(cert.validTo).getUTCFullYear(), new Date().getUTCFullYear() + 10);
});

test('CA certificate: limited to the hosted domains', async () => {
  const { extensions } = AsnConvert.parse(ca.certDer, x509.Certificate).tbsCertificate;
  assert.deepEqual([...extensions!].filter((e) => e.critical).map((e) => e.extnID).sort(), [x509.id_ce_basicConstraints, x509.id_ce_keyUsage, x509.id_ce_nameConstraints].sort());
  const names = AsnConvert.parse(extensions!.find((e) => e.extnID === x509.id_ce_nameConstraints)!.extnValue, x509.NameConstraints);
  assert.deepEqual([...names.permittedSubtrees!].map((s) => s.base.rfc822Name), ['example.com', 'xn--bcher-kva.example']);
  // every host name, IPv4 and IPv6 address
  assert.equal(names.excludedSubtrees!.length, 3);
  assert.equal(names.excludedSubtrees![0]!.base.dNSName, '');
  for (const bytes of [8, 32]) assert.ok(ca.certDer.includes(Buffer.concat([Buffer.from([0x30, bytes + 2, 0x87, bytes]), Buffer.alloc(bytes)])));
  for (const domains of [[], ['.example.com'], ['a@example.com'], ['example.com', ''], ['exa mple.com']]) await assert.rejects(newCa(domains), code('domains'));
});

test('mailbox certificate: addresses, purpose, names', async () => {
  const info = parseCert(mailbox.certDer)!;
  assert.deepEqual(info.emails, ['a@example.com', 'b@xn--bcher-kva.example']);
  assert.deepEqual([info.commonName, info.ca, info.weak, info.unchecked, info.keyUsage, info.eku], ['Ärger', false, false, null, 0xa0, ['1.3.6.1.5.5.7.3.4']]);
  assert.equal(info.x509.publicKey.asymmetricKeyDetails?.modulusLength, 3072);
  assert.ok(info.x509.checkPrivateKey(mailbox.privateKey) && info.x509.verify(createPublicKey(caKey)) && info.x509.checkIssued(new X509Certificate(ca.certDer)));
  assert.equal(Math.round((info.notAfter.getTime() - Date.now()) / DAY), 730);
  assert.ok(mailbox.certDer.includes('http://mail.xn--bcher-kva.example/pki/mail-ca.crl'));

  for (const addresses of [[], ['a@other.example'], ['a@example.com', 'a@sub.example.com'], ['jörg@example.com']]) {
    await assert.rejects(issue(ca, addresses), code('addresses'));
  }
});

test('a mailbox certificate does not outlive the CA', async () => {
  const short = { ...await generateCaCertificate({ name: 'x', domains: ['example.com'], years: 1, key: caKey }), previous: [] };
  assert.equal(new X509Certificate((await issue(short, ['a@example.com'])).certDer).validTo, new X509Certificate(short.certDer).validTo);
  const over = { ...await generateCaCertificate({ name: 'x', domains: ['example.com'], years: 0, key: caKey }), previous: [] };
  await assert.rejects(issue(over, ['a@example.com']), code('expired'));
});

test('addresses covered by the CA', () => {
  assert.deepEqual(addressesCovered(['A@example.com', 'a@EXAMPLE.com', 'b@bücher.example', 'jörg@example.com', 'a@sub.example.com', 'a@ample.com', 'nobody', '"a b"@example.com'], ['example.com', 'xn--bcher-kva.example']), {
    covered: ['a@example.com', 'b@xn--bcher-kva.example'],
    left: ['jörg@example.com', 'a@sub.example.com', 'a@ample.com', 'nobody', '"a b"@example.com'],
  });
});

test('CRL: content; a malformed serial number is an error, not a missing entry', () => {
  const at = new Date('2026-05-04T03:02:01Z');
  const list = AsnConvert.parse(buildCrl(ca, [{ serialHex: serial(mailbox.certDer), revokedAt: at }], 300, inDays(30)), x509.CertificateList).tbsCertList;
  assert.deepEqual(list.revokedCertificates!.map((r) => [Buffer.from(r.userCertificate).toString('hex').toUpperCase(), r.revocationDate.getTime()]), [[serial(mailbox.certDer), at]]);
  const number = [...list.crlExtensions!].find((e) => e.extnID === x509.id_ce_cRLNumber)!;
  assert.equal(Buffer.from(number.extnValue.buffer).toString('hex'), '0202012c');
  assert.equal(AsnConvert.parse(buildCrl(ca, [], 1, inDays(30)), x509.CertificateList).tbsCertList.revokedCertificates, undefined);
  for (const serialHex of ['', '1', '01:02', '0x01', 'ff']) assert.throws(() => buildCrl(ca, [{ serialHex, revokedAt: at }], 1, inDays(30)), code('serial'));
});

test('loadMailCa: none, stored, key of another certificate', async () => {
  assert.equal(await loadMailCa(), null);
  const pkcs8 = caKey.export({ type: 'pkcs8', format: 'der' });
  const renewed = await newCa(['example.com', 'new.example']);
  const data = { caCertPem: pem(renewed.certDer), caPreviousPem: [pem(ca.certDer)], caKeyEnc: sealSmimeKey(pkcs8, smimeCaAad(renewed.certDer), 'ca') };
  await prisma.smimeOrg.create({ data: { id: 'singleton', ...data } });
  const loaded = (await loadMailCa())!;
  assert.ok(loaded.certDer.equals(renewed.certDer) && loaded.previous[0]!.equals(ca.certDer) && loaded.privateKey.equals(caKey));
  await prisma.smimeOrg.updateMany({ data: { caCertPem: pem(ca.certDer) } });
  await assert.rejects(loadMailCa(), code('malformed'));
});

test('openssl accepts certificates and CRL, and enforces the limits', { skip: NO_OPENSSL }, () => withOpenssl(async (o: OpensslDir) => {
  const verify = (caCert: Buffer, cert: Buffer, crl?: Buffer): string => {
    o.write('ca.pem', pem(caCert));
    o.write('cert.pem', pem(cert));
    if (crl) {
      o.write('crl.der', crl);
      assert.ok(o.run('crl', '-inform', 'DER', '-in', 'crl.der', '-out', 'crl.pem').ok);
    }
    const r = o.run('verify', '-x509_strict', '-purpose', 'smimesign', '-CAfile', 'ca.pem', ...(crl ? ['-crl_check', '-CRLfile', 'crl.pem'] : []), 'cert.pem');
    return r.ok ? 'ok' : r.output;
  };
  assert.equal(verify(ca.certDer, mailbox.certDer), 'ok');

  const other = await issue(ca, ['c@example.com']);
  const crl = buildCrl(ca, [{ serialHex: serial(mailbox.certDer), revokedAt: new Date() }], 7, inDays(30));
  assert.match(verify(ca.certDer, mailbox.certDer, crl), /certificate revoked/);
  assert.equal(verify(ca.certDer, other.certDer, crl), 'ok');
  assert.equal(verify(ca.certDer, mailbox.certDer, buildCrl(ca, [], 8, inDays(30))), 'ok');
  assert.match(verify(ca.certDer, other.certDer, buildCrl(ca, [], 9, new Date(Date.now() - 60_000))), /CRL has expired/);

  // names: too long, control characters, none; a host name as display name (OpenSSL 3.5 refuses that, later ones do not)
  for (const displayName of ['max.mustermann', 'info.example.com', '😀'.repeat(70), 'a\u0000b\r\nc', '']) {
    const c = await issue(ca, ['c@example.com'], { displayName, organisation: displayName });
    assert.equal(verify(ca.certDer, c.certDer), 'ok', displayName);
    assert.doesNotMatch(parseCert(c.certDer)!.commonName!, /^[\w.-]+\.[\w.-]+$/);
  }

  // renewed for one more domain: same key and name
  const renewed = await newCa(['example.com', 'bücher.example', 'new.example']);
  assert.match(verify(renewed.certDer, mailbox.certDer, crl), /certificate revoked/);
  assert.equal(verify(renewed.certDer, other.certDer, crl), 'ok');
  const added = await issue(renewed, ['d@new.example']);
  assert.equal(verify(renewed.certDer, added.certDer), 'ok');
  assert.match(verify(ca.certDer, added.certDer), /permitted subtree violation/);
  const forced = testCertificate({ addresses: ['x@other.example'], issuer: ca });
  o.write('forced.pem', pem(forced.certDer));
  assert.match(o.run('verify', '-CAfile', 'ca.pem', 'forced.pem').output, /permitted subtree violation/);
}));
