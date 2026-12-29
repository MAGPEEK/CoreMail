/**
 * `.p12` files (p12.ts), against openssl in both directions.
 * Run: node --import tsx --test src/smime/p12.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync, X509Certificate, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import { newTestKey, testCertificate, type TestCert } from '../test-support/smime-cert.js';
import { NO_LEGACY, NO_OPENSSL, withOpenssl } from '../test-support/openssl.js';
import { readTlv, type Tlv } from './cms-verify.js';
import type { OwnKey } from './keys.js';
import { P12Error, readP12, writeP12 } from './p12.js';

process.env['DATABASE_URL'] = 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] = 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] = 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };
const { generateCaCertificate } = await import('./ca.js');

const DAY = 86_400_000;
const PASSWORD = 'Prüfung-Straße-€-😀 123';
const code = (expected: string) => (err: unknown) => err instanceof P12Error && err.code === expected && err.cause === undefined;
const own = (c: TestCert, chainDer: Buffer[] = []): OwnKey => ({
  id: '1', owner: null, addresses: ['a@example.com'], certDer: c.certDer, chainDer, fingerprint: '', source: 'ISSUED', status: 'ACTIVE',
  notBefore: new Date(), notAfter: new Date(), revokedAt: null, exportedAt: null, hasKey: true, privateKey: c.privateKey,
});
const name = (der: Buffer): string => { const c = new X509Certificate(der); return `${c.subject} ${c.serialNumber}`; };
const keyPem = (key: KeyObject): string => key.export({ type: 'pkcs8', format: 'pem' }) as string;
const certPem = (der: Buffer): string => new X509Certificate(der).toString();

const ca = await generateCaCertificate({ name: 'Test', domains: ['example.com'], key: newTestKey() });
const leaf = testCertificate({ cn: 'Leaf', addresses: ['a@example.com'], issuer: ca });
const other = testCertificate({ cn: 'Other' });
const written = writeP12(own(leaf, [ca.certDer]), [ca.certDer, other.certDer], PASSWORD);

// ── the written file in other encodings ──
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(body.length < 128 ? [tag, body.length] : [tag, 0x82, body.length >> 8, body.length & 0xff]), body]);
};
const raw = (buf: Buffer, t: Tlv): Buffer => buf.subarray(t.start, t.end);
const [version, authSafe, macData] = readTlv(written, 0).children!.map((t) => raw(written, t));
const dataOid = raw(authSafe!, readTlv(authSafe!, 0).children![0]!);
const safeNode = readTlv(authSafe!, 0).children![1]!.children![0]!;
const safe = authSafe!.subarray(safeNode.contentStart, safeNode.contentEnd);
/** The same element with other round counts. */
function withRounds(buf: Buffer, rounds: string, t = readTlv(buf, 0)): Buffer {
  if (t.children) return tlv(t.tag, ...t.children.map((c) => withRounds(buf, rounds, c)));
  return raw(buf, t).toString('hex') === '0203030d40' ? tlv(2, Buffer.from(rounds, 'hex')) : raw(buf, t);
}

test('written file: read back; the chain only, each certificate once', () => {
  const r = readP12(written, PASSWORD);
  assert.ok(r.privateKey.equals(leaf.privateKey) && r.certDer.equals(leaf.certDer));
  assert.deepEqual(r.chainDer.map(name), [name(ca.certDer)]);
});

test('of several certificates of the key the one valid longest; no certificate for the key', () => {
  const newer = testCertificate({ cn: 'Leaf', privateKey: leaf.privateKey, to: new Date(Date.now() + 700 * DAY) });
  const r = readP12(writeP12(own(leaf), [other.certDer, newer.certDer, ca.certDer], 'x'), 'x');
  assert.deepEqual([name(r.certDer), r.chainDer], [name(newer.certDer), []]);
  assert.throws(() => readP12(writeP12({ ...own(leaf), certDer: other.certDer }, [], 'x'), 'x'), code('no-key'));
});

test('BER: indefinite lengths and a content in pieces', () => {
  const open = (tag: number, ...parts: Buffer[]): Buffer => Buffer.concat([Buffer.from([tag, 0x80]), ...parts, Buffer.alloc(2)]);
  const pieces = open(0x24, tlv(4, safe.subarray(0, 1000)), tlv(4, safe.subarray(1000)));
  const r = readP12(open(0x30, version!, open(0x30, dataOid, open(0xa0, pieces)), macData!), PASSWORD);
  assert.ok(r.privateKey.equals(leaf.privateKey));
});

