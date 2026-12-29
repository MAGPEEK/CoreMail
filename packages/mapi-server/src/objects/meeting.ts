/**
 * 10.11: meeting messages over MAPI (MS-OXOCAL 2.2.6 - 2.2.8, MS-OXCICAL METHOD).
 *
 *  - Outgoing: a Meeting Request, Meeting Cancellation or Meeting Response the client
 *    submits becomes an iMIP calendar object (METHOD REQUEST / CANCEL / REPLY): the
 *    MS-OXCICAL export of the submitted message (it carries the meeting's properties,
 *    MS-OXOCAL 3.1.4.7.1), UID from PidLidGlobalObjectId, ORGANIZER = the checked sender.
 *  - Incoming: an iMIP mail is served as a meeting message: the class its METHOD maps to
 *    and the meeting properties of its calendar object (computed like an appointment).
 *
 * Pure module; MeetingError for what is not supported.
 */
import { getProperty, parseCalendarObject, parseIcal, serializeComponent, type IcalComponent, type ParsedVEvent } from '@coremail/core/calendar';
import { buildITipReplyIcs } from '@coremail/storage';
import { Tag, RecipientKind, propIdOf } from '../props/tags.js';
import type { PropertyBag } from '../props/bag.js';
import type { PropValue } from '../props/values.js';
import { globalObjectId, instanceDateOf, uidOfGlobalObjectId } from '../calendar/goid.js';
import { vtimezoneOf } from '../calendar/timezone.js';
import { BUSY, Named, RESPONSE, RecipFlag, appointmentOf, namedTag } from './appointment.js';
import { newAppointment, reader, type AppointmentContent } from './appointment-write.js';
import type { LogonState, RecipientState } from './state.js';
import type { CalendarEventRecord } from '../store/types.js';

/** A meeting message that cannot be sent (the class stays refused). */
export class MeetingError extends Error {}

export type MeetingMethod = 'REQUEST' | 'CANCEL' | 'REPLY';
export type Partstat = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED';
export interface MeetingKind { method: MeetingMethod; partstat?: Partstat }

const MEETING_CLASS = /^IPM\.Schedule\.Meeting(\.|$)/i;
const REQUEST_CLASS = 'IPM.Schedule.Meeting.Request';
const CANCELED_CLASS = 'IPM.Schedule.Meeting.Canceled';
const RESP_CLASS: Readonly<Record<Partstat, string>> = {
  ACCEPTED: 'IPM.Schedule.Meeting.Resp.Pos', TENTATIVE: 'IPM.Schedule.Meeting.Resp.Tent', DECLINED: 'IPM.Schedule.Meeting.Resp.Neg',
};
const RESP_PARTSTAT: Readonly<Record<string, Partstat>> = { pos: 'ACCEPTED', tent: 'TENTATIVE', neg: 'DECLINED' };
/** PidTagIconIndex of meeting messages (MS-OXOCAL 2.2.1.49). */
const ICON = { request: 0x404, accepted: 0x405, declined: 0x406, tentative: 0x407, canceled: 0x408 } as const;
/** PidLidMeetingType (MS-OXOCAL 2.2.6.5, 2.2.8.6). */
const MTG = { empty: 0, request: 0x1, full: 0x10000 } as const;
const ASF_MEETING = 0x1;
const ASF_RECEIVED = 0x2;
const ASF_CANCELED = 0x4;

export const isMeetingClass = (cls: string): boolean => MEETING_CLASS.test(cls);

/** The iMIP method of a meeting message class (null: a class that is not sent, e.g. a forward notification). */
export function meetingKindOf(cls: string): MeetingKind | null {
  const c = cls.toLowerCase();
  if (c === REQUEST_CLASS.toLowerCase()) return { method: 'REQUEST' };
  if (c === CANCELED_CLASS.toLowerCase()) return { method: 'CANCEL' };
  const resp = /^ipm\.schedule\.meeting\.resp\.(pos|tent|neg)$/.exec(c);
  return resp ? { method: 'REPLY', partstat: RESP_PARTSTAT[resp[1]!]! } : null;
}

/** UID and instance (RECURRENCE-ID, UTC) of a meeting message. */
export interface MeetingTarget { uid: string; instance: Date | null }

