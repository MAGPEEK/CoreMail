/**
 * 10.11: appointments written over MAPI (MS-OXOCAL properties → iCalendar, as
 * MS-OXCICAL maps them).
 *
 *  - A stored event is PATCHED, never rebuilt: the client's properties are mapped
 *    the same way as what it was served (appointmentOf of the event as opened), and
 *    only fields whose mapped value differs are written into the stored calendar
 *    object. Everything MAPI does not show (X- properties, ATTENDEE parameters, every
 *    VALARM, VTIMEZONEs, overrides …) stays as it is; nothing changed → no write.
 *  - A new appointment becomes a new calendar object (UID from PidLidGlobalObjectId).
 *  - Series: PidLidAppointmentRecur. Its pattern maps to an RRULE by the MS-OXCICAL
 *    export templates (a changed pattern replaces the RRULE and every exception);
 *    deleted instances become EXDATE, modified ones RECURRENCE-ID overrides with the
 *    ExceptionInfo values and the exception attachment's embedded message (start,
 *    end, subject, location, busy status).
 *  - Properties iCalendar cannot hold are the event's property bag (appointmentBag).
 * Pure module; AppointmentWriteError for what cannot be written.
 */
import { randomUUID } from 'node:crypto';
import {
  buildVCalendar, parseCalendarObject, patchVEvent, utcToWallClockMs,
  type AlarmSpec, type AttendeeInput, type ParsedVEvent, type ShowAs, type VEventPatch,
} from '@coremail/core/calendar';
import { excludeOccurrence, restoreOccurrence, upsertOccurrence } from '@coremail/core/calendar-exceptions';
import { schedulingChanged, setCategories, withoutExceptions } from '@coremail/storage/calendar';
import { lookupProperty, stringProp, type PropertyBag } from '../props/bag.js';
import { PropType, Tag, propIdOf, propTypeOf } from '../props/tags.js';
import { WireFormatError } from '../wire/reader.js';
import { decodeAppointmentRecur, EndType, PatternType, type DecodedRecurrence, type ExceptionModel } from '../calendar/recurrence-blob.js';
import { localMinutes, rruleOfRecurrence, utcOfLocalMinutes } from '../calendar/recurrence.js';
import { ianaOfTimeZoneDefinition, sameZoneRules } from '../calendar/timezone.js';
import { uidOfGlobalObjectId } from '../calendar/goid.js';
import { Named, RecipFlag, clientOwnedTags, namedTag } from './appointment.js';
import { encodeAssociated } from './associated.js';
import { htmlToText } from '@coremail/core/html-to-text';
import { decodeHtml } from '../rop/ops/compose.js';
import { rtfBodyOf } from '../props/rtf/reader.js';
import type { AttachmentState, LogonState, RecipientState } from './state.js';

/** A save that cannot be written (malformed or unsupported values); the event stays as it is. */
export class AppointmentWriteError extends Error {
  constructor(message: string, readonly unsupported = false) { super(message); }
}

/** Properties, recipients and exception attachments of an appointment (served or as the client left it). */
export interface AppointmentContent { props: PropertyBag; recipients: readonly RecipientState[]; attachments: readonly AttachmentState[] }

const DAY = 1440;
const EPOCH_1601_MS = 11_644_473_600_000;
/** PidLidReminderDelta "no value" (MS-OXCICAL VALARM export: 15 minutes). */
const REMINDER_DELTA_NONE = 0x5ae980e1;
const DEFAULT_REMINDER = 15;
const SHOW_AS: readonly ShowAs[] = ['FREE', 'TENTATIVE', 'BUSY', 'OOF'];
/** PidTagSensitivity → CLASS (MS-OXCICAL CLASS); 0x1 (X-PERSONAL) has no CoreMail class: private. */
const CLASSIFICATION = ['PUBLIC', 'PRIVATE', 'PRIVATE', 'CONFIDENTIAL'] as const;
/** PidTagRecipientTrackStatus → PARTSTAT (MS-OXCICAL PARTSTAT export; others are not exported). */
const PARTSTAT: Readonly<Record<number, string>> = { 2: 'TENTATIVE', 3: 'ACCEPTED', 4: 'DECLINED' };
/** PidTagRecipientType → ROLE (MS-OXCICAL ROLE export); 0x3 also CUTYPE=RESOURCE. */
const ROLE: Readonly<Record<number, string>> = { 1: 'REQ-PARTICIPANT', 2: 'OPT-PARTICIPANT', 3: 'NON-PARTICIPANT' };
const RESOURCE = 3;
/** Computed by the message ROPs (never part of the bag). */
const ALWAYS_COMPUTED = new Set([Tag.DisplayTo, Tag.DisplayCc, Tag.DisplayBcc, Tag.HasAttachments, Tag.Access, Tag.AccessLevel].map(propIdOf));

