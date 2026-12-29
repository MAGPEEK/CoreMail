/**
 * Calendar events as appointments (MS-OXOCAL, mapped from iCalendar as
 * MS-OXCICAL describes): read-only message objects of a calendar folder.
 *
 *  - Times: PidLidAppointmentStartWhole / EndWhole in UTC; the time zone is the
 *    event's (DTSTART TZID, an IANA zone — also the TZDefinition key name), UTC
 *    without one. All-day events are floating (MS-OXOCAL 3.1.5.5.1): midnight UTC
 *    with a UTC time zone definition.
 *  - A series whose rule fits the MS-OXCICAL templates gets PidLidAppointmentRecur;
 *    its modified instances are hidden exception attachments with an embedded
 *    message (subject, location and busy status per instance; the body and the
 *    attendees always come from the series). Any other rule shows the master as a
 *    single appointment.
 *  - Organizer and attendees are the recipients (the organizer row with the
 *    recipOrganizer flag, MS-OXOCAL 2.2.4.10.1; attendees with their response as
 *    PidTagRecipientTrackStatus); a reminder is set for the next instance that has
 *    not started yet.
 *  - 10.11 write side (objects/appointment-write.ts): the properties a client set that
 *    iCalendar cannot hold come back from the event's property bag while it is valid;
 *    a computed value always wins over a stored one.
 * Pure mapping; named property IDs come from the mailbox's registry.
 */
import {
  parseCalendarObject, wallClockToUtcMs,
  type ParsedVEvent,
} from '@coremail/core/calendar';
import { expandOccurrences } from '@coremail/core/recurrence';
import { makeId, messageEntryId, folderEntryId, objectKey } from '../ids.js';
import { changeKey, changeNumberId, downloadPcl, sourceKey } from '../ics/keys.js';
import { NameKind, type NamedPropertyMap, type PropertyName } from '../props/named.js';
import { MessageFlag, ObjectType, PropType, RecipientKind, Tag, propIdOf, tag } from '../props/tags.js';
import type { PropertyBag } from '../props/bag.js';
import type { PropValue } from '../props/values.js';
import { encodeAppointmentRecur, EndType, RecurFrequency, type RecurrenceModel } from '../calendar/recurrence-blob.js';
import { localMinutes, recurrenceModel } from '../calendar/recurrence.js';
import { cleanGlobalObjectId, globalObjectId } from '../calendar/goid.js';
import { encodeTimeZoneDefinition, encodeTimeZoneStruct, ianaOfTimeZoneDefinition, zoneRule } from '../calendar/timezone.js';
import { oneOffEntryId, splitSubject } from './props.js';
import { decodeAssociated } from './associated.js';
import type { AttachmentState, LogonState, MessageState, RecipientState, MessageSnapshot } from './state.js';
import type { CalendarEventRecord } from '../store/types.js';

/** A property set GUID in its wire form (FlatUID: the first three fields little-endian). */
export function guid(s: string): Buffer {
  const b = Buffer.from(s.replace(/-/g, ''), 'hex');
  return Buffer.concat([Buffer.from(b.subarray(0, 4)).reverse(), Buffer.from(b.subarray(4, 6)).reverse(), Buffer.from(b.subarray(6, 8)).reverse(), b.subarray(8)]);
}

const PSETID_APPOINTMENT = guid('00062002-0000-0000-C000-000000000046');
const PSETID_MEETING = guid('6ED8DA90-450B-101B-98DA-00AA003F1305');
const PSETID_COMMON = guid('00062008-0000-0000-C000-000000000046');
const PS_PUBLIC_STRINGS = guid('00020329-0000-0000-C000-000000000046');

const T = PropType;
export type NamedDef = readonly [set: Buffer, lidOrName: number | string, type: number];

