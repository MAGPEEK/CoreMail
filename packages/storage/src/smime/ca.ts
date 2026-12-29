/**
 * The organisation mail CA (docs/plans/smime-security.md 2.1 to 2.3): its certificate,
 * the certificates of the mailboxes and the revocation list. Pure except loadMailCa.
 *
 * The CA is limited to the hosted domains by critical name constraints. A renewed CA
 * certificate has the same key and the same name, so certificates issued before stay valid
 * under both; that is why an issued certificate names its issuer by the key identifier only.
 */
import * as x509 from '@peculiar/asn1-x509';
import { AsnConvert, OctetString } from '@peculiar/asn1-schema';
import { randomCertSerialHex } from '@coremail/core/cert-serial';
import { createHash, createPublicKey, generateKeyPair, sign, X509Certificate, type KeyObject } from 'node:crypto';
import { promisify } from 'node:util';
import { canonicalAddress, canonicalDomain } from '../idn.js';
import { prisma } from '../prisma/index.js';
import { openSmimeKey, smimeCaAad } from './key-crypto.js';

export interface MailCa {
  certDer: Buffer;
  privateKey: KeyObject;
  /** earlier certificates of the same key */
  previous: Buffer[];
}

export class MailCaError extends Error {
  /**
   * domains     no domain, or one that cannot stand in a certificate
   * addresses   no address, or one the CA certificate does not cover
   * expired     the CA certificate is not valid any more
   * serial      malformed serial number for the revocation list
   */
  constructor(readonly code: 'domains' | 'addresses' | 'expired' | 'serial') {
    super(`Mail CA: ${code}`);
    this.name = 'MailCaError';
  }
}

const CA_KEY_BITS = 4096;
const MAILBOX_KEY_BITS = 3072;
const DAY = 86_400_000;
/** Certificates and lists start earlier: clocks of other computers are not exact. */
const CLOCK_SKEW = 3_600_000;
const NAME_MAX = 64; // upper bound of common name and organisation (RFC 5280 appendix A)

const newKeyPair = promisify(generateKeyPair); // in the thread pool: takes up to seconds
const bytes = (b: Buffer): ArrayBuffer => new Uint8Array(b).buffer;
const der = (value: object): Buffer => Buffer.from(AsnConvert.serialize(value));
const sha256WithRsa = () => new x509.AlgorithmIdentifier({ algorithm: '1.2.840.113549.1.1.11', parameters: null });
const extension = (extnID: string, value: object, critical = false) =>
  new x509.Extension({ extnID, critical, extnValue: new OctetString(AsnConvert.serialize(value)) });

const text = (value: string, max = NAME_MAX): string => [...value.replace(/\p{C}/gu, ' ').trim()].slice(0, max).join('').trim();

function distinguishedName(commonName: string, organisation: string): x509.Name {
  return new x509.Name([['2.5.4.3', commonName], ['2.5.4.10', organisation]].filter(([, v]) => v).map(([type, v]) =>
    new x509.RelativeDistinguishedName([new x509.AttributeTypeAndValue({ type: type!, value: new x509.AttributeValue({ utf8String: v! }) })])));
}

const publicKeyInfo = (key: KeyObject) =>
  AsnConvert.parse(createPublicKey(key).export({ type: 'spki', format: 'der' }), x509.SubjectPublicKeyInfo);
const keyId = (key: KeyObject): Buffer => createHash('sha1').update(Buffer.from(publicKeyInfo(key).subjectPublicKey)).digest();
const authorityKeyId = (ca: MailCa) =>
  extension(x509.id_ce_authorityKeyIdentifier, new x509.AuthorityKeyIdentifier({ keyIdentifier: new x509.KeyIdentifier(keyId(ca.privateKey)) }));

