/**
 * iTIP REQUEST → REPLY for invitees (RFC 5546 §3.2.3, iMIP RFC 6047).
 *
 * Used by protocols where the server answers an invitation on behalf of the
 * user (ActiveSync MeetingResponse). Dependency-free counterpart of the
 * organizer-side helper `calendar/imip.ts`:
 *  - `findITipRequest()`        — the METHOD:REQUEST VCALENDAR of a raw mail
 *  - `findITipCancel()`         — what a METHOD:CANCEL of a raw mail cancels (12.7.1)
 *  - `calendarObjectForInvitee()` — the stored calendar object (no METHOD, own PARTSTAT)
 *  - `buildITipReplyIcs()`      — METHOD:REPLY with exactly the responding ATTENDEE
 *  - `buildITipReplyMime()`     — RFC 5322 mail carrying the REPLY (inline + .ics)
 */
import { randomUUID } from 'node:crypto';
import { buildVCalendar, findMainVEvent, getProperties, getProperty, parseCalendarObject, parseDateProperty, parseIcal, parseVEventComponent, patchVEvent, serializeComponent, unescapeText,
  type IcalComponent, type ParsedVEvent } from '@coremail/core/calendar';
import { extractCalendarParts, findVCalendar } from './itip-inbound.js';

export type ITipPartstat = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED';

export interface ITipRequest {
  /** VCALENDAR text of the request (unfolded as received). */
  vcal: string;
  /** Master VEVENT. */
  event: ParsedVEvent & { uid: string };
}

const METHOD_LINE = /^METHOD:[^\r\n]*\r?\n/im;

/** What the calendar parts of one mail may take together: date values, and those times the characters of time zone rules (about a quarter of a second). */
const MAX_DATES = 1000;
const MAX_DATE_WORK = 2_000_000;

/**
 * Every date in an own VTIMEZONE is worked out from all of the zone's rules, so a crafted part of a
 * few hundred KB would block the process for many seconds. Such a part is not read as an invitation.
 */
function tooCostly(vcal: string, spent: { dates: number; work: number }): boolean {
  const root = parseIcal(vcal);
  if (!root) return false;
  let dates = 0;
  let rules = root.components.length;
  let tzid = 0;
  const visit = (c: IcalComponent, zone: boolean): void => {
    if (!zone) dates += 3; // DTSTART, DTEND, RECURRENCE-ID
    for (const p of c.properties) {
      if (zone) rules += p.name.length + p.value.length;
      else if (p.name === 'EXDATE' || p.name === 'RDATE') dates += p.value.split(',').length;
      tzid = Math.max(tzid, p.params['TZID']?.length ?? 0);
    }
    for (const sub of c.components) visit(sub, zone || sub.name === 'VTIMEZONE');
  };
  visit(root, false);
  spent.dates += dates;
  spent.work += dates * (rules + tzid);
  return spent.dates > MAX_DATES || spent.work > MAX_DATE_WORK;
}

/** The calendar objects with this METHOD, up to the first one that would cost too much to read. */
function* objectsOf(parts: string[], wanted: 'REQUEST' | 'CANCEL'): Generator<string> {
  const spent = { dates: 0, work: 0 };
  for (const part of parts) {
    const unfolded = part.replace(/\r?\n[ \t]/g, '');
    const method = /^METHOD:(\S+)/im.exec(unfolded)?.[1]?.toUpperCase();
    if (method !== wanted) continue;
    const vcal = findVCalendar(part);
    if (!vcal) continue;
    if (tooCostly(vcal, spent)) return;
    yield vcal;
  }
}

/** Pure: the first METHOD:REQUEST calendar part of a raw message (null when none). */
export function findITipRequest(raw: Buffer | string): ITipRequest | null {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  for (const vcal of objectsOf(extractCalendarParts(text), 'REQUEST')) {
    const parsed = parseCalendarObject(vcal);
    // RFC 5546 §3.2.2: a REQUEST names its ORGANIZER — the REPLY is addressed to it
    if (!parsed?.main.uid || !parsed.main.organizer) continue;
    return { vcal, event: parsed.main as ParsedVEvent & { uid: string } };
  }
  return null;
}