/** The named properties of appointments (MS-OXPROPS LIDs). */
export const Named = {
  AppointmentSequence: [PSETID_APPOINTMENT, 0x8201, T.Integer32],
  BusyStatus: [PSETID_APPOINTMENT, 0x8205, T.Integer32],
  FExceptionalBody: [PSETID_APPOINTMENT, 0x8206, T.Boolean],
  Location: [PSETID_APPOINTMENT, 0x8208, T.String],
  StartWhole: [PSETID_APPOINTMENT, 0x820d, T.Time],
  EndWhole: [PSETID_APPOINTMENT, 0x820e, T.Time],
  AppointmentDuration: [PSETID_APPOINTMENT, 0x8213, T.Integer32],
  AppointmentSubType: [PSETID_APPOINTMENT, 0x8215, T.Boolean],
  AppointmentRecur: [PSETID_APPOINTMENT, 0x8216, T.Binary],
  AppointmentStateFlags: [PSETID_APPOINTMENT, 0x8217, T.Integer32],
  ResponseStatus: [PSETID_APPOINTMENT, 0x8218, T.Integer32],
  Recurring: [PSETID_APPOINTMENT, 0x8223, T.Boolean],
  ExceptionReplaceTime: [PSETID_APPOINTMENT, 0x8228, T.Time],
  FInvited: [PSETID_APPOINTMENT, 0x8229, T.Boolean],
  RecurrenceType: [PSETID_APPOINTMENT, 0x8231, T.Integer32],
  TimeZoneStruct: [PSETID_APPOINTMENT, 0x8233, T.Binary],
  TimeZoneDescription: [PSETID_APPOINTMENT, 0x8234, T.String],
  ClipStart: [PSETID_APPOINTMENT, 0x8235, T.Time],
  ClipEnd: [PSETID_APPOINTMENT, 0x8236, T.Time],
  AllAttendeesString: [PSETID_APPOINTMENT, 0x8238, T.String],
  ToAttendeesString: [PSETID_APPOINTMENT, 0x823b, T.String],
  CcAttendeesString: [PSETID_APPOINTMENT, 0x823c, T.String],
  TZDefinitionStartDisplay: [PSETID_APPOINTMENT, 0x825e, T.Binary],
  TZDefinitionEndDisplay: [PSETID_APPOINTMENT, 0x825f, T.Binary],
  TZDefinitionRecur: [PSETID_APPOINTMENT, 0x8260, T.Binary],
  GlobalObjectId: [PSETID_MEETING, 0x0003, T.Binary],
  IsRecurring: [PSETID_MEETING, 0x0005, T.Boolean],
  IsException: [PSETID_MEETING, 0x000a, T.Boolean],
  CleanGlobalObjectId: [PSETID_MEETING, 0x0023, T.Binary],
  // 10.11 meeting objects (MS-OXOCAL 2.2.6 / 2.2.7)
  IntendedBusyStatus: [PSETID_APPOINTMENT, 0x8224, T.Integer32],
  AppointmentCounterProposal: [PSETID_APPOINTMENT, 0x8257, T.Boolean],
  AttendeeCriticalChange: [PSETID_MEETING, 0x0001, T.Time],
  Where: [PSETID_MEETING, 0x0002, T.String],
  OwnerCriticalChange: [PSETID_MEETING, 0x001a, T.Time],
  AppointmentMessageClass: [PSETID_MEETING, 0x0024, T.String],
  MeetingType: [PSETID_MEETING, 0x0026, T.Integer32],
  ReminderDelta: [PSETID_COMMON, 0x8501, T.Integer32],
  ReminderTime: [PSETID_COMMON, 0x8502, T.Time],
  ReminderSet: [PSETID_COMMON, 0x8503, T.Boolean],
  SideEffects: [PSETID_COMMON, 0x8510, T.Integer32],
  CommonStart: [PSETID_COMMON, 0x8516, T.Time],
  CommonEnd: [PSETID_COMMON, 0x8517, T.Time],
  ReminderSignalTime: [PSETID_COMMON, 0x8560, T.Time],
  Keywords: [PS_PUBLIC_STRINGS, 'Keywords', T.MultipleString],
} as const satisfies Record<string, NamedDef>;

const nameOf = (d: NamedDef): PropertyName => (typeof d[1] === 'number'
  ? { kind: NameKind.Lid, guid: d[0], lid: d[1] }
  : { kind: NameKind.Name, guid: d[0], name: d[1] });

/** The tag of a named property in this mailbox (null: the registry is full). */
export function namedTag(named: NamedPropertyMap, d: NamedDef): number | null {
  const id = named.lookup(nameOf(d), true);
  return typeof id === 'number' ? tag(id, d[2]) : null;
}

/** Registers every appointment property name (a client may resolve them without creating). */
export function registerAppointmentNames(named: NamedPropertyMap): void {
  for (const d of Object.values(Named)) namedTag(named, d);
}

