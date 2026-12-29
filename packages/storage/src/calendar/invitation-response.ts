/**
 * 12.7.0: answering a meeting invitation (iTIP REQUEST in a mail) for the invitee — one place
 * for the webmail (REST) and ActiveSync MeetingResponse:
 *  - `loadInvitation()`        — the request, what the user's calendar holds of it, why it cannot be answered
 *  - `storeInvitationAnswer()` — the event created / updated with the own PARTSTAT, or removed (decline)
 *  - `storedInvitation()`      — 12.8.0: the same for a meeting answered in the calendar, without its mail
 *  - `invitationReply()`       — the iTIP REPLY mail to the organizer (the caller queues it and counts the send rate)
 */
import { createLogger } from '@coremail/core';
import { getProperty, normClass, parseCalendarObject, parseDateProperty, parseIcal, patchVEvent, sameEventText, stricterClassification, type ParsedVEvent } from '@coremail/core/calendar';
import { eventDescriptionHtml, excludeOccurrence, isSeriesOccurrence, restoreOccurrence, upsertOccurrence } from '@coremail/core/calendar-exceptions';
import { eventOverlapsRange, recurrenceRuleProblem, type StoredEventLike } from '@coremail/core/recurrence';
import { prisma } from '../prisma/index.js';
import { applyReplyToIcal } from '../itip-inbound.js';
import {
  attendeesWithResponse, buildITipReplyIcs, buildITipReplyMime, calendarObjectForInvitee, findITipRequest, findOwnAttendee, findVEvent, REQUEST_STAMP, withRequestStamp,
  type ITipPartstat, type ITipRequest,
} from '../itip-reply.js';
import { isCancelled } from './cancelled-meetings.js';
import { setCategories } from './event-ical.js';
import { insertCalendarEvent, removeCalendarEvent, saveCalendarEvent } from './event-store.js';
import { descriptionHtmlOfMail } from './formatted-text.js';

const log = createLogger('calendar-invitation');

export type InvitationProblem =
  /** the user organizes this meeting (or the request names nobody): never acted on */
  | 'own-meeting'
  /** the calendar holds the UID from another organizer (iTIP spoofing) */
  | 'other-organizer'
  /** the calendar already holds a newer version with other times, or the organizer cancelled the meeting since */
  | 'outdated'
  /** one occurrence of something the calendar does not hold as a series */
  | 'single-occurrence';

export type InvitationStoreError = InvitationProblem | 'unsafe-rule' | 'no-calendar' | 'invalid' | 'conflict';

interface StoredEvent {
  id: string; calendarId: string; sequence: number; organizer: string | null;
  classification: string | null; showAs: string | null; icalData: string; updatedAt: Date;
}

/** What an answer does to the stored event: write the request's object, only the own answer, one occurrence, or only the answer for it. */
type Change = 'replace' | 'answer-only' | 'occurrence' | 'occurrence-answer';

export interface Invitation {
  request: ITipRequest;
  /** The mail (its HTML becomes the formatted text of the event); absent: answered in the calendar. */
  raw?: Buffer;
  /** Bare address of the organizer (the REPLY goes there). */
  organizer: string;
  responder: { email: string; name?: string };
  problem: InvitationProblem | null;
  /** The answer the calendar holds for this version of the meeting. */
  answer: ITipPartstat | null;
  userId: string;
  existing: StoredEvent | null;
  change: Change;
}

const ADDRESS = /^[^\s<>",;@]+@[^\s<>",;@]+$/;

/** Calendar address for comparisons: without `mailto:`, trimmed, lower-case. */
export function normalizeAddress(addr: string | null | undefined): string {
  return (addr ?? '').trim().replace(/^mailto:/i, '').toLowerCase();
}

const sameTimes = (a: ParsedVEvent, b: ParsedVEvent): boolean =>
  a.start.getTime() === b.start.getTime() && a.end.getTime() === b.end.getTime() && a.allDay === b.allDay && a.rrule === b.rrule;

export function stampOf(vcal: string, name = 'DTSTAMP', occurrence?: Date): number | undefined {
  const root = parseIcal(vcal);
  const event = root ? findVEvent(root, occurrence) : undefined;
  const stamp = event ? getProperty(event, name) : undefined;
  return stamp ? parseDateProperty(stamp, root)?.date.getTime() : undefined;
}

