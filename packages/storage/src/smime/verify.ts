/**
 * S/MIME state of a message (RFC 8551), stored as JSON in Message.smimeMeta:
 * at delivery (smtp-server) and, for rows without a current verdict, on the first
 * read (api-gateway lib/smime-info.ts). Rules: docs/plans/smime-security.md 7.3.
 *
 * Only the root of the message counts. What is verified is what the reader shows:
 * the signature is taken from the display parser, and after a correct signature
 * the signed part alone must give the text, HTML, attachments and calendar parts
 * of the whole message; the signer's address is compared with the sender the API answers.
 *
 *   status  'trusted'          signature correct, certificate from an e-mail trust
 *                              anchor and made out to the From address
 *           'valid-untrusted'  signature correct, signer not confirmed (reason)
 *           'invalid'          'altered' = the signature does not fit the content,
 *                              'unsupported' = it cannot be evaluated here
 *           null               not signed, or not checked
 *
 * The certificate is judged at the arrival of the message, never at the signing
 * time the signer claims. Revocation is not checked.
 */
import { createLogger } from '@coremail/core/logger';
import { randomUUID, type X509Certificate } from 'node:crypto';
import { canonicalAddress } from '../idn.js';
import { parseAddressList } from '../mime/address.js';
import { extractCalendarParts } from '../mime/calendar-parts.js';
import { capHeaderSection, parseRawMessage, type ParsedAttachment, type ParsedMessage } from '../mime/index.js';
import { findBodyStart, parseHeaderFields, parseStructuredValue, paramValue, splitMultipart } from '../mime/tree.js';
import { truncateBodyColumn } from '../raw-message.js';
import { cmsKind, isSmimeSignaturePart } from '../smime-content.js';
import { parseCert, verifyDetachedCms, type SignerReason } from './cms-verify.js';
import { emailTrustAnchors } from './trust-anchors.js';

const log = createLogger('storage:smime');

/** Version of the rules and trust anchors a verdict was made with. Raise it when either changes: older verdicts are made again. */
export const SMIME_VERDICT_VERSION = 3;

export type SmimeStatus = 'trusted' | 'valid-untrusted' | 'invalid';
export type SmimeReason = SignerReason | 'address-mismatch' | 'altered' | 'unsupported';

