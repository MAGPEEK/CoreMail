/**
 * GET /api/v1/mail/attachments/:id — attachment download for the web client.
 *
 * Access: the attachment's message must live in a mailbox the caller may read —
 * their own, a Shared Mailbox with FULL_ACCESS/READ_ONLY, or a delegated mailbox
 * with FULL_ACCESS/READ_ONLY — and must not be soft-deleted. Anything else is 404
 * (no existence oracle).
 *
 * Response hardening: the content comes from untrusted mail, so it is always sent
 * with `X-Content-Type-Options: nosniff` and a sandboxing CSP. It is only served
 * `inline` for raster image types (the web client embeds cid: images); everything
 * else — in particular text/html and image/svg+xml — is forced to download.
 *
 * 9.4 webmail policy (`policyFor`): a type on the reader's block list is
 * refused (403 ATTACHMENT_BLOCKED) — matched by file name, declared type and
 * the content's magic bytes (storage file-types.ts); a "save only" type is
 * never served for inline display (403 INLINE_PREVIEW_DISABLED for
 * `?inline=1`), only as a download. An attached mail is refused when it carries
 * a blocked type itself.
 */
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import type { Request, Response } from 'express';
import { parseMimeTree, type MimeNode } from '@coremail/storage/mime/tree';
import { parseRawMessage } from '@coremail/storage/mime';
import { candidateExtensions, fileExtension, matchExtensionList, SNIFF_BYTES } from '@coremail/storage/file-types';
import { peekStream } from './stream-peek.js';

function destroyQuietly(stream: NodeJS.ReadableStream): void {
  const s = stream as NodeJS.ReadableStream & { destroy?: () => void };
  if (typeof s.destroy === 'function') s.destroy();
}

export const READ_PERMISSIONS = ['FULL_ACCESS', 'READ_ONLY'] as const;

/** Prisma `Mailbox` filter: mailboxes `userId` may read. */
export function readableMailboxWhere(userId: string) {
  return {
    OR: [
      { userId },
      { sharedBox: { active: true, permissions: { some: { userId, permission: { in: [...READ_PERMISSIONS] } } } } },
      // 10.10.3: a deactivated delegating owner grants nothing (as on every /delegated-mailboxes route)
      { user: { active: true }, delegates: { some: { granteeId: userId, permission: { in: [...READ_PERMISSIONS] } } } },
    ],
  };
}

/** Raster image types that may be rendered inline (no script, no SVG). */
export const INLINE_SAFE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']);