function ownPartstat(event: ParsedVEvent, email: string): ITipPartstat | null {
  const p = event.attendees.find((a) => a.email.toLowerCase() === email)?.partstat?.toUpperCase();
  return p === 'ACCEPTED' || p === 'TENTATIVE' || p === 'DECLINED' ? p : null;
}

/** Pure: how the request relates to what the calendar holds (RFC 5546 §2.1.5: SEQUENCE, then DTSTAMP). */
export function compareInvitation(request: ITipRequest, storedIcal: string, responder: string): Pick<Invitation, 'problem' | 'answer' | 'change'> {
  const ev = request.event;
  const stored = parseCalendarObject(storedIcal);
  if (!stored) return { problem: null, answer: null, change: 'replace' };
  const storedId = stored.main.recurrenceId?.date.getTime();
  const askedId = ev.recurrenceId?.date;
  const asked = stampOf(request.vcal) ?? 0;

  if (askedId && storedId !== askedId.getTime()) {
    const restored = restoreOccurrence(storedIcal, askedId);
    if (!restored || !isSeriesOccurrence(restored, askedId)) return { problem: 'single-occurrence', answer: null, change: 'occurrence' };
    const current = stored.overrides.find((o) => o.recurrenceId!.date.getTime() === askedId.getTime());
    const same = !!current && sameTimes(ev, current);
    const order = (ev.sequence ?? 0) - (current?.sequence ?? stored.main.sequence ?? 0);
    const known = stampOf(storedIcal, REQUEST_STAMP, askedId) ?? 0;
    const older = order < 0 || (order === 0 && asked < known);
    // that version or a newer one is already there: its texts stay
    const change = same && (older || asked === known) ? 'occurrence-answer' : 'occurrence';
    return { problem: older && !same ? 'outdated' : null, answer: same ? ownPartstat(current, responder) : null, change };
  }
  // the whole series now, only one occurrence of it so far
  if (!askedId && storedId !== undefined) return { problem: null, answer: null, change: 'replace' };

  const order = (ev.sequence ?? 0) - (stored.main.sequence ?? 0);
  const same = sameTimes(ev, stored.main);
  // the request the copy was made from; copies of older releases only have the time of the answer
  const known = stampOf(storedIcal, REQUEST_STAMP);
  const older = order < 0 || (order === 0 && known !== undefined && asked < known);
  if (older && !same) return { problem: 'outdated', answer: null, change: 'answer-only' };
  // the version the calendar already holds: own reminders, notes and occurrences stay
  if (same && (order < 0 || (order === 0 && asked <= (known ?? stampOf(storedIcal) ?? 0)))) {
    return { problem: null, answer: ownPartstat(stored.main, responder), change: 'answer-only' };
  }
  return { problem: null, answer: null, change: 'replace' };
}

/** The user's own addresses (lower-case, primary first; none: no such user) and name. */
async function ownIdentity(userId: string): Promise<{ own: string[]; name: string | null }> {
  const [user, aliases] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { email: true, displayName: true } }),
    prisma.emailAlias.findMany({ where: { targetUserId: userId, active: true }, select: { address: true } }),
  ]);
  return user ? { own: [user.email, ...aliases.map((a) => a.address)].map((a) => a.toLowerCase()), name: user.displayName } : { own: [], name: null };
}

/** The invitation in a raw mail as this user sees it; null when the mail carries none. */
export async function loadInvitation(userId: string, raw: Buffer): Promise<Invitation | null> {
  const request = findITipRequest(raw);
  if (!request) return null;
  const ev = request.event;
  const { own, name } = await ownIdentity(userId);
  if (own.length === 0) return null;
  const email = findOwnAttendee(ev, own) ?? own[0]!;
  const organizer = normalizeAddress(ev.organizer);
  const base = {
    request, raw, organizer, userId, responder: { email, ...(name ? { name } : {}) },
    existing: null, answer: null, change: 'replace' as const,
  };
  // 8.0.0 (iTIP spoofing): the user organizes that meeting, nobody can invite them to it
  if (!ADDRESS.test(organizer) || own.includes(organizer)) return { ...base, problem: 'own-meeting' };

  const existing = await prisma.calendarEvent.findFirst({
    where: { uid: { equals: ev.uid, mode: 'insensitive' }, calendar: { userId } },
    select: {
      id: true, calendarId: true, sequence: true, organizer: true, classification: true, showAs: true, icalData: true, updatedAt: true,
    },
  });
  if (!existing) {
    const version = { uid: ev.uid, organizer, sequence: ev.sequence ?? 0, stamp: stampOf(request.vcal) };
    return { ...base, problem: await isCancelled(userId, version) ? 'outdated' : null };
  }
  // Only the same organizer may change an event. Otherwise anybody who learnt a UID (e.g. from an
  // invite the user sent) could overwrite or — via decline — delete the user's own event.
  // (a row of an older release may name the organizer only in its object)
  if (normalizeAddress(existing.organizer ?? parseCalendarObject(existing.icalData)?.main.organizer) !== organizer) return { ...base, problem: 'other-organizer' };
  return { ...base, existing, ...compareInvitation(request, existing.icalData, email) };
}