export interface SmimeVerdict {
  v: number;
  /** The root of the message is enveloped or authenticated-enveloped data. */
  encrypted: boolean;
  /** The root is an S/MIME multipart/signed or signed-data. */
  signed: boolean;
  status: SmimeStatus | null;
  reason: SmimeReason | null;
  /** Address of the certificate; only with a correct signature. */
  signerEmail?: string;
  /** Name in the certificate; only with 'trusted'. */
  signerName?: string;
  /** The certificate is made out to the one From address. */
  fromMatches?: boolean;
  /** Arrival time the verdict refers to. */
  checkedAt?: string;
  /** Not checked because the owner had switched the check off: the arrival time, for a check once it is on. */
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

/** The S/MIME state of a raw message. Never throws. */
export async function verifyIncomingSmime(rawMessage: Buffer, opts: SmimeCheckOptions = {}): Promise<SmimeVerdict> {
  const at = opts.now ?? new Date();
  const verdict = (v: Partial<SmimeVerdict>): SmimeVerdict => ({ v: SMIME_VERDICT_VERSION, encrypted: false, signed: false, status: null, reason: null, ...v });
  const checked = (v: Partial<SmimeVerdict>): SmimeVerdict => verdict({ signed: true, checkedAt: at.toISOString(), ...v });
  const skipped = (): SmimeVerdict => verdict({ signed: true, skippedAt: at.toISOString() });
  const unsupported = (detail: string): SmimeVerdict => checked({ status: 'invalid', reason: 'unsupported', detail });
  let signedRoot = false;
  try {
    const capped = capHeaderSection(rawMessage);
    const s = capped.toString('latin1'); // 1:1 byte mapping: string offsets are byte offsets
    const bodyStart = findBodyStart(s, 0, s.length);
    const fields = parseHeaderFields(s, 0, bodyStart);
    const contentTypes = fields.filter((h) => h.name.toLowerCase() === 'content-type');
    if (!contentTypes[0]) return verdict({});
    const type = parseStructuredValue(contentTypes[0].value);

    if (type.value !== 'multipart/signed') {
      // RFC 8551 3.2.1: gateways may send the CMS object as octet-stream with its file name
      const parsed = /^application\/((x-)?pkcs7-mime|octet-stream)$/.test(type.value) ? opts.parsed ?? await parseRawMessage(capped) : null;
      const [only, second] = parsed?.attachments ?? [];
      if (!only || second || (type.value === 'application/octet-stream' && !/^smime\.p7m$/i.test(only.filename))) return verdict({});
      const kind = cmsKind(only.buffer);
      const declared = (paramValue(type.params, 'smime-type') ?? '').toLowerCase();
      if (kind === 'enveloped' || (!kind && /^(auth-?)?enveloped-data$/.test(declared))) return verdict({ encrypted: true });
      if (kind !== 'signed' || declared === 'certs-only') return verdict({});
      // its content is not what the reader shows (only a smime.p7m), so there is no verdict about it
      return opts.verify === false ? skipped() : checked({ reason: 'unsupported' });
    }

    const protocol = paramValue(type.params, 'protocol')?.toLowerCase();
    if (protocol && !/^application\/(x-)?pkcs7-signature$/.test(protocol)) return verdict({}); // OpenPGP (RFC 3156)
    signedRoot = !!protocol;
    const parsed = opts.parsed ?? await parseRawMessage(capped);
    const signaturePart = parsed.attachments.at(-1);
    if (!protocol && !(signaturePart && isSmimeSignaturePart(signaturePart))) return verdict({});
    signedRoot = true;
    if (opts.verify === false) return skipped();

    if (contentTypes.length > 1) return unsupported('several Content-Type fields');
    const boundaries = type.params.filter(([name]) => name === 'boundary' || name.startsWith('boundary*'));
    const boundary = boundaries.length === 1 && boundaries[0]![0] === 'boundary' ? boundaries[0]![1] : '';
    if (!boundary) return unsupported('no unambiguous boundary');
    const parts = splitMultipart(s, bodyStart, s.length, boundary);
    if (parts.length !== 2) return unsupported(`${parts.length} body parts`);
    if (!signaturePart || !isSmimeSignaturePart(signaturePart)) return unsupported('the last part is not the signature');

    const signedPart = capped.subarray(...parts[0]!);
    const cmsOpts = { at, anchors: opts.roots?.flatMap((r) => parseCert(r.raw) ?? []) ?? emailTrustAnchors() };
    let r = verifyDetachedCms(signaturePart.buffer, signedPart, cmsOpts);
    // Some transports convert CRLF → LF; signed is the canonical form.
    if (!r.ok && r.reason === 'altered' && !signedPart.includes('\r\n')) {
      r = verifyDetachedCms(signaturePart.buffer, Buffer.from(signedPart.toString('latin1').replace(/\n/g, '\r\n'), 'latin1'), cmsOpts);
    }
    if (!r.ok) return checked({ status: 'invalid', reason: r.reason, detail: r.detail });
    // alone, but as a part like in the message: the parser treats a root and a part differently
    const own = randomUUID();
    const alone = Buffer.concat([Buffer.from(`Content-Type: multipart/mixed; boundary="${own}"\r\n\r\n--${own}\r\n`), signedPart, Buffer.from(`\r\n--${own}--\r\n`)]);
    if (shownContent(await parseRawMessage(alone)) !== shownContent(parsed, parsed.attachments.slice(0, -1)) || calendarOf(alone) !== calendarOf(rawMessage)) {
      return unsupported('the message shows more or other content than the signed part');
    }
    const { stored } = opts;
    const columns = { bodyText: truncateBodyColumn(parsed.bodyText), bodyHtml: truncateBodyColumn(parsed.bodyHtml), attachments: parsed.attachments };
    if (stored && shownContent(stored) !== shownContent(columns)) return unsupported('the stored columns or attachments differ from the original');

    const from = singleFrom(fields, stored?.fromAddr ?? parsed.fromAddr);
    const match = from ? r.emails.find((e) => canonicalAddress(e) === from) : undefined;
    const signerEmail = match ?? r.emails[0];
    const reason = r.reason ?? (match ? null : 'address-mismatch');
    return checked({
      status: reason ? 'valid-untrusted' : 'trusted',
      reason,
      ...(signerEmail ? { signerEmail: signerEmail.toLowerCase() } : {}),
      ...(!reason && r.commonName ? { signerName: r.commonName } : {}),
      fromMatches: !!match,
      notBefore: r.notBefore.toISOString(),
      notAfter: r.notAfter.toISOString(),
      ...(r.signingTime && !Number.isNaN(r.signingTime.getTime()) ? { signingTime: r.signingTime.toISOString() } : {}),
      digestAlgorithm: r.digestAlgorithm,
    });
  } catch (err) {
    log.warn({ err }, 'S/MIME check failed');
    if (!signedRoot) return verdict({});
    return opts.verify === false ? skipped() : unsupported('check failed');
  }
}
