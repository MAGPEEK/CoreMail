/**
 * 12.8: the `smime` field of a message detail (own, shared and delegated
 * mailboxes) — docs/plans/smime.md. The raw `Message.smimeMeta` is never answered.
 */
import { createLogger } from '@coremail/core';
import {
  prisma, getObjectStream, downloadBuffer, cmsKind, smimeEntity, isSmimeSignaturePart, CMS_HEAD_BYTES,
  verifyIncomingSmime, SMIME_VERDICT_VERSION, type CmsKind, type SmimeReason, type SmimeStatus,
} from '@coremail/storage';
import { peekStream } from './stream-peek.js';

const log = createLogger('api:smime-info');

export interface SmimeInfo {
  /** the root of the message is enveloped or authenticated-enveloped data */
  encrypted: boolean;
  /** the root is an S/MIME multipart/signed or signed-data */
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
}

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
const MAX_RECHECK_BYTES = 32 * 1024 * 1024;
/** Re-checks at the same time in this process; further reads answer "not checked" and try again next time. */
const MAX_RECHECKS = 2;
/** The message opens without a verdict after this time (the check still finishes and is stored). */
const RECHECK_WAIT_MS = 5000;
/** A read of the original that hangs gives its place free after this time. */
const READ_LIMIT_MS = 60_000;

const NOT_SIGNED = { status: null, reason: null, signerEmail: null, signerName: null, fromMatches: null, checkedAt: null } as const;
const VALID_REASONS = new Set<unknown>(['expired', 'not-yet-valid', 'weak', 'not-for-email', 'untrusted-issuer', 'address-mismatch'] satisfies SmimeReason[]);

type Meta = Record<string, unknown>;
function parseMeta(json: string | null | undefined): Meta {
  try {
    const v: unknown = JSON.parse(json ?? '');
    return v !== null && typeof v === 'object' ? v as Meta : {};
  } catch { return {}; }
}

/** Pure: the answer for a stored verdict of the current version; a verdict that makes no sense counts as not checked. */
function currentInfo(meta: Meta): SmimeInfo | null {
  const encrypted = meta['encrypted'] === true;
  const signed = meta['signed'] === true;
  if (!encrypted && !signed) return null;
  const { status, reason } = meta;
  const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  const base = { encrypted, signed, ...NOT_SIGNED };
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
  const signed = (meta['signed'] === true && !pgp) || content === 'signed';
  return encrypted || signed ? { encrypted, signed, ...NOT_SIGNED } : null;
}

/** Pure: `smime` from the stored verdict, the attachment list and the kind of the CMS content (null = unknown). */
export function smimeInfo(smimeMeta: string | null | undefined, attachments: SmimeSource['attachments'], content: CmsKind | null): SmimeInfo | null {
  const meta = parseMeta(smimeMeta);
  return meta['v'] === SMIME_VERDICT_VERSION ? currentInfo(meta) : uncheckedInfo(meta, attachments, content);
}

/** The result of `work`, or null when it takes longer. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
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
      // an older verdict knows the arrival time also for a copy, whose createdAt is the time of copying
      const arrival = new Date(String(old['checkedAt'] ?? old['skippedAt'] ?? ''));
      const now = Number.isNaN(arrival.getTime()) ? createdAt : arrival;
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

/**
 * A message detail with `smime` in place of the stored `smimeMeta`. Mail that may
 * be S/MIME and has no verdict of the current version (delivered before 12.8.0,
 * sent or imported) is checked once, on its first read; mail that arrived while
 * the owner had the check switched off, on the first read after it is on again.
 */
export async function withSmimeInfo<T extends SmimeSource>(msg: T): Promise<Omit<T, 'smimeMeta'> & { smime: SmimeInfo | null }> {
  const { smimeMeta, ...detail } = msg;
  const { attachments } = msg;
  const entity = smimeEntity(msg);
  const meta = parseMeta(smimeMeta);
  const current = meta['v'] === SMIME_VERDICT_VERSION;
  if (current ? !meta['skippedAt'] : !(smimeMeta || entity || attachments.some(isSmimeSignaturePart))) {
    return { ...detail, smime: smimeInfo(smimeMeta, attachments, null) };
  }
  const fresh = await recheck(msg);
  if (fresh || current) return { ...detail, smime: smimeInfo(fresh ?? smimeMeta, attachments, null) };
  const head = entity && await attachmentHead(entity.id);
  return { ...detail, smime: smimeInfo(smimeMeta, attachments, head && cmsKind(head)) };
}
