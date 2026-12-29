/**
 * 12.8: the `smime` field of a message detail (own, shared and delegated
 * mailboxes) — docs/plans/smime.md. The raw `Message.smimeMeta` is never answered.
 * Encrypted and opaque signed mail is opened for the answer (lib/smime-open.ts); what is
 * inside is never stored.
 */
import { createLogger } from '@coremail/core';
import {
  prisma, getObjectStream, downloadBuffer, cmsKind, smimeEntity, isSmimeSignaturePart, CMS_HEAD_BYTES,
  verifyIncomingSmime, SMIME_VERDICT_VERSION, candidateFromSignedMessage, findOwnCertificate, listContactCertificates,
  saveContactCertificate, truncateBodyColumn, type CmsKind, type SmimeReason, type SmimeStatus,
} from '@coremail/storage';
import { canonicalAddress } from '@coremail/storage/idn';
import { openForReader, READ_LIMIT_MS, within, type OpenResult } from './smime-open.js';
import { shownAttachments, signaturePartIn } from './shown-attachments.js';
import { peekStream } from './stream-peek.js';

const log = createLogger('api:smime-info');

export interface SmimeInfo {
  /** the root of the message is enveloped or authenticated-enveloped data */
  encrypted: boolean;
  /** null: not encrypted */
  decrypted: boolean | null;
  decryptError: 'no-key' | 'failed' | 'too-large' | 'busy' | null;
  /** the root, or after opening the content, is an S/MIME multipart/signed or signed-data */
  signed: boolean;
  /** null: not signed, or not checked */
  status: SmimeStatus | null;
  /** null with 'trusted' and for mail that was not checked */
  reason: SmimeReason | null;
  /** address of the certificate; only when the signature itself is correct */
  signerEmail: string | null;
  /** only with 'trusted' */
  signerName: string | null;
  fromMatches: boolean | null;
  /** arrival time the verdict refers to */
  checkedAt: string | null;
  /** the certificate of a correct signature, and whether the reader accepted it */
  cert: { fingerprint: string; state: 'organisation' | 'verified' | 'accepted' | 'new' | 'changed' } | null;
  /** malware was found in the opened message: its attachments are withheld */
  attachmentsBlocked: boolean;
}

/** An attachment of an opened message; it has no row, the parts route serves it. */
interface OpenedAttachment { id: string; filename: string; mimeType: string; size: number; contentId: string | null; inline: boolean }

interface SmimeSource {
  id: string;
  folderId: string;
  smimeMeta?: string | null;
  storagePath?: string | null;
  rawSize?: number;
  createdAt?: Date;
  fromAddr: string;
  bodyText: string;
  bodyHtml: string;
  attachments: ReadonlyArray<{ id: string; mimeType: string; filename: string }>;
}

/** Larger originals are not checked again on read. */
export const MAX_RECHECK_BYTES = 32 * 1024 * 1024;
/** Re-checks at the same time in this process; further reads answer "not checked" and try again next time. */
const MAX_RECHECKS = 2;
/** The message opens without a verdict after this time (the check still finishes and is stored). */
const RECHECK_WAIT_MS = 5000;

const NOT_SIGNED = { status: null, reason: null, signerEmail: null, signerName: null, fromMatches: null, checkedAt: null, cert: null, attachmentsBlocked: false } as const;
const VALID_REASONS = new Set<unknown>(['expired', 'not-yet-valid', 'weak', 'not-for-email', 'untrusted-issuer', 'address-mismatch', 'revoked'] satisfies SmimeReason[]);

type Meta = Record<string, unknown>;
function parseMeta(json: string | null | undefined): Meta {
  try {
    const v: unknown = JSON.parse(json ?? '');
    return v !== null && typeof v === 'object' ? v as Meta : {};
  } catch { return {}; }
}

const open = (encrypted: boolean): Pick<SmimeInfo, 'encrypted' | 'decrypted' | 'decryptError'> => ({ encrypted, decrypted: encrypted ? false : null, decryptError: null });

