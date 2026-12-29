/**
 * Signs and encrypts mail (CMS, RFC 5652 / 5083; S/MIME, RFC 8551) with node:crypto.
 * An "entity" is a MIME part: header fields, empty line, body.
 *
 * The DER is written by hand: a certificate is named by the exact bytes of its issuer
 * and serial number (readers compare them), and content of many megabytes is copied once.
 */
import {
  constants, createCipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, publicEncrypt, randomBytes, sign,
  X509Certificate,
} from 'node:crypto';
import { ObjectIdentifier } from 'asn1js';
import { hasOnlyCrlfLineEnds } from '../mime/crlf.js';
import { capHeaderSection } from '../mime/index.js';
import { findBodyStart, parseHeaderFields, parseMimeTree, selectHeaderFields, type MimeNode } from '../mime/tree.js';
import { readTlv } from './cms-verify.js';
import type { OwnKey } from './keys.js';

export interface RecipientCert {
  certDer: Buffer;
  /** reads AES-256-GCM */
  gcm: boolean;
  /** reads RSA-OAEP with SHA-256 */
  oaep: boolean;
}

// ── DER, shared with cms-open.ts ─────────────────────────────────────────────

/** @internal */
export const CMS_OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  envelopedData: '1.2.840.113549.1.7.3',
  authEnvelopedData: '1.2.840.113549.1.9.16.1.23',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  capabilities: '1.2.840.113549.1.9.15',
  encryptionKeyPreference: '1.2.840.113549.1.9.16.2.11',
  sha1: '1.3.14.3.2.26',
  sha256: '2.16.840.1.101.3.4.2.1',
  rsa: '1.2.840.113549.1.1.1',
  oaep: '1.2.840.113549.1.1.7',
  mgf1: '1.2.840.113549.1.1.8',
  ecPublicKey: '1.2.840.10045.2.1',
  ecdsaSha256: '1.2.840.10045.4.3.2',
  aes128Cbc: '2.16.840.1.101.3.4.1.2',
  aes128Gcm: '2.16.840.1.101.3.4.1.6',
  aes256Cbc: '2.16.840.1.101.3.4.1.42',
  aes256Wrap: '2.16.840.1.101.3.4.1.45',
  aes256Gcm: '2.16.840.1.101.3.4.1.46',
} as const;

/** @internal Curves for key agreement; `kdf`: ECDH with the X9.63 key derivation over `digest` (RFC 5753 7.1.4). */
export const CMS_CURVES: Readonly<Record<string, { oid: string; kdf: string; digest: string }>> = {
  prime256v1: { oid: '1.2.840.10045.3.1.7', kdf: '1.3.132.1.11.1', digest: 'sha256' },
  secp384r1: { oid: '1.3.132.0.34', kdf: '1.3.132.1.11.2', digest: 'sha384' },
};

/** One DER element around `parts`, as a list: large content is not copied at every level. */
function around(tag: number, ...parts: readonly Uint8Array[]): Uint8Array[] {
  const length = parts.reduce((n, p) => n + p.length, 0);
  const hex = length.toString(16);
  const size = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  return [Buffer.from(length < 0x80 ? [tag] : [tag, 0x80 | size.length]), size, ...parts];
}

/** @internal One DER element around `parts`. */
export const cmsDer = (tag: number, ...parts: readonly Uint8Array[]): Buffer => Buffer.concat(around(tag, ...parts));

const oid = (id: string): Buffer => Buffer.from(new ObjectIdentifier({ value: id }).toBER());
const NULL = Buffer.from([0x05, 0x00]);
const int = (n: number): Buffer => cmsDer(0x02, Buffer.from([n]));
const seq = (...parts: Uint8Array[]): Buffer => cmsDer(0x30, ...parts);
const octetString = (b: Uint8Array): Buffer => cmsDer(0x04, b);
const setOf = (tag: number, items: Buffer[]): Buffer => cmsDer(tag, ...items.sort(Buffer.compare)); // DER order

