/**
 * Verification of a detached CMS SignedData (RFC 5652) and of the signer's
 * certificate with Node's `crypto` only.
 *
 * Why not node-forge: `forge.pkcs7` has no `verify()` implementation and cannot
 * parse EC certificates. The subset needed here is small enough to implement on a
 * minimal BER/DER reader that keeps exact byte offsets (signatures are computed
 * over the original encoding, re-encoding would break them).
 *
 * Supported: RSA PKCS#1 v1.5, RSASSA-PSS, ECDSA; SHA-1/224/256/384/512;
 * issuerAndSerialNumber and subjectKeyIdentifier signer ids; definite and
 * indefinite (BER) lengths. Strict where a lax reader can be tricked: exactly one
 * signer, no embedded content, signed attributes with content type and digest,
 * one digest algorithm throughout.
 *
 * Trust is fail-closed, not a full RFC 5280 validation: a certificate that needs a
 * check missing here (name constraints, an unknown critical extension) is not
 * confirmed. Names and addresses come from the encoded fields, never from printed
 * strings. The input is a stranger's: size, element and certificate counts, key
 * sizes and the number of signature checks are limited.
 */
import { createHash, verify as cryptoVerify, X509Certificate, constants, type KeyObject } from 'node:crypto';

/** Largest CMS object looked at (a signature with its certificates has a few KB). */
export const MAX_CMS_BYTES = 1024 * 1024;
const MAX_CERTS = 32;
const MAX_NODES = 50_000;
const MAX_DEPTH = 40;
/** CA certificates between signer and anchor. */
const MAX_PATH = 6;
/** Certificate signature checks per message. */
const MAX_PATH_CHECKS = 24;

// ── minimal BER/DER reader ───────────────────────────────────────────────────

export interface Tlv {
  tag: number;          // first identifier octet (class+constructed+number, low-tag form)
  start: number;        // offset of the identifier octet
  contentStart: number;
  contentEnd: number;   // exclusive (for indefinite length: before the EOC)
  end: number;          // exclusive, incl. EOC
  children?: Tlv[];
}

export function readTlv(buf: Buffer, pos: number, depth = 0, budget = { nodes: MAX_NODES }): Tlv {
  if (depth > MAX_DEPTH) throw new Error('ASN.1 nesting too deep');
  if (--budget.nodes < 0) throw new Error('ASN.1 has too many elements');
  if (pos + 2 > buf.length) throw new Error('ASN.1 truncated');
  const tag = buf[pos]!;
  if ((tag & 0x1f) === 0x1f) throw new Error('high-tag-number form not supported');
  let p = pos + 1;
  const first = buf[p++]!;
  const constructed = (tag & 0x20) !== 0;
  if (first === 0x80) {
    if (!constructed) throw new Error('indefinite length on primitive');
    const children: Tlv[] = [];
    while (true) {
      if (p + 2 > buf.length) throw new Error('ASN.1 truncated (EOC)');
      if (buf[p] === 0 && buf[p + 1] === 0) {
        return { tag, start: pos, contentStart: pos + 2, contentEnd: p, end: p + 2, children };
      }
      const c = readTlv(buf, p, depth + 1, budget);
      children.push(c);
      p = c.end;
    }
  }
  let len = first;
  if (first & 0x80) {
    const n = first & 0x7f;
    if (n > 4 || p + n > buf.length) throw new Error('ASN.1 length too large');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p++]!;
  }
  const contentStart = p;
  const contentEnd = p + len;
  if (contentEnd > buf.length) throw new Error('ASN.1 truncated');
  const node: Tlv = { tag, start: pos, contentStart, contentEnd, end: contentEnd };
  if (constructed) {
    const children: Tlv[] = [];
    let q = contentStart;
    while (q < contentEnd) { const c = readTlv(buf, q, depth + 1, budget); children.push(c); q = c.end; }
    if (q !== contentEnd) throw new Error('ASN.1 element exceeds its container');
    node.children = children;
  }
  return node;
}

const raw = (buf: Buffer, t: Tlv) => buf.subarray(t.start, t.end);
const content = (buf: Buffer, t: Tlv) => buf.subarray(t.contentStart, t.contentEnd);
const kids = (t: Tlv | undefined): Tlv[] => t?.children ?? [];

export function decodeOid(bytes: Buffer): string {
  if (bytes.length > 64) throw new Error('object identifier too long');
  const out: number[] = [];
  let v = 0;
  for (let i = 0; i < bytes.length; i++) {
    v = v * 128 + (bytes[i]! & 0x7f);
    if (!(bytes[i]! & 0x80)) {
      if (out.length === 0) { const a = v < 80 ? Math.floor(v / 40) : 2; out.push(a, v - a * 40); } else out.push(v);
      v = 0;
    }
  }
  return out.join('.');
}

