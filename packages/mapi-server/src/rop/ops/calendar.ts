/**
 * 10.11: the appointments of a calendar folder (objects/appointment.ts) for tables and
 * RopOpenMessage, and the calendar folder writes: the Calendar folder shows the default
 * calendar (never deleted, renamed or moved), its subfolders the other calendars of the
 * owner (create / rename / delete = the calendar's; no deeper levels). Own logon only.
 */
import { Ec, RopError } from '../codes.js';
import { appointmentCounters } from '../../ids.js';
import type { FolderNode } from '../../objects/mailbox-view.js';
import type { LogonState } from '../../objects/state.js';
import type { CalendarEventKey, CalendarEventRecord, CalendarWrite, MailStore } from '../../store/types.js';

export interface CalendarItem { counter: bigint; record: CalendarEventRecord }

/** Message counters of the owner's events (unique across all calendars of the mailbox). */
export async function countersOf(store: MailStore, logon: LogonState): Promise<{ keys: CalendarEventKey[]; counters: Map<string, bigint> }> {
  const keys = await store.calendarEventKeys(logon.mailbox);
  return { keys, counters: appointmentCounters(keys) };
}

/** Every event of a calendar with its counter. */
export async function calendarItems(store: MailStore, logon: LogonState, calendarId: string): Promise<CalendarItem[]> {
  const { keys, counters } = await countersOf(store, logon);
  const ids = keys.filter((k) => k.calendarId === calendarId).map((k) => k.id);
  const records = await store.calendarEvents(logon.mailbox, ids);
  return records.map((record) => ({ counter: counters.get(record.id)!, record }));
}

/** The event of a calendar with the given counter (null: none). */
export async function findCalendarItem(store: MailStore, logon: LogonState, calendarId: string, counter: bigint): Promise<CalendarEventRecord | null> {
  const { keys, counters } = await countersOf(store, logon);
  const key = keys.find((k) => k.calendarId === calendarId && counters.get(k.id) === counter);
  if (!key) return null;
  return (await store.calendarEvents(logon.mailbox, [key.id]))[0] ?? null;
}

/** The counter of an event (null: not an event of the mailbox). */
export async function eventCounter(store: MailStore, logon: LogonState, eventId: string): Promise<bigint | null> {
  return (await countersOf(store, logon)).counters.get(eventId) ?? null;
}

/** The ids of the events of a calendar with the given counters (unknown counters are left out). */
export async function calendarEventIds(store: MailStore, logon: LogonState, calendarId: string, counters: readonly bigint[]): Promise<string[]> {
  const { keys, counters: byId } = await countersOf(store, logon);
  const wanted = new Set(counters);
  return keys.filter((k) => k.calendarId === calendarId && wanted.has(byId.get(k.id)!)).map((k) => k.id);
}

const CALENDAR_WRITE_ERRORS = { 'not-found': Ec.NotFound, invalid: Ec.InvalidParameter, 'default-calendar': Ec.AccessDenied } as const;

function calendarWrite(result: CalendarWrite): string {
  if (!result.ok) throw new RopError(CALENDAR_WRITE_ERRORS[result.reason], `calendar folder change refused: ${result.reason}`);
  return result.id;
}

function assertOwnCalendars(logon: LogonState): void {
  if (logon.mailbox.kind !== 'own') throw new RopError(Ec.AccessDenied, 'calendars are changed in the own mailbox only');
}

/** A calendar subfolder (not the Calendar folder itself), or null for any other folder. */
export function calendarSubfolder(node: FolderNode): (FolderNode & { calendar: NonNullable<FolderNode['calendar']> }) | null {
  return node.calendar && node.special !== 'calendar' ? node as FolderNode & { calendar: NonNullable<FolderNode['calendar']> } : null;
}

/** A new calendar shown under the Calendar folder; its id. */
export async function createCalendarFolder(store: MailStore, logon: LogonState, name: string): Promise<string> {
  assertOwnCalendars(logon);
  return calendarWrite(await store.createCalendar(logon.mailbox, name));
}

export async function renameCalendarFolder(store: MailStore, logon: LogonState, node: FolderNode, name: string): Promise<void> {
  const sub = calendarSubfolder(node);
  if (!sub) throw new RopError(Ec.AccessDenied, 'the Calendar folder cannot be renamed');
  if (name === sub.displayName) return;
  assertOwnCalendars(logon);
  calendarWrite(await store.renameCalendar(logon.mailbox, sub.calendar.id, name));
}

export async function deleteCalendarFolder(store: MailStore, logon: LogonState, node: FolderNode, withEvents: boolean): Promise<void> {
  const sub = calendarSubfolder(node);
  if (!sub) throw new RopError(Ec.AccessDenied, 'the Calendar folder cannot be deleted');
  assertOwnCalendars(logon);
  if (!withEvents && sub.calendar.eventCount > 0) throw new RopError(Ec.HasMessages);
  calendarWrite(await store.deleteCalendar(logon.mailbox, sub.calendar.id));
}