/** Pure: the answer for a stored verdict of the current version; a verdict that makes no sense counts as not checked. */
function currentInfo(meta: Meta): SmimeInfo | null {
  const encrypted = meta['encrypted'] === true;
  const signed = meta['signed'] === true;
  if (!encrypted && !signed) return null;
  const { status, reason } = meta;
  const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  const base = { ...open(encrypted), signed, ...NOT_SIGNED };
  if (!signed) return base;
  const checkedAt = text(meta['checkedAt']);
  if (status === 'invalid') return { ...base, status, reason: reason === 'altered' ? 'altered' : 'unsupported', checkedAt };
  const trusted = status === 'trusted' && reason === null && meta['fromMatches'] === true;
  if (!trusted && !(status === 'valid-untrusted' && VALID_REASONS.has(reason))) {
    return { ...base, reason: reason === 'unsupported' ? reason : null, checkedAt }; // signed-data
  }
  return {
    ...base, status: status as SmimeStatus, reason: reason as SmimeReason | null, checkedAt,
    signerEmail: text(meta['signerEmail']),
    signerName: trusted ? text(meta['signerName']) : null,
    fromMatches: meta['fromMatches'] === true,
  };
}

/** Pure: the answer without a current verdict — what is certain about the kind of mail, nothing about the signature. */
function uncheckedInfo(meta: Meta, attachments: SmimeSource['attachments'], content: CmsKind | null): SmimeInfo | null {
  // before 12.8.0 an OpenPGP signature was stored as an S/MIME one
  const pgp = !attachments.some(isSmimeSignaturePart) && attachments.some((a) => /^application\/pgp-signature$/i.test(a.mimeType));
  const encrypted = meta['encrypted'] === true || content === 'enveloped';
  const signed = (meta['signed'] === true && !pgp) || content === 'signed' || typeof meta['signaturePart'] === 'string';
  return encrypted || signed ? { ...open(encrypted), signed, ...NOT_SIGNED } : null;
}

/** Pure: `smime` from the stored verdict, the attachment list and the kind of the CMS content (null = unknown). */
export function smimeInfo(smimeMeta: string | null | undefined, attachments: SmimeSource['attachments'], content: CmsKind | null): SmimeInfo | null {
  const meta = parseMeta(smimeMeta);
  return meta['v'] === SMIME_VERDICT_VERSION ? currentInfo(meta) : uncheckedInfo(meta, attachments, content);
}

/** An older verdict knows the arrival time also for a copy, whose createdAt is the time of copying. */
function arrivalOf(meta: Meta, createdAt: Date): Date {
  const arrival = new Date(String(meta['checkedAt'] ?? meta['skippedAt'] ?? ''));
  return Number.isNaN(arrival.getTime()) ? createdAt : arrival;
}

let running = 0;

/**
 * The verdict (JSON) of the stored original, made with the arrival time of the
 * message and stored on the row; null when it cannot be made now. No modSeq: like
 * References (storage references-backfill.ts) it is derived from the immutable
 * original, for IMAP and ActiveSync the message has not changed.
 */
async function recheck(msg: SmimeSource): Promise<string | null> {
  const { storagePath, createdAt } = msg;
  // without a stored original there are only columns to rebuild a message from
  if (!storagePath || !createdAt || (msg.rawSize ?? Infinity) > MAX_RECHECK_BYTES || running >= MAX_RECHECKS) return null;
  running++;
  const work = (async () => {
    try {
      const folder = await prisma.folder.findUnique({
        where: { id: msg.folderId },
        select: { mailbox: { select: { user: { select: { smimeSettings: { select: { verifyIncoming: true } } } } } } },
      });
      const verify = folder?.mailbox?.user?.smimeSettings?.verifyIncoming !== false;
      const old = parseMeta(msg.smimeMeta);
      if (!verify && old['v'] === SMIME_VERDICT_VERSION) return null; // still switched off
      const now = arrivalOf(old, createdAt);
      const raw = await within(downloadBuffer(storagePath), READ_LIMIT_MS);
      if (!raw) throw new Error('original not read in time');
      const attachments = await prisma.attachment.findMany({ where: { messageId: msg.id }, select: { filename: true, mimeType: true, contentId: true, sha256: true } });
      const stored = { fromAddr: msg.fromAddr, bodyText: msg.bodyText, bodyHtml: msg.bodyHtml, attachments };
      const meta = JSON.stringify(await verifyIncomingSmime(raw, { now, verify, stored }));
      await prisma.message.updateMany({ where: { id: msg.id, smimeMeta: msg.smimeMeta ?? null }, data: { smimeMeta: meta } })
        .catch((err: unknown) => log.warn({ err, messageId: msg.id }, 'S/MIME verdict not stored'));
      return meta;
    } catch (err) {
      log.warn({ err, messageId: msg.id }, 'S/MIME signature not checked again');
      return null;
    } finally { running--; }
  })();
  return within(work, RECHECK_WAIT_MS);
}