const MESSAGE_CLASS = 'IPM.Appointment';
const EXCEPTION_CLASS = 'IPM.OLE.CLASS.{00061055-0000-0000-C000-000000000046}';
export const BUSY = { FREE: 0, TENTATIVE: 1, BUSY: 2, OOF: 3 } as const;
const SENSITIVITY = { PUBLIC: 0, PRIVATE: 2, CONFIDENTIAL: 3 } as const;
const ASF_MEETING = 0x1;
const ASF_RECEIVED = 0x2;
const ASF_CANCELED = 0x4;
export const RESPONSE = { none: 0, organized: 1, tentative: 2, accepted: 3, declined: 4, notResponded: 5 } as const;
/** seOpenToDelete | seCoerceToInbox | seOpenToCopy | seOpenToMove | seOpenForCtxMenu (MS-OXCMSG 2.2.1.16). */
const SIDE_EFFECTS = 0x171;
const ICON = { single: 0x400, recurring: 0x401, meeting: 0x402, recurringMeeting: 0x403 } as const;
const RECURRENCE_TYPE: Record<number, number> = {
  [RecurFrequency.Daily]: 1, [RecurFrequency.Weekly]: 2, [RecurFrequency.Monthly]: 3, [RecurFrequency.Yearly]: 4,
};
const ATTACH_EMBEDDED = 5;
const AF_EXCEPTION = 0x2;
const RENDERING_POSITION_NONE = 0xffffffff;
/** PidLidClipEnd of a series without end (MS-OXOCAL 2.2.1.15). */
const CLIP_END_NEVER = new Date(Date.UTC(4500, 7, 31, 23, 59));
const EPOCH_1601_MS = 11_644_473_600_000;
const NATIVE_BODY_PLAIN = 1;
/** Next-reminder search window (a yearly series has an instance within it). */
const REMINDER_WINDOW_MS = 4 * 366 * 86_400_000;

/** UTC instant of local minutes since 1601 in `zone`. */
const minutesToUtc = (min: number, zone: string): Date => new Date(wallClockToUtcMs(min * 60_000 - EPOCH_1601_MS, zone));
/** A local wall time as a PtypTime value (PidTagExceptionStartTime / EndTime). */
const wallTime = (d: Date, zone: string): Date => new Date(localMinutes(d, zone) * 60_000 - EPOCH_1601_MS);

const PARTSTAT_RESPONSE: Readonly<Record<string, number>> = {
  ACCEPTED: RESPONSE.accepted, TENTATIVE: RESPONSE.tentative, DECLINED: RESPONSE.declined,
};
/** PidTagRecipientFlags (MS-OXOCAL 2.2.4.10.1): recipSendable, recipOrganizer; MS-OXCICAL import: organizer 0x3, attendee 0x1. */
export const RecipFlag = { Sendable: 0x1, Organizer: 0x2, ExceptionalDeleted: 0x20 } as const;

export interface Appointment {
  props: PropertyBag;
  recipients: RecipientState[];
  attachments: AttachmentState[];
}

function recipientsOf(ev: ParsedVEvent): RecipientState[] {
  const list: RecipientState[] = [];
  const add = (type: number, email: string, name: string | undefined, flags: number, track: number): void => {
    const props: PropertyBag = new Map([[Tag.RecipientFlags, flags], [Tag.RecipientTrackStatus, track]]);
    list.push({ rowId: list.length, type, displayName: name ?? email, email, props });
  };
  const organizer = ev.organizer?.toLowerCase() ?? null;
  if (ev.organizer && ev.attendees.length > 0) {
    add(RecipientKind.To, ev.organizer, ev.attendees.find((a) => a.email.toLowerCase() === organizer)?.cn, RecipFlag.Sendable | RecipFlag.Organizer, RESPONSE.none);
  }
  for (const a of ev.attendees) {
    if (a.email.toLowerCase() === organizer) continue;
    // MS-OXCICAL 2.1.3.1.1.20.2: required 0x01, optional 0x02, resource / room / non-participant 0x03.
    const type = a.cutype === 'ROOM' || a.cutype === 'RESOURCE' || a.role === 'NON-PARTICIPANT' ? RecipientKind.Bcc
      : a.role === 'OPT-PARTICIPANT' ? RecipientKind.Cc : RecipientKind.To;
    add(type, a.email, a.cn, RecipFlag.Sendable, PARTSTAT_RESPONSE[a.partstat] ?? RESPONSE.none);
  }
  return list;
}

