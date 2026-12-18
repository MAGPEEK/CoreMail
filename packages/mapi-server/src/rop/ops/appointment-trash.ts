/**
 * 10.12: appointments moved to Deleted Items and back (objects/deleted-appointment.ts). A move to
 * Deleted Items stores the event as a message there first and deletes it only then (nothing is
 * lost when the mailbox is full: ecQuotaExceeded, the event stays); a deleted appointment moved
 * into a calendar folder the logon may write becomes an event again (the message goes, unless
 * copied). Online mode (rop/ops/folder.ts) and cached mode (rop/ops/sync-import.ts) share this.
 */
import { parseCalendarObject } from '@coremail/core/calendar';
import { Ec, RopError } from '../codes.js';
import { assertCalendarWritable, assertEventWritable } from './calendar.js';
import { folderRecordId } from './common.js';
import { isDeletedAppointment } from '../../objects/deleted-appointment.js';
import type { FolderNode } from '../../objects/mailbox-view.js';
import type { LogonState } from '../../objects/state.js';
import { MailboxFullError, type CalendarRecord, type MailStore, type MessageSummary } from '../../store/types.js';

const quota = (err: unknown): never => {
  throw err instanceof MailboxFullError ? new RopError(Ec.QuotaExceeded, err.message) : err;
};

/** An event moved to Deleted Items (`trash`): its message there, null when the event is gone. */
export async function trashAppointment(store: MailStore, logon: LogonState, trash: FolderNode, eventId: string): Promise<MessageSummary | null> {
  const record = (await store.calendarEvents(logon.mailbox, [eventId]))[0];
  if (!record) return null;
  assertEventWritable(record);
  const subject = parseCalendarObject(record.icalData)?.main.summary ?? '';
  const saved = await store.storeDeletedAppointment(logon.mailbox, folderRecordId(trash), record.icalData, subject).catch(quota);
  if ((await store.deleteCalendarEvents(logon.mailbox, [eventId])) > 0) return saved;
  await store.deleteMessages(logon.mailbox, saved.folderId, [saved.uid]); // deleted (or no longer writable) meanwhile
  return null;
}

const RESTORE_ERRORS = { 'not-found': Ec.NotFound, invalid: Ec.InvalidParameter, 'uid-clash': Ec.CollidingNames } as const;

/** A deleted appointment's message moved (copied) into `calendar`: the new event's id. */
export async function restoreAppointment(store: MailStore, logon: LogonState, message: MessageSummary, calendar: CalendarRecord, copy: boolean): Promise<string> {
  assertCalendarWritable(logon, calendar);
  const icalData = isDeletedAppointment(message.flags) ? (await store.loadContent(message)).appointment : null;
  if (!icalData) throw new RopError(Ec.NotSupported, 'only appointments move into a calendar');
  const result = await store.createCalendarEvent(logon.mailbox, calendar.id, icalData, null);
  if (!result.ok) throw new RopError(RESTORE_ERRORS[result.reason], `appointment not restored: ${result.reason}`);
  if (!copy) await store.deleteMessages(logon.mailbox, message.folderId, [message.uid]);
  return result.id;
}
