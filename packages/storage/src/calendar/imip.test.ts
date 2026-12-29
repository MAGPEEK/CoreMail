/**
 * 9.4 review: iMIP for one occurrence of a series — RECURRENCE-ID in the form of
 * DTSTART (DATE for all-day series, UTC date-time otherwise), EXDATE lines; invitation
 * times in the mail text; recipients counted against the send rate.
 * Run: node --import tsx --import ./src/test-support/realtime-off.ts --test src/calendar/imip.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
// imip.js imports the send-rate module (Prisma): a fake client, never a real connection
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined, queueSettings: { findUnique: async () => null } };

import type { EventData } from './imip.js';
// imip.js pulls in @coremail/core, which validates the env at import time
const {
  buildCancelIcs, buildRequestIcs, recurrenceLines, formatInvitationTime, formatInvitationRange, invitationRecipientCount, enqueueInvitation,
} = await import('./imip.js');

const unfold = (ics: string): string => ics.replace(/\r?\n[ \t]/g, '');

const base: EventData = {
  uid: 'series@example.com', sequence: 2, summary: 'Teamtag',
  dtStart: new Date('2026-11-20T00:00:00Z'), dtEnd: new Date('2026-11-21T00:00:00Z'),
  organizer: { email: 'alice@example.com' }, attendees: [{ email: 'bob@example.com' }], publicHostname: 'mail.example.com',
};

test('all-day occurrence: RECURRENCE-ID;VALUE=DATE, no date-time, DTSTART stays a date', () => {
  for (const ics of [
    buildRequestIcs({ ...base, allDay: true, rrule: 'FREQ=WEEKLY', recurrenceId: new Date('2026-11-20T00:00:00Z') }),
    buildCancelIcs({ ...base, allDay: true, rrule: 'FREQ=WEEKLY', recurrenceId: new Date('2026-11-20T00:00:00Z') }),
  ]) {
    const text = unfold(ics);
    assert.match(text, /\r\nRECURRENCE-ID;VALUE=DATE:20261120\r\nEND:VEVENT/);
    assert.equal((text.match(/^RECURRENCE-ID/gm) ?? []).length, 1);
    assert.doesNotMatch(text, /RECURRENCE-ID[^\r\n]*T\d{6}/);
    assert.match(text, /DTSTART;VALUE=DATE:20261120/);
    assert.doesNotMatch(text, /^RRULE/m, 'an occurrence carries no RRULE');
  }
});

test('timed occurrence: RECURRENCE-ID as UTC date-time', () => {
  const text = unfold(buildRequestIcs({
    ...base, dtStart: new Date('2026-11-20T09:00:00Z'), dtEnd: new Date('2026-11-20T10:00:00Z'),
    rrule: 'FREQ=WEEKLY', recurrenceId: new Date('2026-11-20T09:00:00Z'),
  }));
  assert.match(text, /^RECURRENCE-ID:20261120T090000Z$/m);
  assert.doesNotMatch(text, /VALUE=DATE/);
});

test('recurrenceLines: EXDATE as dates for all-day series, UTC otherwise', () => {
  const ex = [new Date('2026-11-27T00:00:00Z')];
  assert.equal(recurrenceLines({ rrule: 'FREQ=WEEKLY', exdates: ex, allDay: true }), 'RRULE:FREQ=WEEKLY\nEXDATE;VALUE=DATE:20261127');
  assert.equal(recurrenceLines({ rrule: 'RRULE:FREQ=WEEKLY', exdates: ex }), 'RRULE:FREQ=WEEKLY\nEXDATE:20261127T000000Z');
});

test('formatInvitationTime: organizer zone for timed events, date only for all-day', () => {
  const d = new Date('2026-03-10T08:00:00Z');
  assert.match(formatInvitationTime(d, false, 'Europe/Berlin'), /09:00/);
  assert.match(formatInvitationTime(d, false, 'America/New_York'), /04:00/);
  const allDay = formatInvitationTime(new Date('2026-03-10T00:00:00Z'), true, 'America/New_York');
  assert.match(allDay, /10\. März 2026/);
  assert.doesNotMatch(allDay, /:/);
});

test('formatInvitationRange: all-day end is exclusive (one day shown once)', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
  const one = formatInvitationRange({ dtStart: day('2026-03-10'), dtEnd: day('2026-03-11'), allDay: true });
  assert.match(one, /10\. März 2026/);
  assert.doesNotMatch(one, /–|11\. März/);
  const three = formatInvitationRange({ dtStart: day('2026-03-10'), dtEnd: day('2026-03-13'), allDay: true });
  assert.match(three, /10\. März 2026 – .*12\. März 2026/);
  const timed = formatInvitationRange({ dtStart: new Date('2026-03-10T08:00:00Z'), dtEnd: new Date('2026-03-10T09:00:00Z'), allDay: false, timeZone: 'Europe/Berlin' });
  assert.match(timed, /09:00.*– .*10:00/);
});

test('12.7.1: invitations and cancellations are queued as mail of the organizer\'s calendar; a cancellation names every attendee', async () => {
  const jobs: Array<Record<string, unknown>> = [];
  const queue = { add: async (_name: string, data: Record<string, unknown>) => { jobs.push(data); return {}; } };
  const ev = { ...base, attendees: [{ email: 'bob@example.com' }, { email: 'carl@ext.test' }] };
  for (const method of ['REQUEST', 'CANCEL'] as const) await enqueueInvitation({ queue, trackingId: method, ev, method } as unknown as Parameters<typeof enqueueInvitation>[0]);
  assert.deepEqual(jobs.map((j) => [j['calendarOrganizer'], j['from'], j['to']]), Array(2).fill([true, 'alice@example.com', ['bob@example.com', 'carl@ext.test']]));
  const cancel = unfold(buildCancelIcs(ev));
  assert.match(cancel, /ATTENDEE[^\r\n]*bob@example\.com/i);
  assert.match(cancel, /ATTENDEE[^\r\n]*carl@ext\.test/i);
});

test('invitationRecipientCount: only attendee entries with an address count', () => {
  assert.equal(invitationRecipientCount([{ email: 'a@x.test' }, { email: 'no-at' }, { cn: 'x' }, null, 'b@x.test', { email: 'c@x.test' }]), 2);
  assert.equal(invitationRecipientCount(null), 0);
});