type NamedDef = (typeof Named)[keyof typeof Named];

/** Typed reads of a property bag (named properties by their mailbox tag). */
export function reader(logon: LogonState, bag: PropertyBag) {
  const value = (t: number): unknown => {
    const r = lookupProperty(bag, t);
    return r.found && 'value' in r ? r.value : undefined;
  };
  const named = (d: NamedDef): unknown => {
    const t = namedTag(logon.named, d);
    return t === null ? undefined : value(t);
  };
  const as = <T>(v: unknown, ok: (x: unknown) => boolean): T | undefined => (ok(v) ? v as T : undefined);
  const isTime = (x: unknown): boolean => x instanceof Date && !Number.isNaN(x.getTime());
  return {
    str: (t: number): string | undefined => stringProp(bag, t),
    int: (t: number): number | undefined => as<number>(value(t), (x) => typeof x === 'number'),
    nStr: (d: NamedDef): string | undefined => {
      const t = namedTag(logon.named, d);
      return t === null ? undefined : stringProp(bag, t);
    },
    nInt: (d: NamedDef): number | undefined => as<number>(named(d), (x) => typeof x === 'number'),
    nBool: (d: NamedDef): boolean | undefined => as<boolean>(named(d), (x) => typeof x === 'boolean'),
    nTime: (d: NamedDef): Date | undefined => as<Date>(named(d), isTime),
    time: (t: number): Date | undefined => as<Date>(value(t), isTime),
    nBin: (d: NamedDef): Buffer | undefined => as<Buffer>(named(d), (x) => Buffer.isBuffer(x)),
    nStrings: (d: NamedDef): string[] | undefined => as<string[]>(named(d), (x) => Array.isArray(x)),
  };
}

// ── The appointment as iCalendar fields ──────────────────────────────────────

interface Person { email: string; name: string; type: number; track: number | undefined }
interface People { organizer: Person | null; attendees: Person[] }

/** Organizer and attendees (MS-OXCICAL ORGANIZER / ATTENDEE export rules). */
function peopleOf(recipients: readonly RecipientState[]): People {
  let organizer: Person | null = null;
  const attendees: Person[] = [];
  for (const r of recipients) {
    const flags = typeof r.props.get(Tag.RecipientFlags) === 'number' ? r.props.get(Tag.RecipientFlags) as number : 0;
    if ((flags & RecipFlag.ExceptionalDeleted) || !r.email) continue;
    const track = r.props.get(Tag.RecipientTrackStatus);
    const p: Person = { email: r.email, name: r.displayName, type: r.type, track: typeof track === 'number' ? track : undefined };
    if ((flags & RecipFlag.Organizer) || r.type === 0) organizer ??= p;
    else attendees.push(p);
  }
  return { organizer, attendees };
}

/**
 * MS-OXCICAL PARTSTAT export: the logon user's own attendee row without a track status takes
 * PidLidResponseStatus (tentative / accepted / declined): an accepted meeting saved without a response.
 */
function withOwnResponse(people: People, email: string, status: number | undefined): People {
  if (status === undefined || !PARTSTAT[status]) return people;
  const own = email.toLowerCase();
  return { ...people, attendees: people.attendees.map((p) => (p.email.toLowerCase() === own && !p.track ? { ...p, track: status } : p)) };
}

/**
 * The description a save gives. `served`: PidTagBody (none: no description). Otherwise the body
 * property the client changed against `served`: PidTagBody; else (a cached-mode upload without
 * PidTagBody, MS-OXCFXICS 3.2.5.9.4.2: the whole message) the text of PidTagHtml; else the text
 * of a new PidTagRtfCompressed (MS-OXRTFCP / MS-OXRTFEX — desktop clients often write only that,
 * the served PidTagBody then stays as it was). Unchanged or undecodable: `online` keeps the
 * description, `upload` takes PidTagBody, else keeps it for an RTF body, else no description.
 */
