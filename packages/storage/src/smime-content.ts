/**
 * Encrypted or signed? Both kinds of opaque S/MIME mail (RFC 8551) are
 * application/pkcs7-mime with a file name smime.p7m; the smime-type parameter is
 * optional and not kept in the attachment row. The CMS content itself names its
 * type in the first bytes, so that decides. Used by the check (smime/verify.ts) and
 * for mail stored without a verdict (api-gateway lib/smime-info.ts). Pure.
 */

import { paramValue, parseMimeTree } from './mime/tree.js';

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
 * sha256 of the signature of an S/MIME multipart/signed message (its second and last part), else undefined.
 * Only this part is no attachment of the message: a file that is merely named smime.p7s is one.
 */
export function signaturePartOf(raw: Buffer, attachments: ReadonlyArray<{ mimeType: string; filename: string; sha256: string; buffer: Buffer }>): string | undefined {
  const last = attachments.at(-1);
  if (!last || !isSmimeSignaturePart(last) || cmsKind(last.buffer) !== 'signed') return undefined;
  const { type, subtype, params, children } = parseMimeTree(raw);
  const second = children[1];
  if (type !== 'multipart' || subtype !== 'signed' || !second || children.length !== 2) return undefined;
  if (!/^(application\/(x-)?pkcs7-signature)?$/i.test(paramValue(params, 'protocol') ?? '')) return undefined; // OpenPGP
  const filename = (second.disposition && paramValue(second.disposition.params, 'filename')) ?? paramValue(second.params, 'name') ?? '';
  return isSmimeSignaturePart({ mimeType: `${second.type}/${second.subtype}`, filename }) ? last.sha256 : undefined;
}

/** Has the message an attachment besides its signature? For the rules. */
export function hasAttachment(m: { attachments: ReadonlyArray<{ sha256: string }>; signaturePart?: string }): boolean {
  return m.attachments.some((a) => a.sha256 !== m.signaturePart);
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
 * For a message stored without a check (Sent copy, import): the server's clock for the check on
 * the first read (it judges certificates at the arrival, and a withdrawn one must not become good
 * again by a date a client or an archive gives), and the signature part for the lists until then.
 */
export function importedSmimeMeta(m: Parameters<typeof smimeEntity>[0] & { signaturePart?: string }): { smimeMeta?: string } {
  const { signaturePart } = m;
  return smimeEntity(m) || m.attachments.some(isSmimeSignaturePart)
    ? { smimeMeta: JSON.stringify({ skippedAt: new Date(), ...(signaturePart ? { signaturePart } : {}) }) } : {};
}
