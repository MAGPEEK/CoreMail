/**
 * Certificates of people outside, offered to a user for encryption (docs/plans/smime-security.md
 * 3.2): from a correctly signed mail, whoever issued the certificate, or from a file. Nothing
 * here is trusted: the user compares the fingerprint and accepts (smime/contacts.ts).
 *
 * The certificates inside a mail are not covered by its signature. Only the signer's own is
 * bound to it; a separate encryption certificate (`fingerprint` ≠ `signFingerprint`) is not.
 */
import { canonicalAddress } from '../idn.js';
import { cmsKind } from '../smime-content.js';
import {
  allowsMail, announcedCapabilities, KU_KEY_AGREEMENT, KU_KEY_ENCIPHERMENT, preferredCertificate, readCert, signedDataCertificates, type CertInfo,
} from './cms-verify.js';
import { certificateFingerprint } from './key-crypto.js';
import { checkSmime } from './verify.js';

const MAX_FILE_BYTES = 64 * 1024;
const MAX_FILE_CERTS = 10;

export interface ContactCandidate {
  /** the certificate to encrypt to */
  fingerprint: string;
  /** the certificate that signs; '' from a file */
  signFingerprint: string;
  certDer: Buffer;
  /** rfc822Names, canonical; empty: the certificate names no address */
  addresses: string[];
  /** as stated in the certificate */
  subjectName: string;
  issuerName: string;
  /** issuer and subject have the same name */
  selfSigned: boolean;
  notBefore: Date;
  notAfter: Date;
  /** algorithm identifiers the signer announced; RSA-OAEP only when it is the form with SHA-256 */
  capabilities: string[];
  problem: 'expired' | 'not-yet-valid' | 'weak' | 'unsupported-key' | 'sign-only' | 'not-for-email' | null;
}

const addressesOf = (c: CertInfo): string[] => [...new Set(c.emails.map(canonicalAddress))];

/** The key usage allows encryption with this kind of key. */
const mayEncrypt = (c: CertInfo): boolean =>
  c.keyUsage === null || (c.keyUsage & (c.x509.publicKey.asymmetricKeyType === 'ec' ? KU_KEY_AGREEMENT : KU_KEY_ENCIPHERMENT)) !== 0;

/** Why nothing can be encrypted to it now; a lasting reason before one that time changes. */
function problemOf(c: CertInfo): ContactCandidate['problem'] {
  const { asymmetricKeyType: type, asymmetricKeyDetails: details } = c.x509.publicKey;
  const curve = type === 'ec' && ['prime256v1', 'secp384r1'].includes(details?.namedCurve ?? '');
  if (c.key === 'refused' || !(type === 'rsa' || curve)) return 'unsupported-key';
  if (c.key === 'weak') return 'weak';
  if (!allowsMail(c)) return 'not-for-email';
  if (!mayEncrypt(c)) return 'sign-only';
  const now = new Date();
  if (now > c.notAfter) return 'expired';
  return now < c.notBefore ? 'not-yet-valid' : null;
}

function candidate(c: CertInfo, signFingerprint: string, capabilities: string[]): ContactCandidate {
  const certDer = c.x509.raw;
  return {
    fingerprint: certificateFingerprint(certDer), signFingerprint, certDer, addresses: addressesOf(c),
    subjectName: c.subjectText, issuerName: c.issuerText, selfSigned: c.selfIssued,
    notBefore: c.notBefore, notAfter: c.notAfter, capabilities, problem: problemOf(c),
  };
}

/** The certificate for mail to the signer; null: no correct signature over what the reader shows. */
export async function candidateFromSignedMessage(raw: Buffer): Promise<ContactCandidate | null> {
  const { signature, from } = await checkSmime(raw, { ownCertificate: async () => null });
  if (!signature) return null;
  const { signer, certs } = signature;
  const named = addressesOf(signer);
  // the sender when the certificate is his, or names nobody; else (a list rewrote From) whom it names
  const wanted = from && (named.length === 0 || named.includes(from)) ? [from] : named;
  const names = (c: CertInfo): boolean => addressesOf(c).some((a) => wanted.includes(a));

  const preferred = preferredCertificate(signature);
  const others = certs.filter((c) => !c.der.equals(signer.der) && names(c) && mayEncrypt(c));
  const chosen = preferred && (preferred.emails.length === 0 || names(preferred)) && mayEncrypt(preferred) ? preferred
    : !mayEncrypt(signer) && others[0] && others.every((c) => c.der.equals(others[0]!.der)) ? others[0]
      : signer; // when it can only sign, that is the answer
  return candidate(chosen, certificateFingerprint(signer.x509.raw), announcedCapabilities(signature));
}

const PEM = /-----BEGIN (CERTIFICATE|PKCS7|CMS)-----([A-Za-z0-9+/=\s]+)-----END \1-----/g;

/** The certificates of a .cer, .crt (DER, PEM) or .p7b file; none for a file that is too large or something else. */
export function candidatesFromFile(file: Buffer): ContactCandidate[] {
  if (file.length > MAX_FILE_BYTES) return [];
  const blocks = [...file.toString('latin1').matchAll(PEM)].map((m) => Buffer.from(m[2]!, 'base64'));
  try {
    const certs = (blocks.length ? blocks : [file])
      .flatMap((b) => (cmsKind(b) === 'signed' ? signedDataCertificates(b) : [b])).slice(0, MAX_FILE_CERTS)
      .flatMap((der) => readCert(der) ?? []);
    const people = certs.filter((c) => !c.ca);
    // a self-made certificate often calls itself an authority: left out only next to somebody it may have issued
    const found = (people.length ? people : certs).map((c) => candidate(c, '', []));
    return found.filter((c, i) => found.findIndex((o) => o.fingerprint === c.fingerprint) === i);
  } catch {
    return [];
  }
}