/** OID at the start of an AlgorithmIdentifier, ContentInfo, Attribute … ('' when there is none). */
function leadingOid(buf: Buffer, t: Tlv | undefined): string {
  const o = kids(t)[0];
  return o?.tag === 0x06 ? decodeOid(content(buf, o)) : '';
}

// ── OIDs ─────────────────────────────────────────────────────────────────────

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  rsaEncryption: '1.2.840.113549.1.1.1',
  mgf1: '1.2.840.113549.1.1.8',
  rsaPss: '1.2.840.113549.1.1.10',
  commonName: '2.5.4.3',
  subjectKeyIdentifier: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  nameConstraints: '2.5.29.30',
  certificatePolicies: '2.5.29.32',
  extKeyUsage: '2.5.29.37',
  emailProtection: '1.3.6.1.5.5.7.3.4',
  anyEku: '2.5.29.37.0',
};

const DIGESTS: Record<string, string> = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.4': 'sha224',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
};
/** Signature algorithms that name their digest (RSA-with-SHA*, ECDSA-with-SHA*). */
const SIG_DIGEST: Record<string, { key: 'rsa' | 'ec'; digest: string }> = {
  '1.2.840.113549.1.1.5': { key: 'rsa', digest: 'sha1' }, '1.2.840.113549.1.1.14': { key: 'rsa', digest: 'sha224' },
  '1.2.840.113549.1.1.11': { key: 'rsa', digest: 'sha256' }, '1.2.840.113549.1.1.12': { key: 'rsa', digest: 'sha384' },
  '1.2.840.113549.1.1.13': { key: 'rsa', digest: 'sha512' },
  '1.2.840.10045.4.1': { key: 'ec', digest: 'sha1' }, '1.2.840.10045.4.3.1': { key: 'ec', digest: 'sha224' },
  '1.2.840.10045.4.3.2': { key: 'ec', digest: 'sha256' }, '1.2.840.10045.4.3.3': { key: 'ec', digest: 'sha384' },
  '1.2.840.10045.4.3.4': { key: 'ec', digest: 'sha512' },
};
const STRONG_DIGESTS = new Set(['sha256', 'sha384', 'sha512']);
const STRONG_CURVES = new Set(['prime256v1', 'secp384r1', 'secp521r1', 'brainpoolP256r1', 'brainpoolP384r1', 'brainpoolP512r1']);

/** The one digest of an AlgorithmIdentifier of RSASSA-PSS (hash and mask generation), null when they differ. */
function pssDigest(buf: Buffer, alg: Tlv | undefined): string | null {
  const params = kids(kids(alg)[1]);
  const field = (tag: number) => kids(params.find((p) => p.tag === tag))[0];
  const hash = field(0xa0);
  const mgf = field(0xa1);
  if (!hash || !mgf || leadingOid(buf, mgf) !== OID.mgf1) return null; // the defaults are SHA-1
  const digest = DIGESTS[leadingOid(buf, hash)];
  return digest && DIGESTS[leadingOid(buf, kids(mgf)[1])] === digest ? digest : null;
}

// ── certificates ─────────────────────────────────────────────────────────────

export interface CertInfo {
  der: Buffer;
  x509: X509Certificate;
  issuerDer: Buffer;
  serialHex: string;   // canonical: lower-case, no leading zeros
  ski: Buffer | null;
  /** every rfc822Name of the subject alternative name */
  emails: string[];
  commonName: string | null;
  /** first octet of the key usage bits; null = no key usage extension */
  keyUsage: number | null;
  /** extended key usage; null = no such extension */
  eku: string[] | null;
  ca: boolean;
  pathLen: number;
  /** has an extension whose limits are not evaluated here */
  unchecked: string | null;
  notBefore: Date;
  notAfter: Date;
  /** key or issuer's signature below today's minimum */
  weak: boolean;
}

const KU_SIGN = 0x80 | 0x40; // digitalSignature | nonRepudiation (contentCommitment)
const KU_CERT_SIGN = 0x04;
const CHECKED_EXTENSIONS = new Set([OID.keyUsage, OID.subjectAltName, OID.basicConstraints, OID.extKeyUsage,
  OID.certificatePolicies]); // policies: no certain policy is asked for, so they limit nothing

function canonSerial(bytes: Buffer): string {
  return bytes.toString('hex').replace(/^(00)+(?=.)/, '').toLowerCase();
}

