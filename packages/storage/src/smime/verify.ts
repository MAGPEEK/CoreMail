/**
 * S/MIME state of a message (RFC 8551), stored as JSON in Message.smimeMeta:
 * at delivery (smtp-server) and, for rows without a current verdict, on the first
 * read (api-gateway lib/smime-info.ts). Rules: docs/plans/smime-security.md 7.3.
 *
 * Only the root of the message counts. What is verified is what the reader shows:
 * the signature is taken from the display parser, and after a correct signature
 * the signed part alone must give the text, HTML, attachments and calendar parts
 * of the whole message; the signer's address is compared with the sender the API answers.
 * Opaque signed mail carries its content itself: the reader shows what unwrapSigned()
 * (smime/cms-open.ts) gives, the octets the signature is checked over.
 *
 *   status  'trusted'          signature correct, certificate made out to the From address
 *                              and either held by this server for it (smime/keys.ts; no
 *                              path to an authority is looked for) or from an e-mail
 *                              trust anchor
 *           'valid-untrusted'  signature correct, signer not confirmed (reason)
 *           'invalid'          'altered' = the signature does not fit the content,
 *                              'unsupported' = it cannot be evaluated here
 *           null               not signed, or not checked
 *
 * The certificate is judged at the arrival of the message, never at the signing
 * time the signer claims nor at a date given with an import (smime-content.ts
 * importedSmimeMeta). Withdrawal is known for the certificates of this server only; one of a
 * mailbox that was deactivated at the arrival counts as withdrawn.
 *
 * Header fields are never covered: a genuine signed mail can be sent again with another
 * subject, date or reply address. 'trusted' says who signed the content, not more.
 */
import { createLogger } from '@coremail/core/logger';
import { randomUUID, type X509Certificate } from 'node:crypto';
import { canonicalAddress } from '../idn.js';
import { parseAddressList } from '../mime/address.js';
import { extractCalendarParts } from '../mime/calendar-parts.js';
import { capHeaderSection, parseRawMessage, type ParsedAttachment, type ParsedMessage } from '../mime/index.js';
import { findBodyStart, parseHeaderFields, parseStructuredValue, paramValue, splitMultipart } from '../mime/tree.js';
import { truncateBodyColumn } from '../raw-message.js';
import { cmsKind, isSmimeSignaturePart, smimeEntity } from '../smime-content.js';
import { parseCert, plainText, signerReason, verifySignedData, type CmsSignature, type CmsVerifyResult, type SignerReason } from './cms-verify.js';
import { certificateFingerprint } from './key-crypto.js';
import { findOwnCertificate } from './keys.js';
import { emailTrustAnchors } from './trust-anchors.js';

const log = createLogger('storage:smime');

/** Version of the rules and trust anchors a verdict was made with. Raise it when either changes: older verdicts are made again. */
export const SMIME_VERDICT_VERSION = 5;

export type SmimeStatus = 'trusted' | 'valid-untrusted' | 'invalid';
export type SmimeReason = SignerReason | 'revoked' | 'address-mismatch' | 'altered' | 'unsupported';

export interface SmimeVerdict {
  v: number;
  /** The root of the message is enveloped or authenticated-enveloped data. */
  encrypted: boolean;
  /** The root is an S/MIME multipart/signed or signed-data. */
  signed: boolean;
  status: SmimeStatus | null;
  reason: SmimeReason | null;
  /** multipart/signed: sha256 of the attachment that is the signature; the webmail does not list it. */
  signaturePart?: string;
  /** Address of the certificate; only with a correct signature. */
  signerEmail?: string;
  /** Only with 'trusted': the name of the mailbox for a certificate of this server, else the name in the certificate. */
  signerName?: string;
  /** Fingerprint of the signer's certificate; only with a correct signature. */
  certFp?: string;
  /** The certificate is made out to the one From address. */
  fromMatches?: boolean;
  /** Arrival time the verdict refers to; for encrypted mail the one to judge the signature inside with. */
  checkedAt?: string;
  /** Not checked (switched off by the owner, or the certificates of this server could not be read): the arrival time, for a later check. */
  skippedAt?: string;
  /** Diagnosis, not answered by the API. */
  detail?: string;
  notBefore?: string;
  notAfter?: string;
  signingTime?: string;
  digestAlgorithm?: string;
}

/** What the reader shows: the columns and attachment rows of a message. */
export interface ShownMessage {
  fromAddr: string;
  bodyText: string;
  bodyHtml: string;
  attachments: ReadonlyArray<Pick<ParsedAttachment, 'filename' | 'mimeType' | 'contentId' | 'sha256'>>;
}