/**
 * Write the answer into the user's calendar (decline: the event, or that occurrence, is removed).
 * shortcut: an old mail is only recognised against the calendar and known cancellations, not against a newer invitation still unread in the mailbox; upgrade when users report it.
 */
export async function storeInvitationAnswer(inv: Invitation, partstat: ITipPartstat): Promise<{ ok: true; eventId?: string } | { ok: false; reason: InvitationStoreError }> {
  const { request, existing, userId, responder } = inv;
  const ev = request.event;
  // the calendar does not hold that date: a decline needs no change there, only the REPLY
  if (inv.problem === 'single-occurrence' && partstat === 'DECLINED') return { ok: true };
  if (inv.problem) {
    log.warn({ userId, uid: ev.uid, eventId: existing?.id, problem: inv.problem }, 'invitation answer refused');
    return { ok: false, reason: inv.problem };
  }
  // the column is a 32-bit integer
  if ((ev.sequence ?? 0) > 0x7fffffff) return { ok: false, reason: 'invalid' };
  const at = existing ? { ifUpdatedAt: existing.updatedAt } : {};
  const changeKey = Date.now().toString(36);
  const attendees = attendeesWithResponse(ev, responder.email, partstat);
  // without a plain text there is nothing the user could edit to get rid of the formatted one
  const descriptionHtml = partstat === 'DECLINED' ? undefined : !ev.description.trim() ? null : (inv.raw && await descriptionHtmlOfMail(inv.raw)) ?? eventDescriptionHtml(request.vcal) ?? undefined;
  // an event answered before 12.7.1 gets the formatted text now, unless its text was edited
  const missingHtml = (held: ParsedVEvent, occurrence?: Date) =>
    descriptionHtml && sameEventText(held.description, ev.description) && !eventDescriptionHtml(existing!.icalData, occurrence) ? { descriptionHtml } : {};

  if (existing && (inv.change === 'occurrence' || inv.change === 'occurrence-answer')) {
    const id = ev.recurrenceId!.date;
    const stored = parseCalendarObject(existing.icalData);
    const changed = stored?.overrides.find((o) => o.recurrenceId!.date.getTime() === id.getTime());
    // a date without changes of its own (answered in the calendar) is still the series'
    const held = inv.change === 'occurrence-answer' && partstat !== 'DECLINED' ? changed ?? stored?.main : undefined;
    if (held) {
      const icalData = upsertOccurrence(existing.icalData, id, {
        attendees: attendeesWithResponse(held, responder.email, partstat),
        ...missingHtml(held, id),
        ...(partstat === 'TENTATIVE' ? { showAs: 'TENTATIVE' } : held.showAs === 'TENTATIVE' ? { showAs: ev.showAs } : {}),
      });
      return icalData ? written(await saveCalendarEvent({ event: existing, icalData, keepColumns: true, overrides: { changeKey }, ...at })) : { ok: false, reason: 'invalid' };
    }
    const icalData = partstat === 'DECLINED'
      ? excludeOccurrence(existing.icalData, id)
      : upsertOccurrence(restoreOccurrence(existing.icalData, id) ?? existing.icalData, id, {
        summary: ev.summary, description: ev.description, descriptionHtml: descriptionHtml ?? null, location: ev.location, start: ev.start, end: ev.end, allDay: ev.allDay,
        sequence: ev.sequence ?? 0, attendees, showAs: partstat === 'TENTATIVE' ? 'TENTATIVE' : ev.showAs,
        // the invitee marked this date private: the organizer's update does not undo that
        ...(changed ? { classification: changed.classification } : {}),
      });
    if (!icalData) return { ok: false, reason: 'single-occurrence' };
    return written(await saveCalendarEvent({ event: existing, icalData: withRequestStamp(icalData, request.vcal, id), keepColumns: true, overrides: { changeKey }, ...at }));
  }
  if (partstat === 'DECLINED') {
    if (existing && !(await removeCalendarEvent(existing, at))) return { ok: false, reason: 'conflict' };
    return { ok: true };
  }
  const answer = {
    status: partstat === 'TENTATIVE' ? 'TENTATIVE' : 'CONFIRMED',
    attendees: attendees as object[],
    changeKey,
  };
  if (existing && inv.change === 'answer-only') {
    const answered = applyReplyToIcal(existing.icalData, responder.email, partstat, null);
    if (answered) {
      const { main } = parseCalendarObject(answered)!;
      const html = missingHtml(main);
      const icalData = html.descriptionHtml ? patchVEvent(answered, html) ?? answered : answered;
      // the list of the stored version, which may be newer than this mail
      const held = attendeesWithResponse(main, responder.email, partstat);
      // a show-as the user chose stays; only the "tentative" of an earlier answer goes
      const showAs = partstat === 'TENTATIVE' ? { showAs: 'TENTATIVE' } : existing.showAs === 'TENTATIVE' ? { showAs: ev.showAs } : {};
      return written(await saveCalendarEvent({ event: existing, icalData, keepColumns: true, overrides: { ...answer, attendees: held as object[], ...showAs }, ...at }));
    }
  }
  // Audit F1: an invite whose rule every expansion would spend seconds of CPU on is not stored
  const ruleProblem = ev.rrule ? recurrenceRuleProblem(ev.rrule, ev.start) : null;
  if (ruleProblem) {
    log.warn({ userId, uid: ev.uid, ruleProblem }, 'invitation with an unsafe recurrence rule — refused');
    return { ok: false, reason: 'unsafe-rule' };
  }
  const fresh = calendarObjectForInvitee(request, responder.email, partstat, descriptionHtml);
  const icalData = existing ? withOwnMarks(fresh, existing) : fresh;
  // the columns come from the stored object, except the user's answer (status / show-as) and a subject fallback
  const overrides = {
    ...answer,
    summary: ev.summary || '(no subject)',
    recurring: ev.rrule !== null,
    showAs: partstat === 'TENTATIVE' ? 'TENTATIVE' : ev.showAs,
    sequence: ev.sequence ?? 0,
  };
  if (existing) return written(await saveCalendarEvent({ event: existing, icalData, overrides, ...at }));
  const calendar = await prisma.calendar.findFirst({
    where: { userId }, orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }], select: { id: true },
  });
  if (!calendar) return { ok: false, reason: 'no-calendar' };
  return written(await insertCalendarEvent({ calendarId: calendar.id, uid: ev.uid, icalData, overrides }));
}

