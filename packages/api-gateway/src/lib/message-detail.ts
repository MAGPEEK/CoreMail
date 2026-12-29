/**
 * Answers for one message the caller was allowed to read: the detail, an attachment of
 * an opened message and the opened message itself (docs/plans/smime-security.md 6, 9.3). Used by the
 * own (routes/mail.ts) and the shared and delegated mailboxes (routes/foreign-mailbox.ts).
 */
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { createLogger } from '@coremail/core';
import { protocolSubject } from '../middleware/auth.js';
import { contentDisposition, createAttachmentDownloadHandler, refuseBlockedRaw, type AttachmentDownloadDeps } from './attachment-download.js';
import { withThreadId } from './conversations.js';
import { openStored, withSmimeInfo } from './smime-info.js';
import type { OpenResult } from './smime-open.js';
import { imageDecisionFor } from './webmail-features.js';

const log = createLogger('api:message-detail');

type Message = Parameters<typeof withSmimeInfo>[0] & { subject?: string | null; threadId?: string | null };

export async function sendMessageDetail(req: Request, res: Response, msg: Message): Promise<void> {
  const detail = withThreadId(await withSmimeInfo(msg, req.apiUser!.userId));
  if (detail.smime?.encrypted) res.setHeader('Cache-Control', 'no-store');
  res.json({
    ...detail,
    // decrypted text must have no way out, whatever the policy says (EFAIL).
    // 9.4 for all other mail: webmail policy + trusted senders of the reader
    externalImages: detail.smime?.encrypted ? 'never'
      : await imageDecisionFor(protocolSubject(req.apiUser!), msg.fromAddr, (err) => log.warn({ err }, 'Webmail policy not readable — external images on request')),
  });
}

/** Opens the message or answers why not: null = answered. */
async function opened(req: Request, res: Response, msg: Message): Promise<Extract<OpenResult, { ok: true }> | null> {
  const r = await openStored(msg, req.apiUser!.userId);
  if (!r) { res.status(404).json({ error: 'Attachment not found' }); return null; }
  if (!r.ok) {
    res.status(409).json({ error: 'The message could not be opened', code: 'SMIME_NOT_OPEN', decryptError: r.reason });
    return null;
  }
  if (r.scan === 'infected') {
    res.status(403).json({ error: 'Malware was found in an attachment of this message', code: 'ATTACHMENT_BLOCKED' });
    return null;
  }
  return r;
}

type PolicyDeps = Required<Pick<AttachmentDownloadDeps, 'policyFor' | 'warn'>>;

/** GET …/messages/:id/smime-parts/:index */
export async function sendSmimePart(req: Request, res: Response, msg: Message, deps: PolicyDeps): Promise<void> {
  const index = String(req.params['index'] ?? '');
  const r = await opened(req, res, msg);
  if (!r) return;
  const part = /^\d{1,6}$/.test(index) ? r.parsed.attachments[Number(index)] : undefined;
  if (!part) { res.status(404).json({ error: 'Attachment not found' }); return; }
  const { buffer, filename, mimeType, size } = part;
  await createAttachmentDownloadHandler({
    ...deps,
    findAttachment: async () => ({ id: `smime:${index}`, filename, mimeType, size, storagePath: 'opened' }),
    openStream: async () => Readable.from([buffer]),
  })(req, res);
}

/** GET …/messages/:id/raw?opened=1: the opened message, to forward it as an attachment of a new mail. */
export async function sendOpenedRaw(req: Request, res: Response, msg: Message, deps: PolicyDeps): Promise<void> {
  const r = await opened(req, res, msg);
  if (!r || await refuseBlockedRaw(req, res, r.message, deps)) return;
  res.setHeader('Content-Type', 'message/rfc822');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', contentDisposition('attachment', `${msg.subject || 'message'}.eml`));
  res.send(r.message);
}