/** @internal The elliptic curve public key of an uncompressed or compressed point; throws when it is not on the curve. */
export function cmsEcKey(curveOid: string, point: Buffer) {
  const der = seq(seq(oid(CMS_OID.ecPublicKey), oid(curveOid)), cmsDer(0x03, Buffer.from([0]), point));
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

/**
 * @internal Key encryption key of an ECDH recipient (RFC 5753 7.2): X9.63 derivation over the
 * shared secret and ECC-CMS-SharedInfo. `wrapAlgorithm`: the AlgorithmIdentifier as encoded in the message.
 */
export function cmsKek(secret: Buffer, digest: string, wrapAlgorithm: Buffer, length: number, ukm?: Buffer): Buffer {
  const bits = Buffer.alloc(4);
  bits.writeUInt32BE(length * 8);
  const info = seq(wrapAlgorithm, ...(ukm ? [cmsDer(0xa0, octetString(ukm))] : []), cmsDer(0xa2, octetString(bits)));
  let out = Buffer.alloc(0);
  for (let i = 1; out.length < length; i++) {
    out = Buffer.concat([out, createHash(digest).update(secret).update(Buffer.from([0, 0, 0, i])).update(info).digest()]);
  }
  return out.subarray(0, length);
}

/** IssuerAndSerialNumber: both elements exactly as in the certificate. */
function issuerAndSerial(certDer: Buffer): Buffer[] {
  const f = readTlv(certDer, 0).children![0]!.children!;
  const at = f[0]!.tag === 0xa0 ? 1 : 0; // [0] version
  return [f[at + 2]!, f[at]!].map((t) => certDer.subarray(t.start, t.end));
}

const SHA256 = seq(oid(CMS_OID.sha256), NULL);
const OAEP_SHA256 = seq(oid(CMS_OID.oaep), seq(cmsDer(0xa0, SHA256), cmsDer(0xa1, seq(oid(CMS_OID.mgf1), SHA256))));

// ── entities ─────────────────────────────────────────────────────────────────

const latin1 = (s: string): Buffer => Buffer.from(s, 'latin1');

/** Base64 in lines of 76 characters, each with its line break. */
function base64Lines(data: Buffer): Buffer {
  const s = data.toString('base64');
  const out = Buffer.allocUnsafe(s.length + 2 * Math.ceil(s.length / 76));
  let at = 0;
  for (let i = 0; i < s.length; i += 76) at += out.write(`${s.slice(i, i + 76)}\r\n`, at, 'latin1');
  return out;
}

/**
 * The header fields (with their line break) and the body. A field is its own line and the
 * folded lines after it, nothing else: a bare CR or a stray line in a stranger's header
 * must not become a field of the new message.
 */
function split(message: Buffer): { fields: Array<{ name: string; text: string }>; body: Buffer } {
  const raw = capHeaderSection(message); // as every reader of ours
  const s = raw.toString('latin1'); // 1:1 byte mapping: string offsets are byte offsets
  const bodyStart = findBodyStart(s, 0, s.length);
  const fields = parseHeaderFields(s, 0, bodyStart).map((f) => {
    const lines = s.slice(s.indexOf(':', f.start), f.end).split(/\r?\n/).filter((l, i) => i === 0 || /^[ \t]+[^ \t\r]/.test(l));
    return { name: f.name.toLowerCase(), text: `${f.name}${lines.join('\r\n').replace(/\r(?!\n)|\0/g, ' ')}\r\n` };
  }).filter((f) => /^[!-~]+$/.test(f.name));
  return { fields, body: raw.subarray(bodyStart) };
}

/** The Content-* fields, the first of each name: the one our readers use. */
function contentFields(fields: ReturnType<typeof split>['fields']): string {
  const seen = new Set<string>();
  return fields.filter((f) => f.name.startsWith('content-') && !seen.has(f.name) && seen.add(f.name)).map((f) => f.text).join('');
}

/** The content of a message as an entity: its Content-* fields and body, with CRLF line ends. */
export function messageEntity(rawMessage: Buffer): Buffer {
  const { fields, body } = split(rawMessage);
  const canonical = hasOnlyCrlfLineEnds(body) ? body : latin1(body.toString('latin1').replace(/\r\n|\r|\n/g, '\r\n'));
  return Buffer.concat([latin1(`${contentFields(fields)}\r\n`), canonical]);
}

/**
 * The message with `entity` as its content. Of the entity's header only the Content-* fields
 * are taken: a decrypted entity comes from a stranger and must not add a From or Subject.
 */
export function replaceEntity(rawMessage: Buffer, entity: Buffer): Buffer {
  const outer = split(rawMessage).fields.filter((f) => !f.name.startsWith('content-') && f.name !== 'mime-version');
  const inner = split(entity);
  return Buffer.concat([latin1(`${outer.map((f) => f.text).join('')}MIME-Version: 1.0\r\n${contentFields(inner.fields)}\r\n`), inner.body]);
}

/**
 * Encodes what a relay may change on the way, which would break the signature (RFC 8551 3.1.3):
 * 8-bit text, long lines, blanks at the end of a line, a line that starts with "From ".
 */
function relaySafe(entity: Buffer): Buffer {
  const out: Buffer[] = [];
  let done = 0;
  const visit = (n: MimeNode): void => {
    if (n.type === 'multipart') {
      if (n.subtype !== 'signed' && n.subtype !== 'encrypted') n.children.forEach(visit); // those must stay as they are
      return;
    }
    const quoted = n.encoding === 'QUOTED-PRINTABLE';
    if (!quoted && !['7BIT', '8BIT', 'BINARY'].includes(n.encoding)) return;
    const s = entity.toString('latin1', n.bodyStart, n.end);
    if (quoted) {
      if (!/^From /m.test(s)) return;
      out.push(entity.subarray(done, n.bodyStart), latin1(s.replace(/^(From )+/gm, (m) => '=46rom =\r\n'.repeat(m.length / 5))));
    } else {
      const unsafe = /[^\x01-\x7f]|[ \t](\r\n|$)/.test(s) || /^From /m.test(s) || s.split('\r\n').some((l) => l.length > 998);
      if (!unsafe) return;
      // shortcut: base64 also for an attached message, although RFC 2046 5.2.1 wants its parts encoded one by one:
      // that would break its own signatures, and most readers accept it (as mime/build.ts).
      out.push(entity.subarray(done, n.start), latin1('Content-Transfer-Encoding: base64\r\n'),
        selectHeaderFields(entity, n, ['content-transfer-encoding'], true), base64Lines(entity.subarray(n.bodyStart, n.end)));
    }
    done = n.end;
  };
  visit(parseMimeTree(entity));
  return done === 0 ? entity : Buffer.concat([...out, entity.subarray(done)]);
}

// ── signing ──────────────────────────────────────────────────────────────────

/** What we read, best first; our own rows and contacts' programs choose by it. */
const CAPABILITIES = seq(
  ...[CMS_OID.aes256Gcm, CMS_OID.aes128Gcm, CMS_OID.aes256Cbc, CMS_OID.aes128Cbc].map((id) => seq(oid(id))), OAEP_SHA256,
);

function asn1Time(at: Date): Buffer {
  const digits = at.toISOString().replace(/[-:T]|\.\d+/g, '');
  return at.getUTCFullYear() < 2050 ? cmsDer(0x17, latin1(digits.slice(2))) : cmsDer(0x18, latin1(digits)); // RFC 5652 11.3
}

/**
 * multipart/signed around the entity (made safe for relays first), with the certificate of
 * `key` and `extraCerts` (the CA certificate). `at`: the signing time.
 */
export function signEntity(entity: Buffer, key: OwnKey, extraCerts: Buffer[], at: Date): Buffer {
  const signed = relaySafe(entity);
  const id = issuerAndSerial(key.certDer);
  const attributes = (tag: number): Buffer => setOf(tag, [
    [CMS_OID.contentType, oid(CMS_OID.data)],
    [CMS_OID.signingTime, asn1Time(at)],
    [CMS_OID.messageDigest, octetString(createHash('sha256').update(signed).digest())],
    [CMS_OID.capabilities, CAPABILITIES],
    [CMS_OID.encryptionKeyPreference, cmsDer(0xa0, ...id)],
  ].map(([type, value]) => seq(oid(type as string), cmsDer(0x31, value as Buffer))));

  const ec = key.privateKey.asymmetricKeyType === 'ec';
  const signerInfo = seq(int(1), seq(...id), SHA256, attributes(0xa0),
    ec ? seq(oid(CMS_OID.ecdsaSha256)) : seq(oid(CMS_OID.rsa), NULL),
    octetString(sign('sha256', attributes(0x31), key.privateKey))); // signed is the SET OF, sent with the tag [0]
  const certificates = [key.certDer, ...extraCerts].filter((c, i, all) => all.findIndex((d) => d.equals(c)) === i);
  const signedData = seq(int(1), cmsDer(0x31, SHA256), seq(oid(CMS_OID.data)), cmsDer(0xa0, ...certificates), cmsDer(0x31, signerInfo));
  const signature = seq(oid(CMS_OID.signedData), cmsDer(0xa0, signedData));

  const boundary = `=_smime_${randomBytes(18).toString('hex')}`;
  return Buffer.concat([
    latin1(`Content-Type: multipart/signed; protocol="application/pkcs7-signature";\r\n micalg=sha-256; boundary="${boundary}"\r\n\r\n--${boundary}\r\n`),
    signed,
    latin1(`\r\n--${boundary}\r\nContent-Type: application/pkcs7-signature; name="smime.p7s"\r\nContent-Transfer-Encoding: base64\r\n`
      + 'Content-Disposition: attachment; filename="smime.p7s"\r\n\r\n'),
    base64Lines(signature),
    latin1(`--${boundary}--\r\n`),
  ]);
}

// ── encrypting ───────────────────────────────────────────────────────────────

function recipientInfo(r: RecipientCert, contentKey: Buffer): Buffer {
  const { publicKey } = new X509Certificate(r.certDer);
  const id = issuerAndSerial(r.certDer);
  if (publicKey.asymmetricKeyType === 'rsa') {
    const encrypted = publicEncrypt(r.oaep
      ? { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }
      : { key: publicKey, padding: constants.RSA_PKCS1_PADDING }, contentKey);
    return seq(int(0), seq(...id), r.oaep ? OAEP_SHA256 : seq(oid(CMS_OID.rsa), NULL), octetString(encrypted));
  }
  const namedCurve = publicKey.asymmetricKeyDetails?.namedCurve ?? '';
  const curve = CMS_CURVES[namedCurve];
  if (publicKey.asymmetricKeyType !== 'ec' || !curve) throw new Error('S/MIME: unsupported key in a recipient certificate');
  const ephemeral = generateKeyPairSync('ec', { namedCurve });
  const jwk = ephemeral.publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  const wrapAlgorithm = seq(oid(CMS_OID.aes256Wrap));
  const kek = cmsKek(diffieHellman({ privateKey: ephemeral.privateKey, publicKey }), curve.digest, wrapAlgorithm, 32);
  const wrap = createCipheriv('id-aes256-wrap', kek, Buffer.alloc(8, 0xa6)); // RFC 3394 initial value
  return cmsDer(0xa1, int(3),
    cmsDer(0xa0, cmsDer(0xa1, seq(oid(CMS_OID.ecPublicKey)), cmsDer(0x03, Buffer.from([0]), point))),
    seq(oid(curve.kdf), wrapAlgorithm),
    seq(seq(seq(...id), octetString(Buffer.concat([wrap.update(contentKey), wrap.final()])))));
}

/**
 * application/pkcs7-mime for all `recipients`; the sender reads the Sent copy only as one of
 * them. AES-256-GCM when every one reads it, else AES-256-CBC.
 */
export function encryptEntity(entity: Buffer, recipients: readonly RecipientCert[]): Buffer {
  const unique = recipients.filter((r, i) => recipients.findIndex((o) => o.certDer.equals(r.certDer)) === i);
  if (unique.length === 0) throw new Error('S/MIME: no recipient to encrypt for');
  const gcm = recipients.every((r) => r.gcm);
  const contentKey = randomBytes(32);
  const infos = unique.map((r) => recipientInfo(r, contentKey));
  const recipientInfos = setOf(0x31, infos);

  const iv = randomBytes(gcm ? 12 : 16);
  const cipher = createCipheriv((gcm ? 'aes-256-gcm' : 'aes-256-cbc') as 'aes-256-gcm', contentKey, iv);
  const encrypted = [cipher.update(entity), cipher.final()];
  const algorithm = gcm ? seq(oid(CMS_OID.aes256Gcm), seq(octetString(iv), int(16))) : seq(oid(CMS_OID.aes256Cbc), octetString(iv));
  const version = !gcm && infos.some((i) => i[0] === 0xa1) ? 2 : 0; // RFC 5652 6.1; authenticated: always 0
  const cms = around(0x30, oid(gcm ? CMS_OID.authEnvelopedData : CMS_OID.envelopedData), ...around(0xa0, ...around(0x30,
    int(version), recipientInfos,
    ...around(0x30, oid(CMS_OID.data), algorithm, ...around(0x80, ...encrypted)),
    ...(gcm ? [octetString(cipher.getAuthTag())] : []))));

  return Buffer.concat([
    latin1(`Content-Type: application/pkcs7-mime; smime-type=${gcm ? 'authEnveloped-data' : 'enveloped-data'};\r\n name="smime.p7m"\r\n`
      + 'Content-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7m"\r\n\r\n'),
    base64Lines(Buffer.concat(cms)),
  ]);
}
