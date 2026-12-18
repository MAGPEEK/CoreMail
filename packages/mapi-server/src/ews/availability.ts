/**
 * GetUserAvailabilityResponse (MS-OXWAVLS 3.1.4.1.3.11 / .12 / .15, examples 4.2–4.4) from
 * the free/busy the caller may see (@coremail/storage free-busy.ts: busy time of every
 * colleague of the caller's domain, details from own calendars and calendars shared with
 * the caller; CONFIDENTIAL events of others left out, PRIVATE ones without subject /
 * location). Pure.
 *
 * Per mailbox, in request order:
 *  - not resolvable (unknown, another domain, hidden from the address list): Error
 *    ErrorMailRecipientNotFound with the spec's text — the same bytes in every case;
 *  - resolvable but nothing the caller may see: Error ErrorNoFreeBusyAccess
 *    (MS-OXWAVLS <12>: no access level is an error);
 *  - else Success with the requested view: MergedFreeBusy for the *Merged / MergedOnly
 *    views, CalendarEventArray for the others, CalendarEventDetails for the Detailed ones
 *    (IsPrivate=true events carry no ID / Subject / Location, 3.1.4.1.3.10). Without a
 *    shared calendar the access level is free/busy only: Detailed → FreeBusy,
 *    DetailedMerged → FreeBusyMerged, no details.
 * WorkingHours (optional) is not sent.
 */
import type { BusySlot } from '@coremail/storage';
import { escapeXml, NS_M, NS_T, soapEnvelope, type AvailabilityRequest } from './soap.js';
import { formatLocal, type RequestTimeZone } from './time-zone.js';

export type MailboxAvailability =
  | { kind: 'notFound'; address: string }
  | { kind: 'noAccess' }
  | { kind: 'ok'; detailed: boolean; slots: readonly BusySlot[] };

const BUSY_TYPE: Record<BusySlot['kind'], string> = { tentative: 'Tentative', busy: 'Busy', oof: 'OOF' };
const MERGED_RANK: Record<BusySlot['kind'], number> = { tentative: 1, busy: 2, oof: 3 };

/**
 * MS-OXWAVLS 3.1.4.1.4.1 / 4.3: one digit per interval from the window start
 * (0 free, 1 tentative, 2 busy, 3 OOF); overlapping events → the strongest status.
 */
export function mergedFreeBusy(slots: readonly BusySlot[], start: number, end: number, intervalMinutes: number): string {
  const step = intervalMinutes * 60_000;
  const out: number[] = [];
  for (let from = start; from < end; from += step) {
    const to = Math.min(from + step, end);
    let rank = 0;
    for (const s of slots) {
      if (s.start.getTime() < to && s.end.getTime() > from) rank = Math.max(rank, MERGED_RANK[s.kind]);
    }
    out.push(rank);
  }
  return out.join('');
}

const bool = (v: boolean): string => (v ? 'true' : 'false');

function calendarEvent(s: BusySlot, tz: RequestTimeZone, detailed: boolean): string {
  let details = '';
  if (detailed && s.private !== undefined) { // busy time from a calendar not shared with the caller has no details
    const own = s.private ? '' : `<Subject>${escapeXml(s.subject ?? '')}</Subject><Location>${escapeXml(s.location ?? '')}</Location>`;
    details = `<CalendarEventDetails>${own}<IsMeeting>${bool(!!s.meeting)}</IsMeeting><IsRecurring>${bool(!!s.recurring)}</IsRecurring>`
      + `<IsException>${bool(!!s.exception)}</IsException><IsReminderSet>false</IsReminderSet><IsPrivate>${bool(s.private)}</IsPrivate></CalendarEventDetails>`;
  }
  return `<CalendarEvent><StartTime>${formatLocal(tz, s.start.getTime())}</StartTime><EndTime>${formatLocal(tz, s.end.getTime())}</EndTime>`
    + `<BusyType>${BUSY_TYPE[s.kind]}</BusyType>${details}</CalendarEvent>`;
}

function errorResponse(text: string, code: string): string {
  return `<FreeBusyResponse><ResponseMessage ResponseClass="Error"><MessageText>${escapeXml(text)}</MessageText>`
    + `<ResponseCode>${code}</ResponseCode><DescriptiveLinkKey>0</DescriptiveLinkKey></ResponseMessage>`
    + `<FreeBusyView><FreeBusyViewType xmlns="${NS_T}">None</FreeBusyViewType></FreeBusyView></FreeBusyResponse>`;
}

function freeBusyResponse(r: MailboxAvailability, req: AvailabilityRequest): string {
  const fb = req.freeBusy!;
  if (r.kind === 'notFound') {
    // the wording MS-OXWAVLS 3.1.4.1 prescribes for an address the directory cannot resolve
    return errorResponse(`Unable to resolve email address ${r.address} to an Active Directory object.`, 'ErrorMailRecipientNotFound');
  }
  if (r.kind === 'noAccess') {
    return errorResponse('The caller does not have free/busy viewing rights on the calendar.', 'ErrorNoFreeBusyAccess');
  }
  // the access level caps the view (free/busy only without a shared calendar)
  const view = r.detailed ? fb.view : fb.view === 'Detailed' ? 'FreeBusy' : fb.view === 'DetailedMerged' ? 'FreeBusyMerged' : fb.view;
  const merged = view === 'MergedOnly' || view.endsWith('Merged');
  const events = view !== 'MergedOnly';
  const detailed = view.startsWith('Detailed');
  const inWindow = r.slots.filter((s) => s.start.getTime() < fb.end && s.end.getTime() > fb.start);
  return `<FreeBusyResponse><ResponseMessage ResponseClass="Success"><ResponseCode>NoError</ResponseCode></ResponseMessage>`
    + `<FreeBusyView><FreeBusyViewType xmlns="${NS_T}">${view}</FreeBusyViewType>`
    + (merged ? `<MergedFreeBusy xmlns="${NS_T}">${mergedFreeBusy(inWindow, fb.start, fb.end, fb.intervalMinutes)}</MergedFreeBusy>` : '')
    + (events ? `<CalendarEventArray xmlns="${NS_T}">${inWindow.map((s) => calendarEvent(s, req.timeZone, detailed)).join('')}</CalendarEventArray>` : '')
    + '</FreeBusyView></FreeBusyResponse>';
}

/** Meeting suggestions are not offered; the free/busy part of the request is still answered. */
const SUGGESTIONS_UNSUPPORTED = '<SuggestionResponse><ResponseMessage ResponseClass="Error"><MessageText>Meeting suggestions are not supported by this server.</MessageText>'
  + '<ResponseCode>ErrorInvalidRequest</ResponseCode><DescriptiveLinkKey>0</DescriptiveLinkKey></ResponseMessage></SuggestionResponse>';

/** The SOAP response envelope for `req`; `results` has one entry per requested mailbox, in order. */
export function availabilityResponse(req: AvailabilityRequest, results: readonly MailboxAvailability[]): string {
  const array = req.freeBusy ? `<FreeBusyResponseArray>${results.map((r) => freeBusyResponse(r, req)).join('')}</FreeBusyResponseArray>` : '';
  return soapEnvelope(`<GetUserAvailabilityResponse xmlns="${NS_M}">${array}${req.suggestions ? SUGGESTIONS_UNSUPPORTED : ''}</GetUserAvailabilityResponse>`);
}
