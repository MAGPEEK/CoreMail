/** Test helper: certificates and signed mail built with node-forge, including deliberately broken ones. */
import forge from 'node-forge';
import { X509Certificate } from 'node:crypto';
import { randomCertSerialHex } from '@coremail/core/cert-serial';

export type Keys = forge.pki.rsa.KeyPair;
export type Cert = forge.pki.Certificate;
export interface Issuer { cert: Cert; key: forge.pki.rsa.PrivateKey }
type Ext = Record<string, unknown>;

const DAY = 86_400_000;
export const days = (n: number): Date => new Date(Date.now() + n * DAY);
export const newKeys = (bits = 2048): Keys => forge.pki.rsa.generateKeyPair(bits);
export const x509 = (c: Cert): X509Certificate => new X509Certificate(forge.pki.certificateToPem(c));

export interface CertOpts {
  /** subject alternative names; default: `email` as rfc822Name */
  san?: Ext[];
  eku?: Ext | null;
  keyUsage?: Ext;
  pathLen?: number;
  extra?: Ext[];
  from?: Date;
  to?: Date;
  sha1?: boolean;
}

export function makeCert(cn: string, email: string, publicKey: forge.pki.rsa.PublicKey, issuer: Issuer | forge.pki.rsa.PrivateKey, ca = false, o: CertOpts = {}): Cert {
  const cert = forge.pki.createCertificate();
  cert.publicKey = publicKey;
  cert.serialNumber = randomCertSerialHex();
  cert.validity.notBefore = o.from ?? days(-1);
  cert.validity.notAfter = o.to ?? days(365);
  const subject = [{ name: 'commonName', value: cn }];
  cert.setSubject(subject);
  cert.setIssuer('cert' in issuer ? issuer.cert.subject.attributes : subject);
  const san = o.san ?? (email ? [{ type: 1, value: email }] : []);
  const eku = o.eku === undefined ? (ca ? null : { emailProtection: true }) : o.eku;
  cert.setExtensions([
    { name: 'basicConstraints', critical: true, cA: ca, ...(o.pathLen === undefined ? {} : { pathLenConstraint: o.pathLen }) },
    { name: 'keyUsage', critical: true, ...(o.keyUsage ?? (ca ? { keyCertSign: true } : { digitalSignature: true })) },
    ...(san.length ? [{ name: 'subjectAltName', altNames: san }] : []),
    ...(eku ? [{ name: 'extKeyUsage', ...eku }] : []),
    { name: 'subjectKeyIdentifier' },
    ...(o.extra ?? []),
  ]);
  cert.sign('cert' in issuer ? issuer.key : issuer, o.sha1 ? forge.md.sha1.create() : forge.md.sha256.create());
  return cert;
}

export interface SignOpts {
  /** further certificates in the message */
  extra?: Cert[];
  digest?: 'sha1' | 'sha256';
  signingTime?: Date;
  /** no signed attributes at all */
  noAttributes?: boolean;
  /** changes the signed attributes, then signs them again */
  attributes?: (attrs: forge.asn1.Asn1[]) => forge.asn1.Asn1[];
  /** keeps the signed content inside the object */
  embedded?: boolean;
  signers?: number;
  /** changes the SignedData fields after signing */
  signedData?: (fields: forge.asn1.Asn1[]) => void;
}

const children = (a: forge.asn1.Asn1): forge.asn1.Asn1[] => a.value as forge.asn1.Asn1[];

/** CMS SignedData over `content`, DER as base64 lines. */
export function signCms(content: string, cert: Cert, key: forge.pki.rsa.PrivateKey, o: SignOpts = {}): string {
  const { oids } = forge.pki;
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(content, 'raw');
  for (const c of [cert, ...(o.extra ?? [])]) p7.addCertificate(c);
  for (let i = 0; i < (o.signers ?? 1); i++) {
    p7.addSigner({
      key, certificate: cert, digestAlgorithm: oids[o.digest ?? 'sha256']!,
      ...(o.noAttributes ? {} : {
        authenticatedAttributes: [
          { type: oids['contentType']!, value: oids['data']! },
          { type: oids['messageDigest']! },
          { type: oids['signingTime']!, value: (o.signingTime ?? new Date()) as unknown as string },
        ],
      }),
    });
  }
  p7.sign({ detached: !o.embedded });
  const root = p7.toAsn1();
  const signedData = children(children(children(root)[1]!)[0]!);
  if (o.attributes) {
    const info = children(children(signedData.at(-1)!)[0]!);
    info[3]!.value = o.attributes(children(info[3]!));
    const set = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, children(info[3]!));
    info[5]!.value = key.sign(forge.md.sha256.create().update(forge.asn1.toDer(set).getBytes()));
  }
  o.signedData?.(signedData);
  return wrap(forge.util.encode64(forge.asn1.toDer(root).getBytes()));
}

export const wrap = (b64: string): string => b64.replace(/(.{76})/g, '$1\r\n');

export const PART = 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nSIGNED TEXT: lunch at noon.';
export const sigPart = (sig: string): string[] => ['Content-Type: application/pkcs7-signature; name="smime.p7s"',
  'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="smime.p7s"', '', sig];

export interface MailOpts {
  /** lines of the From field(s) */
  from?: string[];
  part?: string;
  /** lines after the signature part */
  after?: string[];
  /** the Content-Type parameters after the protocol */
  params?: string;
  preamble?: string;
}

/** A multipart/signed message around `part` and its signature. */
export const signedMail = (sig: string, o: MailOpts = {}): Buffer => Buffer.from([
  ...(o.from ?? ['From: CEO <ceo@victim.example>']), 'To: bob@corp.test', 'Subject: s', 'Message-ID: <s1@victim.example>', 'MIME-Version: 1.0',
  `Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; ${o.params ?? 'boundary="B1"'}`, '',
  ...(o.preamble ? [o.preamble] : []),
  '--B1', o.part ?? PART, '--B1', ...sigPart(sig), ...(o.after ?? []), '--B1--', '',
].join('\r\n'), 'latin1');
