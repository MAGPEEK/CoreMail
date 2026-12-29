/**
 * MeetingResponse command ([MS-ASCMD] 2.2.1.11).
 *
 * The device answers a meeting request (an iMIP METHOD:REQUEST mail in one of
 * the caller's mail folders):
 *  1. the event is created/updated in the caller's default calendar with the
 *     caller's PARTSTAT (decline: an existing copy is removed),
 *  2. an iTIP REPLY (RFC 5546) is sent to the organizer through the outbound
 *     queue (`smtp-outbound`, same path as SendMail) — only for protocol ≥ 16.0
 *     with SendResponse; at 14.1 the device sends the reply itself,
 *  3. the request mail is moved to Deleted Items (MS-ASCMD default — devices
 *     drop it from the Inbox).
 * Result: Status 1 + CalendarId (= CalendarEvent id) for accept/tentative.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@coremail/storage/prisma';
import {
  expunge, invitationReply, isWebmailFeatureEnabled, loadInvitation, loadRawMessage, moveMessages, storeInvitationAnswer,
  consumeSendRate, type ITipPartstat, type RawSourceMessage, type SendRateDecision,
} from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { encodeWbxml, el, getChild, getText, type WbxmlElement } from '../wbxml.js';
import { enqueueRawOutbound, type RawOutboundJob } from '../outbound.js';

const log = createLogger('activesync:meeting-response');

export const MEETING_STATUS = {
  SUCCESS: '1',
  INVALID_REQUEST: '2',
  MAILBOX_ERROR: '3',
  SERVER_ERROR: '4',
} as const;

const USER_RESPONSE: Record<string, ITipPartstat> = { '1': 'ACCEPTED', '2': 'TENTATIVE', '3': 'DECLINED' };

/** Seams for tests (raw message loading and the outbound queue). */
export interface MeetingResponseDeps {
  loadRaw: (msg: RawSourceMessage) => Promise<Buffer>;
  enqueue: (job: RawOutboundJob) => Promise<unknown>;
  /**
   * 10.5 review: the REPLY is mail the account sends — the user's hourly send
   * rate (storage submission-rate.ts, protocol `activesync`; counts when
   * allowed). Absent = not limited (test deps).
   */
  consumeRate?: (req: { userId: string; recipients: number; protocol: 'activesync' }) => Promise<SendRateDecision>;
}

const defaultDeps: MeetingResponseDeps = {
  loadRaw: (msg) => loadRawMessage(msg),
  enqueue: enqueueRawOutbound,
  consumeRate: (req) => consumeSendRate(req),
};

const kids = (e: WbxmlElement | undefined): WbxmlElement[] =>
  (e?.children ?? []).filter((c): c is WbxmlElement => typeof c !== 'string');

