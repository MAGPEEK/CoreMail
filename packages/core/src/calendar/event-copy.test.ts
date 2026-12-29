/**
 * 12.8.0: CATEGORIES (private to the owner) and the copy of an event that is saved or forwarded.
 * Run: node --import tsx --test src/calendar/event-copy.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { granteeView, parseCalendarObject } from './ical.js';
import { eventCopyIcs, upsertOccurrence, withKnownDescriptionHtml } from './exceptions.js';

const event = (extra: string[] = []) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:Privat', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:u-1@ex.com',
  'DTSTAMP:20270101T090000Z', 'DTSTART:20270111T100000Z', 'DTEND:20270111T103000Z', 'SUMMARY:Jour fixe', 'DESCRIPTION:Text',
  'X-ALT-DESC;FMTTYPE=text/html:<a href="https://ex.com/me">Text</a>', 'CATEGORIES:Team\\, intern,Kunde', 'CATEGORIES:kunde, Reise ',
  'X-COREMAIL-REQUEST-DTSTAMP:20270101T090000Z', 'ORGANIZER:mailto:olga@ex.com', 'ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@ex.com', ...extra,
  'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');

test('categories: escaped commas, several properties, no duplicates; never shown to a grantee', () => {
  assert.deepEqual(parseCalendarObject(event())!.main.categories, ['Team, intern', 'Kunde', 'Reise']);
  const view = granteeView(event(), 'PUBLIC', false)!;
  assert.doesNotMatch(view.data, /CATEGORIES/);
  assert.equal(view.masked, false);
  assert.match(granteeView(event(), 'PUBLIC', true)!.data, /CATEGORIES/);
});

test('CalDAV: a grantee neither removes nor replaces the owner\'s categories', () => {
  const seen = granteeView(event(), 'PUBLIC', false)!.data.replace('SUMMARY:Jour fixe', 'SUMMARY:Neu');
  const kept = parseCalendarObject(withKnownDescriptionHtml(event(), seen, true))!.main;
  assert.deepEqual([kept.summary, kept.categories], ['Neu', ['Team, intern', 'Kunde', 'Reise']]);
  const own = seen.replace('SUMMARY:Neu', 'SUMMARY:Neu\r\nCATEGORIES:Fremd');
  assert.deepEqual(parseCalendarObject(withKnownDescriptionHtml(event(), own, true))!.main.categories, ['Team, intern', 'Kunde', 'Reise']);
  assert.deepEqual(parseCalendarObject(withKnownDescriptionHtml(granteeView(event(), 'PUBLIC', false)!.data, own, true))!.main.categories, []);
  assert.deepEqual(parseCalendarObject(withKnownDescriptionHtml(event(), own))!.main.categories, ['Fremd'], 'the owner may');
  // a folded name, and an event the stored object has no counterpart of
  const bare = granteeView(event(), 'PUBLIC', false)!.data;
  assert.deepEqual(parseCalendarObject(withKnownDescriptionHtml(bare, bare.replace('SUMMARY:', 'CATEG\r\n ORIES:Fremd\r\nSUMMARY:'), true))!.main.categories, []);
  const single = event().replace('SUMMARY:', 'RECURRENCE-ID:20270111T100000Z\r\nSUMMARY:');
  assert.deepEqual(parseCalendarObject(withKnownDescriptionHtml(single, event(), true))!.main.categories, []);
});

test('copy: a published event nobody can answer, without anything private or internal', () => {
  const copy = eventCopyIcs(event())!;
  assert.doesNotMatch(copy, /ATTENDEE|CATEGORIES|VALARM|\bX-|METHOD:REQUEST/);
  assert.match(copy, /METHOD:PUBLISH/);
  assert.match(copy, /UID:u-1@ex\.com[\s\S]*SUMMARY:Jour fixe[\s\S]*DESCRIPTION:Text[\s\S]*ORGANIZER:mailto:olga@ex\.com/);
  assert.doesNotMatch(eventCopyIcs(event().replace(/ORGANIZER.*\r\n/, ''))!, /METHOD/);
  assert.equal(eventCopyIcs('kaputt'), null);
});

test('copy of a series, or of one date as a single event with its own identity', () => {
  const at = new Date('2027-01-18T10:00:00Z');
  const series = upsertOccurrence(event(['RRULE:FREQ=WEEKLY;COUNT=4']), at, { summary: 'Verlegt', start: new Date('2027-01-18T12:00:00Z'), end: new Date('2027-01-18T12:30:00Z') })!;
  assert.equal(eventCopyIcs(series)!.match(/BEGIN:VEVENT/g)!.length, 2);
  const one = eventCopyIcs(series, at)!;
  assert.doesNotMatch(one, /RRULE|RECURRENCE-ID|ATTENDEE|\bX-/);
  const { main, overrides } = parseCalendarObject(one)!;
  assert.deepEqual([main.uid, main.summary, main.start.toISOString(), overrides.length], ['20270118T100000Z-u-1@ex.com', 'Verlegt', '2027-01-18T12:00:00.000Z', 0]);
  assert.equal(parseCalendarObject(eventCopyIcs(series, new Date('2027-01-25T10:00:00Z'))!)!.main.summary, 'Jour fixe', 'an unchanged date');
  assert.equal(eventCopyIcs(series, new Date('2027-01-19T10:00:00Z')), null);
});
