/**
 * Free/busy of one user as the caller may see it — shared by the REST free/busy,
 * the scheduling assistant (api-gateway) and, since 10.12, the availability
 * endpoint of desktop clients (mapi-server `ews/`). Moved here from api-gateway
 * `lib/calendar-busy.ts` (which re-exports it).
 *
 * Access rule (10.12, user decision): every user of the caller's own domain sees a
 * colleague's busy time — busy / tentative / OOF blocks of all the colleague's own
 * calendars, without subject, location or flags (`details` absent). Details come only
 * from the caller's own calendars and calendars shared with the caller (v3.18.17):
 * subject / location of PUBLIC events, PRIVATE ones (also a private occurrence of a
 * public series) masked. Users of other domains: only calendars they shared with the
 * caller. Shared Mailboxes have no calendars: one of the caller's domain is free.
 * Without access the result is `visible: false` (unknown, not "free").
 * 9.4: "Anzeigen als" — FREE events do not block, TENTATIVE/OOF are reported as such.
 * CONFIDENTIAL events of others are always left out.
 * 10.12.1: the series class is the stricter of the `classification` column and the stored
 * CLASS (seriesClass): events saved before 10.12.0 with an unknown CLASS value have PUBLIC in
 * the column, RFC 5545 makes them PRIVATE.
 */
import { expandStoredEvent } from '@coremail/core/recurrence';
import { parseCalendarObject, stricterClassification } from '@coremail/core/calendar';
import { busyKindOf, type BusyKind } from '@coremail/core/free-busy';
import { prisma } from './prisma/index.js';
import { GAL_VISIBLE_WHERE } from './gal-visible.js';

export interface BusySlot {
  start: Date;
  end: Date;
  kind: BusyKind;
  /** Only when the caller may see details (own or PUBLIC shared events). */
  subject?: string;
  /** 10.12: only when the caller may see details. */
  location?: string;
  /** 10.12: details withheld (PRIVATE event or occurrence of someone else). The flags are
   * absent (with subject / location) on busy time from a calendar not shared with the caller. */
  private?: boolean;
  /** 10.12: an occurrence of a recurring series. */
  recurring?: boolean;
  /** 10.12: a changed occurrence of a series (RECURRENCE-ID override). */
  exception?: boolean;
  /** 10.12: the event has an organizer or attendees. */
  meeting?: boolean;
}

export interface UserBusy {
  visible: boolean;
  /** 10.12: the caller's own or a calendar shared with the caller (details possible); false = busy time only. */
  detailed: boolean;
  slots: BusySlot[];
}

/**
 * Most busy blocks answered per mailbox (REST free/busy and the availability endpoint).
 * shortcut: no fitting MS-OXWAVLS error code for "too many events" was identified, so a mailbox with more is
 * truncated (earliest first, busyForUser sorts by start) and logged; the time after the last
 * block kept then shows free. 2000 keeps a 42-day window of dense calendars whole; raise it
 * (or page) if real calendars hit the log line.
 */
export const MAX_BUSY_BLOCKS = 2000;

export interface FreeBusyCaller {
  userId: string;
  domainId?: string | undefined;
}

/** A user or (10.12) Shared Mailbox the caller may look up. */
export interface FreeBusyTarget {
  id: string;
  domainId?: string | null | undefined;
}

/**
 * 9.4 review: users the caller may look up for free/busy by address — no directory
 * enumeration beyond the address list: the caller, active users of the caller's
 * domain that are shown in the address list, and users who shared a calendar with
 * the caller; 10.12: active Shared Mailboxes of the caller's domain shown in the
 * address list. Anyone else is reported as not found.
 */
export async function freeBusyDirectory(
  caller: FreeBusyCaller,
  emails: readonly string[],
): Promise<Array<{ id: string; email: string; displayName: string | null; domainId: string | null }>> {
  if (emails.length === 0) return [];
  const email = { in: emails.map((e) => e.toLowerCase()) };
  const select = { id: true, email: true, displayName: true, domainId: true } as const;
  const [users, shared] = await Promise.all([
    prisma.user.findMany({
      where: {
        email,
        active: true,
        OR: [
          { id: caller.userId },
          ...(caller.domainId ? [{ domainId: caller.domainId, ...GAL_VISIBLE_WHERE }] : []),
          { calendars: { some: { shares: { some: { granteeId: caller.userId } } } } },
        ],
      },
      select,
    }),
    caller.domainId
      ? prisma.sharedMailbox.findMany({ where: { email, active: true, domainId: caller.domainId, ...GAL_VISIBLE_WHERE }, select })
      : [],
  ]);
  return [...users, ...shared];
}