export interface ITipCancel {
  uid: string;
  /** Address of the organizer (lower-case). */
  organizer: string;
  /** Lowest SEQUENCE and oldest DTSTAMP named (stamp undefined: one is missing). */
  sequence: number;
  stamp: number | undefined;
  /** The cancelled dates of a series; null = the whole meeting. */
  occurrences: Date[] | null;
  /** Everybody the cancellation names (lower-case). */
  attendees: string[];
  /** For display; null when the cancellation names no time. */
  event: ParsedVEvent | null;
  summary: string;
}

/** Every date costs a rewrite of the stored object; real cancellations name one. */
const MAX_CANCELLED_DATES = 50;

/** Pure: what the calendar parts of a mail cancel; null when nothing, or when it is not clear what (RFC 5546 §3.2.5). */
export function findITipCancel(parts: string[]): ITipCancel | null {
  for (const vcal of objectsOf(parts, 'CANCEL')) {
    const root = parseIcal(vcal)!;
    // the components themselves: DTSTART is optional here, and none may be skipped silently
    const events = root.components.filter((c) => c.name === 'VEVENT');
    const first = events[0];
    if (!first) continue;
    const value = (c: IcalComponent, name: string): string => getProperty(c, name)?.value.trim() ?? '';
    const address = (v: string): string => v.trim().replace(/^mailto:/i, '').trim().toLowerCase();
    const uid = value(first, 'UID');
    const organizer = address(value(first, 'ORGANIZER'));
    if (!uid || !organizer || events.some((e) => value(e, 'UID') !== uid || address(value(e, 'ORGANIZER')) !== organizer)) return null;

    const masters = events.filter((e) => !getProperty(e, 'RECURRENCE-ID'));
    let occurrences: Date[] | null = null;
    if (masters.length === 0) {
      const ids = events.map((e) => getProperty(e, 'RECURRENCE-ID')!);
      // RANGE=THISANDFUTURE names a part of the series that cannot be excluded date by date
      if (ids.length > MAX_CANCELLED_DATES || ids.some((p) => p.params['RANGE'])) return null;
      const dates = ids.map((p) => parseDateProperty(p, root)?.date);
      if (dates.some((d) => !d || Number.isNaN(d.getTime()))) return null;
      occurrences = dates as Date[];
    } else if (masters.length > 1) return null;

    const sequences = events.map((e) => (/^\d+$/.test(value(e, 'SEQUENCE')) ? Number(value(e, 'SEQUENCE')) : 0));
    const stamps = events.map((e) => { const p = getProperty(e, 'DTSTAMP'); return p ? parseDateProperty(p, root)?.date.getTime() : undefined; });
    const shown = masters[0] ?? first;
    const event = parseVEventComponent(shown, root);
    return {
      uid, organizer, occurrences,
      sequence: Math.min(...sequences),
      stamp: stamps.every((s): s is number => s !== undefined && !Number.isNaN(s)) ? Math.min(...stamps) : undefined,
      attendees: events.flatMap((e) => getProperties(e, 'ATTENDEE').map((a) => address(a.value))),
      event, summary: event?.summary ?? unescapeText(value(shown, 'SUMMARY')),
    };
  }
  return null;
}

/** Pure: the attendee of `event` that is one of the user's own addresses (lower-case), or null. */
export function findOwnAttendee(event: ParsedVEvent, ownAddresses: readonly string[]): string | null {
  const own = new Set(ownAddresses.map((a) => a.toLowerCase()));
  return event.attendees.find((a) => own.has(a.email.toLowerCase()))?.email.toLowerCase() ?? null;
}

