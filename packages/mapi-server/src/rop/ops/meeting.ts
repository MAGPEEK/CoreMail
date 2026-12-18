/**
 * 10.11: sending meeting messages (RopSubmitMessage of a Meeting Request, Cancellation or
 * Response): the iMIP calendar object goes with the submitted mail (objects/meeting.ts);
 * after a successful submit the own event follows (a response's PARTSTAT, a request's
 * SEQUENCE) through the storage calendar writer.
 */
import { createLogger } from '@coremail/core';
import { parseCalendarObject, patchVEvent } from '@coremail/core/calendar';
import { applyReplyToIcal } from '@coremail/storage';
import { Ec, RopError } from '../codes.js';
import type { RopContext } from '../context.js';
import { stringProp } from '../../props/bag.js';
import { Tag } from '../../props/tags.js';
import { Named } from '../../objects/appointment.js';
import { AppointmentWriteError, reader } from '../../objects/appointment-write.js';
import { MeetingError, invitationIcs, meetingTarget, replyIcs, type MeetingKind } from '../../objects/meeting.js';
import type { LogonState, MessageState } from '../../objects/state.js';
import type { ComposedMessage } from '../../store/types.js';

const log = createLogger('mapi:meeting');

/**
 * Adds the calendar object to `composed` (the organizer is not mailed with a request or a
 * cancellation); the returned step runs after a successful submit. NotSupported for what
 * cannot be sent correctly.
 */
export async function prepareMeeting(ctx: RopContext, logon: LogonState, message: MessageState, kind: MeetingKind,
  composed: ComposedMessage): Promise<() => Promise<void>> {
  try {
    const now = ctx.now();
    const target = meetingTarget(logon, message.props);
    const sender = composed.from ?? logon.mailbox.email;
    const name = stringProp(message.props, Tag.SentRepresentingName) ?? logon.mailbox.displayName;
    const stored = await ctx.store.findCalendarEventByUid(logon.mailbox, target.uid);
    const parsed = stored ? parseCalendarObject(stored.icalData) : null;
    // the stored UID exactly (an inbound reply is matched by it)
    const uid = parsed?.main.uid ?? target.uid;
    const content = { props: message.props, recipients: message.recipients, attachments: message.attachments };

    if (kind.method === 'REPLY') {
      const partstat = kind.partstat!;
      composed.calendar = { method: 'REPLY', ics: replyIcs(logon, content, partstat, { email: sender, name }, { ...target, uid }, stored?.icalData ?? null, now) };
      if (!stored) return async () => undefined;
      return async () => {
        const rid = target.instance ? { date: target.instance, dateOnly: false, tzid: null } : null;
        const next = applyReplyToIcal(stored.icalData, sender, partstat, rid)
          ?? (sender.toLowerCase() !== logon.mailbox.email.toLowerCase() ? applyReplyToIcal(stored.icalData, logon.mailbox.email, partstat, rid) : null);
        if (next && next !== stored.icalData) await ctx.store.updateCalendarEvent(logon.mailbox, stored.id, next, stored.mapiProps);
      };
    }

    const messageSequence = reader(logon, message.props).nInt(Named.AppointmentSequence) ?? 0;
    const storedSequence = parsed?.main.sequence ?? 0;
    const sequence = Math.max(messageSequence, storedSequence);
    composed.calendar = { method: kind.method, ics: invitationIcs(logon, content, kind.method, { email: sender, name }, { ...target, uid }, sequence, now) };
    const self = sender.toLowerCase();
    composed.to = composed.to.filter((a) => a.toLowerCase() !== self);
    composed.cc = composed.cc.filter((a) => a.toLowerCase() !== self);
    composed.bcc = composed.bcc.filter((a) => a.toLowerCase() !== self);
    // the organizer's event takes a newer SEQUENCE (inbound replies below it are ignored); its content is the client's to save
    if (!stored || target.instance || messageSequence <= storedSequence) return async () => undefined;
    return async () => {
      const next = patchVEvent(stored.icalData, { sequence: messageSequence });
      if (next && next !== stored.icalData) await ctx.store.updateCalendarEvent(logon.mailbox, stored.id, next, stored.mapiProps);
    };
  } catch (err) {
    if (err instanceof MeetingError || err instanceof AppointmentWriteError) throw new RopError(Ec.NotSupported, err.message);
    throw err;
  }
}

/** Runs the after-submit step; the mail is sent, so a failure is only logged. */
export async function afterMeeting(step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (err) {
    log.warn({ err }, 'meeting sent, own event not updated');
  }
}
