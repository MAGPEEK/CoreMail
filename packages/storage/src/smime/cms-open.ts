/**
 * Opens encrypted and opaque signed mail (CMS, RFC 5652 / 5083) with node:crypto.
 *
 * The input is a stranger's and is opened with a key that also signs, so nobody may learn
 * from an answer why it failed: every failure is the same SmimeOpenError without a cause, a
 * key that cannot be recovered is replaced by a made-up one and the content step runs all
 * the same, and no plaintext leaves before the GCM tag (or the CBC padding) was checked.
 */
import {
  constants, createDecipheriv, createHash, diffieHellman, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { CMS_CURVES, CMS_OID, cmsDer, cmsEcKey, cmsKek } from './cms-build.js';
import { decodeOid, readTlv, type Tlv } from './cms-verify.js';
import { issuerSerialId, type OwnKey, type RecipientId } from './keys.js';

/** Elements read: 50 MB streamed in pieces of 1000 bytes have 50,000. */
const MAX_NODES = 200_000;
const MAX_RECIPIENTS = 500;

export class SmimeOpenError extends Error {
  readonly code = 'failed';
  constructor() {
    super('S/MIME object cannot be opened');
    this.name = 'SmimeOpenError';
  }
}

/** Runs `read`; whatever goes wrong is the one error. */
function guarded<T>(read: () => T): T {
  try {
    return read();
  } catch {
    throw new SmimeOpenError();
  }
}

// ── structure ────────────────────────────────────────────────────────────────

const raw = (buf: Buffer, t: Tlv): Buffer => buf.subarray(t.start, t.end);
const content = (buf: Buffer, t: Tlv): Buffer => buf.subarray(t.contentStart, t.contentEnd);
const kids = (t: Tlv | undefined): Tlv[] => t?.children ?? [];
/** OID at the start of a ContentInfo or AlgorithmIdentifier. */
const typeOf = (buf: Buffer, t: Tlv | undefined): string => decodeOid(content(buf, kids(t)[0]!));

/** Value of an octet string, also one streamed in pieces. */
function octets(buf: Buffer, t: Tlv): Buffer {
  if (!t.children) return content(buf, t);
  const pieces: Buffer[] = [];
  const collect = (n: Tlv): void => {
    for (const k of kids(n)) {
      if (k.tag === 0x24) collect(k);
      else if (k.tag === 0x04) pieces.push(content(buf, k));
      else throw new Error('not an octet string');
    }
  };
  collect(t);
  return Buffer.concat(pieces);
}

/** The content of a ContentInfo when it has one of the `types`. */
function contentOf(cms: Buffer, types: readonly string[]): { type: string; fields: Tlv[] } {
  const info = readTlv(cms, 0, 0, { nodes: MAX_NODES });
  const type = typeOf(cms, info);
  if (!types.includes(type)) throw new Error('another content type');
  return { type, fields: kids(kids(kids(info)[1])[0]) };
}

interface Recipient {
  id: RecipientId;
  algorithm: Tlv;
  encryptedKey: Tlv;
  /** key agreement (elliptic curve) */
  originator?: Tlv;
  ukm?: Tlv | undefined;
}

function recipientId(buf: Buffer, t: Tlv): RecipientId {
  const [first, serial] = kids(t);
  if (t.tag === 0x30) return { issuerSerial: issuerSerialId(raw(buf, first!), content(buf, serial!)) };
  return { subjectKeyId: content(buf, first ?? t).toString('hex') }; // [0]: RecipientKeyIdentifier, or the identifier itself
}

function parseEnveloped(cms: Buffer) {
  const { type, fields } = contentOf(cms, [CMS_OID.envelopedData, CMS_OID.authEnvelopedData]);
  const at = fields.findIndex((t) => t.tag === 0x31); // after version, [0] originatorInfo
  const recipients: Recipient[] = [];
  for (const r of kids(fields[at])) {
    const f = kids(r);
    if (r.tag === 0x30) recipients.push({ id: recipientId(cms, f[1]!), algorithm: f[2]!, encryptedKey: f[3]! });
    if (r.tag === 0xa1) { // version, [0] originator, [1] ukm?, algorithm, keys
      const ukm = f[2]?.tag === 0xa1 ? f[2] : undefined;
      const [algorithm, keys] = f.slice(ukm ? 3 : 2);
      for (const k of kids(keys)) {
        recipients.push({ id: recipientId(cms, kids(k)[0]!), algorithm: algorithm!, encryptedKey: kids(k)[1]!, originator: f[1]!, ukm });
      }
    }
    if (recipients.length > MAX_RECIPIENTS) throw new Error('too many recipients');
  }
  return { authenticated: type === CMS_OID.authEnvelopedData, recipients, encryptedContentInfo: fields[at + 1], rest: fields.slice(at + 2) };
}

/** For whom an encrypted message is, at most 500 entries. Throws SmimeOpenError. */
export function recipientIds(cms: Buffer): RecipientId[] {
  return guarded(() => parseEnveloped(cms).recipients.map((r) => r.id));
}

// ── content key ──────────────────────────────────────────────────────────────

const HASHES: Record<string, string> = { [CMS_OID.sha1]: 'sha1', [CMS_OID.sha256]: 'sha256' };
/** ECDH with the X9.63 key derivation (RFC 5753 7.1.4). */
const KDF_DIGESTS: Record<string, string> = {
  '1.3.133.16.840.63.0.2': 'sha1', '1.3.132.1.11.0': 'sha224', '1.3.132.1.11.1': 'sha256', '1.3.132.1.11.2': 'sha384', '1.3.132.1.11.3': 'sha512',
};
const KEY_WRAPS: Record<string, { name: string; length: number }> = {
  '2.16.840.1.101.3.4.1.5': { name: 'id-aes128-wrap', length: 16 },
  '2.16.840.1.101.3.4.1.25': { name: 'id-aes192-wrap', length: 24 },
  [CMS_OID.aes256Wrap]: { name: 'id-aes256-wrap', length: 32 },
};

function agreedKey(buf: Buffer, r: Recipient, { privateKey }: OwnKey): Buffer {
  const curve = CMS_CURVES[privateKey.asymmetricKeyDetails?.namedCurve ?? '']!;
  const originatorKey = kids(r.originator)[0]!;
  if (originatorKey.tag !== 0xa1) throw new Error('originator without a key');
  const point = content(buf, kids(originatorKey)[1]!).subarray(1); // BIT STRING: [0] = unused bits
  const secret = diffieHellman({ privateKey, publicKey: cmsEcKey(curve.oid, point) });
  const wrapAlgorithm = kids(r.algorithm)[1]!;
  const wrap = KEY_WRAPS[typeOf(buf, wrapAlgorithm)]!;
  const digest = KDF_DIGESTS[typeOf(buf, r.algorithm)]!;
  const kek = cmsKek(secret, digest, raw(buf, wrapAlgorithm), wrap.length, r.ukm && octets(buf, kids(r.ukm)[0]!));
  const d = createDecipheriv(wrap.name, kek, Buffer.alloc(8, 0xa6)); // RFC 3394 initial value
  return Buffer.concat([d.update(octets(buf, r.encryptedKey)), d.final()]);
}

/**
 * OAEP with two different digests, which the runtime does not offer (SHA-256 with a mask made
 * by SHA-1 is the default of some libraries). The length of the key is known, so the whole
 * padding is compared at once, without telling where it is wrong.
 */
function unpadOaep(block: Buffer, digest: string, maskDigest: string, keyLength: number): Buffer {
  const masked = (data: Buffer, seed: Buffer): Buffer => {
    const out = Buffer.from(data);
    let mask = Buffer.alloc(0);
    for (let i = 0; mask.length < out.length; i++) {
      mask = Buffer.concat([mask, createHash(maskDigest).update(seed).update(Buffer.from([0, 0, 0, i])).digest()]);
    }
    for (let i = 0; i < out.length; i++) out[i]! ^= mask[i]!;
    return out;
  };
  const label = createHash(digest).digest(); // of the empty label
  const db = block.subarray(1 + label.length);
  const data = masked(db, masked(block.subarray(1, 1 + label.length), db));
  const padding = Buffer.concat([block.subarray(0, 1), data.subarray(0, -keyLength)]);
  const expected = Buffer.concat([Buffer.alloc(1), label, Buffer.alloc(padding.length - label.length - 2), Buffer.from([1])]);
  if (!timingSafeEqual(padding, expected)) throw new Error('padding');
  return data.subarray(-keyLength);
}

function transportedKey(buf: Buffer, r: Recipient, { privateKey: key }: OwnKey, keyLength: number): Buffer {
  const algorithm = typeOf(buf, r.algorithm);
  const encrypted = octets(buf, r.encryptedKey);
  if (algorithm === CMS_OID.rsa && rsaV15SelfTest()) return privateDecrypt({ key, padding: constants.RSA_PKCS1_PADDING }, encrypted);
  if (algorithm !== CMS_OID.oaep) throw new Error('unsupported key transport');
  // [0] digest, [1] mask generation with its digest; default SHA-1
  const parameters = kids(kids(r.algorithm)[1]);
  const field = (tag: number): Tlv | undefined => kids(parameters.find((p) => p.tag === tag))[0];
  const digestOf = (a: Tlv | undefined): string => (a ? HASHES[typeOf(buf, a)]! : 'sha1');
  const mask = field(0xa1);
  const [digest, maskDigest] = [digestOf(field(0xa0)), digestOf(mask && kids(mask)[1])];
  return digest === maskDigest
    ? privateDecrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: digest }, encrypted)
    : unpadOaep(privateDecrypt({ key, padding: constants.RSA_NO_PADDING }, encrypted), digest, maskDigest, keyLength);
}