function signedCertificate(c: { subject: x509.Name; issuer: x509.Name; key: KeyObject; signer: KeyObject; notAfter: Date; extensions: x509.Extension[] }): Buffer {
  const tbsCertificate = new x509.TBSCertificate({
    version: x509.Version.v3,
    serialNumber: bytes(Buffer.from(randomCertSerialHex(), 'hex')),
    signature: sha256WithRsa(),
    issuer: c.issuer,
    subject: c.subject,
    validity: new x509.Validity({ notBefore: new Date(Date.now() - CLOCK_SKEW), notAfter: c.notAfter }),
    subjectPublicKeyInfo: publicKeyInfo(c.key),
    extensions: new x509.Extensions([
      ...c.extensions,
      extension(x509.id_ce_extKeyUsage, new x509.ExtendedKeyUsage([x509.id_kp_emailProtection])),
      extension(x509.id_ce_subjectKeyIdentifier, new x509.SubjectKeyIdentifier(keyId(c.key))),
    ]),
  });
  return der(new x509.Certificate({ tbsCertificate, signatureAlgorithm: sha256WithRsa(), signatureValue: bytes(sign('sha256', der(tbsCertificate), c.signer)) }));
}

/** `key`: renew the CA certificate for this key; `name` must then be the one of the first certificate. */
export async function generateCaCertificate(o: { name: string; domains: string[]; years?: number; key?: KeyObject }): Promise<{ certDer: Buffer; privateKey: KeyObject }> {
  const domains = [...new Set(o.domains.map(canonicalDomain))];
  // an empty list would allow every address, a leading dot every subdomain
  if (domains.length === 0 || !domains.every((d) => /^[\w-]+(\.[\w-]+)*$/.test(d))) throw new MailCaError('domains');
  const suffix = ' Mail CA';
  const subject = distinguishedName((text(o.name, NAME_MAX - suffix.length) + suffix).trim(), text(o.name));
  const subtrees = (names: ConstructorParameters<typeof x509.GeneralName>[0][]) =>
    new x509.GeneralSubtrees(names.map((name) => new x509.GeneralSubtree({ base: new x509.GeneralName(name) })));
  const notAfter = new Date();
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + (o.years ?? 10));

  const privateKey = o.key ?? (await newKeyPair('rsa', { modulusLength: CA_KEY_BITS })).privateKey;
  const certDer = signedCertificate({
    subject, issuer: subject, key: privateKey, signer: privateKey, notAfter,
    extensions: [
      extension(x509.id_ce_basicConstraints, new x509.BasicConstraints({ cA: true, pathLenConstraint: 0 }), true),
      extension(x509.id_ce_keyUsage, new x509.KeyUsage(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign), true),
      extension(x509.id_ce_nameConstraints, new x509.NameConstraints({
        permittedSubtrees: subtrees(domains.map((rfc822Name) => ({ rfc822Name }))),
        // everything: this CA is of no use for web servers
        excludedSubtrees: subtrees([{ dNSName: '' }, { iPAddress: '0.0.0.0/0.0.0.0' }, { iPAddress: '::/::' }]),
      }), true),
    ],
  });
  return { certDer, privateKey };
}

/** The domains a CA certificate is limited to. */
function permittedDomains(ca: x509.Certificate): string[] {
  const constraints = ca.tbsCertificate.extensions?.find((e) => e.extnID === x509.id_ce_nameConstraints);
  if (!constraints) return [];
  return [...AsnConvert.parse(constraints.extnValue, x509.NameConstraints).permittedSubtrees ?? []].flatMap((s) => s.base.rfc822Name ?? []);
}