/** Start of the next instance that has not begun at `now` (null: none). */
function nextStart(main: ParsedVEvent, overrides: readonly ParsedVEvent[], now: Date): Date | null {
  if (!main.rrule) return main.start >= now ? main.start : null;
  const until = new Date(now.getTime() + REMINDER_WINDOW_MS);
  const cancelled = (o: ParsedVEvent): boolean => o.status === 'CANCELLED';
  const regular = expandOccurrences(main, now, until, { max: 1, excludeRecurrenceIds: overrides.map((o) => o.recurrenceId!.date) })
    .map((o) => o.start).filter((s) => s >= now);
  const moved = overrides.filter((o) => !cancelled(o) && o.start >= now).map((o) => o.start);
  const all = [...regular, ...moved].sort((a, b) => a.getTime() - b.getTime());
  return all[0] ?? null;
}

function namedSetter(logon: LogonState, bag: PropertyBag): (d: NamedDef, value: PropValue) => void {
  return (d, value) => {
    const t = namedTag(logon.named, d);
    if (t !== null) bag.set(t, value);
  };
}

/**
 * The appointment of a stored event; `counter` is its message counter in `folderCounter`.
 * `overlay` false: without the event's property bag (what the server computes).
 */
export function appointmentOf(logon: LogonState, folderCounter: bigint, counter: bigint, record: CalendarEventRecord, now: Date, overlay = true): Appointment | null {
  const parsed = parseCalendarObject(record.icalData);
  if (!parsed) return null;
  const { main } = parsed;
  const overrides = parsed.overrides;
  const { guids, mailbox } = logon;
  const bag: PropertyBag = new Map();
  const set = namedSetter(logon, bag);
  const zone = main.allDay ? 'UTC' : (main.tzid ?? 'UTC');
  const recurrence: RecurrenceModel | null = main.rrule ? recurrenceModel({
    start: main.start, end: main.end, allDay: main.allDay, rrule: main.rrule, exdates: main.exdates, hasRdates: main.rdates.length > 0, zone,
    overrides: overrides.map((o) => ({
      recurrenceId: o.recurrenceId!.date, start: o.start, end: o.end, cancelled: o.status === 'CANCELLED',
      ...(o.summary !== main.summary ? { subject: o.summary } : {}),
      ...(o.location !== main.location ? { location: o.location } : {}),
      ...(o.showAs !== main.showAs ? { busyStatus: BUSY[o.showAs] } : {}),
    })),
  }) : null;
  // A rule outside the templates: the master alone, as a single appointment.
  const kept = recurrence ? overrides : [];

  // Identity (as a stored message: messageSummaryBag)
  bag.set(Tag.Mid, makeId(counter));
  bag.set(Tag.InstID, makeId(counter));
  bag.set(Tag.InstanceNum, 0);
  bag.set(Tag.RowType, 1);
  bag.set(Tag.FolderId, makeId(folderCounter));
  bag.set(Tag.ParentFolderId, makeId(folderCounter));
  bag.set(Tag.EntryId, messageEntryId(guids, folderCounter, counter));
  bag.set(Tag.ParentEntryId, folderEntryId(guids, folderCounter));
  bag.set(Tag.RecordKey, messageEntryId(guids, folderCounter, counter));
  bag.set(Tag.InstanceKey, objectKey('appointment-instance', record.id));
  bag.set(Tag.SearchKey, objectKey('appointment-search', record.id));
  bag.set(Tag.SourceKey, sourceKey(guids, counter));
  bag.set(Tag.ParentSourceKey, sourceKey(guids, folderCounter));
  // 10.11: the version's change number (mailbox modSeq counter, storage eventChangeNumbers), as for stored mail
  bag.set(Tag.ChangeKey, changeKey(guids, record.changeNumber));
  bag.set(Tag.PredecessorChangeList, downloadPcl(guids, { modSeq: record.changeNumber, pcl: record.pcl }));
  bag.set(Tag.ChangeNumber, changeNumberId(record.changeNumber));
  bag.set(Tag.ObjectType, ObjectType.Message);
  bag.set(Tag.MessageClass, MESSAGE_CLASS);
  bag.set(Tag.MessageFlags, MessageFlag.Read);
  bag.set(Tag.Read, true);
  bag.set(Tag.MessageSize, Buffer.byteLength(record.icalData));
  bag.set(Tag.CreationTime, record.createdAt);
  bag.set(Tag.LastModificationTime, record.updatedAt);
  bag.set(Tag.Importance, 1);

  // Content
  const { prefix, normalized } = splitSubject(main.summary);
  bag.set(Tag.Subject, main.summary);
  bag.set(Tag.SubjectPrefix, prefix);
  bag.set(Tag.NormalizedSubject, normalized);
  bag.set(Tag.ConversationTopic, normalized);
  bag.set(Tag.Body, main.description);
  bag.set(Tag.NativeBody, NATIVE_BODY_PLAIN);
  bag.set(Tag.Sensitivity, SENSITIVITY[main.classification]);
  set(Named.Location, main.location);
  if (ownsCategories(logon, record.owner) && main.categories.length > 0) set(Named.Keywords, main.categories);

  // Meeting
  const recipients = recipientsOf(main);
  // 10.12: a calendar shared with the user belongs to its owner, not to the logon's mailbox
  const self = record.owner ?? { email: mailbox.email, displayName: mailbox.displayName };
  const owner = self.email.toLowerCase();
  const organizer = main.organizer?.toLowerCase() ?? null;
  const meeting = main.attendees.length > 0;
  const organized = meeting && (organizer === null || organizer === owner);
  const ownAttendee = main.attendees.find((a) => a.email.toLowerCase() === owner);
  set(Named.AppointmentStateFlags, (meeting ? ASF_MEETING : 0) | (meeting && !organized ? ASF_RECEIVED : 0) | (main.status === 'CANCELLED' ? ASF_CANCELED : 0));
  set(Named.ResponseStatus, !meeting ? RESPONSE.none : organized ? RESPONSE.organized : PARTSTAT_RESPONSE[ownAttendee?.partstat ?? ''] ?? RESPONSE.notResponded);
  set(Named.FInvited, meeting);
  set(Named.AppointmentSequence, main.sequence ?? 0);
  const uid = main.uid ?? record.id;
  set(Named.GlobalObjectId, globalObjectId(uid, null));
  set(Named.CleanGlobalObjectId, cleanGlobalObjectId(uid));
  const attendees = recipients.filter((r) => r.email.toLowerCase() !== organizer);
  const names = (list: RecipientState[]): string => list.map((r) => r.displayName).join('; ');
  set(Named.ToAttendeesString, names(attendees.filter((r) => r.type === RecipientKind.To)));
  set(Named.CcAttendeesString, names(attendees.filter((r) => r.type === RecipientKind.Cc)));
  set(Named.AllAttendeesString, names(attendees));
  const from = meeting && main.organizer ? { name: recipients[0]?.displayName ?? main.organizer, email: main.organizer } : { name: self.displayName, email: self.email };
  for (const [name, addr, type, entry] of [
    [Tag.SenderName, Tag.SenderEmailAddress, Tag.SenderAddressType, Tag.SenderEntryId],
    [Tag.SentRepresentingName, Tag.SentRepresentingEmailAddress, Tag.SentRepresentingAddressType, Tag.SentRepresentingEntryId],
  ] as const) {
    bag.set(name, from.name);
    bag.set(addr, from.email);
    bag.set(type, 'SMTP');
    bag.set(entry, oneOffEntryId(from.name, from.email));
  }

  // Time
  set(Named.StartWhole, main.start);
  set(Named.EndWhole, main.end);
  set(Named.CommonStart, main.start);
  set(Named.CommonEnd, main.end);
  bag.set(Tag.StartDate, main.start);
  bag.set(Tag.EndDate, main.end);
  set(Named.AppointmentDuration, Math.round((main.end.getTime() - main.start.getTime()) / 60_000));
  set(Named.AppointmentSubType, main.allDay);
  set(Named.BusyStatus, BUSY[main.showAs]);
  const startYear = new Date(localMinutes(main.start, zone) * 60_000 - EPOCH_1601_MS).getUTCFullYear();
  const rule = zoneRule(zone, startYear);
  const display1 = encodeTimeZoneDefinition(zone, [rule], 0, false);
  set(Named.TZDefinitionStartDisplay, display1);
  set(Named.TZDefinitionEndDisplay, display1);

  // Recurrence
  set(Named.Recurring, recurrence !== null);
  set(Named.IsRecurring, recurrence !== null);
  set(Named.IsException, false);
  bag.set(Tag.IconIndex, recurrence ? (meeting ? ICON.recurringMeeting : ICON.recurring) : (meeting ? ICON.meeting : ICON.single));
  set(Named.SideEffects, SIDE_EFFECTS);
  if (recurrence) {
    set(Named.AppointmentRecur, encodeAppointmentRecur(recurrence));
    set(Named.RecurrenceType, RECURRENCE_TYPE[recurrence.recurFrequency] ?? 0);
    set(Named.TimeZoneStruct, encodeTimeZoneStruct(rule));
    set(Named.TimeZoneDescription, zone);
    set(Named.TZDefinitionRecur, encodeTimeZoneDefinition(zone, [rule], 0, true));
    set(Named.ClipStart, minutesToUtc(recurrence.startDate, zone));
    set(Named.ClipEnd, recurrence.endType === EndType.Never ? CLIP_END_NEVER : minutesToUtc(recurrence.endDate, zone));
  } else {
    set(Named.RecurrenceType, 0);
    set(Named.ClipStart, main.start);
    set(Named.ClipEnd, main.end);
  }

  // Reminder (MS-OXCICAL VALARM): for the next instance only, never for the past.
  const reminderTime = main.alarm ? nextStart(main, kept, now) : null;
  if (main.alarm) set(Named.ReminderDelta, main.alarm.minutes);
  set(Named.ReminderSet, reminderTime !== null);
  if (main.alarm && reminderTime) {
    set(Named.ReminderTime, reminderTime);
    set(Named.ReminderSignalTime, new Date(reminderTime.getTime() - main.alarm.minutes * 60_000));
  }

  const attachments = kept.filter((o) => o.status !== 'CANCELLED')
    .sort((a, b) => a.start.getTime() - b.start.getTime())
    .map((o, num) => exceptionAttachment(logon, num, main, o, zone, recipients, meeting));
  if (overlay && record.mapiProps) {
    overlayBag(logon, bag, record.mapiProps, zone, startYear);
    if (!ownsCategories(logon, record.owner)) takeKeywords(logon, bag); // one from before 12.8.0
  }
  return { props: bag, recipients, attachments };
}