let v15Safe: boolean | undefined;

/**
 * Does the runtime hide wrong RSA PKCS #1 v1.5 padding (implicit rejection: a value made from
 * key and input in place of an error)? Without it an answer would tell whether the padding
 * was right, and with enough answers messages can be read and signatures forged. false:
 * openEnveloped refuses such messages. Tested once.
 */
export function rsaV15SelfTest(): boolean {
  if (v15Safe !== undefined) return v15Safe;
  try {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const decrypt = (block: Buffer): Buffer => privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, block);
    const good = randomBytes(32);
    v15Safe = decrypt(publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_PADDING }, good)).equals(good)
      && [Buffer.from([0, 1]), Buffer.from([0, 2])].every((start) => { // wrong type; right type without an end of the padding
        const bad = publicEncrypt({ key: publicKey, padding: constants.RSA_NO_PADDING }, Buffer.concat([start, Buffer.alloc(254, 0xff)]));
        return decrypt(bad).equals(decrypt(bad));
      });
  } catch {
    v15Safe = false;
  }
  return v15Safe;
}

// ── content ──────────────────────────────────────────────────────────────────

const CIPHERS: Record<string, { name: string; keyLength: number; gcm?: true }> = {
  '1.2.840.113549.3.7': { name: 'des-ede3-cbc', keyLength: 24 },
  [CMS_OID.aes128Cbc]: { name: 'aes-128-cbc', keyLength: 16 },
  '2.16.840.1.101.3.4.1.22': { name: 'aes-192-cbc', keyLength: 24 },
  [CMS_OID.aes256Cbc]: { name: 'aes-256-cbc', keyLength: 32 },
  [CMS_OID.aes128Gcm]: { name: 'aes-128-gcm', keyLength: 16, gcm: true },
  '2.16.840.1.101.3.4.1.26': { name: 'aes-192-gcm', keyLength: 24, gcm: true },
  [CMS_OID.aes256Gcm]: { name: 'aes-256-gcm', keyLength: 32, gcm: true },
};