export type AbsentBody = 'served' | 'online' | 'upload';

const binaryProp = (props: PropertyBag | undefined, tag: number): Buffer | undefined => {
  const v = props ? lookupProperty(props, tag) : null;
  return v?.found && 'value' in v && Buffer.isBuffer(v.value) ? v.value : undefined;
};

/** The text of an RTF body; the served text when only line ends / trailing space differ (no churn). */
function rtfText(rtf: Buffer, servedBody: string | undefined): string | undefined {
  const body = rtfBodyOf(rtf);
  if (!body) return undefined;
  const norm = (s: string): string => s.replace(/\r\n?/g, '\n').trimEnd();
  return servedBody !== undefined && norm(body.text) === norm(servedBody) ? servedBody : body.text;
}

export function bodyOf(props: PropertyBag, absent: AbsentBody, served?: PropertyBag): string | undefined {
  const body = stringProp(props, Tag.Body);
  if (absent === 'served') return body ?? '';
  const servedBody = served ? stringProp(served, Tag.Body) : undefined;
  if (body !== undefined && body !== servedBody) return body;
  const html = binaryProp(props, Tag.Html);
  if (absent === 'upload' && body === undefined && html) {
    const cp = lookupProperty(props, Tag.InternetCodepage);
    return htmlToText(decodeHtml(html, cp.found && 'value' in cp && typeof cp.value === 'number' ? cp.value : undefined));
  }
  const rtf = binaryProp(props, Tag.RtfCompressed);
  const newRtf = rtf && !binaryProp(served, Tag.RtfCompressed)?.equals(rtf) ? rtf : undefined;
  const text = newRtf ? rtfText(newRtf, servedBody) : undefined;
  if (text !== undefined) return text;
  if (body !== undefined || absent === 'online') return body;
  return rtf ? undefined : '';
}

interface Fields {
  subject: string;
  /** undefined: leave the description as it is. */
  body: string | undefined;
  location: string;
  start: Date | undefined;
  end: Date | undefined;
  allDay: boolean;
  busy: number | undefined;
  sensitivity: number | undefined;
  reminder: { set: boolean; minutes: number };
  keywords: string[];
  sequence: number | undefined;
  recur: Buffer | null;
  /** IANA zones of PidLidTimeZoneDefinitionStartDisplay / …Recur (null: none or not mappable). */
  startZone: string | null;
  recurZone: string | null;
  people: People;
}

function zoneOf(buf: Buffer | undefined, at: Date | undefined, hints: ReadonlyArray<string | null>): string | null {
  if (!buf) return null;
  try {
    return ianaOfTimeZoneDefinition(buf, (at ?? new Date()).getUTCFullYear(), hints);
  } catch (err) {
    if (err instanceof WireFormatError) return null;
    throw err;
  }
}

function fieldsOf(logon: LogonState, c: AppointmentContent, storedZone: string | null, absentBody: AbsentBody, served?: PropertyBag): Fields {
  const r = reader(logon, c.props);
  const start = r.nTime(Named.StartWhole) ?? r.time(Tag.StartDate);
  const end = r.nTime(Named.EndWhole) ?? r.time(Tag.EndDate);
  const delta = r.nInt(Named.ReminderDelta);
  const recurring = r.nBool(Named.Recurring);
  const recur = recurring === false ? null : r.nBin(Named.AppointmentRecur) ?? null;
  const startZone = zoneOf(r.nBin(Named.TZDefinitionStartDisplay), start, [storedZone]);
  return {
    subject: r.str(Tag.Subject) ?? `${r.str(Tag.SubjectPrefix) ?? ''}${r.str(Tag.NormalizedSubject) ?? ''}`,
    body: bodyOf(c.props, absentBody, served),
    location: r.nStr(Named.Location) ?? '',
    start, end,
    allDay: r.nBool(Named.AppointmentSubType) ?? false,
    busy: r.nInt(Named.BusyStatus),
    sensitivity: r.int(Tag.Sensitivity),
    reminder: {
      set: r.nBool(Named.ReminderSet) ?? false,
      minutes: delta === undefined || delta === REMINDER_DELTA_NONE || delta < 0 ? DEFAULT_REMINDER : delta,
    },
    keywords: r.nStrings(Named.Keywords) ?? [],
    sequence: r.nInt(Named.AppointmentSequence),
    recur,
    startZone,
    recurZone: zoneOf(r.nBin(Named.TZDefinitionRecur), start, [storedZone, startZone]),
    people: withOwnResponse(peopleOf(c.recipients), logon.mailbox.email, r.nInt(Named.ResponseStatus)),
  };
}

