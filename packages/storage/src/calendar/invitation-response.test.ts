/** 12.7.0: how an invitation relates to what the calendar holds. Run: npm test (storage) */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const { compareInvitation } = await import('./invitation-response.js');
const { calendarObjectForInvitee, findITipRequest } = await import('../itip-reply.js');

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

test('a crafted time zone with thousands of dates is not read', () => {
  const dates = (n: number) => Array.from({ length: n }, (_, i) => `2027${String(1 + (i % 12)).padStart(2, '0')}01T${String(i % 240000).padStart(6, '0')}`).join(',');
  const mail = (n: number) => ['Content-Type: text/calendar; method=REQUEST', '', 'BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VTIMEZONE', 'TZID:own', 'BEGIN:STANDARD',
    'DTSTART:20200101T000000', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0100', `RDATE:${dates(n)}`, 'END:STANDARD', 'END:VTIMEZONE', 'BEGIN:VEVENT', 'UID:u1',
    'DTSTART;TZID=own:20270111T100000', 'RRULE:FREQ=DAILY;COUNT=9', `EXDATE;TZID=own:${dates(n)}`, 'ORGANIZER:mailto:olga@ext.test', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  assert.ok(findITipRequest(mail(100)));
  const t0 = performance.now();
  assert.equal(findITipRequest(mail(12_000)), null);
  assert.ok(performance.now() - t0 < 1000);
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
