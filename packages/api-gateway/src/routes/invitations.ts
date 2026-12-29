/**
 * 12.7.0: meeting invitations in the user's own mail.
 *
 *   GET  /api/v1/mail/messages/:id/invitation → { invitation: … | null }
 *   POST /api/v1/mail/messages/:id/invitation { answer: 'ACCEPTED' | 'TENTATIVE' | 'DECLINED' }
 *   DELETE /api/v1/mail/messages/:id/invitation/event → the event a cancellation mail names is removed (12.7.1)
 *
 * The answer is written into the user's calendar and mailed to the organizer (storage
 * calendar/invitation-response.ts, shared with ActiveSync). An accepted invitation moves from the
 * inbox to Trash (12.7.1), other answers leave the message where it is; a decline leaves nothing in
 * the calendar, so it is remembered as a keyword of the message.
 * No invitation is offered in Junk or while the calendar module is off.
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  prisma, modifyFlags, moveMessages, loadRawMessage, checkSendQuota, consumeSendRate, isWebmailFeatureEnabled,
  loadInvitation, storeInvitationAnswer, invitationReply, type Invitation, type InvitationStoreError,
  loadCancellation, removeCancelled, type Cancellation,
} from '@coremail/storage';
import { getOutboundJobOptions } from '@coremail/storage/queue-options';
import { createLogger } from '@coremail/core';
import { protocolSubject, requireAuth } from '../middleware/auth.js';
import { loadPreferences } from '../lib/preferences-store.js';
import { getOutboundQueue } from './mail.js';

const log = createLogger('api:invitations');
export const DECLINED_FLAG = '$MeetingDeclined';

export const invitationRouter: RouterType = Router();

export const AnswerSchema = z.object({ answer: z.enum(['ACCEPTED', 'TENTATIVE', 'DECLINED']) }).strict();

const REFUSED: Record<InvitationStoreError, string> = {
  'own-meeting': 'Sie sind selbst Organisator dieses Termins',
  'other-organizer': 'Dieser Termin gehört einem anderen Organisator',
  outdated: 'Diese Einladung ist überholt. Es gibt eine neuere Fassung oder eine Absage.',
  'single-occurrence': 'Die Terminserie zu dieser Einladung steht nicht in Ihrem Kalender',
  'unsafe-rule': 'Die Wiederholung dieses Termins wird nicht unterstützt',
  'no-calendar': 'Kein Kalender vorhanden',
  invalid: 'Die Einladung ist nicht lesbar',
  conflict: 'Der Termin wurde gerade geändert. Bitte noch einmal versuchen.',
};

const refuse = (res: Response, reason: InvitationStoreError): void => { res.status(409).json({ error: REFUSED[reason], code: 'INVITATION_REFUSED', reason }); };

type OwnMessage = { id: string; folderId: string; flags: string[]; folder: { mailboxId: string; name: string } };

/** An invitee's answer to the organizer, sent as mail of the account (also: a meeting deleted in the calendar). */
export async function queueInvitationReply(userId: string, reply: ReturnType<typeof invitationReply>): Promise<void> {
  await getOutboundQueue().add('send', {
    messageId: `invitation-${crypto.randomUUID()}`, from: reply.from, to: [reply.to], senderUserId: userId, rawMessage: reply.raw.toString('base64'),
  }, await getOutboundJobOptions());
}

/**
 * Store an answer in the user's calendar and mail it to the organizer (mail buttons and calendar menu). Null:
 * refused, the request is answered; false: stored, but the organizer could not be informed.
 */
export async function answerInvitation(
  req: Request, res: Response, invitation: Invitation, answer: z.infer<typeof AnswerSchema>['answer'], onStored?: () => Promise<unknown>,
): Promise<boolean | null> {
  const { userId } = req.apiUser!;
  const { language } = (await loadPreferences(userId)).regional;
  // the answer is mail the account sends: quota and hourly send rate come before the calendar write
  const quota = await checkSendQuota(userId);
  if (!quota.allowed) { res.status(403).json({ error: quota.message, code: 'MAILBOX_QUOTA_EXCEEDED' }); return null; }
  const rate = await consumeSendRate({ userId, recipients: 1, protocol: 'calendar', ...(req.ip ? { ipAddress: req.ip } : {}) });
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    res.status(429).json({ error: 'Sendelimit erreicht — die Antwort wurde nicht gesendet', code: 'SEND_RATE_LIMITED', reason: rate.reason, limit: rate.limit, retryAfter: rate.retryAfterSec });
    return null;
  }
  const stored = await storeInvitationAnswer(invitation, answer);
  if (!stored.ok) { refuse(res, stored.reason); return null; }
  await onStored?.();
  try {
    await queueInvitationReply(userId, invitationReply(invitation, answer, language));
    return true;
  } catch (err) {
    log.error({ err, userId, uid: invitation.request.event.uid }, 'Invitation answer stored but not queued');
    return false;
  }
}