/** MS-OXCICAL UID / RECURRENCE-ID export of a meeting message (PidLidGlobalObjectId, PidLidExceptionReplaceTime). */
export function meetingTarget(logon: LogonState, props: PropertyBag): MeetingTarget {
  const r = reader(logon, props);
  const goid = r.nBin(Named.GlobalObjectId);
  const clean = r.nBin(Named.CleanGlobalObjectId);
  const uid = (goid ? uidOfGlobalObjectId(goid) : null) ?? (clean ? uidOfGlobalObjectId(clean) : null);
  if (!uid) throw new MeetingError('a meeting message without PidLidGlobalObjectId');
  if ((goid ? instanceDateOf(goid) : null) === null && r.nBool(Named.IsException) !== true) return { uid, instance: null };
  const replace = r.nTime(Named.ExceptionReplaceTime);
  // shortcut: an instance without PidLidExceptionReplaceTime (RECURRENCE-ID from the GOID date
  // + PidLidStartRecurrenceTime) or of an all-day series is refused; add that export when a client sends one.
  if (!replace || r.nBool(Named.AppointmentSubType) === true) throw new MeetingError('a meeting message for this instance cannot be sent');
  return { uid, instance: replace };
}

function setNamed(logon: LogonState, bag: PropertyBag, d: (typeof Named)[keyof typeof Named], value: PropValue): void {
  const t = namedTag(logon.named, d);
  if (t === null) return;
  for (const k of [...bag.keys()]) if (propIdOf(k) === propIdOf(t)) bag.delete(k);
  bag.set(t, value);
}

const flagsOf = (r: RecipientState): number => (typeof r.props.get(Tag.RecipientFlags) === 'number' ? r.props.get(Tag.RecipientFlags) as number : 0);
/** A row that is the organizer, not an attendee (MS-OXCICAL ORGANIZER export: recipOrganizer or type 0). */
export const isOrganizerRow = (r: RecipientState): boolean => (flagsOf(r) & RecipFlag.Organizer) !== 0 || r.type === 0;

/** The VEVENT of a calendar object of one appointment (iMIP). */
const veventOf = (root: IcalComponent): IcalComponent | undefined => (root.name === 'VEVENT' ? root : root.components.find((c) => c.name === 'VEVENT'));

function setProp(c: IcalComponent, name: string, value: string, after = 'UID'): void {
  const i = c.properties.findIndex((p) => p.name === name);
  const prop = { name, params: {}, value };
  if (i >= 0) c.properties[i] = prop;
  else c.properties.splice(Math.max(0, c.properties.findIndex((p) => p.name === after) + 1), 0, prop);
}

const utcStamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/**
 * The REQUEST / CANCEL calendar object of a submitted Meeting Request / Cancellation.
 * `organizer` = the checked sender; `sequence` = the SEQUENCE to send.
 */
export function invitationIcs(logon: LogonState, content: AppointmentContent, method: 'REQUEST' | 'CANCEL', organizer: { email: string; name: string },
  target: MeetingTarget, sequence: number, now: Date): string {
  const r = reader(logon, content.props);
  const props: PropertyBag = new Map(content.props);
  // the request's own busy status is the attendee's tentative one (MS-OXOCAL 2.2.6.4)
  const intended = r.nInt(Named.IntendedBusyStatus);
  if (intended !== undefined) setNamed(logon, props, Named.BusyStatus, intended);
  setNamed(logon, props, Named.ReminderSet, false);
  setNamed(logon, props, Named.AppointmentSequence, sequence);
  if (target.instance) setNamed(logon, props, Named.Recurring, false);
  const own = organizer.email.toLowerCase();
  const attendees = content.recipients.filter((x) => !isOrganizerRow(x) && !(flagsOf(x) & RecipFlag.ExceptionalDeleted) && x.email && x.email.toLowerCase() !== own);
  if (attendees.length === 0) throw new MeetingError('a meeting message without attendees');
  const recipients: RecipientState[] = [
    { rowId: 0, type: RecipientKind.To, displayName: organizer.name, email: organizer.email, props: new Map([[Tag.RecipientFlags, RecipFlag.Sendable | RecipFlag.Organizer]]) },
    ...attendees,
  ];
  const ical = newAppointment(logon, { props, recipients, attachments: target.instance ? [] : content.attachments }, now);

  const root = parseIcal(ical);
  const ev = root ? veventOf(root) : undefined;
  if (!root || !ev) throw new MeetingError('the meeting has no calendar object');
  root.properties.splice(Math.max(0, root.properties.findIndex((p) => p.name === 'VERSION') + 1), 0, { name: 'METHOD', params: {}, value: method });
  setProp(ev, 'UID', target.uid.replace(/[\r\n]/g, ''));
  if (target.instance) setProp(ev, 'RECURRENCE-ID', utcStamp(target.instance));
  // MS-OXCICAL DTSTAMP export: PidLidOwnerCriticalChange, else the current time
  const critical = r.nTime(Named.OwnerCriticalChange);
  if (critical) setProp(ev, 'DTSTAMP', utcStamp(critical));
  // RFC 5545 3.6.5: a VTIMEZONE for every TZID (the IANA name; other systems may not know it)
  const zones = new Set(ev.properties.map((p) => p.params['TZID']).filter((z): z is string => !!z));
  const year = (r.nTime(Named.StartWhole) ?? now).getUTCFullYear();
  root.components.splice(root.components.indexOf(ev), 0, ...[...zones].map((z) => vtimezoneOf(z, year)));
  // RFC 5546 3.2.5: a cancellation is STATUS:CANCELLED
  if (method === 'CANCEL') setProp(ev, 'STATUS', 'CANCELLED', 'SUMMARY');
  // MS-OXCICAL RSVP export: PidTagResponseRequested
  if (lookupBool(content.props, Tag.ResponseRequested) === false) {
    for (const p of ev.properties) if (p.name === 'ATTENDEE') p.params['RSVP'] = 'FALSE';
  }
  return serializeComponent(root) + '\r\n';
}

