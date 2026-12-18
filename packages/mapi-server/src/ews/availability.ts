/**
 * GetUserAvailabilityResponse (MS-OXWAVLS 3.1.4.1.3.11 / .12 / .15, examples 4.2–4.4) from
 * the free/busy the caller may see (@coremail/storage free-busy.ts: busy time of every
 * colleague of the caller's domain, details from own calendars and calendars shared with
 * the caller; CONFIDENTIAL events of others left out, PRIVATE ones busy time only). Pure.
 *
 * Per mailbox, in request order:
 *  - not resolvable (unknown, another domain, hidden from the address list): Error
 *    ErrorMailRecipientNotFound with the spec's text — the same bytes in every case;
 *  - resolvable but nothing the caller may see: Error ErrorNoFreeBusyAccess
 *    (MS-OXWAVLS <12>: no access level is an error);
 *  - else Success with the requested view: MergedFreeBusy for the *Merged / MergedOnly
 *    views, CalendarEventArray for the others, CalendarEventDetails for the Detailed ones
 *    (only for events the caller sees unmasked; a masked PRIVATE event, like busy time of
 *    an unshared calendar, is times and busy type only — no IsMeeting / IsRecurring /
 *    IsException that would tell more than "busy"). Without a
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
 * O(intervals + slots): each slot marks its first and past-last interval in a difference
 * array per status, one sweep reads the strongest status still open.
 */
export function mergedFreeBusy(slots: readonly BusySlot[], start: number, end: number, intervalMinutes: number): string {
  const step = intervalMinutes * 60_000;
  const n = Math.max(0, Math.ceil((end - start) / step));
  // diff[rank][i]: slots of that rank opening at interval i minus those that closed before it
  const diff: Record<number, Int32Array> = { 1: new Int32Array(n + 1), 2: new Int32Array(n + 1), 3: new Int32Array(n + 1) };
  for (const s of slots) {
    if (s.start.getTime() >= end || s.end.getTime() <= start) continue; // the last interval may be cut short at `end`
    // interval i = [start + i·step, min(start + (i+1)·step, end)) overlaps the slot when it begins before the slot ends and ends after it starts
    const first = Math.max(0, Math.floor((s.start.getTime() - start) / step));
    const last = Math.min(n - 1, Math.ceil((s.end.getTime() - start) / step) - 1);
    if (first > last) continue;
    const d = diff[MERGED_RANK[s.kind]]!;
    d[first] = d[first]! + 1;
    d[last + 1] = d[last + 1]! - 1;
  }
  let tentative = 0;
  let busy = 0;
  let oof = 0;
  let out = '';
  for (let i = 0; i < n; i++) {
    tentative += diff[1]![i]!;
    busy += diff[2]![i]!;
    oof += diff[3]![i]!;
    out += oof > 0 ? '3' : busy > 0 ? '2' : tentative > 0 ? '1' : '0';
  }
  return out;
}

const bool = (v: boolean): string => (v ? 'true' : 'false');

function calendarEvent(s: BusySlot, tz: RequestTimeZone, detailed: boolean): string {
  let details = '';
  // only unmasked events have details: busy time from a calendar not shared with the caller
  // (private absent) and a masked PRIVATE event (private true) are times and busy type only
  if (detailed && s.private === false) {
    const own = `<Subject>${escapeXml(s.subject ?? '')}</Subject><Location>${escapeXml(s.location ?? '')}</Location>`;
    details = `<CalendarEventDetails>${own}<IsMeeting>${bool(!!s.meeting)}</IsMeeting><IsRecurring>${bool(!!s.recurring)}</IsRecurring>`
      + `<IsException>${bool(!!s.exception)}</IsException><IsReminderSet>false</IsReminderSet><IsPrivate>false</IsPrivate></CalendarEventDetails>`;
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

/**
 * The SOAP response envelope for `req`; `results` has one entry per requested mailbox, in order.
 * An entry repeated (the same object, a mailbox asked for more than once) is rendered once.
 */
export function availabilityResponse(req: AvailabilityRequest, results: readonly MailboxAvailability[]): string {
  const rendered = new Map<MailboxAvailability, string>();
  const render = (r: MailboxAvailability): string => {
    let xml = rendered.get(r);
    if (xml === undefined) rendered.set(r, xml = freeBusyResponse(r, req));
    return xml;
  };
  const array = req.freeBusy ? `<FreeBusyResponseArray>${results.map(render).join('')}</FreeBusyResponseArray>` : '';
  return soapEnvelope(`<GetUserAvailabilityResponse xmlns="${NS_M}">${array}${req.suggestions ? SUGGESTIONS_UNSUPPORTED : ''}</GetUserAvailabilityResponse>`);
}
