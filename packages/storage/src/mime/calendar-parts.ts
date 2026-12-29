/**
 * The text/calendar parts of a raw message, as every reader of invitations finds them
 * (iTIP replies, invitation routes, ActiveSync, MAPI) and as the S/MIME check compares
 * them with the signed part. No database access.
 */
import { paramValue, parseStructuredValue, splitMultipart } from './tree.js';

/**
 * Audit F2: calendar parts above this size (decoded characters) are ignored. Real
 * invitations are a few KB, even with hundreds of attendees and several VTIMEZONEs.
 */
export const MAX_CALENDAR_PART_CHARS = 512 * 1024;
/** Per mail (a real one carries its object twice, inline and as .ics): anybody can send 30 MB of calendar parts. */
const MAX_CALENDAR_PARTS = 10;
const MAX_CALENDAR_TOTAL_CHARS = 1024 * 1024;

const VCAL_BEGIN = /BEGIN:VCALENDAR/i;
const VCAL_END = /END:VCALENDAR/gi;

/**
 * Pure: the first "BEGIN:VCALENDAR … END:VCALENDAR" span of `text`, or null. Two
 * linear scans (audit F2: a lazy `[\s\S]*?` regex retried from every BEGIN was
 * quadratic on a body of BEGIN lines without END). Retrying from a later BEGIN can
 * never succeed where the first failed: any END after it is also after the first.
 */
export function findVCalendar(text: string): string | null {
  const begin = VCAL_BEGIN.exec(text);
  if (!begin) return null;
  VCAL_END.lastIndex = begin.index + begin[0].length;
  const end = VCAL_END.exec(text);
  return end ? text.slice(begin.index, end.index + end[0].length) : null;
}

export function splitHeadBody(part: string): { head: string; body: string } {
  const m = /\r?\n\r?\n/.exec(part);
  if (!m) return { head: part, body: '' };
  return { head: part.slice(0, m.index), body: part.slice(m.index + m[0].length) };
}

export function headerValue(head: string, name: string): string {
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  const re = new RegExp(`^${name}:\\s*(.*)$`, 'im');
  return re.exec(unfolded)?.[1]?.trim() ?? '';
}

function decodeBody(body: string, cte: string): string {
  const enc = cte.toLowerCase();
  if (enc === 'base64') return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64').toString('utf8');
  if (enc === 'quoted-printable') {
    const bytes = body.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
    return Buffer.from(bytes, 'latin1').toString('utf8');
  }
  return body;
}

/** Pure: the text/calendar (and application/ics) parts of a raw message, decoded, within the limits above. */
export function extractCalendarParts(raw: string): string[] {
  return calendarParts(raw, 0, { parts: MAX_CALENDAR_PARTS, chars: MAX_CALENDAR_TOTAL_CHARS });
}

function calendarParts(raw: string, depth: number, left: { parts: number; chars: number }): string[] {
  if (depth > 8) return [];
  const { head, body } = splitHeadBody(raw);
  const ctype = headerValue(head, 'content-type');
  const lower = ctype.toLowerCase();
  if (lower.startsWith('multipart/')) {
    const b = paramValue(parseStructuredValue(ctype).params, 'boundary');
    if (!b) return [];
    return splitMultipart(body, 0, body.length, b).flatMap(([from, to]) => calendarParts(body.slice(from, to), depth + 1, left));
  }
  if (lower.startsWith('text/calendar') || lower.startsWith('application/ics')) {
    // no transfer encoding makes a part more than four times longer: not even decoded
    if (left.parts-- <= 0 || body.length > 4 * MAX_CALENDAR_PART_CHARS) return [];
    const text = decodeBody(body, headerValue(head, 'content-transfer-encoding'));
    if (text.length > Math.min(MAX_CALENDAR_PART_CHARS, left.chars)) return [];
    left.chars -= text.length;
    return [text];
  }
  // single-part message without Content-Type but with an inline VCALENDAR (legacy)
  if (depth === 0 && !ctype && body.length <= MAX_CALENDAR_PART_CHARS && findVCalendar(body) !== null) return [body];
  return [];
}
