/**
 * `.p12` files (PKCS #12, RFC 7292): private key, its certificate and the issuers.
 *
 * Reads what other programs write: PBES2 with AES, and the older 3DES and RC2 forms with a
 * SHA-1 MAC (RSA and EC keys, BER as well as DER). Writes AES-256 with a SHA-256 MAC only.
 * The file comes from outside: its size, the elements and the rounds of all key derivations
 * together are limited before the work is done. Errors carry a code, never password or key.
 */
import * as asn1js from 'asn1js';
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, hash, pbkdf2Sync, randomBytes, timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import { decodeOid, parseCert, readTlv, type CertInfo, type Tlv } from './cms-verify.js';
import type { OwnKey } from './keys.js';

export class P12Error extends Error {
  /**
   * wrong-password
   * unreadable   damaged, or a form that is not supported
   * no-key       no private key together with its certificate
   * too-large    larger than 64 KB, or more key derivation rounds than {@link MAX_ROUNDS}
   */
  constructor(readonly code: 'wrong-password' | 'unreadable' | 'no-key' | 'too-large') {
    super(`.p12 file: ${code}`);
    this.name = 'P12Error';
  }
}

const MAX_FILE_BYTES = 64 * 1024;
/** Hash rounds of all key derivations of one file (an old-style file needs six times its round count). */
// shortcut: derivation runs on the event loop (about 1.5 s at this limit); a worker thread if real files need more
const MAX_ROUNDS = 3_000_000;
const MAX_ELEMENTS = 10_000;
const WRITE_ROUNDS = 200_000;

const PKCS7 = '1.2.840.113549.1.7';
const BAG = '1.2.840.113549.1.12.10.1';
const PBE = '1.2.840.113549.1.12.1';
const OID = {
  data: `${PKCS7}.1`, encryptedData: `${PKCS7}.6`,
  keyBag: `${BAG}.1`, shroudedKeyBag: `${BAG}.2`, certBag: `${BAG}.3`, safeContentsBag: `${BAG}.6`,
  x509Certificate: '1.2.840.113549.1.9.22.1', localKeyId: '1.2.840.113549.1.9.21',
  pbes2: '1.2.840.113549.1.5.13', pbkdf2: '1.2.840.113549.1.5.12',
  hmacSha256: '1.2.840.113549.2.9', sha256: '2.16.840.1.101.3.4.2.1', aes256: '2.16.840.1.101.3.4.1.42',
};
/** Hashes of the MAC and, as HMAC, of PBKDF2. */
const DIGESTS: Record<string, string> = {
  '1.3.14.3.2.26': 'sha1', '2.16.840.1.101.3.4.2.4': 'sha224', [OID.sha256]: 'sha256', '2.16.840.1.101.3.4.2.2': 'sha384', '2.16.840.1.101.3.4.2.3': 'sha512',
  '1.2.840.113549.2.7': 'sha1', '1.2.840.113549.2.8': 'sha224', [OID.hmacSha256]: 'sha256', '1.2.840.113549.2.10': 'sha384', '1.2.840.113549.2.11': 'sha512',
};
const DIGEST_BYTES: Record<string, number> = { sha1: 20, sha224: 28, sha256: 32, sha384: 48, sha512: 64 };
const PBES2_CIPHERS: Record<string, { cipher: string; keyBytes: number }> = {
  '2.16.840.1.101.3.4.1.2': { cipher: 'aes-128-cbc', keyBytes: 16 }, '2.16.840.1.101.3.4.1.22': { cipher: 'aes-192-cbc', keyBytes: 24 },
  [OID.aes256]: { cipher: 'aes-256-cbc', keyBytes: 32 }, '1.2.840.113549.3.7': { cipher: 'des-ede3-cbc', keyBytes: 24 },
};
const PKCS12_CIPHERS: Record<string, { cipher: string; keyBytes: number }> = {
  [`${PBE}.3`]: { cipher: 'des-ede3-cbc', keyBytes: 24 }, [`${PBE}.4`]: { cipher: 'des-ede3-cbc', keyBytes: 16 },
  [`${PBE}.5`]: { cipher: 'rc2-cbc', keyBytes: 16 }, [`${PBE}.6`]: { cipher: 'rc2-cbc', keyBytes: 5 },
};