const sameTime = (a: Date | undefined, b: Date | undefined): boolean => a?.getTime() === b?.getTime();
const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
/** The local calendar date (YYYY-MM-DD) of an instant in `zone`. */
const localDate = (d: Date, zone: string): string => new Date(utcToWallClockMs(d.getTime(), zone)).toISOString().slice(0, 10);
/** The date (YYYY-MM-DD) of local minutes since 1601. */
const dateOfMinutes = (min: number): string => new Date(min * 60_000 - EPOCH_1601_MS).toISOString().slice(0, 10);
const dayOf = (min: number): number => min - (((min % DAY) + DAY) % DAY);

function showAs(busy: number): ShowAs {
  return SHOW_AS[busy] ?? 'BUSY'; // 0x4 (working elsewhere) has no ShowAs: busy
}

function alarmOf(reminder: Fields['reminder'], stored: AlarmSpec | null): AlarmSpec | null {
  if (!reminder.set) return null;
  // an e-mail reminder set elsewhere stays with the new time
  return { minutes: reminder.minutes, ...(stored?.byMail ? { byMail: true } : {}), ...(stored?.mailTo ? { mailTo: stored.mailTo } : {}) };
}

function attendeeInput(p: Person, before: Person | undefined): AttendeeInput {
  const named = p.name && p.name.toLowerCase() !== p.email.toLowerCase() ? { cn: p.name } : {};
  const role = !before || before.type !== p.type
    ? { role: ROLE[p.type] ?? ROLE[1]!, ...(p.type === RESOURCE ? { cutype: 'RESOURCE' } : {}) }
    : {};
  const partstat = p.track !== undefined && PARTSTAT[p.track] && (!before || before.track !== p.track) ? { partstat: PARTSTAT[p.track]! } : {};
  return { email: p.email, ...named, ...role, ...partstat };
}

/**
 * A recipient table set back without PidTagRecipientFlags: the row with the served
 * organizer's address is still the organizer, not a new attendee.
 */
function withKnownOrganizer(people: People, organizer: Person | null): People {
  if (people.organizer || !organizer) return people;
  const email = organizer.email.toLowerCase();
  const row = people.attendees.find((p) => p.email.toLowerCase() === email);
  return row ? { organizer: row, attendees: people.attendees.filter((p) => p !== row) } : people;
}

function peopleChanged(a: People, b: People): boolean {
  if ((a.organizer?.email.toLowerCase() ?? null) !== (b.organizer?.email.toLowerCase() ?? null) && b.organizer !== null) return true;
  if (a.attendees.length !== b.attendees.length) return true;
  const before = new Map(a.attendees.map((p) => [p.email.toLowerCase(), p]));
  return b.attendees.some((p) => {
    const was = before.get(p.email.toLowerCase());
    return !was || was.type !== p.type || (p.track !== undefined && p.track !== was.track);
  });
}

// ── Recurrence ───────────────────────────────────────────────────────────────

function decodeRecur(buf: Buffer): DecodedRecurrence {
  try {
    return decodeAppointmentRecur(buf);
  } catch (err) {
    if (err instanceof WireFormatError) throw new AppointmentWriteError(`malformed PidLidAppointmentRecur: ${err.message}`);
    throw err;
  }
}

/** What makes the rule (a change replaces the RRULE and the exceptions; firstDateTime follows from the others). */
function patternKey(m: DecodedRecurrence): string {
  return JSON.stringify([
    m.calendarType, m.recurFrequency, m.patternType, m.period, m.patternSpecific, m.endType,
    m.endType === EndType.Count ? m.occurrenceCount : 0, m.endType === EndType.EndDate ? m.endDate : 0,
    m.patternType === PatternType.Week && m.period > 1 ? m.firstDow : 0, m.startDate, m.startTimeOffset, m.endTimeOffset,
  ]);
}