/** Attendee list of the event with `responder`'s PARTSTAT replaced (added when missing). */
export function attendeesWithResponse(event: ParsedVEvent, responder: string, partstat: ITipPartstat): Array<{
  email: string; cn?: string; partstat: string; role: string; rsvp: boolean;
}> {
  const list = event.attendees.map((a) => ({
    email: a.email, ...(a.cn ? { cn: a.cn } : {}), partstat: a.partstat, role: a.role, rsvp: a.rsvp,
  }));
  const own = list.find((a) => a.email.toLowerCase() === responder.toLowerCase());
  if (own) { own.partstat = partstat; own.rsvp = false; } else list.push({ email: responder, partstat, role: 'REQ-PARTICIPANT', rsvp: false });
  return list;
}

/**
 * Pure: calendar object to store in the invitee's calendar — the organizer's
 * VCALENDAR without METHOD (RFC 4791 §4.1 forbids it in stored objects) and with
 * the invitee's PARTSTAT. Every other property (RRULE, VTIMEZONE, VALARM …) is kept.
 * `descriptionHtml`: the formatted text of the invitation mail (absent: the one the request brings, if any; null: none).
 */
export function calendarObjectForInvitee(req: ITipRequest, responder: string, partstat: ITipPartstat, descriptionHtml?: string | null): string {
  const withoutMethod = req.vcal.replace(METHOD_LINE, '');
  const patched = patchVEvent(withoutMethod, { attendees: attendeesWithResponse(req.event, responder, partstat), ...(descriptionHtml !== undefined ? { descriptionHtml } : {}) });
  if (patched) return withRequestStamp(patched, req.vcal);
  const e = req.event;
  return buildVCalendar({
    uid: e.uid, summary: e.summary, start: e.start, end: e.end, allDay: e.allDay,
    ...(e.description ? { description: e.description } : {}),
    ...(e.location ? { location: e.location } : {}),
    ...(e.rrule ? { rrule: e.rrule } : {}),
    ...(e.sequence !== null ? { sequence: e.sequence } : {}),
    ...(e.organizer ? { organizer: { email: e.organizer } } : {}),
    attendees: attendeesWithResponse(e, responder, partstat),
  });
}

/** DTSTAMP of the organizer's request in the stored copy, whose own DTSTAMP changes with every answer and edit. */
export const REQUEST_STAMP = 'X-COREMAIL-REQUEST-DTSTAMP';

/** The main VEVENT, or the changed occurrence `id`. */
export function findVEvent(root: IcalComponent, id?: Date): IcalComponent | undefined {
  if (!id) return findMainVEvent(root) ?? undefined;
  return root.components.find((c) => {
    const rid = c.name === 'VEVENT' ? getProperty(c, 'RECURRENCE-ID') : undefined;
    return !!rid && parseDateProperty(rid, root)?.date.getTime() === id.getTime();
  });
}

/** Note the time of the request in the event (`id`: in that occurrence) made from it. */
export function withRequestStamp(icalData: string, requestVcal: string, id?: Date): string {
  const from = parseIcal(requestVcal);
  const stamp = from && getProperty(findMainVEvent(from)!, 'DTSTAMP');
  const root = parseIcal(icalData)!;
  const event = findVEvent(root, id);
  if (!event) return icalData;
  // a value the sender put there is dropped
  event.properties = event.properties.filter((p) => p.name !== REQUEST_STAMP);
  if (stamp) event.properties.push({ ...stamp, name: REQUEST_STAMP });
  return serializeComponent(root) + '\r\n';
}

/** Pure: METHOD:REPLY VCALENDAR with exactly one ATTENDEE (the responder). */
export function buildITipReplyIcs(req: ITipRequest, responder: { email: string; cn?: string }, partstat: ITipPartstat, now = new Date()): string {
  const e = req.event;
  return buildVCalendar({
    method: 'REPLY',
    dtstamp: now,
    uid: e.uid,
    // RFC 5546 §3.2.3: the answer to one instance carries its RECURRENCE-ID
    ...(e.recurrenceId ? { recurrenceId: { date: e.recurrenceId.date, dateOnly: e.recurrenceId.dateOnly } } : {}),
    summary: e.summary,
    start: e.start,
    end: e.end,
    allDay: e.allDay,
    ...(e.rrule ? { rrule: e.rrule } : {}),
    sequence: e.sequence ?? 0,
    ...(e.organizer ? { organizer: { email: e.organizer } } : {}),
    attendees: [{ email: responder.email, ...(responder.cn ? { cn: responder.cn } : {}), partstat, rsvp: false }],
  });
}

