/** 12.7.0: how an invitation relates to what the calendar holds. Run: npm test (storage) */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const { compareInvitation } = await import('./invitation-response.js');
const { calendarObjectForInvitee, findITipRequest, withRequestStamp } = await import('../itip-reply.js');

const { upsertOccurrence } = await import('@coremail/core/calendar-exceptions');

const ME = 'me@example.com';
function request(o: { seq?: number; day?: string; hour?: string; stamp?: string; rrule?: boolean; rid?: string } = {}) {
  const day = o.day ?? '20270111';
  return findITipRequest(['Content-Type: text/calendar; method=REQUEST', '', 'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:u1',
    `DTSTAMP:${o.stamp ?? '20260101T090000Z'}`, `SEQUENCE:${o.seq ?? 0}`, `DTSTART:${day}T${o.hour ?? '10'}0000Z`, `DTEND:${day}T${o.hour ?? '10'}3000Z`, 'SUMMARY:Jour fixe',
    ...(o.rrule ? ['RRULE:FREQ=WEEKLY;COUNT=5'] : []), ...(o.rid ? [`RECURRENCE-ID:${o.rid}`] : []),
    'ORGANIZER:mailto:olga@ext.test', `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'))!;
}
const accepted = (r = request()) => calendarObjectForInvitee(r, ME, 'ACCEPTED');

test('the version already answered: only the answer changes and it is known', () => {
  assert.deepEqual(compareInvitation(request(), accepted(), ME), { problem: null, answer: 'ACCEPTED', change: 'answer-only' });
  // the copy's own SEQUENCE grew without other times: still the same meeting
  assert.equal(compareInvitation(request(), accepted(request({ seq: 2 })), ME).change, 'answer-only');
});

test('an update replaces the stored version and needs a new answer', () => {
  const none = { problem: null, answer: null, change: 'replace' };
  assert.deepEqual(compareInvitation(request({ seq: 1, hour: '12' }), accepted(), ME), none);
  assert.deepEqual(compareInvitation(request({ hour: '12' }), accepted(), ME), none);
  // text-only update (same SEQUENCE, sent before the first mail was answered), e.g. another room
  assert.deepEqual(compareInvitation(request({ stamp: '20260101T093000Z' }), accepted(), ME), none);
});

test('an old invitation never overwrites newer times', () => {
  assert.equal(compareInvitation(request({ hour: '12' }), accepted(request({ seq: 1 })), ME).problem, 'outdated');
  // same SEQUENCE: the time of the request decides, not the time of the answer
  assert.equal(compareInvitation(request({ hour: '12' }), accepted(request({ stamp: '20260101T093000Z' })), ME).problem, 'outdated');
});

test('a crafted time zone is not read, whatever its spelling; a normal one is', () => {
  const dates = (n: number) => Array.from({ length: n }, (_, i) => `2027${String(1 + (i % 12)).padStart(2, '0')}01T${String(i % 240000).padStart(6, '0')}`).join(',');
  const mail = (zone: string, exdate: string) => ['Content-Type: text/calendar; method=REQUEST', '', 'BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VTIMEZONE', 'TZID:own', 'BEGIN:STANDARD',
    'DTSTART:20200101T000000', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0100', zone, 'END:STANDARD', 'END:VTIMEZONE', 'BEGIN:VEVENT', 'UID:u1',
    'DTSTART;TZID=own:20270111T100000', 'RRULE:FREQ=DAILY;COUNT=9', exdate, 'ORGANIZER:mailto:olga@ext.test', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  assert.ok(findITipRequest(mail(`RDATE:${dates(20)}`, `EXDATE;TZID=own:${dates(400)}`)));
  const many = dates(4000);
  const t0 = performance.now();
  for (const [zone, exdate] of [
    [`RDATE:${many}`, `EXDATE;TZID=own:${many}`],
    [`RRULE:FREQ=YEARLY${';'.repeat(400_000)}`, `EXDATE;TZID=own:${dates(900)}`],
    [`RDATE:\r\n\r\n ${many}`, `EXDATE;TZID=own:\r\n\r\n ${many}`],
    [`RDATE:\r ${many}`, `EXDATE;TZID=own:\r ${many}`],
    [`\u00a0RDATE:${many}`, `\u00a0EXDATE;TZID=own:${many}`],
    [`RDATE:\u2028${many}`, `EXDATE;TZID=own:\u2028${many}`],
  ] as const) findITipRequest(mail(zone, exdate));
  const part = mail(`RDATE:${dates(40)}`, `EXDATE;TZID=own:${dates(900)}`).replace(/ORGANIZER.*\r\n/, '');
  findITipRequest(['Content-Type: multipart/mixed; boundary=b', '', ...Array.from({ length: 60 }, () => `--b\r\n${part}`), '--b--', ''].join('\r\n'));
  assert.equal(findITipRequest(mail('', `EXDATE;TZID=W. Europe Standard Time:${dates(30_000)}`)), null);
  assert.ok(performance.now() - t0 < 2000, `${performance.now() - t0} ms`);
});

test('an older mail never moves a changed occurrence back (same SEQUENCE)', () => {
  const at = (hour: string, stamp: string) => request({ day: '20270118', rid: '20270118T100000Z', hour, stamp });
  const newer = at('15', '20260101T100000Z');
  const id = newer.event.recurrenceId!.date;
  const series = accepted(request({ rrule: true }));
  const stored = withRequestStamp(upsertOccurrence(series, id, { start: newer.event.start, end: newer.event.end, sequence: 0 })!, newer.vcal, id);
  assert.equal(compareInvitation(at('12', '20260101T093000Z'), stored, ME).problem, 'outdated');
  assert.equal(compareInvitation(at('16', '20260101T110000Z'), stored, ME).problem, null);
  // same times: an older mail only changes the answer, a newer one brings its texts
  assert.equal(compareInvitation(at('15', '20260101T093000Z'), stored, ME).change, 'occurrence-answer');
  assert.equal(compareInvitation(at('15', '20260101T110000Z'), stored, ME).change, 'occurrence');
});

test('one occurrence changes only itself; without its series it is refused', () => {
  const one = request({ seq: 1, day: '20270119', rid: '20270118T100000Z' });
  assert.deepEqual(compareInvitation(one, accepted(request({ rrule: true })), ME), { problem: null, answer: null, change: 'occurrence' });
  assert.equal(compareInvitation(one, accepted(), ME).problem, 'single-occurrence');
  assert.equal(compareInvitation(request({ rid: '20270120T100000Z' }), accepted(request({ rrule: true })), ME).problem, 'single-occurrence');
  // the occurrence alone is in the calendar
  assert.equal(compareInvitation(one, accepted(one), ME).answer, 'ACCEPTED');
  // its series replaces it
  assert.equal(compareInvitation(request({ rrule: true }), accepted(one), ME).change, 'replace');
});
