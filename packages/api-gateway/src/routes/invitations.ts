/**
 * 12.7.0: meeting invitations in the user's own mail.
 *
 *   GET  /api/v1/mail/messages/:id/invitation → { invitation: … | null }
 *   POST /api/v1/mail/messages/:id/invitation { answer: 'ACCEPTED' | 'TENTATIVE' | 'DECLINED' }
 *
 * The answer is written into the user's calendar and mailed to the organizer (storage
 * calendar/invitation-response.ts, shared with ActiveSync). The message stays where it is; a
 * decline leaves nothing in the calendar, so it is remembered as a keyword of the message.
 * No invitation is offered in Junk or while the calendar module is off.
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  prisma, modifyFlags, loadRawMessage, checkSendQuota, consumeSendRate, isWebmailFeatureEnabled,
  loadInvitation, storeInvitationAnswer, invitationReply, type Invitation, type InvitationStoreError,
} from '@coremail/storage';
import { getOutboundJobOptions } from '@coremail/storage/queue-options';
import { createLogger } from '@coremail/core';
import { protocolSubject, requireAuth } from '../middleware/auth.js';
import { loadPreferences } from '../lib/preferences-store.js';
import { getOutboundQueue } from './mail.js';

const log = createLogger('api:invitations');
export const DECLINED_FLAG = '$MeetingDeclined';

export const invitationRouter: RouterType = Router();

const AnswerSchema = z.object({ answer: z.enum(['ACCEPTED', 'TENTATIVE', 'DECLINED']) }).strict();

const REFUSED: Record<InvitationStoreError, string> = {
  'own-meeting': 'Sie sind selbst Organisator dieses Termins',
  'other-organizer': 'Dieser Termin gehört einem anderen Organisator',
  outdated: 'Diese Einladung ist überholt. Im Kalender steht bereits eine neuere Fassung.',
  'single-occurrence': 'Die Terminserie zu dieser Einladung steht nicht in Ihrem Kalender',
  'unsafe-rule': 'Die Wiederholung dieses Termins wird nicht unterstützt',
  'no-calendar': 'Kein Kalender vorhanden',
  invalid: 'Die Einladung ist nicht lesbar',
  conflict: 'Der Termin wurde gerade geändert. Bitte noch einmal versuchen.',
};

type OwnMessage = { id: string; flags: string[]; folder: { mailboxId: string; name: string } };

/** The message and its invitation; answers the request itself (null) when there is none to show. */
async function invitationOf(req: Request, res: Response): Promise<{ msg: OwnMessage; invitation: Invitation } | null> {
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
  return invitation && invitation.problem !== 'own-meeting' ? { msg, invitation } : none();
}

invitationRouter.get('/messages/:id/invitation', requireAuth, async (req: Request, res: Response) => {
  const found = await invitationOf(req, res);
  if (!found) return;
  const { msg, invitation: inv } = found;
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
  const refuse = (reason: InvitationStoreError) => { res.status(409).json({ error: REFUSED[reason], code: 'INVITATION_REFUSED', reason }); };
  if (invitation.problem && !(invitation.problem === 'single-occurrence' && answer === 'DECLINED')) { refuse(invitation.problem); return; }
  const { language } = (await loadPreferences(userId)).regional;

  // the answer is mail the account sends: quota and hourly send rate come before the calendar write
  const quota = await checkSendQuota(userId);
  if (!quota.allowed) { res.status(403).json({ error: quota.message, code: 'MAILBOX_QUOTA_EXCEEDED' }); return; }
  const rate = await consumeSendRate({ userId, recipients: 1, protocol: 'calendar', ...(req.ip ? { ipAddress: req.ip } : {}) });
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    res.status(429).json({ error: 'Sendelimit erreicht — die Antwort wurde nicht gesendet', code: 'SEND_RATE_LIMITED', reason: rate.reason, limit: rate.limit, retryAfter: rate.retryAfterSec });
    return;
  }

  const stored = await storeInvitationAnswer(invitation, answer);
  if (!stored.ok) { refuse(stored.reason); return; }
  await prisma.$transaction((tx) => modifyFlags(tx, [msg.id], (flags) => {
    const rest = flags.filter((f) => f !== DECLINED_FLAG);
    if (answer === 'DECLINED') return flags.includes(DECLINED_FLAG) ? null : [...rest, DECLINED_FLAG];
    return rest.length === flags.length ? null : rest;
  }, { mailboxId: msg.folder.mailboxId }));

  const reply = invitationReply(invitation, answer, language);
  try {
    await getOutboundQueue().add('send', {
      messageId: `invitation-${crypto.randomUUID()}`, from: reply.from, to: [reply.to], senderUserId: userId, rawMessage: reply.raw.toString('base64'),
    }, await getOutboundJobOptions());
  } catch (err) {
    log.error({ err, userId, id: msg.id }, 'Invitation answer stored but not queued');
    res.status(503).json({ error: 'Der Kalender ist aktualisiert, aber der Absender wurde nicht informiert. Bitte noch einmal antworten.', code: 'REPLY_NOT_SENT' });
    return;
  }
  log.info({ userId, id: msg.id, answer }, 'Invitation answered');
  res.json({ ok: true, answer });
});