// ── reading ──────────────────────────────────────────────────────────────────

interface Element { tag: number; body: Buffer; raw: Buffer; kids: Element[] }

function parse(buf: Buffer, budget: { nodes: number }): Element {
  const wrap = (t: Tlv): Element => ({
    tag: t.tag, body: buf.subarray(t.contentStart, t.contentEnd), raw: buf.subarray(t.start, t.end), kids: (t.children ?? []).map(wrap),
  });
  return wrap(readTlv(buf, 0, 0, budget));
}

/** Content of an OCTET STRING; BER may split it into pieces. */
const octets = (e: Element): Buffer => (e.tag & 0x20 ? Buffer.concat(e.kids.map(octets)) : e.body);

function oid(e: Element): string {
  if (e.tag !== 0x06) throw new Error('no object identifier');
  return decodeOid(e.body);
}

function roundCount(e: Element): number {
  if (e.tag !== 0x02 || e.body.length === 0 || e.body[0]! > 0x7f) throw new Error('no round count');
  const n = e.body.length > 6 ? Infinity : e.body.readUIntBE(0, e.body.length);
  if (n === 0) throw new Error('no round count');
  return n;
}

/** BMPString with its two zero bytes, the password form of the PKCS #12 key derivation. */
const bmpPassword = (password: string): Buffer => Buffer.from(`${password}\0`, 'utf16le').swap16();

/** RFC 7292 appendix B.2. `id`: 1 key, 2 IV, 3 MAC. */
function pkcs12Kdf(digest: string, id: 1 | 2 | 3, password: Buffer, salt: Buffer, rounds: number, length: number): Buffer {
  const v = digest === 'sha384' || digest === 'sha512' ? 128 : 64;
  const fill = (b: Buffer): Buffer => (b.length ? Buffer.alloc(Math.ceil(b.length / v) * v, b) : b);
  const input = Buffer.concat([fill(salt), fill(password)]);
  const out: Buffer[] = [];
  for (let have = 0; have < length; have += DIGEST_BYTES[digest]!) {
    let a = createHash(digest).update(Buffer.alloc(v, id)).update(input).digest();
    for (let i = 1; i < rounds; i++) a = hash(digest, a, 'buffer');
    out.push(a);
    const b = Buffer.alloc(v, a);
    for (let at = 0; at < input.length; at += v) { // each block + b + 1
      for (let i = v - 1, carry = 1; i >= 0; i--) {
        carry += input[at + i]! + b[i]!;
        input[at + i] = carry & 0xff;
        carry >>= 8;
      }
    }
  }
  return Buffer.concat(out).subarray(0, length);
}

/** RFC 2268 section 2. */
const RC2_TABLE = Buffer.from(
  'd978f9c419ddb5ed28e9fd794aa0d89dc67e37832b76538e624c6488448bfba2179a59f587b34f1361456d8d09817d32bd8f40eb86b77b0bf09521225c6b4e82'
  + '54d66593ce60b21c7356c014a78cf1dc1275ca1f3bbee4d1423dd430a33cb6266fbf0eda4669075727f21d9bbc944303f811c7f690ef3ee706c3d52fc8661ed7'
  + '08e8eade8052eef784aa72ac354d6a2a961ad2715a1549744b9fd05e0418a4ecc2e0416e0f51cbcc2491af50a1f47039997c3a8523b8b47afc02365b25559731'
  + '2d5dfa98e38a92ae05df2910676cbac9d300e6cfe19ea82c6316013f58e289a90d38341bab33ffb0bb480c5fb9b1cd2ec5f3db47e5a59c770aa62068fe7fc1ad',
  'hex');