export interface SmimeCheckOptions {
  /** Arrival time of the message (default: now). */
  now?: Date;
  /** Trust anchors in place of the bundled list (tests). */
  roots?: readonly X509Certificate[];
  /** Certificates of this server in place of the database. */
  ownCertificate?: typeof findOwnCertificate;
  /** `raw` as parsed for the display, when the caller has it. */
  parsed?: ParsedMessage;
  /** The stored message, when it was not just made from `parsed`: it must show the same. */
  stored?: ShownMessage;
  /** false: recognise signed and encrypted mail, do not check the signature. */
  verify?: boolean;
}

/** The one From address when header and display agree on exactly one mailbox, else null. */
function singleFrom(fields: ReturnType<typeof parseHeaderFields>, shown: string): string | null {
  const from = fields.filter((h) => h.name.toLowerCase() === 'from');
  if (from.length !== 1 || !shown) return null;
  const list = parseAddressList(Buffer.from(from[0]!.value, 'latin1').toString('utf8'));
  const [only] = list;
  if (list.length !== 1 || only?.kind !== 'mailbox') return null;
  const address = canonicalAddress(shown);
  return canonicalAddress(only.address) === address ? address : null;
}

/** Text, HTML and attachments (rows have no order) as the reader shows them. */
function shownContent(p: Omit<ShownMessage, 'fromAddr'>, attachments = p.attachments): string {
  return JSON.stringify([p.bodyText.trimEnd(), p.bodyHtml.trimEnd(), ...attachments.map((a) => JSON.stringify([a.filename, a.mimeType, a.contentId, a.sha256])).sort()]);
}

/** The calendar parts the invitation routes find in a message. */
const calendarOf = (raw: Buffer): string => JSON.stringify(extractCalendarParts(raw.toString('utf8')));

export interface SmimeCheck {
  verdict: SmimeVerdict;
  /** Only when the signature is correct over what the reader shows. */
  signature?: CmsSignature;
  /** The one From address, canonical. */
  from?: string | null;
}

/** The S/MIME state of a raw message. Never throws. */
export async function verifyIncomingSmime(rawMessage: Buffer, opts: SmimeCheckOptions = {}): Promise<SmimeVerdict> {
  return (await checkSmime(rawMessage, opts)).verdict;
}

