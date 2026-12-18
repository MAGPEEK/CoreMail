/**
 * 10.12: deleted appointments (docs/mapi.md "Deleted appointments"). A desktop client deletes an
 * appointment by moving it to Deleted Items (RopMoveCopyMessages; cached mode
 * RopSynchronizationImportMessageMove, MS-OXCFXICS 2.2.3.2.4.4); a hard delete (Shift+Del) is
 * RopDeleteMessages / RopSynchronizationImportDeletes and stays one. The moved event becomes a
 * read message in Deleted Items that carries its calendar object as an appointment.ics part and
 * the keyword DELETED_APPOINTMENT_FLAG (store MailStore.storeDeletedAppointment). It is served as
 * the appointment it was (IPM.Appointment, computed from the calendar object like a stored
 * event: objects/appointment.ts), goes to Recoverable Items when Deleted Items is emptied, and
 * moved back into a calendar folder it becomes an event again (rop/ops/appointment-trash.ts).
 * The keyword grants nothing: whoever moves the message into a calendar must be able to write it.
 */
import { appointmentOf, type Appointment } from './appointment.js';
import { messageCounter } from '../ics/keys.js';
import { Tag } from '../props/tags.js';
import type { PropertyBag } from '../props/bag.js';
import type { LogonState } from './state.js';
import { DELETED_APPOINTMENT_FLAG, type MessageSummary } from '../store/types.js';

export { DELETED_APPOINTMENT_FLAG };

export const isDeletedAppointment = (flags: readonly string[]): boolean => flags.includes(DELETED_APPOINTMENT_FLAG);

/** Properties that stay the stored message's own (the table row shows them already). */
const MESSAGE_OWN = new Set<number>([Tag.InstanceKey, Tag.SearchKey, Tag.MessageSize, Tag.MessageFlags, Tag.Read]);

/** The appointment a deleted appointment's message shows: the message's identity and version, the event's content. */
export function deletedAppointmentOf(logon: LogonState, folderCounter: bigint, m: MessageSummary, icalData: string, now: Date): Appointment | null {
  return appointmentOf(logon, folderCounter, messageCounter(m), {
    id: m.id, calendarId: '', icalData, createdAt: m.createdAt, updatedAt: m.createdAt, mapiProps: null, changeNumber: m.modSeq, pcl: m.pcl,
  }, now, false);
}

/** Puts the appointment's properties over a stored message's bag. */
export function applyAppointment(bag: PropertyBag, a: Appointment): void {
  for (const [t, v] of a.props) if (!MESSAGE_OWN.has(t)) bag.set(t, v);
}
