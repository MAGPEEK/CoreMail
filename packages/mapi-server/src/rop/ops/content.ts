/** Lazy loading of a stored message's content into its server object. */
import { applyContent, attachmentBag, recipientsFromRow } from '../../objects/props.js';
import { meetingOfInvitation } from '../../objects/meeting.js';
import { applyAppointment, deletedAppointmentOf } from '../../objects/deleted-appointment.js';
import type { LogonState, MessageState } from '../../objects/state.js';
import type { MailStore } from '../../store/types.js';

/**
 * Bodies, Bcc and the attachment list of a stored message (once per object); 10.11: an
 * iMIP mail becomes a meeting message (class, meeting properties, organizer / attendees).
 */
export async function ensureContent(store: MailStore, message: MessageState, logon: LogonState): Promise<void> {
  if (message.contentLoaded || !message.summary) return;
  const content = await store.loadContent(message.summary);
  applyContent(message.props, content);
  message.recipients = recipientsFromRow(message.summary, content);
  const meeting = content.calendar ? meetingOfInvitation(logon, message.folderCounter, message.counter, content.calendar, new Date()) : null;
  if (meeting) {
    for (const [t, v] of meeting.props) message.props.set(t, v);
    if (meeting.recipients) message.recipients = meeting.recipients;
  }
  message.attachments = content.attachments.map((record, num) => ({
    num, props: attachmentBag(num, record), record, data: null, saved: true,
  }));
  // 10.12: a deleted appointment is the appointment it was (its exceptions instead of the .ics part)
  const appointment = content.appointment ? deletedAppointmentOf(logon, message.folderCounter, message.summary, content.appointment, new Date()) : null;
  if (appointment) {
    applyAppointment(message.props, appointment);
    message.recipients = appointment.recipients;
    message.attachments = appointment.attachments;
  }
  message.nextAttachNum = message.attachments.length;
  message.contentLoaded = true;
}