/** Text of a DirectoryString. */
function directoryString(buf: Buffer, t: Tlv): string {
  const bytes = content(buf, t);
  if (t.tag === 0x1e) return Buffer.from(bytes.subarray(0, bytes.length & ~1)).swap16().toString('utf16le');
  return bytes.toString(t.tag === 0x0c ? 'utf8' : 'latin1');
}

/** Small enough to calculate with, whatever a stranger put into the certificate. */
function keyState(key: KeyObject): 'ok' | 'weak' | 'refused' {
  const d = key.asymmetricKeyDetails;
  if (key.asymmetricKeyType === 'rsa' || key.asymmetricKeyType === 'rsa-pss') {
    const bits = d?.modulusLength ?? 0;
    const e = d?.publicExponent ?? 0n;
    if (bits > 8192 || e > 0xffff_ffff_ffff_ffffn) return 'refused';
    return bits >= 2048 && e >= 3n ? 'ok' : 'weak';
  }
  if (key.asymmetricKeyType === 'ec') return d?.namedCurve ? (STRONG_CURVES.has(d.namedCurve) ? 'ok' : 'weak') : 'refused';
  return 'refused';
}

/** A certificate with what the checks need; null when it cannot be read or its key is not acceptable. */
export function parseCert(der: Buffer): CertInfo | null {
  try {
    const cert = readTlv(der, 0);
    const [tbs, sigAlg] = kids(cert);
    const f = kids(tbs);
    const off = f[0]?.tag === 0xa0 ? 1 : 0; // [0] version
    const extensions = new Map<string, { critical: boolean; value: Buffer }>();
    for (const ext of kids(kids(f.find((x) => x.tag === 0xa3))[0])) {
      const e = kids(ext);
      const oid = leadingOid(der, ext);
      if (!oid || extensions.has(oid)) return null; // RFC 5280 4.2: at most once
      extensions.set(oid, { critical: e.length === 3 && content(der, e[1]!)[0] !== 0, value: content(der, e[e.length - 1]!) });
    }
    const extension = (oid: string): { buf: Buffer; node: Tlv } | null => {
      const e = extensions.get(oid);
      return e ? { buf: e.value, node: readTlv(e.value, 0) } : null;
    };

    const ski = extension(OID.subjectKeyIdentifier);
    const san = extension(OID.subjectAltName);
    const ku = extension(OID.keyUsage);
    const eku = extension(OID.extKeyUsage);
    const bc = extension(OID.basicConstraints);
    const bcKids = kids(bc?.node);
    const ca = bcKids[0]?.tag === 0x01 && content(bc!.buf, bcKids[0])[0] !== 0;
    const len = ca && bcKids[1] ? content(bc!.buf, bcKids[1]) : null;

    // the last common name of the subject; one attribute per set in practice
    const cn = kids(f[off + 4]).flatMap(kids).filter((a) => leadingOid(der, a) === OID.commonName).at(-1);
    const cnValue = kids(cn)[1];

    const x509 = new X509Certificate(der);
    const key = keyState(x509.publicKey);
    if (key === 'refused') return null;
    const certSig = leadingOid(der, sigAlg);
    const certDigest = certSig === OID.rsaPss ? pssDigest(der, sigAlg) : SIG_DIGEST[certSig]?.digest;

    return {
      der, x509,
      issuerDer: raw(der, f[off + 2]!),
      serialHex: canonSerial(content(der, f[off]!)),
      ski: ski && content(ski.buf, ski.node),
      emails: kids(san?.node).filter((n) => n.tag === 0x81).map((n) => content(san!.buf, n).toString('latin1'))
        .filter((a) => /^[^\x00-\x20<>",;:@\x7f-\uffff]+@[^\x00-\x20<>",;:@\x7f-\uffff]+$/.test(a)),
      commonName: cnValue ? directoryString(der, cnValue).replace(/\p{C}/gu, ' ').trim().slice(0, 200) || null : null,
      keyUsage: ku ? content(ku.buf, ku.node)[1] ?? 0 : null, // BIT STRING: [0] = unused bits
      eku: eku && kids(eku.node).map((n) => decodeOid(content(eku.buf, n))),
      ca,
      pathLen: len ? (len.length === 1 && len[0]! < 0x80 ? len[0]! : 0) : MAX_PATH,
      unchecked: extensions.has(OID.nameConstraints) ? OID.nameConstraints
        : [...extensions].find(([oid, e]) => e.critical && !CHECKED_EXTENSIONS.has(oid))?.[0] ?? null,
      notBefore: new Date(x509.validFrom),
      notAfter: new Date(x509.validTo),
      weak: key === 'weak' || !certDigest || !STRONG_DIGESTS.has(certDigest),
    };
  } catch {
    return null;
  }
}