const hasAttendees = (a: unknown): boolean => Array.isArray(a) && a.length > 0;

/** A CLASS line whose value is not PUBLIC / PRIVATE / CONFIDENTIAL (an x-name or iana-token). */
const UNKNOWN_CLASS_LINE = /^CLASS(?:;[^:\r\n]*)?:[ \t]*(?!(?:PUBLIC|PRIVATE|CONFIDENTIAL)[ \t]*\r?$)/im;

/**
 * Class of the series: the column, made stricter by the master's stored CLASS. Before 10.12.0 an
 * unknown CLASS value was stored as PUBLIC in the column; derived on read instead of a data
 * migration. Only rows whose text has an unknown CLASS value are parsed (rare).
 */
export function seriesClass(e: { classification: string; icalData: string }): string {
  if (e.classification !== 'PUBLIC' || !UNKNOWN_CLASS_LINE.test(e.icalData)) return e.classification;
  const parsed = parseCalendarObject(e.icalData);
  // 10.12.1 review: an unknown CLASS value that cannot be parsed is still no PUBLIC (RFC 5545: PRIVATE)
  if (!parsed) return 'PRIVATE';
  return stricterClassification(e.classification, parsed.main.classification);
}

export async function busyForUser(caller: FreeBusyCaller, target: FreeBusyTarget, start: Date, end: Date): Promise<UserBusy> {
  const self = target.id === caller.userId;
  const sameDomain = !!caller.domainId && target.domainId === caller.domainId;
  const calendars = await prisma.calendar.findMany({
    where: { userId: target.id, ...(self || sameDomain ? {} : { shares: { some: { granteeId: caller.userId } } }) },
    select: { id: true, shares: { where: { granteeId: caller.userId }, select: { id: true } } },
  });
  const detailedIds = new Set(calendars.filter((c) => self || c.shares.length > 0).map((c) => c.id));
  const access = { visible: self || sameDomain || calendars.length > 0, detailed: detailedIds.size > 0 };
  if (calendars.length === 0) return { ...access, slots: [] };

  const events = await prisma.calendarEvent.findMany({
    where: {
      calendarId: { in: calendars.map((c) => c.id) },
      dtStart: { lt: end },
      OR: [{ dtEnd: { gt: start } }, { recurring: true }, { rrule: { not: null } }],
    },
    select: {
      calendarId: true, dtStart: true, dtEnd: true, allDay: true, recurring: true, rrule: true, icalData: true,
      summary: true, location: true, classification: true, status: true, showAs: true, organizer: true, attendees: true,
    },
  });

  const slots: BusySlot[] = [];
  for (const e of events) {
    const meeting = !!e.organizer || hasAttendees(e.attendees);
    const series = seriesClass(e);
    for (const inst of expandStoredEvent(e, start, end)) {
      // an override may be stricter than its series (a private occurrence of a public series)
      const cls = stricterClassification(series, inst.override?.classification);
      if (cls === 'CONFIDENTIAL' && !self) continue;
      const kind = busyKindOf(inst.override?.showAs ?? e.showAs, e.status);
      if (!kind) continue;
      // a same-domain colleague's calendar not shared with the caller: busy time only
      if (!detailedIds.has(e.calendarId)) { slots.push({ start: inst.dtStart, end: inst.dtEnd, kind }); continue; }
      const detailed = self || cls === 'PUBLIC';
      slots.push({
        start: inst.dtStart, end: inst.dtEnd, kind,
        ...(detailed ? { subject: inst.override?.summary ?? e.summary, location: inst.override?.location ?? e.location ?? '' } : {}),
        private: !detailed,
        recurring: inst.recurrenceId !== null,
        exception: inst.override !== null,
        meeting,
      });
    }
  }
  slots.sort((a, b) => a.start.getTime() - b.start.getTime());
  return { ...access, slots };
}
