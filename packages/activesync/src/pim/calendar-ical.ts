/**
 * Calendar objects written by ActiveSync clients (pure): a new object from a client Add and the
 * stored object patched by a client Change. A stored object is patched, never regenerated —
 * properties the device does not know (VTIMEZONE, X-…, e-mail alarms, override details) survive
 * a device change. Row columns, exceptions and the scheduling check are shared with MAPI
 * (10.11: @coremail/storage/calendar).
 */
import { buildVCalendar, parseCalendarObject, patchVEvent, utcToWallClockMs, type VEventPatch } from '@coremail/core/calendar';
import { applyExceptions, parsedEvent, schedulingChanged, withoutExceptions, type CalendarRow } from '@coremail/storage/calendar';
import { changedBody, clears } from './codec.js';
import { eventZone, rruleOf, type CalendarInput } from './calendar-codec.js';
import { isRepresentable } from './recurrence.js';
import type { WriteContext } from './types.js';

export { applyExceptions, columnsOf, parsedEvent, type CalendarRow, type EventColumns } from '@coremail/storage/calendar';

const alarmOf = (minutes: number | undefined) => (minutes === undefined ? null : { minutes });

const zoned = (zone: string | null | undefined): string | null => (zone && zone !== 'UTC' ? zone : null);

/**
 * Zone a timed event written by a device is stored in (TZID), so a series keeps its
 * wall-clock time across DST changes: the device's TimeZone; an unknown one → the user's
 * Settings → Region zone; null = UTC.
 */
export function deviceEventZone(deviceZone: string | null, userZone: string | null): string | null {
  return deviceZone ? zoned(deviceZone) : zoned(userZone);
}

/**
 * Zone a stored timed event without TZID moves to when a device turns it into a series: the
 * device's TimeZone, else (UTC — the zone the server sent it with — or unknown) the user's
 * Region zone; null = it stays in UTC.
 */
export function seriesAnchorZone(deviceZone: string | null, userZone: string | null): string | null {
  return zoned(deviceZone) ?? zoned(userZone);
}

/** A new calendar object from a client item; null when it has no start. */
export function newEventIcal(input: CalendarInput, ctx: WriteContext, uid: string): string | null {
  const allDay = input.allDay ?? false;
  const times = input.times(allDay);
  if (!times) return null;
  const attendees = input.attendees ?? [];
  const organizer = input.organizer ?? (attendees.length > 0 ? { email: ctx.user.email, ...(ctx.user.displayName ? { cn: ctx.user.displayName } : {}) } : null);
  const rrule = input.recurrence ? rruleOf(input.recurrence, allDay, input.zone) : null;
  const zone = allDay ? null : deviceEventZone(input.zone, ctx.user.timeZone);
  const ical = buildVCalendar({
    uid,
    summary: input.subject ?? '',
    description: input.body?.text ?? '',
    location: input.location ?? '',
    ...times,
    allDay,
    ...(rrule ? { rrule } : {}),
    // timed: in the device's zone — a series keeps its wall-clock time across DST, and a single
    // event the phone later turns into a series already has its zone
    ...(zone ? { tzid: zone } : {}),
    classification: input.classification ?? 'PUBLIC',
    showAs: input.showAs ?? 'BUSY',
    sequence: 0,
    ...(organizer ? { organizer } : {}),
    attendees,
    alarm: alarmOf(input.reminderMinutes),
  });
  const exceptions = rrule ? input.exceptions(allDay) : undefined;
  return exceptions ? applyExceptions(ical, exceptions) : ical;
}

/** The stored object after a client Change ([MS-ASCMD] Change: absent elements are cleared unless ghosted). */
export function changedEventIcal(row: CalendarRow, input: CalendarInput, ctx: WriteContext): string {
  const before = parsedEvent(row).main;
  const zone = eventZone(before, ctx.user.timeZone);
  const sentRule = isRepresentable(before.rrule, before.allDay ? before.start : new Date(utcToWallClockMs(before.start.getTime(), zone)));
  const has = (name: string) => input.data.present.has(name);
  const clear = (name: string) => !has(name) && clears(ctx.supported, name);
  const allDay = input.allDay ?? before.allDay;
  const times = input.times(allDay);

  const patch: VEventPatch = {
    ...(input.subject !== undefined ? { summary: input.subject } : {}),
    ...(times ? { ...times, allDay } : input.allDay !== undefined && input.allDay !== before.allDay ? { start: before.start, end: before.end, allDay } : {}),
    ...(input.location !== undefined ? { location: input.location } : clear('Location') ? { location: '' } : {}),
    ...(input.body ? { description: changedBody(before.description, input.body.text, ctx.truncatedAt) } : clear('Body') ? { description: '' } : {}),
    ...(input.showAs ? { showAs: input.showAs } : clear('BusyStatus') ? { showAs: 'BUSY' as const } : {}),
    ...(input.classification ? { classification: input.classification } : clear('Sensitivity') ? { classification: 'PUBLIC' } : {}),
    ...(input.reminderMinutes !== undefined ? { alarm: { minutes: input.reminderMinutes } } : clear('Reminder') ? { alarm: null } : {}),
    ...(input.attendees ? { attendees: input.attendees } : clear('Attendees') ? { attendees: [] } : {}),
  };
  // Recurrence: a rule the device never got (no ActiveSync form) is kept unless it sends a new one
  let rrule: string | null | undefined;
  if (input.recurrence) rrule = rruleOf(input.recurrence, allDay, input.zone ?? before.tzid);
  else if (has('Recurrence') || (clear('Recurrence') && sentRule)) rrule = null;
  if (rrule !== undefined) patch.rrule = rrule;
  // a timed event stored in UTC that the device turns into a series moves to a real zone (TZID),
  // so its occurrences keep their wall-clock time across DST changes
  const anchor = rrule && !allDay && !before.rrule && !before.tzid ? seriesAnchorZone(input.zone, ctx.user.timeZone) : null;
  const anchored: VEventPatch = anchor ? { tzid: anchor, ...(times ? {} : { start: before.start, end: before.end, allDay }) } : {};

  let ical = patchVEvent(row.icalData, { ...patch, ...anchored }) ?? row.icalData;
  const finalRule = rrule === undefined ? before.rrule : rrule;
  if (!finalRule) {
    ical = withoutExceptions(ical);
  } else if (sentRule || input.recurrence) {
    const wanted = input.exceptions(allDay);
    if (wanted || clear('Exceptions')) ical = applyExceptions(ical, wanted ?? []);
  }
  const after = parseCalendarObject(ical)?.main;
  return after && schedulingChanged(before, after) ? patchVEvent(ical, { sequence: (before.sequence ?? row.sequence) + 1 }) ?? ical : ical;
}
