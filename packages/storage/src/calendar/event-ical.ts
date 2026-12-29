/**
 * Calendar objects written by device protocols (pure; 10.11: moved here from the ActiveSync
 * calendar module so ActiveSync and MAPI share it): the row columns derived from a stored
 * object, the stored object as parsed VEVENTs, exceptions of a series applied to it, and
 * CATEGORIES. A stored object is patched, never regenerated — properties a client does not
 * know (VTIMEZONE, X-…, e-mail alarms, override details) survive its change.
 */
import {
  escapeText, findMainVEvent, getProperty, parseCalendarObject, parseIcal, serializeComponent,
  type ParsedVEvent, type VEventFields,
} from '@coremail/core/calendar';
import { excludeOccurrence, restoreOccurrence, upsertOccurrence } from '@coremail/core/calendar-exceptions';

export interface CalendarRow {
  id: string; calendarId: string; uid: string; icalData: string; summary: string; description: string; location: string;
  dtStart: Date; dtEnd: Date; allDay: boolean; rrule: string | null; organizer: string | null; attendees: unknown;
  classification: string; showAs: string; status: string; sequence: number; updatedAt: Date;
}

/** The stored object as parsed VEVENTs; a row whose calendar data is unreadable is rendered from its columns. */
export function parsedEvent(row: CalendarRow): { main: ParsedVEvent; overrides: ParsedVEvent[] } {
  const parsed = parseCalendarObject(row.icalData);
  if (parsed) return parsed;
  return {
    main: {
      uid: row.uid, summary: row.summary, description: row.description, location: row.location,
      start: row.dtStart, end: row.dtEnd, allDay: row.allDay, tzid: null, rrule: row.rrule, exdates: [], rdates: [],
      recurrenceId: null, classification: row.classification === 'PRIVATE' || row.classification === 'CONFIDENTIAL' ? row.classification : 'PUBLIC',
      status: row.status, sequence: row.sequence, organizer: row.organizer, attendees: [], showAs: 'BUSY', alarm: null, categories: [],
    },
    overrides: [],
  };
}

export interface EventColumns {
  icalData: string; summary: string; description: string; location: string; dtStart: Date; dtEnd: Date;
  allDay: boolean; rrule: string | null; recurring: boolean; classification: string; showAs: string;
  status: string; organizer: string | null; attendees: object[]; sequence?: number;
  /** 12.8.0: private to the calendar's owner (granteeView). */
  categories: string[];
}

/** Row columns derived from the calendar object (the same fields as CalDAV stores). */
export function columnsOf(icalData: string): EventColumns | null {
  const parsed = parseCalendarObject(icalData);
  if (!parsed) return null;
  const ev = parsed.main;
  return {
    icalData,
    summary: ev.summary,
    description: ev.description,
    location: ev.location,
    dtStart: ev.start,
    dtEnd: ev.end,
    allDay: ev.allDay,
    rrule: ev.rrule,
    recurring: ev.rrule !== null || ev.rdates.length > 0,
    classification: ev.classification,
    showAs: ev.showAs,
    status: ev.status ?? 'CONFIRMED',
    organizer: ev.organizer,
    attendees: ev.attendees.map((a) => ({ ...a })),
    ...(ev.sequence !== null ? { sequence: ev.sequence } : {}),
    categories: ev.categories,
  };
}

/** One exception of a series a client sends: an instance deleted, or changed (only the fields it sent). */
export interface SeriesExceptionInput {
  /** Original start of the instance (UTC instant; all-day: the date at UTC midnight). */
  originalStart: Date;
  deleted: boolean;
  fields: VEventFields;
}

/** The complete exception list of a client applied to a series (EXDATE / override / restored instance). */
export function applyExceptions(icalData: string, wanted: SeriesExceptionInput[]): string {
  const parsed = parseCalendarObject(icalData);
  if (!parsed?.main.rrule) return icalData;
  const sameStart = (a: Date, b: Date) => a.getTime() === b.getTime();
  let ical = icalData;
  // instances the client no longer lists as exceptions are back as generated
  const existing = [...parsed.main.exdates.map((x) => x.date), ...parsed.overrides.map((o) => o.recurrenceId!.date)];
  for (const at of existing) {
    if (!wanted.some((w) => sameStart(w.originalStart, at))) ical = restoreOccurrence(ical, at) ?? ical;
  }
  for (const w of wanted) {
    ical = (w.deleted ? excludeOccurrence(ical, w.originalStart) : upsertOccurrence(ical, w.originalStart, w.fields)) ?? ical;
  }
  return ical;
}

/** Every override and EXDATE removed (a series that became a single event, or got a new rule). */
export function withoutExceptions(icalData: string): string {
  const root = parseIcal(icalData);
  const master = root ? findMainVEvent(root) : null;
  if (!root || !master) return icalData;
  root.components = root.components.filter((c) => c === master || c.name !== 'VEVENT' || !getProperty(c, 'RECURRENCE-ID'));
  master.properties = master.properties.filter((p) => p.name !== 'EXDATE');
  return serializeComponent(root) + '\r\n';
}

/** Sequence +1 when a property that invitations carry changed (as the REST writer). */
export function schedulingChanged(before: ParsedVEvent, after: ParsedVEvent): boolean {
  const emails = (e: ParsedVEvent) => e.attendees.map((a) => a.email.toLowerCase()).sort().join(',');
  return before.summary !== after.summary || before.location !== after.location || before.allDay !== after.allDay
    || before.start.getTime() !== after.start.getTime() || before.end.getTime() !== after.end.getTime()
    || before.rrule !== after.rrule || emails(before) !== emails(after);
}

/** CATEGORIES of the event and its changed occurrences: every property replaced by one with `values` (none: removed). */
export function setCategories(icalData: string, values: readonly string[]): string {
  const root = parseIcal(icalData);
  if (!root || !findMainVEvent(root)) return icalData;
  for (const ev of root.name === 'VEVENT' ? [root] : root.components.filter((c) => c.name === 'VEVENT')) {
    const at = ev.properties.findIndex((p) => p.name === 'CATEGORIES');
    ev.properties = ev.properties.filter((p) => p.name !== 'CATEGORIES');
    if (values.length > 0) {
      const prop = { name: 'CATEGORIES', params: {}, value: values.map(escapeText).join(',') };
      ev.properties.splice(at >= 0 ? at : ev.properties.length, 0, prop);
    }
  }
  return serializeComponent(root) + '\r\n';
}

/** Every VEVENT of the object with UID `uid` (a copy of an event gets a new identity). */
export function withUid(icalData: string, uid: string): string {
  const root = parseIcal(icalData);
  if (!root) return icalData;
  for (const c of root.components) {
    if (c.name !== 'VEVENT') continue;
    c.properties = c.properties.filter((p) => p.name !== 'UID');
    c.properties.unshift({ name: 'UID', params: {}, value: uid });
  }
  return serializeComponent(root) + '\r\n';
}