test('wrong password and damage: a code only, nothing of the input', () => {
  for (const wrong of ['', PASSWORD.toLowerCase(), `${PASSWORD} `]) assert.throws(() => readP12(written, wrong), code('wrong-password'));
  for (const file of [Buffer.alloc(0), Buffer.from('no p12'), written.subarray(0, 900), leaf.certDer, Buffer.alloc(60_000, 0x30), tlv(0x30, ...Array<Buffer>(15_000).fill(tlv(5)))]) {
    assert.throws(() => readP12(file, PASSWORD), code('unreadable'));
  }
  assert.throws(() => readP12(written, 'geheim-geheim'), (err) => !/geheim|MII|Buffer/.test(inspect(err, { showHidden: true, depth: 9 })));
});

test('limits come before the work', () => {
  const file = (content: Buffer, ...mac: Buffer[]): Buffer => tlv(0x30, version!, tlv(0x30, dataOid, tlv(0xa0, tlv(4, content))), ...mac);
  assert.ok(readP12(file(safe, macData!), PASSWORD));
  const start = performance.now();
  assert.throws(() => readP12(Buffer.concat([written, Buffer.alloc(64 * 1024)]), PASSWORD), code('too-large'));
  for (const rounds of ['00989681', '7fffffff', '7fffffffffffffff']) {
    assert.throws(() => readP12(file(safe, withRounds(macData!, rounds)), PASSWORD), code('too-large'));
    assert.throws(() => readP12(file(withRounds(safe, rounds)), PASSWORD), code('too-large'));
  }
  for (const rounds of ['', '00', 'ff']) assert.throws(() => readP12(file(withRounds(safe, rounds)), PASSWORD), code('unreadable'));
  assert.ok(performance.now() - start < 1000);
});

const ecKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
const ec = testCertificate({ cn: 'Leaf EC', addresses: ['a@example.com'], privateKey: ecKey, issuer: ca });
const P384 = generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey;
const ec384 = testCertificate({ cn: 'Leaf P-384', privateKey: P384, issuer: ca });

/** openssl writes the file, readP12 reads it with every kind of password. */
const readsOpenssl = (options: string[], o: { mac?: false } = {}) => () => withOpenssl((dir) => {
  dir.write('ca.pem', certPem(other.certDer) + certPem(ca.certDer));
  for (const c of [leaf, ec, ec384]) {
    dir.write('key.pem', keyPem(c.privateKey));
    dir.write('cert.pem', certPem(c.certDer));
    for (const password of ['simple', PASSWORD, '']) {
      dir.write('pw.txt', password);
      const made = dir.run('pkcs12', '-export', '-inkey', 'key.pem', '-in', 'cert.pem', '-certfile', 'ca.pem', '-name', 'Mail key',
        '-passout', password ? 'file:pw.txt' : 'pass:', '-out', 'x.p12', ...options);
      assert.ok(made.ok, made.output);
      const file = dir.read('x.p12');
      const r = readP12(file, password);
      assert.ok(r.privateKey.equals(c.privateKey) && r.certDer.equals(c.certDer));
      assert.deepEqual(r.chainDer.map(name), [name(ca.certDer)]);
      if (o.mac !== false) assert.throws(() => readP12(file, 'falsch'), code('wrong-password'));
    }
  }
});
const AES = ['-keypbe', 'AES-256-CBC', '-certpbe', 'AES-256-CBC'];
test('openssl: default form', { skip: NO_OPENSSL }, readsOpenssl([]));
test('openssl: AES-256, MAC SHA-256, 100,000 rounds', { skip: NO_OPENSSL }, readsOpenssl([...AES, '-macalg', 'sha256', '-iter', '100000']));
test('openssl: AES-128, MAC SHA-512', { skip: NO_OPENSSL }, readsOpenssl(['-keypbe', 'AES-128-CBC', '-certpbe', 'AES-128-CBC', '-macalg', 'sha512']));
test('openssl: AES-256, one round, MAC SHA-1', { skip: NO_OPENSSL }, readsOpenssl([...AES, '-macalg', 'sha1', '-noiter', '-nomaciter']));
test('openssl: certificates not encrypted', { skip: NO_OPENSSL }, readsOpenssl(['-certpbe', 'NONE']));
test('openssl: nothing encrypted', { skip: NO_OPENSSL }, readsOpenssl(['-certpbe', 'NONE', '-keypbe', 'NONE']));
test('openssl: no MAC', { skip: NO_OPENSSL }, readsOpenssl([...AES, '-nomac'], { mac: false }));
test('openssl: old form, RC2-40 and 3DES, MAC SHA-1', { skip: NO_OPENSSL || NO_LEGACY }, readsOpenssl(['-legacy', '-certpbe', 'PBE-SHA1-RC2-40', '-keypbe', 'PBE-SHA1-3DES', '-macalg', 'sha1']));
test('openssl: old form, RC2-128 and 3DES with two keys', { skip: NO_OPENSSL || NO_LEGACY }, readsOpenssl(['-legacy', '-certpbe', 'PBE-SHA1-RC2-128', '-keypbe', 'PBE-SHA1-2DES', '-macalg', 'sha1']));