/** 12.8.0: what the invitee marked in the own copy (private, categories) stays when the organizer's update replaces it. */
function withOwnMarks(icalData: string, existing: StoredEvent): string {
  const held = parseCalendarObject(existing.icalData)?.main;
  const sent = parseCalendarObject(icalData)?.main;
  const classification = stricterClassification(stricterClassification(existing.classification, held?.classification), sent?.classification);
  const marked = classification === normClass(sent?.classification) ? icalData : patchVEvent(icalData, { classification }) ?? icalData;
  return held?.categories.length ? setCategories(marked, held.categories) : marked;
}

function written(saved: Awaited<ReturnType<typeof saveCalendarEvent>>): { ok: true; eventId: string } | { ok: false; reason: 'invalid' | 'conflict' } {
  if (saved.ok) return { ok: true, eventId: saved.event.id };
  // a concurrent create of the same UID or a change since the invitation was read: the caller asks again
  return { ok: false, reason: saved.reason === 'invalid' ? 'invalid' : 'conflict' };
}

type MeetingRow = StoredEventLike & { sequence: number; organizer: string | null; status: string };
/** One date of a series: its original start and when it takes place. */
interface MeetingDate { id: Date; dtStart: Date; dtEnd: Date }

/**
 * The stored event (`date`: one date of a series) as a meeting somebody else invited one of the addresses `own`
 * to, with the answer the calendar holds. Null: no such meeting, or it is cancelled.
 */
