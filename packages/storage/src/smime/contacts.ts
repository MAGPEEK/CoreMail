/**
 * Certificates of people outside, per user (table smime_contact_certs): taken from a signed
 * mail or a file and accepted once by the user (docs/plans/smime-security.md 3.2).
 */
import { X509Certificate } from 'node:crypto';
import { canonicalAddress } from '../idn.js';
import { prisma } from '../prisma/index.js';
import type { RecipientCert } from './cms-build.js';
import type { ContactCandidate } from './contact-candidate.js';

const AES_256_GCM = '2.16.840.1.101.3.4.1.46';
const RSA_OAEP = '1.2.840.113549.1.1.7';

export class SmimeContactError extends Error {
  constructor(readonly code: 'not-usable' | 'address-mismatch') {
    super(`Contact certificate refused: ${code}`);
    this.name = 'SmimeContactError';
  }
}

export async function listContactCertificates(userId: string): Promise<{ id: string; address: string; fingerprint: string; signFingerprint: string; trust: 'VERIFIED' | 'ACCEPTED'; notAfter: Date; acceptedAt: Date }[]> {
  return prisma.smimeContactCert.findMany({
    where: { userId },
    orderBy: { address: 'asc' },
    select: { id: true, address: true, fingerprint: true, signFingerprint: true, trust: true, notAfter: true, acceptedAt: true },
  });
}

/** false: no such entry of this user. */
export async function deleteContactCertificate(userId: string, id: string): Promise<boolean> {
  return (await prisma.smimeContactCert.deleteMany({ where: { id, userId } })).count > 0;
}

/** The certificate to encrypt to for a contact; null: none, or not valid at `at`. */
export async function contactCertificate(userId: string, address: string, at = new Date()): Promise<(RecipientCert & { trust: 'VERIFIED' | 'ACCEPTED'; fingerprint: string }) | null> {
  const row = await prisma.smimeContactCert.findUnique({ where: { userId_address: { userId, address: canonicalAddress(address) } } });
  if (!row || row.notAfter < at || new Date(new X509Certificate(row.certDer).validFrom) > at) return null;
  return {
    certDer: row.certDer, trust: row.trust, fingerprint: row.fingerprint,
    gcm: row.capabilities.includes(AES_256_GCM), oaep: row.capabilities.includes(RSA_OAEP),
  };
}

/** Stores or replaces the certificate of `address`. Throws SmimeContactError when it cannot be used for that address. */
export async function saveContactCertificate(userId: string, address: string, c: ContactCandidate, trust: 'VERIFIED' | 'ACCEPTED'): Promise<void> {
  const canonical = canonicalAddress(address);
  if (c.problem) throw new SmimeContactError('not-usable');
  if (c.addresses.length > 0 && !c.addresses.some((a) => canonicalAddress(a) === canonical)) throw new SmimeContactError('address-mismatch');
  const data = {
    certDer: c.certDer, fingerprint: c.fingerprint, signFingerprint: c.signFingerprint, trust,
    capabilities: c.capabilities, notAfter: c.notAfter, acceptedAt: new Date(),
  };
  await prisma.smimeContactCert.upsert({
    where: { userId_address: { userId, address: canonical } },
    create: { userId, address: canonical, ...data },
    update: data,
  });
}