/** A value of an exception as the BLOB's ExceptionInfo and as its embedded message give it. */
interface Sourced<T> { blob: T | undefined; embedded: T | undefined }
interface ExceptionValues { startMin: number; endMin: number; subject: Sourced<string>; location: Sourced<string>; busy: Sourced<number> }

/** The new value of an exception field: what changed since `before` (the embedded message first), all for a new exception. */
function changedValue<T>(after: Sourced<T>, before: Sourced<T> | undefined): T | undefined {
  if (!before) return after.embedded ?? after.blob;
  if (after.embedded !== undefined && after.embedded !== before.embedded) return after.embedded;
  if (after.blob !== undefined && after.blob !== before.blob) return after.blob;
  return undefined;
}

/** The embedded message of each exception attachment, by the original day (local minutes) it replaces. */
function embeddedByDay(logon: LogonState, attachments: readonly AttachmentState[], zone: string): Map<number, PropertyBag> {
  const out = new Map<number, PropertyBag>();
  for (const a of attachments) {
    if (!a.embedded || !a.saved) continue;
    const r = reader(logon, a.embedded.props);
    const replace = (a.props.get(Tag.ExceptionReplaceTime) as Date | undefined) ?? r.nTime(Named.ExceptionReplaceTime);
    if (replace instanceof Date) out.set(dayOf(localMinutes(replace, zone)), a.embedded.props);
  }
  return out;
}

function exceptionValues(logon: LogonState, e: ExceptionModel, embedded: PropertyBag | undefined): ExceptionValues {
  const r = embedded ? reader(logon, embedded) : null;
  return {
    startMin: e.startMin, endMin: e.endMin,
    subject: { blob: e.subject, embedded: r?.str(Tag.Subject) },
    location: { blob: e.location, embedded: r?.nStr(Named.Location) },
    busy: { blob: e.busyStatus, embedded: r?.nInt(Named.BusyStatus) },
  };
}

interface SeriesState { deleted: Set<number>; exceptions: Map<number, ExceptionValues> }

/** Deleted-only days and modified instances (by original day) of a BLOB. */
function seriesState(logon: LogonState, m: DecodedRecurrence, attachments: readonly AttachmentState[], zone: string): SeriesState {
  const embedded = embeddedByDay(logon, attachments, zone);
  const exceptions = new Map<number, ExceptionValues>();
  for (const e of m.exceptions) {
    const day = dayOf(e.originalStartMin);
    exceptions.set(day, exceptionValues(logon, e, embedded.get(day)));
  }
  const deleted = new Set(m.deletedInstanceDates.map(dayOf).filter((d) => !exceptions.has(d)));
  return { deleted, exceptions };
}

/** Writes the difference of two series states into `ical` (the rule of `m` is the stored one). */
function applySeries(ical: string, before: SeriesState, after: SeriesState, m: DecodedRecurrence, zone: string, allDay: boolean): string {
  const rid = (day: number): Date => (allDay ? new Date(day * 60_000 - EPOCH_1601_MS) : utcOfLocalMinutes(day + m.startTimeOffset, zone));
  const time = (min: number): Date | string => (allDay ? dateOfMinutes(min) : utcOfLocalMinutes(min, zone));
  const step = (next: string | null, what: string): string => {
    if (next === null) throw new AppointmentWriteError(`${what} is no instance of the series`);
    return next;
  };
  let out = ical;
  const listed = (s: SeriesState, day: number): boolean => s.deleted.has(day) || s.exceptions.has(day);
  // instances that are no exception any more, and deleted ones that are modified now: back as generated
  for (const day of new Set([...before.deleted, ...before.exceptions.keys()])) {
    if (!listed(after, day) || (before.deleted.has(day) && after.exceptions.has(day))) out = step(restoreOccurrence(out, rid(day)), 'a restored instance');
  }
  for (const day of after.deleted) if (!before.deleted.has(day)) out = step(excludeOccurrence(out, rid(day)), 'a deleted instance');
  for (const [day, e] of after.exceptions) {
    const was = before.deleted.has(day) ? undefined : before.exceptions.get(day);
    const patch: VEventPatch = {};
    if (!was || was.startMin !== e.startMin || was.endMin !== e.endMin) { patch.start = time(e.startMin); patch.end = time(e.endMin); }
    const subject = changedValue(e.subject, was?.subject);
    const location = changedValue(e.location, was?.location);
    const busy = changedValue(e.busy, was?.busy);
    if (subject !== undefined) patch.summary = subject;
    if (location !== undefined) patch.location = location;
    if (busy !== undefined) patch.showAs = showAs(busy);
    if (Object.keys(patch).length > 0) out = step(upsertOccurrence(out, rid(day), patch), 'a modified instance');
  }
  return out;
}