/**
 * RC2-CBC (RFC 2268), decryption only: the runtime has no RC2, and the certificates of
 * most older .p12 files are encrypted with it.
 */
function rc2CbcDecrypt(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const x = Buffer.alloc(128, 0);
  key.copy(x);
  for (let i = key.length; i < 128; i++) x[i] = RC2_TABLE[(x[i - 1]! + x[i - key.length]!) & 0xff]!;
  x[128 - key.length] = RC2_TABLE[x[128 - key.length]!]!;
  for (let i = 127 - key.length; i >= 0; i--) x[i] = RC2_TABLE[x[i + 1]! ^ x[i + key.length]!]!;
  const k = (i: number): number => x.readUInt16LE(i * 2);

  if (data.length === 0 || data.length % 8 !== 0 || iv.length !== 8) throw new Error('RC2 length');
  const out = Buffer.alloc(data.length);
  const shift = [1, 2, 3, 5];
  for (let at = 0; at < data.length; at += 8) {
    const r = [0, 2, 4, 6].map((o) => data.readUInt16LE(at + o));
    for (let round = 15; round >= 0; round--) {
      for (let i = 3; i >= 0; i--) {
        const [a, b, c] = [r[(i + 3) & 3]!, r[(i + 2) & 3]!, r[(i + 1) & 3]!];
        const rotated = (r[i]! >> shift[i]!) | (r[i]! << (16 - shift[i]!));
        r[i] = (rotated - k(round * 4 + i) - (a & b) - (~a & c)) & 0xffff;
      }
      if (round === 11 || round === 5) for (let i = 3; i >= 0; i--) r[i] = (r[i]! - k(r[(i + 3) & 3]! & 63)) & 0xffff;
    }
    const previous = at ? data.subarray(at - 8, at) : iv;
    r.forEach((word, i) => out.writeUInt16LE(word ^ previous.readUInt16LE(i * 2), at + i * 2));
  }
  const pad = out[out.length - 1]!;
  if (pad < 1 || pad > 8 || !out.subarray(-pad).every((b) => b === pad)) throw new Error('RC2 padding');
  return out.subarray(0, -pad);
}

/**
 * The key with its certificate (of several for the key: the one valid longest) and the
 * issuers in the file, nearest first. Runs on the calling thread: at the limit of the
 * rounds for some seconds.
 */
