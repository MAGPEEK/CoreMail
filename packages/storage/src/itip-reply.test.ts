/**
 * iTIP REQUEST → REPLY helpers (pure).
 * Run: node --import tsx --test src/itip-reply.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const {
  attendeesWithResponse, buildITipReplyIcs, buildITipReplyMime, calendarObjectForInvitee, findITipRequest, findOwnAttendee,
} = await import('./itip-reply.js');
const { extractCalendarParts, parseITipReply } = await import('./itip-inbound.js');

const ICS = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST',
  'BEGIN:VTIMEZONE', 'TZID:Europe/Berlin', 'END:VTIMEZONE',
  'BEGIN:VEVENT', 'UID:u-1@ext.test', 'SEQUENCE:4', 'DTSTART;TZID=Europe/Berlin:20261120T100000',
  'DTEND;TZID=Europe/Berlin:20261120T110000', 'SUMMARY:Planning \\, Q1',
  'ORGANIZER;CN=Olga:mailto:olga@ext.test',
  'ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:Me@Example.com',
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:other@ext.test',
  'BEGIN:VALARM', 'TRIGGER:-PT15M', 'ACTION:DISPLAY', 'END:VALARM',
  'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
const RAW = `From: olga@ext.test\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\n${ICS}`;

test('findITipRequest: METHOD:REQUEST only', () => {
  const req = findITipRequest(RAW)!;
  assert.equal(req.event.uid, 'u-1@ext.test');
  assert.equal(req.event.summary, 'Planning , Q1');
  assert.equal(req.event.start.toISOString(), '2026-11-20T09:00:00.000Z');
  assert.equal(findITipRequest(RAW.replace('METHOD:REQUEST', 'METHOD:CANCEL')), null);
  assert.equal(findITipRequest('From: a\r\n\r\nhello'), null);
});

test('own attendee lookup and PARTSTAT replacement', () => {
  const req = findITipRequest(RAW)!;
  assert.equal(findOwnAttendee(req.event, ['me@example.com']), 'me@example.com');
  assert.equal(findOwnAttendee(req.event, ['x@example.com']), null);
  const list = attendeesWithResponse(req.event, 'me@example.com', 'TENTATIVE');
  assert.deepEqual(list.map((a) => [a.email.toLowerCase(), a.partstat]), [['me@example.com', 'TENTATIVE'], ['other@ext.test', 'ACCEPTED']]);
  assert.equal(attendeesWithResponse(req.event, 'new@example.com', 'ACCEPTED').length, 3);
});

test('stored object: no METHOD, own PARTSTAT, timezone + alarm preserved', () => {
  const obj = calendarObjectForInvitee(findITipRequest(RAW)!, 'me@example.com', 'ACCEPTED').replace(/\r\n /g, '');
  assert.ok(!/^METHOD:/m.test(obj));
  assert.match(obj, /^ATTENDEE[^\r\n]*PARTSTAT=ACCEPTED[^\r\n]*:mailto:Me@Example.com$/m);
  assert.match(obj, /^DTSTART;TZID=Europe\/Berlin:20261120T100000$/m);
  assert.match(obj, /BEGIN:VALARM/);
});

test('REPLY ICS is accepted by the inbound REPLY parser (round trip)', () => {
  const ics = buildITipReplyIcs(findITipRequest(RAW)!, { email: 'me@example.com', cn: 'Me' }, 'DECLINED', new Date('2026-11-15T00:00:00Z'));
  assert.match(ics, /^METHOD:REPLY$/m);
  assert.match(ics, /^ORGANIZER:mailto:olga@ext.test$/m);
  const parsed = parseITipReply(ics);
  assert.deepEqual(parsed, { uid: 'u-1@ext.test', sequence: 4, attendeeEmail: 'me@example.com', partstat: 'DECLINED', recurrenceId: null, dtstamp: new Date('2026-11-15T00:00:00Z') });
});

test('REPLY MIME: headers, inline text/calendar method=REPLY and .ics attachment', () => {
  const ics = buildITipReplyIcs(findITipRequest(RAW)!, { email: 'me@example.com' }, 'ACCEPTED');
  const raw = buildITipReplyMime({ ics, from: { email: 'me@example.com', name: 'Mé' }, to: 'olga@ext.test', summary: 'Planning, Q1', partstat: 'ACCEPTED', seed: 'abc', now: new Date('2026-11-15T10:00:00Z') }).toString('utf8');
  assert.match(raw, /^From: =\?UTF-8\?B\?[^?]+\?= <me@example.com>$/m);
  assert.match(raw, /^To: olga@ext.test$/m);
  assert.match(raw, /^Subject: Accepted: Planning, Q1$/m);
  assert.match(raw, /^Message-ID: <abc@example.com>$/m);
  assert.match(raw, /^Content-Type: text\/calendar; charset=UTF-8; method=REPLY$/m);
  assert.match(raw, /filename="invite.ics"/);
  const german = buildITipReplyMime({ ics, from: { email: 'me@example.com' }, to: 'olga@ext.test', summary: 'Planung', partstat: 'DECLINED', language: 'de' }).toString('utf8');
  assert.match(german, /^Subject: Abgesagt: Planung$/m);
  const parts = extractCalendarParts(raw);
  assert.equal(parts.length, 2);
  assert.equal(parseITipReply(parts[0]!)?.partstat, 'ACCEPTED');
  // header injection via the summary is neutralised
  const evil = buildITipReplyMime({ ics, from: { email: 'me@example.com' }, to: 'olga@ext.test', summary: 'x\r\nBcc: victim@x', partstat: 'ACCEPTED' }).toString('utf8');
  assert.ok(!/^Bcc:/m.test(evil));
});

test('instance REQUEST → REPLY carries RECURRENCE-ID; a REQUEST without ORGANIZER is refused', () => {
  const inst = RAW.replace('SEQUENCE:4', 'SEQUENCE:4\r\nRECURRENCE-ID;TZID=Europe/Berlin:20261127T100000');
  const req = findITipRequest(inst)!;
  const ics = buildITipReplyIcs(req, { email: 'me@example.com' }, 'ACCEPTED', new Date('2026-11-15T00:00:00Z'));
  assert.match(ics, /^RECURRENCE-ID:20261127T090000Z$/m);
  assert.equal(parseITipReply(ics)?.recurrenceId?.date.toISOString(), '2026-11-27T09:00:00.000Z');
  assert.equal(findITipRequest(RAW.replace('ORGANIZER;CN=Olga:mailto:olga@ext.test\r\n', '')), null);
});

// ─── Audit F2: calendar boundaries in linear time, part size capped ─────────

const elapsed = (fn: () => unknown): number => {
  const started = performance.now();
  fn();
  return performance.now() - started;
};
const FIVE_MB = 5 * 1024 * 1024;

test('F2: 5 MB of BEGIN:VCALENDAR without END is handled in < 50 ms on every entry point', async () => {
  const { findVCalendar } = await import('./itip-inbound.js');
  const flood = 'BEGIN:VCALENDAR\r\n'.repeat(Math.ceil(FIVE_MB / 17));
  const legacy = `From: x@ext.test\r\n\r\n${flood}`;
  const typed = `From: x@ext.test\r\nContent-Type: text/calendar; method=REPLY\r\n\r\n${flood}`;
  for (const [name, fn] of [
    ['findVCalendar', () => findVCalendar(flood)],
    ['parseITipReply', () => parseITipReply(flood)],
    ['extractCalendarParts (legacy inline)', () => extractCalendarParts(legacy)],
    ['findITipRequest', () => findITipRequest(typed)],
  ] as const) {
    let result: unknown;
    const ms = elapsed(() => { result = fn(); });
    assert.ok(ms < 50, `${name}: ${ms} ms`);
    assert.ok(result === null || (Array.isArray(result) && result.length === 0), name);
  }
});

test('F2: findVCalendar returns the first complete span (case-insensitive); oversized calendar parts are ignored', async () => {
  const { findVCalendar, MAX_CALENDAR_PART_CHARS } = await import('./itip-inbound.js');
  assert.equal(findVCalendar('x begin:vcalendar\r\nA\r\nend:vcalendar y END:VCALENDAR'), 'begin:vcalendar\r\nA\r\nend:vcalendar');
  assert.equal(findVCalendar('BEGIN:VCALENDAR\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR'), 'BEGIN:VCALENDAR\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR');
  assert.equal(findVCalendar('END:VCALENDAR BEGIN:VCALENDAR'), null);
  assert.equal(findVCalendar('no calendar'), null);
  // called twice: the shared /g regex must not keep state between calls
  assert.equal(findVCalendar(ICS), findVCalendar(ICS));

  assert.equal(extractCalendarParts(RAW).length, 1);
  const padded = ICS.replace('SUMMARY:', `X-PAD:${'a'.repeat(MAX_CALENDAR_PART_CHARS)}\r\nSUMMARY:`);
  assert.deepEqual(extractCalendarParts(`From: olga@ext.test\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\n${padded}`), []);
  assert.deepEqual(extractCalendarParts(`From: olga@ext.test\r\n\r\n${padded}`), []);
});

test('12.8: only the parts between the delimiters count: nothing before the first, behind the closing one or behind a look-alike', () => {
  const cal = `Content-Type: text/calendar; method=REQUEST\r\n\r\n${ICS}`;
  const other = cal.replace('SUMMARY:', 'SUMMARY:EVIL ');
  const mail = (lines: string[], type = 'multipart/mixed; boundary="B1"') => [`From: olga@ext.test`, `Content-Type: ${type}`, '', ...lines, ''].join('\r\n');
  const one = extractCalendarParts(mail(['--B1', cal, '--B1--']));
  assert.equal(one.length, 1);
  for (const [name, raw] of Object.entries({
    epilogue: mail(['--B1', cal, '--B1--', other]),
    'delimiter in the epilogue': mail(['--B1', cal, '--B1--', '--B1', other]),
    preamble: mail([other, '--B1', cal, '--B1--']),
    'text before the delimiter': mail([`x --B1\r\n${other}`, '--B1', cal, '--B1--']),
    'another parameter that ends like boundary': mail(['--A1', other, '--B1', cal, '--B1--'], 'multipart/mixed; xboundary="A1"; boundary="B1"'),
    'boundary without quotes, LF line ends': mail(['--B1', cal, '--B1--', other], 'multipart/mixed; boundary=B1').replace(/\r\n/g, '\n'),
  })) {
    assert.deepEqual(extractCalendarParts(raw).map((p) => p.replace(/\r/g, '')), one.map((p) => p.replace(/\r/g, '')), name);
  }
});