const EMPTY_SERIES: SeriesState = { deleted: new Set(), exceptions: new Map() };

/** Years of a series' range whose zone rules are compared (a series without end: this many from its start). */
// shortcut: zones that part after 10 years count as equal, compare the TZDEFINITION rules themselves if that matters
const ZONE_COMPARE_YEARS = 10;
const yearOfMinutes = (min: number): number => new Date(min * 60_000 - EPOCH_1601_MS).getUTCFullYear();

/** Two zones that give the series the same local times over its range (by rules, not by name). */
function sameSeriesZone(a: string, b: string, m: DecodedRecurrence): boolean {
  const from = yearOfMinutes(m.startDate);
  const to = m.endType === EndType.Never ? from + ZONE_COMPARE_YEARS : Math.min(yearOfMinutes(m.endDate), from + ZONE_COMPARE_YEARS);
  return sameZoneRules(a, b, from, to);
}

/** The RRULE of a client's BLOB (refused when the templates have none). */
function rruleOf(m: DecodedRecurrence, zone: string, allDay: boolean): string {
  const rrule = rruleOfRecurrence(m, zone, allDay);
  if (!rrule) throw new AppointmentWriteError('the recurrence pattern has no iCalendar rule', true);
  return rrule;
}

// ── Save ─────────────────────────────────────────────────────────────────────

/** The zone a series / timed event is written in. */
function writeZone(f: Fields, storedZone: string | null): string {
  return f.startZone ?? storedZone ?? 'UTC';
}

/**
 * The stored calendar object with the client's changes; null when nothing that
 * iCalendar holds changed. `served` = what the client got at open, `final` = the
 * message as it saves it, `stored` = the event's current calendar object; `upload`: `final` is a
 * cached-mode upload (the whole message), else an online save.
 */