/** Like {@link verifyIncomingSmime}, with the signature itself. */
export async function checkSmime(rawMessage: Buffer, opts: SmimeCheckOptions = {}): Promise<SmimeCheck> {
  const at = opts.now ?? new Date();
  const verdict = (v: Partial<SmimeVerdict>): SmimeCheck => ({ verdict: { v: SMIME_VERDICT_VERSION, encrypted: false, signed: false, status: null, reason: null, ...v } });
  let part: Pick<SmimeVerdict, 'signaturePart'> = {};
  const checked = (v: Partial<SmimeVerdict>): SmimeCheck => verdict({ signed: true, checkedAt: at.toISOString(), ...part, ...v });
  const skipped = (): SmimeCheck => verdict({ signed: true, skippedAt: at.toISOString(), ...part });
  const unsupported = (detail: string): SmimeCheck => checked({ status: 'invalid', reason: 'unsupported', detail });
  let signedRoot = false;
  try {
    const capped = capHeaderSection(rawMessage);
    const s = capped.toString('latin1'); // 1:1 byte mapping: string offsets are byte offsets
    const bodyStart = findBodyStart(s, 0, s.length);
    const fields = parseHeaderFields(s, 0, bodyStart);
    const contentTypes = fields.filter((h) => h.name.toLowerCase() === 'content-type');
    if (!contentTypes[0]) return verdict({});
    const type = parseStructuredValue(contentTypes[0].value);
    let r: CmsVerifyResult;
    let parsed: ParsedMessage;

    if (type.value !== 'multipart/signed') {
      // RFC 8551 3.2.1: gateways may send the CMS object as octet-stream with its file name
      if (!/^application\/((x-)?pkcs7-mime|octet-stream)$/.test(type.value)) return verdict({});
      parsed = opts.parsed ?? await parseRawMessage(capped);
      const only = smimeEntity(parsed);
      if (!only) return verdict({});
      const kind = cmsKind(only.buffer);
      const declared = (paramValue(type.params, 'smime-type') ?? '').toLowerCase();
      if (kind === 'enveloped' || (!kind && /^(auth-?)?enveloped-data$/.test(declared))) return verdict({ encrypted: true, checkedAt: at.toISOString() });
      if (kind !== 'signed' || declared === 'certs-only') return verdict({});
      signedRoot = true;
      if (opts.verify === false) return skipped();
      if (contentTypes.length > 1) return unsupported('several Content-Type fields');
      if (calendarOf(rawMessage) !== '[]') return unsupported('calendar data outside the signed content');
      r = verifySignedData(only.buffer, null);
      if (!r.ok) return checked({ status: 'invalid', reason: r.reason, detail: r.detail });
    } else {
      const protocol = paramValue(type.params, 'protocol')?.toLowerCase();
      if (protocol && !/^application\/(x-)?pkcs7-signature$/.test(protocol)) return verdict({}); // OpenPGP (RFC 3156)
      signedRoot = !!protocol;
      parsed = opts.parsed ?? await parseRawMessage(capped);
      const signaturePart = parsed.attachments.at(-1);
      if (!protocol && !(signaturePart && isSmimeSignaturePart(signaturePart))) return verdict({});
      signedRoot = true;
      if (parsed.signaturePart) part = { signaturePart: parsed.signaturePart };
      if (opts.verify === false) return skipped();

      if (contentTypes.length > 1) return unsupported('several Content-Type fields');
      const boundaries = type.params.filter(([name]) => name === 'boundary' || name.startsWith('boundary*'));
      const boundary = boundaries.length === 1 && boundaries[0]![0] === 'boundary' ? boundaries[0]![1] : '';
      if (!boundary) return unsupported('no unambiguous boundary');
      const parts = splitMultipart(s, bodyStart, s.length, boundary);
      if (parts.length !== 2) return unsupported(`${parts.length} body parts`);
      if (!signaturePart || !isSmimeSignaturePart(signaturePart)) return unsupported('the last part is not the signature');

      const signedPart = capped.subarray(...parts[0]!);
      r = verifySignedData(signaturePart.buffer, signedPart);
      // Some transports convert CRLF → LF; signed is the canonical form.
      if (!r.ok && r.reason === 'altered' && !signedPart.includes('\r\n')) {
        r = verifySignedData(signaturePart.buffer, Buffer.from(signedPart.toString('latin1').replace(/\n/g, '\r\n'), 'latin1'));
      }
      if (!r.ok) return checked({ status: 'invalid', reason: r.reason, detail: r.detail });
      // alone, but as a part like in the message: the parser treats a root and a part differently
      const own = randomUUID();
      const alone = Buffer.concat([Buffer.from(`Content-Type: multipart/mixed; boundary="${own}"\r\n\r\n--${own}\r\n`), signedPart, Buffer.from(`\r\n--${own}--\r\n`)]);
      if (shownContent(await parseRawMessage(alone)) !== shownContent(parsed, parsed.attachments.slice(0, -1)) || calendarOf(alone) !== calendarOf(rawMessage)) {
        return unsupported('the message shows more or other content than the signed part');
      }
    }
    const { stored } = opts;
    const columns = { bodyText: truncateBodyColumn(parsed.bodyText), bodyHtml: truncateBodyColumn(parsed.bodyHtml), attachments: parsed.attachments };
    if (stored && shownContent(stored) !== shownContent(columns)) return unsupported('the stored columns or attachments differ from the original');

    const from = singleFrom(fields, stored?.fromAddr ?? parsed.fromAddr);
    const { signer } = r;
    const certFp = certificateFingerprint(signer.x509.raw);
    let held: Awaited<ReturnType<typeof findOwnCertificate>>;
    try {
      held = await (opts.ownCertificate ?? findOwnCertificate)(certFp, at);
    } catch (err) {
      log.warn({ err }, 'S/MIME certificates of this server not readable, check postponed');
      return skipped();
    }
    const anchors = held ? null : opts.roots?.flatMap((c) => parseCert(c.raw) ?? []) ?? emailTrustAnchors();
    const match = from && (!held || held.addresses.includes(from)) ? signer.emails.find((e) => canonicalAddress(e) === from) : undefined;
    const signerEmail = match ?? signer.emails[0];
    const reason = held?.revokedAt && held.revokedAt <= at ? 'revoked' : signerReason(r, at, anchors) ?? (match ? null : 'address-mismatch');
    const signerName = held ? plainText(held.ownerName) : signer.commonName;
    const result = checked({
      status: reason ? 'valid-untrusted' : 'trusted',
      reason,
      ...(signerEmail ? { signerEmail: signerEmail.toLowerCase() } : {}),
      ...(!reason && signerName ? { signerName } : {}),
      certFp,
      fromMatches: !!match,
      notBefore: signer.notBefore.toISOString(),
      notAfter: signer.notAfter.toISOString(),
      ...(r.signingTime && !Number.isNaN(r.signingTime.getTime()) ? { signingTime: r.signingTime.toISOString() } : {}),
      digestAlgorithm: r.digestAlgorithm,
    });
    return { ...result, signature: r, from };
  } catch (err) {
    log.warn({ err }, 'S/MIME check failed');
    if (!signedRoot) return verdict({});
    return opts.verify === false ? skipped() : unsupported('check failed');
  }
}
