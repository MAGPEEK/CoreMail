/**
 * Encrypted or signed? Both kinds of opaque S/MIME mail (RFC 8551) are
 * application/pkcs7-mime with a file name smime.p7m; the smime-type parameter is
 * optional and not kept in the attachment row. The CMS content itself names its
 * type in the first bytes, so that decides. Used by the check (smime/verify.ts) and
 * for mail stored without a verdict (api-gateway lib/smime-info.ts). Pure.
 */

export type CmsKind = 'signed' | 'enveloped';

/** Bytes of a CMS object that {@link cmsKind} needs. */
export const CMS_HEAD_BYTES = 32;

// DER of the content type OID (RFC 5652, RFC 5083)
const CMS_KINDS: ReadonlyArray<[string, CmsKind]> = [
  ['06092a864886f70d010702', 'signed'],         // signedData
  ['06092a864886f70d010703', 'enveloped'],      // envelopedData
  ['060b2a864886f70d0109100117', 'enveloped'],  // authEnvelopedData
];

/** Content type of a CMS ContentInfo (DER or BER) from its first bytes; null = another type or no CMS. */
export function cmsKind(head: Buffer): CmsKind | null {
  const length = head[1];
  if (head[0] !== 0x30 || length === undefined) return null;
  const oidAt = 2 + (length > 0x80 ? length & 0x7f : 0); // long-form length octets; 0x80 = indefinite
  const hex = head.subarray(oidAt, oidAt + 13).toString('hex'); // the longest OID; `head` may be a whole attachment
  return CMS_KINDS.find(([oid]) => hex.startsWith(oid))?.[1] ?? null;
}

/** A detached S/MIME signature (the second part of multipart/signed). */
export function isSmimeSignaturePart(a: { mimeType: string; filename: string }): boolean {
  return /^application\/(x-)?pkcs7-signature$/i.test(a.mimeType) || /^smime\.p7s$/i.test(a.filename);
}

/**
 * The pkcs7-mime part that is the whole content of a message, else null. A .p7m
 * file attached to a mail with text is an attachment, not an encrypted mail.
 */
export function smimeEntity<T extends { mimeType: string; filename: string }>(
  m: { bodyText: string; bodyHtml: string; attachments: readonly T[] },
): T | null {
  if (m.bodyText.trim() || m.bodyHtml.trim()) return null;
  const [part, second] = m.attachments;
  if (!part || second) return null;
  return /^application\/(x-)?pkcs7-mime$/i.test(part.mimeType) || /^smime\.p7m$/i.test(part.filename) ? part : null;
}

/**
 * For a message stored with an arrival time that a client or an archive gives: the server's
 * clock, for the S/MIME check on the first read (it judges certificates at the arrival, and
 * a withdrawn one must not become good again by a date in the past).
 */
export function importedSmimeMeta(m: Parameters<typeof smimeEntity>[0]): { smimeMeta?: string } {
  return smimeEntity(m) || m.attachments.some(isSmimeSignaturePart) ? { smimeMeta: JSON.stringify({ skippedAt: new Date() }) } : {};
}