/** A syntactically valid, lower-cased media type, or application/octet-stream. */
export function safeContentType(mimeType: string | null | undefined): string {
  const t = (mimeType ?? '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(t) ? t : 'application/octet-stream';
}

/**
 * RFC 6266 Content-Disposition with an ASCII fallback `filename` and the full name
 * as RFC 5987 `filename*`. Control characters, quotes and path separators are removed.
 */
export function contentDisposition(type: 'inline' | 'attachment', filename: string | null | undefined): string {
  // eslint-disable-next-line no-control-regex
  const clean = (filename ?? '').replace(/[\u0000-\u001f\u007f-\u009f"\\/]/g, '').trim() || 'attachment';
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/[%;]/g, '_');
  const encoded = encodeURIComponent(clean).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export interface DownloadableAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  storagePath: string;
}

/** 9.4 webmail policy: blocked types and types that may only be saved (never shown in the browser). */
export interface AttachmentPolicy {
  blockedExtensions: readonly string[];
  downloadOnlyExtensions: readonly string[];
}

export interface AttachmentDownloadDeps {
  /** The attachment if `userId` may read it, else null. */
  findAttachment(id: string, userId: string): Promise<DownloadableAttachment | null>;
  openStream(storagePath: string): Promise<NodeJS.ReadableStream>;
  /** The reader's attachment policy (absent = nothing blocked). */
  policyFor?(req: Request): Promise<AttachmentPolicy>;
  warn?(msg: string, err: unknown): void;
}

export type PolicyVerdict =
  | { kind: 'allow'; downloadOnly: boolean }
  | { kind: 'blocked'; extension: string };

/** The policy verdict for one attachment (pure): name, declared type and the first bytes of the content. */
export function attachmentVerdict(
  att: { filename: string; mimeType: string | null | undefined },
  head: Uint8Array,
  policy: AttachmentPolicy,
): PolicyVerdict {
  const candidates = candidateExtensions({ filename: att.filename ?? '', mimeType: att.mimeType, head });
  const blocked = matchExtensionList(candidates, policy.blockedExtensions);
  if (blocked) return { kind: 'blocked', extension: blocked };
  return { kind: 'allow', downloadOnly: matchExtensionList(candidates, policy.downloadOnlyExtensions) !== null };
}

/** An attached mail: declared as one, or named like one. */
const isMail = (att: { filename: string; mimeType: string | null | undefined }): boolean =>
  /^message\/(rfc822|global)\b/i.test(att.mimeType ?? '') || fileExtension(att.filename ?? '') === 'eml';

/** Mails nested deeper than this are not looked into: blocked. */
const MAX_NESTED_MAILS = 10;

/**
 * Parts the mail parser takes for body text, as mails of their own: a text part with a
 * file name (declared as an attachment here, judged by its name) and the untyped mails of a
 * multipart/digest. Null when a multipart cannot be taken apart: what it carries is unknown.
 */
function partsShownAsText(raw: Buffer): Buffer[] | null {
  const out: Buffer[] = [];
  let readable = true;
  const walk = (node: MimeNode, inDigest: boolean): void => {
    const untyped = !node.headers.some((h) => h.name.toLowerCase() === 'content-type');
    if (inDigest && untyped) out.push(raw.subarray(node.bodyStart, node.end));
    const params = [...node.params, ...(node.disposition?.params ?? [])];
    if (node.type === 'text' && node.disposition?.value !== 'attachment' && params.some(([k, v]) => /^(file)?name\b/.test(k) && v !== '')) {
      const keep = node.headers.filter((h) => h.name.toLowerCase() !== 'content-disposition').map((h) => {
        const field = raw.subarray(h.start, h.end);
        return h.name.toLowerCase() === 'content-type'
          ? Buffer.from(field.toString('latin1').replace(/text\/[^\s;]+/i, 'application/octet-stream'), 'latin1') : field;
      });
      const own = node.headers.find((h) => h.name.toLowerCase() === 'content-disposition')?.value ?? '';
      const semicolon = own.indexOf(';');
      const disposition = `Content-Disposition: attachment${semicolon < 0 ? '' : own.slice(semicolon)}\r\n`;
      out.push(Buffer.concat([Buffer.from(disposition, 'latin1'), ...keep, Buffer.from('\r\n'),
        // HTML content would read as every HTML-like type, whatever the name says
        node.subtype === 'html' ? Buffer.alloc(0) : raw.subarray(node.bodyStart, node.end)]));
    }
    if (node.type === 'multipart' && node.children.length === 0 && raw.subarray(node.bodyStart, node.end).toString('latin1').trim()) readable = false;
    // an inline mail is merged into the body, any other attached mail is an attachment
    if (node.message && node.disposition?.value === 'inline') walk(node.message, false);
    for (const child of node.children) walk(child, node.subtype === 'digest');
  };
  walk(parseMimeTree(raw), false);
  return readable ? out : null;
}

/** The first blocked type a mail carries, attached mails included, or null. */
export async function blockedTypeInMail(raw: Buffer, policy: AttachmentPolicy, depth = 0): Promise<string | null> {
  if (policy.blockedExtensions.length === 0) return null;
  if (depth > MAX_NESTED_MAILS) return 'eml';
  for (const att of (await parseRawMessage(raw)).attachments) {
    const verdict = attachmentVerdict(att, att.buffer.subarray(0, SNIFF_BYTES), policy);
    if (verdict.kind === 'blocked') return verdict.extension;
    const nested = isMail(att) ? await blockedTypeInMail(att.buffer, policy, depth + 1) : null;
    if (nested) return nested;
  }
  const hiddenParts = partsShownAsText(raw);
  if (!hiddenParts) return 'eml';
  for (const part of hiddenParts) {
    const hidden = await blockedTypeInMail(part, policy, depth + 1);
    if (hidden) return hidden;
  }
  return null;
}

const refuseBlockedMail = (res: Response, extension: string): void => {
  res.status(403).json({ error: 'Die Nachricht enthält einen gesperrten Dateityp', code: 'ATTACHMENT_BLOCKED', extension });
};

/**
 * The whole message (.eml, source view) carries its attachments: refused like the
 * single download when one of them is of a blocked type. Looks at the octets that
 * would be sent, not at the attachment rows. True = answered.
 */
export async function refuseBlockedRaw(
  req: Request, res: Response, raw: Buffer, deps: Required<Pick<AttachmentDownloadDeps, 'policyFor' | 'warn'>>,
): Promise<boolean> {
  try {
    const extension = await blockedTypeInMail(raw, await deps.policyFor(req));
    if (extension) refuseBlockedMail(res, extension);
    return extension !== null;
  } catch (err) {
    deps.warn('attachment policy check failed', err);
    res.status(503).json({ error: 'Message source temporarily unavailable' });
    return true;
  }
}

export function createAttachmentDownloadHandler(deps: AttachmentDownloadDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const userId = req.apiUser?.userId;
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }
    const id = String(req.params['id'] ?? '');
    const att = id ? await deps.findAttachment(id, userId) : null;
    if (!att || !att.storagePath) { res.status(404).json({ error: 'Attachment not found' }); return; }

    let stream: NodeJS.ReadableStream;
    try {
      stream = await deps.openStream(att.storagePath);
    } catch (err) {
      deps.warn?.('attachment object not readable', err);
      res.status(404).json({ error: 'Attachment content not available' });
      return;
    }

    const wantsInline = req.query['disposition'] === 'inline' || req.query['inline'] === '1';
    if (deps.policyFor) {
      let verdict: PolicyVerdict;
      let nested: string | null = null;
      try {
        const policy = await deps.policyFor(req);
        const peeked = await peekStream(stream, SNIFF_BYTES);
        stream = peeked.stream;
        verdict = attachmentVerdict(att, peeked.head, policy);
        if (verdict.kind === 'allow' && policy.blockedExtensions.length > 0 && isMail(att)) {
          const mail = await buffer(stream);
          nested = await blockedTypeInMail(mail, policy);
          stream = Readable.from([mail]);
        }
      } catch (err) {
        deps.warn?.('attachment policy check failed', err);
        destroyQuietly(stream);
        res.status(503).json({ error: 'Attachment temporarily unavailable' });
        return;
      }
      if (nested) { refuseBlockedMail(res, nested); return; }
      if (verdict.kind === 'blocked') {
        destroyQuietly(stream);
        res.status(403).json({ error: 'Dieser Dateityp ist für den Download gesperrt', code: 'ATTACHMENT_BLOCKED', extension: verdict.extension });
        return;
      }
      if (verdict.downloadOnly && wantsInline) {
        destroyQuietly(stream);
        res.status(403).json({ error: 'Dieser Dateityp kann nur gespeichert werden', code: 'INLINE_PREVIEW_DISABLED' });
        return;
      }
    }

    const contentType = safeContentType(att.mimeType);
    const inline = wantsInline && INLINE_SAFE_TYPES.has(contentType);
    res.status(200);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', att.filename));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    stream.on('error', (err) => {
      deps.warn?.('attachment stream failed', err);
      res.destroy(err instanceof Error ? err : new Error(String(err)));
    });
    stream.pipe(res);
  };
}
