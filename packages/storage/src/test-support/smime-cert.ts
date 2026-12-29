/** Test helper: an RSA certificate made with the ASN.1 schemas and the runtime's crypto; self-signed without `issuer`. */
import { AsnConvert, OctetString } from '@peculiar/asn1-schema';
import * as x509 from '@peculiar/asn1-x509';
import { randomCertSerialHex } from '@coremail/core/cert-serial';
import { createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

const DAY = 86_400_000;
const bytes = (b: Buffer): ArrayBuffer => new Uint8Array(b).buffer;
const algorithm = () => new x509.AlgorithmIdentifier({ algorithm: '1.2.840.113549.1.1.11', parameters: null }); // RSA with SHA-256
const extension = (extnID: string, value: object, critical = false) =>
  new x509.Extension({ extnID, critical, extnValue: new OctetString(AsnConvert.serialize(value)) });

export interface TestCert { certDer: Buffer; privateKey: KeyObject }

export const newTestKey = (): KeyObject => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;

export function testCertificate(o: { cn?: string; addresses?: string[]; from?: Date; to?: Date; privateKey?: KeyObject; issuer?: TestCert;
  /** x509.KeyUsageFlags; default: signing and key encipherment. null: no such extension */
  keyUsage?: number | null;
  /** extended key usage; default: e-mail. null: no such extension */
  eku?: string[] | null;
  ca?: boolean;
} = {}): TestCert {
  const privateKey = o.privateKey ?? newTestKey();
  const spki = AsnConvert.parse(createPublicKey(privateKey).export({ type: 'spki', format: 'der' }), x509.SubjectPublicKeyInfo);
  const subject = new x509.Name([new x509.RelativeDistinguishedName([
    new x509.AttributeTypeAndValue({ type: '2.5.4.3', value: new x509.AttributeValue({ utf8String: o.cn ?? 'Test' }) }),
  ])]);
  const tbsCertificate = new x509.TBSCertificate({
    version: x509.Version.v3,
    serialNumber: bytes(Buffer.from(randomCertSerialHex(), 'hex')),
    signature: algorithm(),
    issuer: o.issuer ? AsnConvert.parse(o.issuer.certDer, x509.Certificate).tbsCertificate.subject : subject,
    subject,
    validity: new x509.Validity({ notBefore: o.from ?? new Date(Date.now() - DAY), notAfter: o.to ?? new Date(Date.now() + 365 * DAY) }),
    subjectPublicKeyInfo: spki,
    extensions: new x509.Extensions([
      ...(o.keyUsage === null ? [] : [extension(x509.id_ce_keyUsage, new x509.KeyUsage(o.keyUsage ?? (x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment)), true)]),
      ...(o.eku === null ? [] : [extension(x509.id_ce_extKeyUsage, new x509.ExtendedKeyUsage(o.eku ?? [x509.id_kp_emailProtection]))]),
      ...(o.ca ? [extension(x509.id_ce_basicConstraints, new x509.BasicConstraints({ cA: true }), true)] : []),
      extension(x509.id_ce_subjectKeyIdentifier, new x509.SubjectKeyIdentifier(createHash('sha1').update(Buffer.from(spki.subjectPublicKey)).digest())),
      ...(o.addresses?.length
        ? [extension(x509.id_ce_subjectAltName, new x509.SubjectAlternativeName(o.addresses.map((rfc822Name) => new x509.GeneralName({ rfc822Name }))))]
        : []),
    ]),
  });
  const signatureValue = bytes(sign('sha256', Buffer.from(AsnConvert.serialize(tbsCertificate)), o.issuer?.privateKey ?? privateKey));
  return { certDer: Buffer.from(AsnConvert.serialize(new x509.Certificate({ tbsCertificate, signatureAlgorithm: algorithm(), signatureValue }))), privateKey };
}