const lookupBool = (bag: PropertyBag, t: number): boolean | undefined => (typeof bag.get(t) === 'boolean' ? bag.get(t) as boolean : undefined);

/**
 * The REPLY calendar object of a submitted Meeting Response: the event the attendee holds
 * (`stored`, its exact UID and ORGANIZER) or, without one, the response's own properties.
 */
export function replyIcs(logon: LogonState, content: AppointmentContent, partstat: Partstat, responder: { email: string; name: string },
  target: MeetingTarget, stored: string | null, now: Date): string {
  const r = reader(logon, content.props);
  if (r.nBool(Named.AppointmentCounterProposal) === true) throw new MeetingError('a counter proposal cannot be sent');
  const messageSequence = r.nInt(Named.AppointmentSequence) ?? 0;
  let event: ParsedVEvent;
  const parsed = stored ? parseCalendarObject(stored) : null;
  if (parsed) {
    const { main } = parsed;
    const instance = target.instance;
    event = !instance ? main
      : parsed.overrides.find((o) => o.recurrenceId!.date.getTime() === instance.getTime())
        ?? { ...main, recurrenceId: { date: instance, dateOnly: false, tzid: null }, start: instance, end: new Date(instance.getTime() + main.end.getTime() - main.start.getTime()), rrule: null };
  } else {
    const start = r.nTime(Named.StartWhole) ?? r.time(Tag.StartDate);
    const end = r.nTime(Named.EndWhole) ?? r.time(Tag.EndDate);
    const organizer = content.recipients.find(isOrganizerRow) ?? content.recipients.find((x) => x.type === RecipientKind.To);
    if (!start || !end) throw new MeetingError('a meeting response without start and end');
    event = {
      uid: target.uid, summary: r.str(Tag.NormalizedSubject) ?? r.str(Tag.Subject) ?? '', description: '', location: r.nStr(Named.Location) ?? '',
      start, end, allDay: r.nBool(Named.AppointmentSubType) ?? false, tzid: null, rrule: null, exdates: [], rdates: [],
      recurrenceId: target.instance ? { date: target.instance, dateOnly: false, tzid: null } : null, classification: 'PUBLIC', status: null,
      sequence: messageSequence, organizer: organizer?.email ?? null, attendees: [], showAs: 'BUSY', alarm: null, categories: [],
    };
  }
  if (!event.organizer) throw new MeetingError('a meeting response without an organizer');
  const sequence = Math.max(event.sequence ?? 0, messageSequence);
  return buildITipReplyIcs({ vcal: '', event: { ...event, uid: target.uid, sequence } as ParsedVEvent & { uid: string } },
    { email: responder.email, ...(responder.name && responder.name !== responder.email ? { cn: responder.name } : {}) }, partstat, now);
}

// ── Incoming ─────────────────────────────────────────────────────────────────

/** Tags of the computed appointment that a meeting message does not take (identity, sender, reminder). */
const NOT_COPIED = new Set([Named.ReminderSet, Named.ReminderTime, Named.ReminderSignalTime, Named.ReminderDelta]);

/**
 * The meeting properties (and, for a request or cancellation, the recipients: organizer
 * and attendees with their flags) of a received iMIP calendar object; null: not one of
 * the methods served as a meeting message (PUBLISH, COUNTER, …: an ordinary mail).
 */