/** First bytes of a stored attachment; null when it is not readable. */
async function attachmentHead(id: string): Promise<Buffer | null> {
  try {
    const row = await prisma.attachment.findUnique({ where: { id }, select: { storagePath: true } });
    if (!row) return null;
    const { head, stream } = await peekStream(await getObjectStream(row.storagePath), CMS_HEAD_BYTES);
    stream.destroy();
    return head;
  } catch (err) {
    log.warn({ err, attachmentId: id }, 'S/MIME content not readable — kind unknown');
    return null;
  }
}

/** Is the root of this message encrypted? Without opening it. */
export async function isEncryptedMail(m: Pick<SmimeSource, 'smimeMeta' | 'bodyText' | 'bodyHtml' | 'attachments'>): Promise<boolean> {
  const meta = parseMeta(m.smimeMeta);
  if (meta['encrypted'] === true || meta['v'] === SMIME_VERDICT_VERSION) return meta['encrypted'] === true;
  const entity = smimeEntity(m);
  const head = entity && await attachmentHead(entity.id);
  return !!head && cmsKind(head) === 'enveloped';
}

type CertInfo = NonNullable<SmimeInfo['cert']>;

/**
 * What `userId` did with the certificate of a correct signature. One that a public trust anchor
 * confirms is kept without asking (docs/plans/smime-security.md 3.2, 3.3), in place of an accepted
 * or an earlier one; `signed` gives the message as the signature was checked.
 */
async function certInfo(userId: string, meta: Meta, address: string, signed: () => Promise<Buffer>): Promise<CertInfo | null> {
  const fingerprint = meta['certFp'];
  if (typeof fingerprint !== 'string') return null;
  if (await findOwnCertificate(fingerprint)) return { fingerprint, state: 'organisation' };
  const contact = canonicalAddress(typeof meta['signerEmail'] === 'string' ? meta['signerEmail'] : address);
  const row = (await listContactCertificates(userId)).find((c) => c.address === contact);
  const known = !!row && (row.signFingerprint === fingerprint || row.fingerprint === fingerprint);
  if (meta['status'] === 'trusted' && !(known && row.trust === 'VERIFIED')) {
    const c = await candidateFromSignedMessage(await signed());
    // another certificate for encryption than the one that signed is confirmed by nobody: the user decides
    if (c && !c.problem && c.fingerprint === fingerprint && c.signFingerprint === fingerprint && c.addresses.includes(contact)
      && (!row || row.trust === 'ACCEPTED' || row.notAfter < c.notAfter)) {
      await saveContactCertificate(userId, contact, c, 'VERIFIED');
      return { fingerprint, state: 'verified' };
    }
  }
  return { fingerprint, state: !row ? 'new' : !known ? 'changed' : row.trust === 'VERIFIED' ? 'verified' : 'accepted' };
}

/** Opens a message whose columns look encrypted or opaque signed; null: it is neither. */
export async function openStored(msg: SmimeSource, userId: string): Promise<OpenResult | null> {
  if (!smimeEntity(msg) || !msg.storagePath || !msg.createdAt) return null;
  return openForReader({
    id: msg.id, folderId: msg.folderId, storagePath: msg.storagePath, rawSize: msg.rawSize ?? 0,
    createdAt: arrivalOf(parseMeta(msg.smimeMeta), msg.createdAt),
  }, userId);
}