export function patchedAppointment(
  logon: LogonState, served: AppointmentContent, final: AppointmentContent, stored: string, now: Date, upload = false,
): string | null {
  const current = parseCalendarObject(stored);
  if (!current) throw new AppointmentWriteError('the stored calendar object is unreadable');
  const storedZone = current.main.allDay ? null : current.main.tzid;
  const b = fieldsOf(logon, served, storedZone, 'served');
  const f = fieldsOf(logon, final, storedZone, upload ? 'upload' : 'online', served.props);
  f.people = withKnownOrganizer(f.people, b.people.organizer);

  const patch: VEventPatch = { dtstamp: now };
  if (f.subject !== b.subject) patch.summary = f.subject;
  if (f.body !== undefined && f.body !== b.body) patch.description = f.body;
  if (f.location !== b.location) patch.location = f.location;
  if (f.start && f.end && (!sameTime(f.start, b.start) || !sameTime(f.end, b.end) || f.allDay !== b.allDay)) {
    const zone = writeZone(f, storedZone);
    if (f.allDay) Object.assign(patch, { allDay: true, start: localDate(f.start, zone), end: localDate(f.end, zone) });
    else Object.assign(patch, { allDay: false, start: f.start, end: f.end, ...(zone !== (storedZone ?? 'UTC') ? { tzid: zone } : {}) });
    // a series whose BLOB stays: its exceptions keep their dates and follow the time of day
    if (current.main.rrule && f.recur && b.recur && f.recur.equals(b.recur)) patch.shiftExceptions = true;
  }
  if (f.busy !== undefined && f.busy !== b.busy) patch.showAs = showAs(f.busy);
  if (f.sensitivity !== undefined && f.sensitivity !== b.sensitivity) patch.classification = CLASSIFICATION[f.sensitivity] ?? 'PUBLIC';
  if (f.reminder.set !== b.reminder.set || (f.reminder.set && f.reminder.minutes !== b.reminder.minutes)) {
    patch.alarm = alarmOf(f.reminder, current.main.alarm);
  }
  if (peopleChanged(b.people, f.people)) Object.assign(patch, peoplePatch(f.people, current.main));
  const clientSequence = f.sequence !== undefined && f.sequence !== b.sequence ? f.sequence : undefined;
  if (clientSequence !== undefined) patch.sequence = clientSequence;

  // Recurrence: unchanged BLOB bytes = unchanged series.
  let series: ((ical: string) => string) | null = null;
  const blobChanged = !(f.recur && b.recur ? f.recur.equals(b.recur) : f.recur === b.recur);
  if (blobChanged) {
    const zone = f.allDay ? 'UTC' : (f.recurZone ?? writeZone(f, storedZone));
    const baseZone = b.allDay ? 'UTC' : (b.recurZone ?? storedZone ?? 'UTC');
    const fd = f.recur ? decodeRecur(f.recur) : null;
    const bd = b.recur ? decodeRecur(b.recur) : null;
    if (!fd) {
      patch.rrule = null;
      series = withoutExceptions;
    } else if (!bd || patternKey(bd) !== patternKey(fd) || !sameSeriesZone(zone, baseZone, fd)) {
      patch.rrule = rruleOf(fd, zone, f.allDay);
      const after = seriesState(logon, fd, final.attachments, zone);
      series = (ical) => applySeries(withoutExceptions(ical), EMPTY_SERIES, after, fd, zone, f.allDay);
    } else {
      const before = seriesState(logon, bd, served.attachments, zone);
      const after = seriesState(logon, fd, final.attachments, zone);
      series = (ical) => applySeries(ical, before, after, fd, zone, f.allDay);
    }
  } else if (f.recur && b.recur) {
    // the same BLOB, but an exception's embedded message may have changed
    const zone = f.allDay ? 'UTC' : (f.recurZone ?? storedZone ?? 'UTC');
    const fd = decodeRecur(f.recur);
    const before = seriesState(logon, fd, served.attachments, zone);
    const after = seriesState(logon, fd, final.attachments, zone);
    series = (ical) => applySeries(ical, before, after, fd, zone, f.allDay);
  }

  const fieldKeys = Object.keys(patch).filter((k) => k !== 'dtstamp');
  let out = fieldKeys.length > 0 ? patchVEvent(stored, patch) : stored;
  if (out === null) throw new AppointmentWriteError('the stored calendar object has no event');
  if (series) out = series(out);
  // served none although there are some: they are the owner's, not shown to this writer
  const hidden = b.keywords.length === 0 && current.main.categories.length > 0;
  if (!hidden && !sameList(f.keywords, b.keywords)) out = setCategories(out, f.keywords);
  if (out === stored) return null;
  if (clientSequence === undefined) {
    const after = parseCalendarObject(out);
    if (after && schedulingChanged(current.main, after.main)) out = patchVEvent(out, { sequence: (current.main.sequence ?? 0) + 1, dtstamp: now }) ?? out;
  }
  return out;
}

/** ORGANIZER / ATTENDEE of the client's recipients; the organizer's own ATTENDEE line stays. */
function peoplePatch(people: People, stored: ParsedVEvent): Pick<VEventPatch, 'organizer' | 'attendees'> {
  const before = new Map(stored.attendees.map((a) => [a.email.toLowerCase(), {
    email: a.email, name: a.cn ?? a.email, type: a.cutype === 'ROOM' || a.cutype === 'RESOURCE' || a.role === 'NON-PARTICIPANT' ? RESOURCE : a.role === 'OPT-PARTICIPANT' ? 2 : 1,
    track: Number(Object.entries(PARTSTAT).find(([, v]) => v === a.partstat)?.[0] ?? 0),
  } satisfies Person]));
  if (people.attendees.length === 0) return { attendees: [], organizer: null };
  const organizer = people.organizer ? { email: people.organizer.email, ...(people.organizer.name && people.organizer.name !== people.organizer.email ? { cn: people.organizer.name } : {}) } : undefined;
  const organizerEmail = (organizer?.email ?? stored.organizer ?? '').toLowerCase();
  const own = stored.attendees.filter((a) => a.email.toLowerCase() === organizerEmail).map((a) => ({ email: a.email }));
  const attendees = [...own, ...people.attendees.filter((p) => p.email.toLowerCase() !== organizerEmail).map((p) => attendeeInput(p, before.get(p.email.toLowerCase())))];
  return { attendees, ...(organizer ? { organizer } : {}) };
}