/** 12.8.0: categories are private to the calendar's owner; nobody else gets or sets them (`sharedBy`: whose calendar it is, if not the logon's). */
export const ownsCategories = (logon: LogonState, sharedBy: object | null | undefined): boolean => !sharedBy && logon.mailbox.kind === 'own';

/** Removes the Keywords from the bag; returns them. */
export function takeKeywords(logon: LogonState, bag: PropertyBag): PropertyBag {
  const t = namedTag(logon.named, Named.Keywords);
  const found: PropertyBag = new Map([...bag].filter(([k]) => t !== null && propIdOf(k) === propIdOf(t)));
  for (const k of found.keys()) bag.delete(k);
  return found;
}

/**
 * Named properties a client keeps up itself (dismiss / snooze move the reminder): its
 * stored value wins over the computed one while the bag is valid. 10.15.0: and the display
 * time zone definitions it wrote, while they describe the zone of the event (overlayBag);
 * `zones` false leaves these out (their computed value is as good as the client's).
 */
export function clientOwnedTags(named: NamedPropertyMap, zones = true): Set<number> {
  return new Set([Named.ReminderTime, Named.ReminderSignalTime, ...(zones ? ZONE_DISPLAY : [])].map((d) => namedTag(named, d)).filter((t): t is number => t !== null).map(propIdOf));
}