export function readP12(file: Buffer, password: string): { privateKey: KeyObject; certDer: Buffer; chainDer: Buffer[] } {
  if (file.length > MAX_FILE_BYTES) throw new P12Error('too-large');
  const budget = { nodes: MAX_ELEMENTS };
  const plain: Buffer[] = [];
  let failure: P12Error['code'] = 'unreadable';
  let rounds = 0;
  const spend = (n: number, bytes: number, digest: string): number => {
    rounds += n * Math.ceil(bytes / DIGEST_BYTES[digest]!);
    if (rounds > MAX_ROUNDS) throw new P12Error('too-large');
    return n;
  };
  const derive = (id: 1 | 2 | 3, digest: string, secret: Buffer, salt: Buffer, n: number, length: number): Buffer =>
    pkcs12Kdf(digest, id, secret, salt, spend(n, length, digest), length);

  try {
    const [, authSafe, macData] = parse(file, budget).kids;
    if (oid(authSafe!.kids[0]!) !== OID.data) throw new Error('signed .p12');
    const safe = octets(authSafe!.kids[1]!.kids[0]!);

    let secret = bmpPassword(password);
    if (macData) {
      const [info, salt, n] = macData.kids;
      const digest = DIGESTS[oid(info!.kids[0]!.kids[0]!)];
      if (!digest) throw new Error('MAC algorithm');
      const expected = octets(info!.kids[1]!);
      const fits = (candidate: Buffer): boolean => {
        const key = derive(3, digest, candidate, octets(salt!), n ? roundCount(n) : 1, DIGEST_BYTES[digest]!);
        const mac = createHmac(digest, key).update(safe).digest();
        return mac.length === expected.length && timingSafeEqual(mac, expected);
      };
      // an empty password is written with or without the two zero bytes
      const found = [secret, ...(password ? [] : [Buffer.alloc(0)])].find(fits);
      if (!found) throw new P12Error('wrong-password');
      secret = found;
    }

    const decrypt = (algorithm: Element, data: Buffer): Buffer => {
      const name = oid(algorithm.kids[0]!);
      const params = algorithm.kids[1]!.kids;
      let cipher: string, key: Buffer, iv: Buffer;
      if (name === OID.pbes2) {
        const [kdf, encryption] = params;
        const suite = PBES2_CIPHERS[oid(encryption!.kids[0]!)];
        const [salt, n, ...rest] = kdf!.kids[1]!.kids;
        const prf = rest.find((e) => e.tag === 0x30); // after an optional key length
        const digest = prf ? DIGESTS[oid(prf.kids[0]!)] : 'sha1';
        if (oid(kdf!.kids[0]!) !== OID.pbkdf2 || !suite || !digest) throw new Error('PBES2 algorithm');
        ({ cipher } = suite);
        key = pbkdf2Sync(Buffer.from(password, 'utf8'), octets(salt!), spend(roundCount(n!), suite.keyBytes, digest), suite.keyBytes, digest);
        iv = octets(encryption!.kids[1]!);
      } else {
        const [salt, n] = params;
        const suite = PKCS12_CIPHERS[name];
        if (!suite) throw new Error('PBE algorithm');
        ({ cipher } = suite);
        key = derive(1, 'sha1', secret, octets(salt!), roundCount(n!), suite.keyBytes);
        iv = derive(2, 'sha1', secret, octets(salt!), roundCount(n!), 8);
        if (cipher === 'des-ede3-cbc' && key.length === 16) key = Buffer.concat([key, key.subarray(0, 8)]);
      }
      if (!macData) failure = 'wrong-password'; // nothing else tells it
      let clear: Buffer;
      if (cipher === 'rc2-cbc') clear = rc2CbcDecrypt(key, iv, data);
      else {
        const d = createDecipheriv(cipher, key, iv);
        clear = Buffer.concat([d.update(data), d.final()]);
      }
      plain.push(clear);
      return clear;
    };

    const keys: Buffer[] = [];
    const certs: CertInfo[] = [];
    const collect = (contents: Element): void => {
      for (const bag of contents.kids) {
        const value = bag.kids[1]!.kids[0]!;
        switch (oid(bag.kids[0]!)) {
          case OID.keyBag: keys.push(value.raw); break;
          case OID.shroudedKeyBag: keys.push(decrypt(value.kids[0]!, octets(value.kids[1]!))); break;
          case OID.safeContentsBag: collect(value); break;
          case OID.certBag: {
            const cert = oid(value.kids[0]!) === OID.x509Certificate ? parseCert(octets(value.kids[1]!.kids[0]!)) : null;
            if (cert && !certs.some((c) => c.x509.raw.equals(cert.x509.raw))) certs.push(cert);
          }
        }
      }
    };
    for (const part of parse(safe, budget).kids) {
      const value = part.kids[1]!.kids[0]!;
      const type = oid(part.kids[0]!);
      if (type === OID.data) collect(parse(octets(value), budget));
      else if (type === OID.encryptedData) collect(parse(decrypt(value.kids[1]!.kids[1]!, octets(value.kids[1]!.kids[2]!)), budget));
      else throw new Error('encrypted for a certificate');
    }

    for (const pkcs8 of keys) {
      const privateKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
      const [leaf] = certs.filter((c) => c.x509.checkPrivateKey(privateKey)).sort((a, b) => b.notAfter.getTime() - a.notAfter.getTime());
      if (!leaf) continue;
      const path = [leaf];
      for (let last: CertInfo | undefined = leaf; last; ) {
        const { x509 }: CertInfo = last;
        last = certs.find((c) => !path.includes(c) && x509.checkIssued(c.x509) && x509.verify(c.x509.publicKey));
        if (last) path.push(last);
      }
      return { privateKey, certDer: leaf.x509.raw, chainDer: path.slice(1).map((c) => c.x509.raw) };
    }
    throw new P12Error('no-key');
  } catch (err) {
    throw err instanceof P12Error ? err : new P12Error(failure);
  } finally {
    plain.forEach((b) => b.fill(0));
  }
}