/** A new calendar object for an appointment the client created. */
export function newAppointment(logon: LogonState, final: AppointmentContent, now: Date): string {
  const f = fieldsOf(logon, final, null, 'upload'); // nothing to keep: an HTML-only body gives the description
  if (!f.start || !f.end) throw new AppointmentWriteError('an appointment needs a start and an end');
  const r = reader(logon, final.props);
  const goid = r.nBin(Named.GlobalObjectId) ?? r.nBin(Named.CleanGlobalObjectId);
  const uid = (goid ? uidOfGlobalObjectId(goid) : null) ?? randomUUID();
  const zone = writeZone(f, null);
  const fd = f.recur ? decodeRecur(f.recur) : null;
  const recurZone = f.allDay ? 'UTC' : (f.recurZone ?? zone);
  const organizer = f.people.organizer ?? (f.people.attendees.length > 0 ? { email: logon.mailbox.email, name: logon.mailbox.displayName, type: 1, track: undefined } : null);
  let ical = buildVCalendar({
    uid, dtstamp: now, summary: f.subject,
    start: f.allDay ? localDate(f.start, zone) : f.start,
    end: f.allDay ? localDate(f.end, zone) : f.end,
    allDay: f.allDay,
    ...(!f.allDay && zone !== 'UTC' ? { tzid: zone } : {}),
    ...(f.body ? { description: f.body } : {}),
    ...(f.location ? { location: f.location } : {}),
    ...(f.sensitivity !== undefined ? { classification: CLASSIFICATION[f.sensitivity] ?? 'PUBLIC' } : {}),
    ...(f.busy !== undefined ? { showAs: showAs(f.busy) } : {}),
    alarm: alarmOf(f.reminder, null),
    ...(f.sequence !== undefined ? { sequence: f.sequence } : {}),
    ...(fd ? { rrule: rruleOf(fd, recurZone, f.allDay) } : {}),
    ...(organizer && f.people.attendees.length > 0 ? {
      organizer: { email: organizer.email, ...(organizer.name && organizer.name !== organizer.email ? { cn: organizer.name } : {}) },
      attendees: f.people.attendees.filter((p) => p.email.toLowerCase() !== organizer.email.toLowerCase()).map((p) => attendeeInput(p, undefined)),
    } : {}),
  });
  if (f.keywords.length > 0) ical = setCategories(ical, f.keywords);
  if (fd) ical = applySeries(ical, EMPTY_SERIES, seriesState(logon, fd, final.attachments, recurZone), fd, recurZone, f.allDay);
  return ical;
}

/**
 * The property bag of an appointment: the client's properties the read mapping does not
 * compute (`computed` = the appointment as served from the written event, without a bag),
 * encoded as FAI properties are (named ones by name). Null: nothing to keep. A client-owned
 * reminder time is kept only while it differs from the computed one (an echo pins nothing).
 */
export function appointmentBag(logon: LogonState, props: PropertyBag, computed: PropertyBag): Buffer | null {
  const skip = new Set([...computed.keys()].map(propIdOf));
  const owned = new Set(clientOwnedTags(logon.named));
  const computedById = new Map([...computed].map(([t, v]) => [propIdOf(t), v]));
  const kept: PropertyBag = new Map();
  for (const [t, v] of props) {
    const id = propIdOf(t);
    if (owned.has(id) ? sameValue(v, computedById.get(id)) : skip.has(id)) continue;
    if (ALWAYS_COMPUTED.has(id) || propTypeOf(t) === PropType.Object) continue;
    kept.set(t, v);
  }
  if (kept.size === 0) return null;
  // a stable order: the same properties give the same bytes (no needless bag write)
  const data = encodeAssociated(new Map([...kept].sort(([a], [b]) => a - b)), logon.named);
  return data.toString() === '[]' ? null : data;
}

const sameValue = (a: unknown, b: unknown): boolean => (
  a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b
);