/** `rest`: what follows the encrypted content ([1] authenticated attributes, the tag). */
function contentDecipher(cms: Buffer, algorithm: Tlv, rest: readonly Tlv[], key: Buffer) {
  const { name, gcm } = CIPHERS[typeOf(cms, algorithm)]!;
  const parameters = kids(algorithm)[1]!;
  if (!gcm) return createDecipheriv(name, key, octets(cms, parameters));
  const [nonce, tagLength] = kids(parameters);
  const mac = octets(cms, rest.find((t) => (t.tag & ~0x20) === 0x04)!);
  if (mac.length < 12 || mac.length !== (tagLength ? content(cms, tagLength)[0] : 12)) throw new Error('tag length'); // a short tag is easy to forge
  const d = createDecipheriv(name as 'aes-256-gcm', key, octets(cms, nonce!), { authTagLength: mac.length });
  const attributes = rest.find((t) => t.tag === 0xa1);
  if (attributes) d.setAAD(cmsDer(0x31, content(cms, attributes))); // RFC 5083 2.2: with the tag SET OF
  return d.setAuthTag(mac);
}

/**
 * The decrypted entity. `id`: the entry of the message that `key` belongs to (decryptionKey()).
 * One private-key operation. Throws SmimeOpenError.
 *
 * With AES-CBC the content is not authenticated: a changed message may open with other text.
 */
export function openEnveloped(cms: Buffer, key: OwnKey, id: RecipientId): Buffer {
  return guarded(() => {
    const text = (i: RecipientId): string => ('issuerSerial' in i ? i.issuerSerial : i.subjectKeyId); // only the first has a colon
    const m = parseEnveloped(cms);
    const recipient = m.recipients.find((r) => text(r.id) === text(id))!;
    const [type, algorithm, encrypted] = kids(m.encryptedContentInfo);
    const cipher = CIPHERS[typeOf(cms, algorithm)]!;
    if (decodeOid(content(cms, type!)) !== CMS_OID.data || !!cipher.gcm !== m.authenticated) throw new Error('unsupported content');
    const data = octets(cms, encrypted!);

    let contentKey: Buffer | undefined;
    try {
      contentKey = recipient.originator ? agreedKey(cms, recipient, key) : transportedKey(cms, recipient, key, cipher.keyLength);
    } catch { /* told apart only after the content step */ }
    const recovered = contentKey !== undefined;
    contentKey ??= randomBytes(cipher.keyLength);
    if (contentKey.length !== cipher.keyLength) contentKey = createHash('sha256').update(contentKey).digest().subarray(0, cipher.keyLength);

    const d = contentDecipher(cms, algorithm!, m.rest, contentKey);
    const head = d.update(data);
    const tail = d.final();
    if (!recovered) throw new Error('no content key');
    return tail.length ? Buffer.concat([head, tail]) : head;
  });
}

/** The content inside signed-data (application/pkcs7-mime; smime-type=signed-data). The signature is not checked. */
export function unwrapSigned(cms: Buffer): Buffer {
  return guarded(() => {
    const encapsulated = contentOf(cms, [CMS_OID.signedData]).fields[2]; // after version, digestAlgorithms
    if (typeOf(cms, encapsulated) !== CMS_OID.data) throw new Error('content type is not data');
    // exactly one octet string, as strict as the check of the signature: both must see the same content
    const [, explicit, second] = kids(encapsulated);
    const [value, more] = kids(explicit);
    if (explicit?.tag !== 0xa0 || second || !value || more || (value.tag & ~0x20) !== 0x04) throw new Error('not one octet string');
    return octets(cms, value);
  });
}