const ZONE_DISPLAY = [Named.TZDefinitionStartDisplay, Named.TZDefinitionEndDisplay];

/** Whether a client's time zone definition BLOB still describes the zone of the event. */
function namesZone(value: unknown, zone: string, year: number): boolean {
  if (!Buffer.isBuffer(value)) return false;
  try {
    return ianaOfTimeZoneDefinition(value, year, [zone]) === zone;
  } catch {
    return false; // not a definition this server reads: the computed one is sent
  }
}

/**
 * The client's properties kept for the event (computed values win, see clientOwnedTags).
 * 10.15.0: the display time zone definitions a client wrote (MS-OXOCAL 2.2.1.42 / 2.2.1.43, with
 * its own key name) come back as written while they describe the zone of the event.
 */
function overlayBag(logon: LogonState, bag: PropertyBag, data: Buffer, zone: string, year: number): void {
  const computed = new Set([...bag.keys()].map(propIdOf));
  const owned = clientOwnedTags(logon.named);
  const zoneTags = new Set(ZONE_DISPLAY
    .map((d) => namedTag(logon.named, d)).filter((t): t is number => t !== null).map(propIdOf));
  for (const [t, v] of decodeAssociated(data, logon.named)) {
    const id = propIdOf(t);
    if (computed.has(id) && (!owned.has(id) || (zoneTags.has(id) && !namesZone(v, zone, year)))) continue;
    for (const k of [...bag.keys()]) if (propIdOf(k) === id) bag.delete(k);
    bag.set(t, v);
  }
}