const isValidAt = (c: CertInfo, at: Date): boolean => at >= c.notBefore && at <= c.notAfter;

/**
 * Is there a path from the signer's certificate over the certificates of the
 * message to a trust anchor? 'weak': only one that uses a weak key or signature.
 */
export function evaluatePath(leaf: CertInfo, pool: readonly CertInfo[], at: Date, anchors: readonly CertInfo[]): 'trusted' | 'weak' | 'untrusted' {
  if (leaf.unchecked) return 'untrusted';
  let checks = MAX_PATH_CHECKS;
  let weakPath = false;
  const issued = (issuer: CertInfo, c: CertInfo): boolean =>
    c.x509.checkIssued(issuer.x509) && checks-- > 0 && c.x509.verify(issuer.x509.publicKey);
  const mayIssue = (c: CertInfo, below: number): boolean => c.ca && c.pathLen >= below && !c.unchecked && isValidAt(c, at)
    && (!c.eku || c.eku.includes(OID.emailProtection) || c.eku.includes(OID.anyEku));

  const search = (cur: CertInfo, path: readonly CertInfo[], weak: boolean): boolean => {
    const below = path.length - 1; // CA certificates between the next issuer and the signer
    for (const a of anchors) {
      if (!mayIssue(a, below) || (a.keyUsage !== null && !(a.keyUsage & KU_CERT_SIGN)) || !issued(a, cur)) continue;
      if (!weak) return true;
      weakPath = true;
    }
    if (path.length > MAX_PATH) return false;
    return pool.some((c) => !path.includes(c) && mayIssue(c, below) && ((c.keyUsage ?? 0) & KU_CERT_SIGN) !== 0
      && issued(c, cur) && search(c, [...path, c], weak || c.weak));
  };
  if (search(leaf, [leaf], leaf.weak)) return 'trusted';
  return weakPath ? 'weak' : 'untrusted';
}

function parseTime(buf: Buffer, t: Tlv): Date | null {
  const s = content(buf, t).toString('latin1');
  const m = t.tag === 0x17
    ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s)
    : /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (!m) return null;
  let y = Number(m[1]);
  if (t.tag === 0x17) y += y < 50 ? 2000 : 1900;
  return new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
}

// ── SignedData verification ──────────────────────────────────────────────────

/** Why a correct signature does not confirm its signer, in the order they are reported. */
export type SignerReason = 'expired' | 'not-yet-valid' | 'weak' | 'not-for-email' | 'untrusted-issuer';

export type CmsVerifyResult =
  /** The signature does not fit the content, or cannot be evaluated here. */
  | { ok: false; reason: 'altered' | 'unsupported'; detail: string }
  | {
    /** The signature is correct over exactly this content. */
    ok: true;
    /** null: the certificate comes from a trust anchor and may sign mail */
    reason: SignerReason | null;
    emails: string[];
    commonName: string | null;
    notBefore: Date;
    notAfter: Date;
    /** as claimed by the signer — reported, never used */
    signingTime: Date | null;
    digestAlgorithm: string;
  };

export interface CmsVerifyOptions {
  /** The time the certificate is judged at (arrival of the message). */
  at: Date;
  anchors: readonly CertInfo[];
}

/** Verifies the ContentInfo(SignedData) `der` as detached signature of `signedContent`. Never throws. */
export function verifyDetachedCms(der: Buffer, signedContent: Buffer, opts: CmsVerifyOptions): CmsVerifyResult {
  try {
    return verifyCms(der, signedContent, opts);
  } catch (e) {
    return { ok: false, reason: 'unsupported', detail: `unreadable CMS structure: ${(e as Error).message}` };
  }
}