/** Every address must be covered by the CA certificate, see {@link addressesCovered}. Never valid longer than the CA. */
export async function issueCertificate(ca: MailCa, o: { addresses: string[]; displayName: string; organisation: string; days?: number; crlUrl: string }): Promise<{ certDer: Buffer; privateKey: KeyObject }> {
  const issuer = AsnConvert.parse(ca.certDer, x509.Certificate);
  const { covered, left } = addressesCovered(o.addresses, permittedDomains(issuer));
  if (covered.length === 0 || left.length > 0) throw new MailCaError('addresses');
  const caNotAfter = issuer.tbsCertificate.validity.notAfter.getTime();
  if (caNotAfter.getTime() <= Date.now()) throw new MailCaError('expired');

  // A name like "max.mustermann" reads as a host name, and this CA excludes every host name: OpenSSL 3.5 refuses such a certificate.
  const name = (text(o.displayName) || text(covered[0]!)).replace(/^[\w-]+(\.[\w-]+)+$/, (host) => host.replaceAll('.', ' '));
  const { privateKey } = await newKeyPair('rsa', { modulusLength: MAILBOX_KEY_BITS });
  const certDer = signedCertificate({
    subject: distinguishedName(name, text(o.organisation)),
    issuer: issuer.tbsCertificate.subject,
    key: privateKey,
    signer: ca.privateKey,
    notAfter: new Date(Math.min(Date.now() + (o.days ?? 730) * DAY, caNotAfter.getTime())),
    extensions: [
      extension(x509.id_ce_basicConstraints, new x509.BasicConstraints({})),
      extension(x509.id_ce_keyUsage, new x509.KeyUsage(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment), true),
      extension(x509.id_ce_subjectAltName, new x509.SubjectAlternativeName(covered.map((rfc822Name) => new x509.GeneralName({ rfc822Name })))),
      authorityKeyId(ca),
      extension(x509.id_ce_cRLDistributionPoints, new x509.CRLDistributionPoints([new x509.DistributionPoint({
        distributionPoint: new x509.DistributionPointName({ fullName: [new x509.GeneralName({ uniformResourceIdentifier: new URL(o.crlUrl).href })] }),
      })])),
    ],
  });
  return { certDer, privateKey };
}

/** Full CRL in DER. `serialHex` as in X509Certificate.serialNumber; `number` must rise with every list. */
export function buildCrl(ca: MailCa, revoked: { serialHex: string; revokedAt: Date }[], number: number, nextUpdate: Date): Buffer {
  const revokedCertificates = revoked.map(({ serialHex, revokedAt }) => {
    // Buffer.from cuts a malformed serial short, and the certificate would silently count as not revoked
    if (!/^[0-7][0-9a-f]([0-9a-f]{2})*$/i.test(serialHex)) throw new MailCaError('serial');
    return new x509.RevokedCertificate({ userCertificate: bytes(Buffer.from(serialHex, 'hex')), revocationDate: new x509.Time(revokedAt) });
  });
  const tbsCertList = new x509.TBSCertList({
    version: x509.Version.v2,
    signature: sha256WithRsa(),
    issuer: AsnConvert.parse(ca.certDer, x509.Certificate).tbsCertificate.subject,
    thisUpdate: new x509.Time(new Date(Date.now() - CLOCK_SKEW)),
    nextUpdate: new x509.Time(nextUpdate),
    ...(revokedCertificates.length > 0 ? { revokedCertificates } : {}), // an empty list is not allowed (RFC 5280 5.1.2.6)
    crlExtensions: [authorityKeyId(ca), extension(x509.id_ce_cRLNumber, new x509.CRLNumber(number))],
  });
  return der(new x509.CertificateList({ tbsCertList, signatureAlgorithm: sha256WithRsa(), signature: bytes(sign('sha256', der(tbsCertList), ca.privateKey)) }));
}

/** null: no CA. Throws SmimeKeyUnreadableError when its key does not open. Load per use, do not keep. */
export async function loadMailCa(): Promise<MailCa | null> {
  const org = await prisma.smimeOrg.findUnique({ where: { id: 'singleton' }, select: { caCertPem: true, caPreviousPem: true, caKeyEnc: true } });
  if (!org?.caCertPem || !org.caKeyEnc) return null;
  const certDer = new X509Certificate(org.caCertPem).raw;
  return {
    certDer,
    privateKey: openSmimeKey(org.caKeyEnc, smimeCaAad(certDer), 'ca').key,
    previous: org.caPreviousPem.map((pem) => new X509Certificate(pem).raw),
  };
}

/** Canonical addresses, each once. `left`: another domain (subdomains count as such), or characters no certificate can hold. */
export function addressesCovered(addresses: string[], caDomains: string[]): { covered: string[]; left: string[] } {
  const domains = new Set(caDomains.map(canonicalDomain));
  const covered: string[] = [];
  const left: string[] = [];
  for (const address of new Set(addresses.map(canonicalAddress))) {
    // the characters parseCert (cms-verify.ts) reads back
    const domain = /^[^\x00-\x20<>",;:@\x7f-\uffff]+@([^@]+)$/.exec(address)?.[1];
    (domain && domains.has(domain) ? covered : left).push(address);
  }
  return { covered, left };
}