export function meetingOfInvitation(logon: LogonState, folderCounter: bigint, counter: bigint, vcal: string, now: Date):
  { props: PropertyBag; recipients: RecipientState[] | null } | null {
  const root = parseIcal(vcal);
  const method = root ? getProperty(root, 'METHOD')?.value.trim().toUpperCase() : undefined;
  const parsed = parseCalendarObject(vcal);
  if (!root || !parsed || !parsed.main.uid) return null;
  const { main } = parsed;
  const uid = parsed.main.uid;
  let cls: string;
  let icon: number;
  if (method === 'REQUEST') { cls = REQUEST_CLASS; icon = ICON.request; }
  else if (method === 'CANCEL') { cls = CANCELED_CLASS; icon = ICON.canceled; }
  else if (method === 'REPLY' && main.attendees.length === 1) {
    // MS-OXCICAL METHOD import: ACCEPTED → Pos, TENTATIVE → Tent, any other PARTSTAT → Neg
    const p = main.attendees[0]!.partstat.toUpperCase();
    const partstat: Partstat = p === 'ACCEPTED' || p === 'TENTATIVE' ? p : 'DECLINED';
    cls = RESP_CLASS[partstat];
    icon = partstat === 'ACCEPTED' ? ICON.accepted : partstat === 'TENTATIVE' ? ICON.tentative : ICON.declined;
  } else return null;

  const record: CalendarEventRecord = {
    id: `imip-${counter}`, calendarId: '', icalData: vcal, createdAt: now, updatedAt: now, mapiProps: null, changeNumber: 0n, pcl: null,
  };
  const a = appointmentOf(logon, folderCounter, counter, record, now, false);
  if (!a) return null;
  const skip = new Set([...NOT_COPIED].map((d) => namedTag(logon.named, d)).filter((t): t is number => t !== null).map(propIdOf));
  const bag: PropertyBag = new Map();
  for (const [t, v] of a.props) if (propIdOf(t) >= 0x8000 && !skip.has(propIdOf(t))) bag.set(t, v);
  for (const t of [Tag.StartDate, Tag.EndDate, Tag.Sensitivity]) if (a.props.has(t)) bag.set(t, a.props.get(t)!);
  const set = (d: (typeof Named)[keyof typeof Named], v: PropValue): void => setNamed(logon, bag, d, v);
  bag.set(Tag.MessageClass, cls);
  bag.set(Tag.IconIndex, icon);
  set(Named.ReminderSet, false);
  set(Named.AppointmentMessageClass, 'IPM.Appointment');
  set(Named.Where, main.location);
  set(Named.AppointmentCounterProposal, false);
  if (method === 'REQUEST' || method === 'CANCEL') {
    const busy = BUSY[main.showAs];
    set(Named.IntendedBusyStatus, method === 'CANCEL' ? BUSY.FREE : busy);
    set(Named.BusyStatus, method === 'CANCEL' || busy === BUSY.FREE ? BUSY.FREE : BUSY.TENTATIVE);
    set(Named.ResponseStatus, RESPONSE.notResponded);
    set(Named.AppointmentStateFlags, ASF_MEETING | ASF_RECEIVED | (method === 'CANCEL' ? ASF_CANCELED : 0));
    set(Named.MeetingType, method === 'CANCEL' ? MTG.empty : (main.sequence ?? 0) === 0 ? MTG.request : MTG.full);
    // MS-OXCICAL RSVP import: any attendee with RSVP=TRUE
    const requested = method === 'REQUEST' && main.attendees.some((x) => x.rsvp);
    bag.set(Tag.ResponseRequested, requested);
    bag.set(Tag.ReplyRequested, requested);
  } else {
    bag.set(Tag.ResponseRequested, false);
    bag.set(Tag.ReplyRequested, false);
  }
  const ownerApptId = getProperty(veventOf(root) ?? root, 'X-MICROSOFT-CDO-OWNERAPPTID')?.value.trim();
  if (ownerApptId && /^-?\d{1,10}$/.test(ownerApptId) && Math.abs(Number(ownerApptId)) <= 0x7fffffff) bag.set(Tag.OwnerAppointmentId, Number(ownerApptId));
  if (main.recurrenceId) {
    // one instance of a series: the GOID carries its date (MS-OXOCAL 2.2.1.27, the UTC date of the replaced instance)
    const d = main.recurrenceId.date;
    set(Named.GlobalObjectId, globalObjectId(uid, { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }));
    set(Named.IsException, true);
    set(Named.ExceptionReplaceTime, d);
  }
  return { props: bag, recipients: method === 'REPLY' ? null : a.recipients };
}