export function invitedTo(
  stored: { main: ParsedVEvent; overrides: ParsedVEvent[] }, event: Pick<MeetingRow, 'organizer' | 'status'>, own: readonly string[], date?: Date,
): { shown: ParsedVEvent; organizer: string; email: string; answer: ITipPartstat | null } | null {
  const shown = (date && stored.overrides.find((o) => o.recurrenceId!.date.getTime() === date.getTime())) ?? stored.main;
  if (event.status === 'CANCELLED' || shown.status === 'CANCELLED') return null;
  const email = findOwnAttendee(shown, own);
  const organizer = normalizeAddress(event.organizer ?? stored.main.organizer);
  if (!email || !ADDRESS.test(organizer) || own.includes(organizer)) return null;
  return { shown, organizer, email, answer: ownPartstat(shown, email) };
}

/** Is any date of the event still to come (or under way)? */
export function hasDatesLeft(event: StoredEventLike, now = new Date()): boolean {
  return eventOverlapsRange(event, now, FAR_FUTURE);
}

/** End of the search for a date still to come; every expansion is bounded by its occurrence limit. */
const FAR_FUTURE = new Date(Date.UTC(2200, 0, 1));

async function invitationFromCalendar(userId: string, event: MeetingRow, date?: MeetingDate): Promise<Pick<Invitation, 'request' | 'responder' | 'organizer' | 'answer'> | null> {
  const stored = parseCalendarObject(event.icalData);
  if (!stored?.main.uid) return null;
  const { own, name } = await ownIdentity(userId);
  const invited = invitedTo(stored, event, own, date?.id);
  if (!invited) return null;
  const { shown, organizer, email, answer } = invited;
  const ev = {
    ...shown, uid: stored.main.uid, organizer, sequence: Math.max(event.sequence, shown.sequence ?? 0),
    // "tentative" of a date is an earlier answer: another answer goes back to what the series has
    showAs: shown.showAs === 'TENTATIVE' ? stored.main.showAs : shown.showAs,
    ...(date ? { start: date.dtStart, end: date.dtEnd, rrule: null, recurrenceId: { date: date.id, dateOnly: stored.main.allDay, tzid: null } } : {}),
  };
  return { request: { vcal: event.icalData, event: ev }, organizer, responder: { email, ...(name ? { name } : {}) }, answer };
}

/**
 * 12.8.0: a meeting in the user's own calendar (`date`: one date of a series) to answer it there. The version the
 * calendar holds is the one answered: only the own answer changes. Null when there is nothing to answer.
 */
export async function storedInvitation(userId: string, event: MeetingRow & StoredEvent, date?: MeetingDate): Promise<Invitation | null> {
  const inv = await invitationFromCalendar(userId, event, date);
  return inv && { ...inv, userId, problem: null, existing: event, change: date ? 'occurrence-answer' : 'answer-only' };
}

/**
 * 12.7.1: what an invitee answers when they delete someone else's meeting from their calendar (`date`: one date
 * of it): the stored event as an invitation. Null when nobody is to be told: the meeting is over
 * or cancelled, already declined, or the user is not one of its attendees.
 */
export async function declineOnDelete(
  userId: string, event: MeetingRow, date?: MeetingDate, now = new Date(),
): Promise<Pick<Invitation, 'request' | 'responder' | 'organizer' | 'existing'> | null> {
  const inv = await invitationFromCalendar(userId, event, date);
  if (!inv || inv.answer === 'DECLINED' || (date ? date.dtEnd <= now : !hasDatesLeft(event, now))) return null;
  return { ...inv, existing: null };
}

/** The REPLY mail to the organizer; `language`: of its subject and sentence. */
export function invitationReply(inv: Pick<Invitation, 'request' | 'responder' | 'organizer' | 'existing'>, partstat: ITipPartstat, language?: string): { from: string; to: string; raw: Buffer } {
  const { responder, organizer } = inv;
  // an answer to an older copy of the same version names the newer SEQUENCE: organizers ignore lower ones
  const event = { ...inv.request.event, sequence: Math.max(inv.request.event.sequence ?? 0, inv.existing?.sequence ?? 0) };
  const ics = buildITipReplyIcs({ ...inv.request, event }, { email: responder.email, ...(responder.name ? { cn: responder.name } : {}) }, partstat);
  const raw = buildITipReplyMime({ ics, from: responder, to: organizer, summary: event.summary, partstat, ...(language ? { language } : {}) });
  return { from: responder.email, to: organizer, raw };
}