test('no MAC: the wrong password shows at the decryption', { skip: NO_OPENSSL }, () => withOpenssl((dir) => {
  dir.write('both.pem', keyPem(leaf.privateKey) + certPem(leaf.certDer));
  for (let i = 0; i < 20; i++) { // a wrong key gives a correct padding now and then
    assert.ok(dir.run('pkcs12', '-export', '-in', 'both.pem', '-passout', 'pass:right', '-nomac', '-out', 'x.p12').ok);
    assert.throws(() => readP12(dir.read('x.p12'), 'wrong'), code('wrong-password'));
  }
}));

test('chain over an intermediate CA, sorted', { skip: NO_OPENSSL }, () => withOpenssl((dir) => {
  dir.write('req.cnf', '[req]\ndistinguished_name=dn\n[dn]\n'); // the default one adds the same extension again
  const make = (file: string, cn: string, issuer: string | null, isCa: boolean): void => {
    const r = dir.run('req', '-config', 'req.cnf', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${file}.key`, '-out', `${file}.pem`, '-days', '30', '-subj', `/CN=${cn}`,
      '-addext', `basicConstraints=critical,CA:${isCa ? 'TRUE' : 'FALSE'}`, ...(issuer ? ['-CA', `${issuer}.pem`, '-CAkey', `${issuer}.key`] : []));
    assert.ok(r.ok, r.output);
  };
  make('root', 'Root', null, true);
  make('middle', 'Middle', 'root', true);
  make('end', 'End', 'middle', false);
  dir.write('chain.pem', Buffer.concat([dir.read('root.pem'), dir.read('middle.pem')]));
  assert.ok(dir.run('pkcs12', '-export', '-inkey', 'end.key', '-in', 'end.pem', '-certfile', 'chain.pem', '-passout', 'pass:x', '-out', 'x.p12').ok);
  const r = readP12(dir.read('x.p12'), 'x');
  assert.deepEqual([r.certDer, ...r.chainDer].map((c) => new X509Certificate(c).subject), ['CN=End', 'CN=Middle', 'CN=Root']);
}));

test('openssl reads the written file: AES-256, SHA-256, 200,000 rounds', { skip: NO_OPENSSL }, () => withOpenssl((dir) => {
  dir.write('pw.txt', PASSWORD);
  for (const c of [leaf, ec, ec384]) {
    dir.write('w.p12', writeP12(own(c), [ca.certDer], PASSWORD));
    const r = dir.run('pkcs12', '-in', 'w.p12', '-passin', 'file:pw.txt', '-info', '-noenc');
    assert.ok(r.ok, r.output);
    assert.ok(createPrivateKey(r.output).equals(c.privateKey));
    assert.deepEqual(r.output.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g)!.map((p) => name(new X509Certificate(p).raw)), [c.certDer, ca.certDer].map(name));
    assert.equal(r.output.match(/PBES2, PBKDF2, AES-256-CBC, Iteration 200000, PRF hmacWithSHA256/g)?.length, 2);
    assert.match(r.output, /MAC: sha256, Iteration 200000/);
    dir.write('pw2.txt', 'falsch');
    assert.ok(!dir.run('pkcs12', '-in', 'w.p12', '-passin', 'file:pw2.txt', '-noout').ok);
  }
}));