const REPLY_WORDS: Record<'en' | 'de', { prefix: Record<ITipPartstat, string>; text: (who: string, partstat: ITipPartstat, summary: string) => string }> = {
  en: {
    prefix: { ACCEPTED: 'Accepted', TENTATIVE: 'Tentative', DECLINED: 'Declined' },
    text: (who, p, summary) => `${who} has ${p === 'TENTATIVE' ? 'tentatively accepted' : p.toLowerCase()} the invitation "${summary}".`,
  },
  de: {
    prefix: { ACCEPTED: 'Zugesagt', TENTATIVE: 'Mit Vorbehalt', DECLINED: 'Abgesagt' },
    text: (who, p, summary) => `${who} hat die Einladung "${summary}" ${p === 'ACCEPTED' ? 'angenommen' : p === 'DECLINED' ? 'abgelehnt' : 'mit Vorbehalt angenommen'}.`,
  },
};

/** Header text: control characters removed, non-ASCII as an RFC 2047 encoded word. */
function headerText(s: string): string {
  const clean = s.replace(/[\x00-\x1f\x7f]/g, ' ');
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function bareAddr(a: string): string {
  return a.replace(/[\s<>",;]/g, '');
}

function mailboxHeader(m: { email: string; name?: string }): string {
  const addr = bareAddr(m.email);
  if (!m.name) return addr;
  const name = headerText(m.name);
  return name.startsWith('=?') ? `${name} <${addr}>` : `"${name.replace(/["\\]/g, '')}" <${addr}>`;
}

function base64Lines(data: string): string {
  return (Buffer.from(data, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
}

/**
 * Pure: RFC 5322 REPLY mail — multipart/mixed { multipart/alternative { text/plain,
 * text/calendar;method=REPLY }, invite.ics } — the layout of the organizer-side
 * invitations in calendar/imip.ts (web clients read the inline part, Win32 desktop clients the .ics).
 */
export function buildITipReplyMime(args: {
  ics: string;
  from: { email: string; name?: string };
  to: string;
  summary: string;
  partstat: ITipPartstat;
  /** Language of subject and sentence: German, or English for every other value. */
  language?: string;
  now?: Date;
  /** Boundary / Message-ID seed (deterministic tests). */
  seed?: string;
}): Buffer {
  const words = REPLY_WORDS[args.language === 'de' ? 'de' : 'en'];
  const who = args.from.name || args.from.email;
  const seed = args.seed ?? randomUUID().replace(/-/g, '');
  const domain = args.from.email.slice(args.from.email.lastIndexOf('@') + 1).replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
  const mixed = `mixed-${seed}`;
  const alt = `alt-${seed}`;
  const lines = [
    `From: ${mailboxHeader(args.from)}`,
    `To: ${bareAddr(args.to)}`,
    `Subject: ${headerText(`${words.prefix[args.partstat]}: ${args.summary}`)}`,
    `Date: ${(args.now ?? new Date()).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${seed}@${domain}>`,
    'MIME-Version: 1.0',
    'X-Coremail-Calendar-Method: REPLY',
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    '',
    `--${alt}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(words.text(who, args.partstat, args.summary)),
    `--${alt}`,
    'Content-Type: text/calendar; charset=UTF-8; method=REPLY',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(args.ics),
    `--${alt}--`,
    `--${mixed}`,
    'Content-Type: application/ics; method=REPLY; name="invite.ics"',
    'Content-Disposition: attachment; filename="invite.ics"',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(args.ics),
    `--${mixed}--`,
    '',
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8');
}