function exceptionAttachment(logon: LogonState, num: number, main: ParsedVEvent, o: ParsedVEvent, zone: string, recipients: RecipientState[], meeting: boolean): AttachmentState {
  const original = o.recurrenceId!.date;
  const props: PropertyBag = new Map();
  props.set(Tag.AttachNumber, num);
  props.set(Tag.AttachMethod, ATTACH_EMBEDDED);
  props.set(Tag.ObjectType, ObjectType.Attachment);
  props.set(Tag.AttachmentHidden, true);
  props.set(Tag.AttachmentFlags, AF_EXCEPTION);
  props.set(Tag.ExceptionStartTime, wallTime(o.start, zone));
  props.set(Tag.ExceptionEndTime, wallTime(o.end, zone));
  props.set(Tag.ExceptionReplaceTime, original);
  props.set(Tag.DisplayName, o.summary);
  props.set(Tag.RenderingPosition, RENDERING_POSITION_NONE);

  const bag: PropertyBag = new Map();
  const set = namedSetter(logon, bag);
  const { prefix, normalized } = splitSubject(o.summary);
  bag.set(Tag.ObjectType, ObjectType.Message);
  bag.set(Tag.MessageClass, EXCEPTION_CLASS);
  bag.set(Tag.MessageFlags, MessageFlag.Read);
  bag.set(Tag.Subject, o.summary);
  bag.set(Tag.SubjectPrefix, prefix);
  bag.set(Tag.NormalizedSubject, normalized);
  set(Named.Location, o.location);
  set(Named.StartWhole, o.start);
  set(Named.EndWhole, o.end);
  bag.set(Tag.StartDate, o.start);
  bag.set(Tag.EndDate, o.end);
  set(Named.ExceptionReplaceTime, original);
  set(Named.FExceptionalBody, false);
  set(Named.FInvited, meeting);
  set(Named.BusyStatus, BUSY[o.showAs]);
  set(Named.AppointmentSubType, main.allDay);
  set(Named.IsException, true);
  // MID: given when it is opened (RopOpenEmbeddedMessage), distinct per session
  const embedded: MessageState = {
    folderCounter: 0n, counter: 0n, summary: null, props: bag, recipients: recipients.map((r) => ({ ...r, props: new Map(r.props) })),
    attachments: [], nextAttachNum: 0, readOnly: true, contentLoaded: true, submitted: false, associated: false, imported: null,
  };
  const attachment: AttachmentState = { num, props, record: null, data: null, saved: true, embedded };
  embedded.embeddedIn = attachment;
  return attachment;
}

/**
 * The message object of an appointment (RopOpenMessage); `writable`: opened for writing
 * on an own logon (the exception messages follow the appointment).
 */
export function appointmentMessage(logon: LogonState, folderCounter: bigint, counter: bigint, record: CalendarEventRecord, now: Date, writable = false): MessageState | null {
  const a = appointmentOf(logon, folderCounter, counter, record, now);
  if (!a) return null;
  for (const att of a.attachments) if (att.embedded) att.embedded.readOnly = !writable;
  return {
    folderCounter, counter, summary: null, props: a.props, recipients: a.recipients, attachments: a.attachments,
    nextAttachNum: a.attachments.length, readOnly: !writable, contentLoaded: true, submitted: false, associated: false, imported: null,
    appointment: { calendarId: record.calendarId, record, base: snapshotOf(a) },
  };
}

/** A copy of a message's content that later property changes do not reach. */
export function snapshotOf(m: { props: PropertyBag; recipients: readonly RecipientState[]; attachments: readonly AttachmentState[] }): MessageSnapshot {
  const recipients = (list: readonly RecipientState[]): RecipientState[] => list.map((r) => ({ ...r, props: new Map(r.props) }));
  return {
    props: new Map(m.props),
    recipients: recipients(m.recipients),
    attachments: m.attachments.map((a) => ({
      ...a, props: new Map(a.props),
      ...(a.embedded ? { embedded: { ...a.embedded, props: new Map(a.embedded.props), recipients: recipients(a.embedded.recipients) } } : {}),
    })),
  };
}