/** The message and its invitation or cancellation; answers the request itself (null) when there is none to show. */
async function invitationOf(req: Request, res: Response): Promise<{ msg: OwnMessage; invitation: Invitation | null; cancellation: Cancellation | null } | null> {
  const { userId } = req.apiUser!;
  const msg = await prisma.message.findFirst({
    where: { id: (req.params as { id: string }).id, deletedAt: null, folder: { mailbox: { userId } } },
    include: { attachments: true, folder: { select: { mailboxId: true, name: true } } },
  });
  if (!msg) { res.status(404).json({ error: 'Nachricht nicht gefunden' }); return null; }
  const none = () => { res.status(req.method === 'GET' ? 200 : 409).json({ invitation: null, error: 'Keine Einladung', code: 'NO_INVITATION' }); return null; };
  let raw: Buffer;
  try {
    if (msg.folder.name === 'Junk' || !(await isWebmailFeatureEnabled(protocolSubject(req.apiUser!), 'calendar'))) return none();
    raw = await loadRawMessage(msg, { persist: false });
  } catch (err) {
    log.warn({ err, id: msg.id }, 'Invitation not readable');
    res.status(503).json({ error: 'Nachricht vorübergehend nicht lesbar' });
    return null;
  }
  const invitation = await loadInvitation(userId, raw);
  if (invitation) return invitation.problem !== 'own-meeting' ? { msg, invitation, cancellation: null } : none();
  const cancellation = await loadCancellation(userId, raw);
  return cancellation ? { msg, invitation: null, cancellation } : none();
}

invitationRouter.get('/messages/:id/invitation', requireAuth, async (req: Request, res: Response) => {
  const found = await invitationOf(req, res);
  if (!found) return;
  const { msg, invitation: inv, cancellation } = found;
  if (!inv) {
    const { cancel, effect } = cancellation!;
    const at = cancel.event;
    res.json({
      invitation: {
        summary: cancel.summary, location: at?.location ?? '', start: at?.start ?? null, end: at?.end ?? null, allDay: at?.allDay ?? false, recurring: !!at?.rrule,
        organizer: cancel.organizer, problem: effect === 'outdated' ? 'outdated' : null, answer: null,
        cancelled: true, inCalendar: effect !== 'none',
      },
    });
    return;
  }
  const ev = inv.request.event;
  res.json({
    invitation: {
      summary: ev.summary, location: ev.location, start: ev.start, end: ev.end, allDay: ev.allDay, recurring: ev.rrule !== null,
      organizer: inv.organizer, problem: inv.problem,
      answer: inv.answer ?? (msg.flags.includes(DECLINED_FLAG) ? 'DECLINED' : null),
    },
  });
});

invitationRouter.post('/messages/:id/invitation', requireAuth, async (req: Request, res: Response) => {
  const parsed = AnswerSchema.safeParse(req.body ?? {});
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
  const { answer } = parsed.data;
  const { userId } = req.apiUser!;
  const found = await invitationOf(req, res);
  if (!found) return;
  const { msg, invitation } = found;
  if (!invitation) { res.status(409).json({ error: 'Dieser Termin wurde abgesagt', code: 'NO_INVITATION' }); return; }
  if (invitation.problem && !(invitation.problem === 'single-occurrence' && answer === 'DECLINED')) { refuse(res, invitation.problem); return; }

  const sent = await answerInvitation(req, res, invitation, answer, () => prisma.$transaction((tx) => modifyFlags(tx, [msg.id], (flags) => {
    const rest = flags.filter((f) => f !== DECLINED_FLAG);
    if (answer === 'DECLINED') return flags.includes(DECLINED_FLAG) ? null : [...rest, DECLINED_FLAG];
    return rest.length === flags.length ? null : rest;
  }, { mailboxId: msg.folder.mailboxId })));
  if (sent === null) return;
  if (!sent) {
    res.status(503).json({ error: 'Der Kalender ist aktualisiert, aber der Absender wurde nicht informiert. Bitte noch einmal antworten.', code: 'REPLY_NOT_SENT' });
    return;
  }
  // the answers that clear the inbox
  const moved = answer === 'ACCEPTED' && msg.folder.name === 'INBOX' && await moveToTrash(msg);
  log.info({ userId, id: msg.id, answer, moved }, 'Invitation answered');
  res.json({ ok: true, answer, moved });
});

/** False when it could not be moved: the answer is stored and sent all the same. */
async function moveToTrash(msg: OwnMessage): Promise<boolean> {
  const { mailboxId } = msg.folder;
  try {
    const trash = await prisma.folder.findFirst({ where: { mailboxId, name: 'Trash' }, select: { id: true } });
    if (!trash) return false;
    const moved = await prisma.$transaction((tx) => moveMessages(tx, [msg.id], trash.id, {
      targetMailboxId: mailboxId, sourceMailboxId: mailboxId, where: { folderId: msg.folderId, deletedAt: null },
    }));
    return moved.mapping.length > 0;
  } catch (err) {
    log.warn({ err, id: msg.id }, 'Accepted invitation not moved to Trash');
    return false;
  }
}

// the button of a cancellation mail; no reply goes out
invitationRouter.delete('/messages/:id/invitation/event', requireAuth, async (req: Request, res: Response) => {
  const found = await invitationOf(req, res);
  if (!found) return;
  const { cancellation } = found;
  if (!cancellation) { res.status(409).json({ error: 'Diese Nachricht ist keine Absage', code: 'NO_CANCELLATION' }); return; }
  if (cancellation.effect === 'outdated') { res.status(409).json({ error: 'Diese Absage ist überholt. Im Kalender steht bereits eine neuere Fassung.', code: 'INVITATION_REFUSED', reason: 'outdated' }); return; }
  if (await removeCancelled(cancellation) === 'conflict') { res.status(409).json({ error: REFUSED.conflict, code: 'INVITATION_REFUSED', reason: 'conflict' }); return; }
  res.json({ ok: true });
});