async function respond(req: WbxmlElement, userId: string, deps: MeetingResponseDeps, protocolVersion: string): Promise<WbxmlElement> {
  const opts = { sendReply: serverSendsReply(req, protocolVersion) };
  const requestId = getText(req, 'RequestId');
  const collectionId = getText(req, 'CollectionId');
  const partstat = USER_RESPONSE[getText(req, 'UserResponse')];
  const result = (status: string, calendarId?: string) => el('Result', undefined, [
    el('RequestId', requestId),
    el('Status', status),
    ...(calendarId ? [el('CalendarId', calendarId)] : []),
  ]);
  if (!requestId || !partstat) return result(MEETING_STATUS.INVALID_REQUEST);

  // The request mail must be in a folder of the caller's own mailbox.
  const folder = collectionId
    ? await prisma.folder.findFirst({ where: { id: collectionId, mailbox: { userId } }, select: { id: true, mailboxId: true, mailbox: { select: { userId: true } } } })
    : null;
  if (!folder || folder.mailbox?.userId !== userId) return result(MEETING_STATUS.INVALID_REQUEST);
  const msg = await prisma.message.findFirst({ where: { id: requestId, folderId: folder.id, deletedAt: null } });
  if (!msg || msg.folderId !== folder.id) return result(MEETING_STATUS.INVALID_REQUEST);

  let raw: Buffer;
  try { raw = await deps.loadRaw(msg as unknown as RawSourceMessage); } catch (err) {
    log.error({ err, userId, requestId }, 'loading meeting request failed');
    return result(MEETING_STATUS.MAILBOX_ERROR);
  }
  // 1. Calendar (storage: the same rules as the webmail — spoofing, outdated requests, occurrences)
  const invitation = await loadInvitation(userId, raw);
  if (!invitation) return result(MEETING_STATUS.INVALID_REQUEST);
  const stored = await storeInvitationAnswer(invitation, partstat);
  if (!stored.ok) {
    return result(stored.reason === 'conflict' ? MEETING_STATUS.SERVER_ERROR
      : stored.reason === 'no-calendar' ? MEETING_STATUS.MAILBOX_ERROR : MEETING_STATUS.INVALID_REQUEST);
  }
  const calendarId = stored.eventId;

  // 2. iTIP REPLY to the organizer (not to ourselves) — only when the server is asked to
  // send it: before EAS 16.0 the client sends the reply itself (SendMail/SmartReply), so
  // a server reply would reach the organizer twice.
  if (opts.sendReply) {
    const reply = invitationReply(invitation, partstat);
    // 10.5 review: counted against the send rate like SendMail; over the limit no REPLY (Status 4, the device retries later)
    if (deps.consumeRate) {
      const rate = await deps.consumeRate({ userId, recipients: 1, protocol: 'activesync' });
      if (!rate.allowed) {
        log.warn({ userId, requestId, reason: rate.reason }, 'meeting response REPLY refused — send rate limit');
        return result(MEETING_STATUS.SERVER_ERROR, calendarId);
      }
    }
    try {
      const jobId = `eas-mr-${randomUUID()}`;
      await deps.enqueue({ messageId: jobId, from: reply.from, to: [reply.to], senderUserId: userId, rawMessage: reply.raw.toString('base64') });
      log.info({ userId, jobId, partstat, uid: invitation.request.event.uid }, 'meeting response REPLY enqueued');
    } catch (err) {
      log.error({ err, userId, requestId }, 'enqueueing meeting REPLY failed');
      return result(MEETING_STATUS.SERVER_ERROR, calendarId);
    }
  }

  // 3. Remove the request from the folder (to Deleted Items when it exists).
  const trash = await prisma.folder.findFirst({ where: { mailboxId: folder.mailboxId, name: 'Trash' }, select: { id: true } });
  if (trash && trash.id !== folder.id) {
    await prisma.$transaction((tx) => moveMessages(tx, [msg.id], trash.id, { targetMailboxId: folder.mailboxId, sourceMailboxId: folder.mailboxId }));
  } else {
    await prisma.$transaction((tx) => expunge(tx, [msg.id], { mailboxId: folder.mailboxId }));
  }

  return result(MEETING_STATUS.SUCCESS, calendarId);
}

/**
 * [MS-ASCMD] MeetingResponse: the SendResponse element exists from protocol 16.0 on and asks
 * the server to send the response to the organizer. Up to 14.1 the client always sends it
 * itself (as a SendMail / SmartReply after the MeetingResponse).
 *
 * NOTE: the server announces only EAS 12.1/14.0/14.1 (protocol-version.ts), so a conforming
 * client never takes the server-reply path. An unannounced 16.x request is served as 14.1, but
 * the dispatcher passes the version the client named here (as before 9.4), so such a client
 * still gets the reply it asked for. The path is the ready half of EAS 16.x support; 12.1 and
 * 14.x devices send the reply themselves.
 */
export function serverSendsReply(req: WbxmlElement, protocolVersion: string): boolean {
  const version = Number.parseFloat(protocolVersion);
  return Number.isFinite(version) && version >= 16 && !!getChild(req, 'SendResponse');
}

export async function handleMeetingResponse(
  body: WbxmlElement,
  userId: string,
  deps: MeetingResponseDeps = defaultDeps,
  protocolVersion = '14.1',
): Promise<Buffer> {
  const results: WbxmlElement[] = [];
  // 9.4 webmail policy: without the calendar module nothing is written to a calendar —
  // every request answers Status 2 (unreadable policy → 4, nothing changed).
  const calendar = await isWebmailFeatureEnabled(userId, 'calendar').then((on) => (on ? 'on' : 'off'), () => 'error');
  for (const req of kids(body).filter((c) => c.name === 'Request')) {
    if (calendar !== 'on') {
      const status = calendar === 'off' ? MEETING_STATUS.INVALID_REQUEST : MEETING_STATUS.SERVER_ERROR;
      results.push(el('Result', undefined, [el('RequestId', getText(req, 'RequestId')), el('Status', status)]));
      continue;
    }
    try {
      results.push(await respond(req, userId, deps, protocolVersion));
    } catch (err) {
      log.error({ err, userId }, 'MeetingResponse failed');
      results.push(el('Result', undefined, [el('RequestId', getText(req, 'RequestId')), el('Status', MEETING_STATUS.SERVER_ERROR)]));
    }
  }
  return encodeWbxml(el('MeetingResponse', undefined, results));
}