function verifyCms(der: Buffer, signedContent: Buffer, opts: CmsVerifyOptions): CmsVerifyResult {
  const unsupported = (detail: string): CmsVerifyResult => ({ ok: false, reason: 'unsupported', detail });
  const altered = (detail: string): CmsVerifyResult => ({ ok: false, reason: 'altered', detail });
  if (der.length > MAX_CMS_BYTES) return unsupported('signature too large');

  const ci = readTlv(der, 0);
  if (leadingOid(der, ci) !== OID.signedData) return unsupported('not a CMS SignedData');
  // version, digestAlgorithms, encapContentInfo, [0] certificates?, [1] crls?, signerInfos
  const sd = kids(kids(kids(ci)[1])[0]);
  const encap = sd[2];
  if (leadingOid(der, encap) !== OID.data) return unsupported('content type is not data');
  if (kids(encap).length > 1) return unsupported('embedded content in a detached signature');
  let i = 3;
  const certNodes = sd[i]?.tag === 0xa0 ? kids(sd[i++]) : [];
  if (sd[i]?.tag === 0xa1) i++;
  const signers = kids(sd[i]);
  if (signers.length !== 1) return unsupported(`${signers.length} signers`);
  if (certNodes.length > MAX_CERTS) return unsupported('too many certificates');

  // version, sid, digestAlgorithm, [0] signedAttrs, signatureAlgorithm, signature
  const f = kids(signers[0]);
  const sid = f[1];
  const digestAlgorithm = DIGESTS[leadingOid(der, f[2])];
  if (!digestAlgorithm) return unsupported(`digest algorithm ${leadingOid(der, f[2])}`);
  const signedAttrs = f[3];
  if (signedAttrs?.tag !== 0xa0) return unsupported('no signed attributes');
  if (der[signedAttrs.start + 1] === 0x80) return unsupported('signed attributes not in DER');
  const sigAlg = leadingOid(der, f[4]);
  const sigNode = f[5];
  if (!sid || sigNode?.tag !== 0x04) return unsupported('malformed SignerInfo');

  const sigDigest = sigAlg === OID.rsaPss ? pssDigest(der, f[4]) : sigAlg === OID.rsaEncryption ? digestAlgorithm : SIG_DIGEST[sigAlg]?.digest;
  if (!sigDigest) return unsupported(`signature algorithm ${sigAlg}`);
  if (sigDigest !== digestAlgorithm) return unsupported('two different digest algorithms');

  const attribute = (oid: string): Tlv | null => {
    const found = kids(signedAttrs).filter((a) => leadingOid(der, a) === oid);
    const values = kids(kids(found[0])[1]);
    return found.length === 1 && values.length === 1 ? values[0]! : null;
  };
  const contentType = attribute(OID.contentType);
  const messageDigest = attribute(OID.messageDigest);
  if (contentType?.tag !== 0x06 || decodeOid(content(der, contentType)) !== OID.data) return unsupported('signed attributes without the content type');
  if (messageDigest?.tag !== 0x04) return unsupported('signed attributes without the message digest');

  const certs = certNodes.filter((c) => c.tag === 0x30).flatMap((c) => parseCert(raw(der, c)) ?? []);
  const [sidIssuer, sidSerial] = kids(sid);
  const signer = sid.tag === 0x30
    ? sidIssuer && sidSerial && certs.find((c) => c.serialHex === canonSerial(content(der, sidSerial)) && c.issuerDer.equals(raw(der, sidIssuer)))
    : sid.tag === 0x80 ? certs.find((c) => c.ski?.equals(content(der, sid))) : undefined;
  if (!signer) return unsupported('no usable certificate of the signer');

  if (!createHash(digestAlgorithm).update(signedContent).digest().equals(content(der, messageDigest))) return altered('content does not match the signature');

  // signed is the DER SET OF: the same bytes with the tag [0] IMPLICIT → SET (0x31)
  const data = Buffer.from(raw(der, signedAttrs));
  data[0] = 0x31;
  const key = signer.x509.publicKey;
  const family = key.asymmetricKeyType === 'ec' ? 'ec' : 'rsa';
  if (family !== (SIG_DIGEST[sigAlg]?.key ?? 'rsa') || (key.asymmetricKeyType === 'rsa-pss' && sigAlg !== OID.rsaPss)) return unsupported('signature algorithm does not fit the key');
  const signature = content(der, sigNode);
  const correct = sigAlg === OID.rsaPss
    ? cryptoVerify(digestAlgorithm, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_AUTO }, signature)
    : cryptoVerify(digestAlgorithm, data, key, signature);
  if (!correct) return altered('the signature is wrong');

  const reason = ((): SignerReason | null => {
    if (opts.at > signer.notAfter) return 'expired';
    if (opts.at < signer.notBefore) return 'not-yet-valid';
    if (signer.weak || !STRONG_DIGESTS.has(digestAlgorithm)) return 'weak';
    const path = evaluatePath(signer, certs, opts.at, opts.anchors);
    if (path === 'weak') return 'weak';
    if (!signer.eku?.includes(OID.emailProtection) || (signer.keyUsage !== null && !(signer.keyUsage & KU_SIGN))) return 'not-for-email';
    return path === 'trusted' ? null : 'untrusted-issuer';
  })();
  const time = attribute(OID.signingTime);
  return {
    ok: true, reason, emails: signer.emails, commonName: signer.commonName,
    notBefore: signer.notBefore, notAfter: signer.notAfter, signingTime: time && parseTime(der, time), digestAlgorithm,
  };
}