type Detail<T> = Omit<T, 'smimeMeta' | 'attachments'> & { attachments: T extends { attachments: infer A } ? A | OpenedAttachment[] : never; smime: SmimeInfo | null };

/**
 * A message detail with `smime` in place of the stored `smimeMeta`, opened for the reader
 * `userId` when it is encrypted: then text and attachments are the decrypted ones.
 */
export async function withSmimeInfo<T extends SmimeSource>(msg: T, userId: string): Promise<Detail<T>> {
  const opened = await openStored(msg, userId);
  const { smimeMeta: _stored, ...detail } = msg;
  if (opened?.ok) {
    const { parsed, verdict, scan } = opened;
    const meta = verdict as unknown as Meta;
    const attachmentsBlocked = scan === 'infected';
    return {
      ...detail,
      bodyText: truncateBodyColumn(parsed.bodyText),
      bodyHtml: truncateBodyColumn(parsed.bodyHtml),
      attachments: attachmentsBlocked ? [] : shownAttachments(parsed.attachments.map(({ filename, mimeType, size, contentId, inline, sha256 }, i) => ({ id: `smime:${i}`, filename, mimeType, size, contentId: contentId ?? null, inline, sha256 })), verdict.signaturePart),
      smime: {
        ...currentInfo(meta)!, decrypted: verdict.encrypted || null, attachmentsBlocked,
        cert: await certOf(msg, meta, userId, async () => opened.signed),
      },
    } as Detail<T>;
  }
  if (opened) {
    const entity = smimeEntity(msg)!;
    const head = parseMeta(msg.smimeMeta)['v'] === SMIME_VERDICT_VERSION ? null : await attachmentHead(entity.id);
    const info = smimeInfo(msg.smimeMeta, msg.attachments, head && cmsKind(head));
    return { ...detail, attachments: shownAttachments(msg.attachments, null), smime: info && { ...info, decryptError: opened.reason } } as Detail<T>;
  }
  const { info, meta } = await storedInfo(msg);
  const cert = info && await certOf(msg, parseMeta(meta), userId, () => downloadBuffer(msg.storagePath!));
  const attachments = shownAttachments(msg.attachments, signaturePartIn(meta ?? msg.smimeMeta));
  return { ...detail, attachments, smime: info && { ...info, cert: cert ?? null } } as Detail<T>;
}

/** Never fails a detail: without the certificate the reader sees the signature all the same. */
async function certOf(msg: SmimeSource, meta: Meta, userId: string, signed: () => Promise<Buffer>): Promise<CertInfo | null> {
  return certInfo(userId, meta, msg.fromAddr, signed).catch((err: unknown) => {
    log.warn({ code: (err as { code?: unknown }).code ?? (err as Error).name, messageId: msg.id }, 'S/MIME certificate state not known');
    return null;
  });
}

/**
 * The state of a message that is shown as stored. Mail that may be S/MIME and has
 * no verdict of the current version (delivered before 12.8.0, sent or imported) is
 * checked once, on its first read; mail that arrived while the owner had the check
 * switched off, on the first read after it is on again.
 */
async function storedInfo(msg: SmimeSource): Promise<{ info: SmimeInfo | null; meta: string | null | undefined }> {
  const { smimeMeta, attachments } = msg;
  const entity = smimeEntity(msg);
  const meta = parseMeta(smimeMeta);
  const current = meta['v'] === SMIME_VERDICT_VERSION;
  if (current ? !meta['skippedAt'] : !(smimeMeta || entity || attachments.some(isSmimeSignaturePart))) {
    return { info: smimeInfo(smimeMeta, attachments, null), meta: smimeMeta };
  }
  const fresh = await recheck(msg);
  if (fresh || current) return { info: smimeInfo(fresh ?? smimeMeta, attachments, null), meta: fresh ?? smimeMeta };
  const head = entity && await attachmentHead(entity.id);
  return { info: smimeInfo(smimeMeta, attachments, head && cmsKind(head)), meta: null };
}