// ── writing ──────────────────────────────────────────────────────────────────

type Node = asn1js.AsnType;
const seq = (...value: Node[]): Node => new asn1js.Sequence({ value });
const id = (value: string): Node => new asn1js.ObjectIdentifier({ value });
const int = (value: number): Node => new asn1js.Integer({ value });
const octet = (b: Buffer): Node => new asn1js.OctetString({ valueHex: new Uint8Array(b) });
const tagged = (value: Node): Node => new asn1js.Constructed({ idBlock: { tagClass: 3, tagNumber: 0 }, value: [value] });
const der = (n: Node): Buffer => Buffer.from(n.toBER());

function encrypt(clear: Buffer, password: string): { algorithm: Node; data: Buffer } {
  const salt = randomBytes(16);
  const iv = randomBytes(16);
  const c = createCipheriv('aes-256-cbc', pbkdf2Sync(Buffer.from(password, 'utf8'), salt, WRITE_ROUNDS, 32, 'sha256'), iv);
  const kdf = seq(id(OID.pbkdf2), seq(octet(salt), int(WRITE_ROUNDS), seq(id(OID.hmacSha256), new asn1js.Null())));
  return {
    algorithm: seq(id(OID.pbes2), seq(kdf, seq(id(OID.aes256), octet(iv)))),
    data: Buffer.concat([c.update(clear), c.final()]),
  };
}

/** Key, certificate, its chain and `caCerts`, each certificate once. The caller checks the strength of the password. */
export function writeP12(key: OwnKey, caCerts: Buffer[], password: string): Buffer {
  const certs = [key.certDer, ...key.chainDer, ...caCerts].filter((c, i, all) => all.findIndex((o) => o.equals(c)) === i);
  // programs find the certificate of the key by this attribute
  const pair = new asn1js.Set({ value: [seq(id(OID.localKeyId), new asn1js.Set({ value: [octet(createHash('sha1').update(key.certDer).digest())] }))] });

  const certBags = encrypt(der(seq(...certs.map((c, i) =>
    seq(id(OID.certBag), tagged(seq(id(OID.x509Certificate), tagged(octet(c)))), ...(i === 0 ? [pair] : []))))), password);
  const pkcs8 = key.privateKey.export({ type: 'pkcs8', format: 'der' });
  const shrouded = encrypt(pkcs8, password);
  pkcs8.fill(0);

  const safe = der(seq(
    seq(id(OID.encryptedData), tagged(seq(int(0), seq(id(OID.data), certBags.algorithm,
      new asn1js.Primitive({ idBlock: { tagClass: 3, tagNumber: 0 }, valueHex: new Uint8Array(certBags.data) }))))),
    seq(id(OID.data), tagged(octet(der(seq(
      seq(id(OID.shroudedKeyBag), tagged(seq(shrouded.algorithm, octet(shrouded.data))), pair)))))),
  ));
  const salt = randomBytes(16);
  // the same rounds: a cheaper MAC would be the way to try passwords
  const mac = createHmac('sha256', pkcs12Kdf('sha256', 3, bmpPassword(password), salt, WRITE_ROUNDS, 32)).update(safe).digest();
  return der(seq(int(3), seq(id(OID.data), tagged(octet(safe))),
    seq(seq(seq(id(OID.sha256), new asn1js.Null()), octet(mac)), octet(salt), int(WRITE_ROUNDS))));
}
