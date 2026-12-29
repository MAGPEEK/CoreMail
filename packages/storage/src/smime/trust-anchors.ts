/**
 * Trust anchors for signed mail: the only certificates an S/MIME signature can
 * become 'trusted' through (smime/cms-verify.ts). Never the runtime's TLS roots:
 * those are audited for web servers, not for e-mail (docs/plans/smime-security.md 3).
 */
import { parseCert, type CertInfo } from './cms-verify.js';

/**
 * PEM certificates of the authorities trusted for e-mail. Empty: the public list
 * is not decided yet; signatures with a certificate this server holds need none (smime/verify.ts). After a change of the list
 * raise SMIME_VERDICT_VERSION (smime/verify.ts), or stored verdicts keep the old one.
 */
export const EMAIL_TRUST_ANCHORS_PEM: readonly string[] = [];

const PEM = /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/g;

/** The certificates of a PEM list; an entry that cannot be read is left out. */
export function parseTrustAnchors(pems: readonly string[]): CertInfo[] {
  return pems.flatMap((pem) => [...pem.matchAll(PEM)]).flatMap((m) => parseCert(Buffer.from(m[1]!, 'base64')) ?? []);
}

let bundled: CertInfo[] | undefined;
export const emailTrustAnchors = (): CertInfo[] => (bundled ??= parseTrustAnchors(EMAIL_TRUST_ANCHORS_PEM));
