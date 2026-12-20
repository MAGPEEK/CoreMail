import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuickAdd } from './taskQuickAdd.ts';

// Sunday 2026-12-20, 11:00 in Berlin
const ctx = { now: new Date('2026-12-20T10:00:00Z'), timeZone: 'Europe/Berlin', listNames: ['Arbeit', 'Arbeit privat', 'Haushalt'] };
const day = (d: string) => `${d}T00:00:00.000Z`;

test('plain text stays a subject', () => {
  assert.deepEqual(parseQuickAdd('Milch kaufen', ctx), { subject: 'Milch kaufen' });
});

test('German relative days', () => {
  assert.deepEqual(parseQuickAdd('Müll raus heute', ctx), { subject: 'Müll raus', dueDate: day('2026-12-20') });
  assert.deepEqual(parseQuickAdd('Anruf morgen', ctx), { subject: 'Anruf', dueDate: day('2026-12-21') });
  assert.deepEqual(parseQuickAdd('übermorgen Steuer', ctx), { subject: 'Steuer', dueDate: day('2026-12-22') });
});

test('English relative days', () => {
  assert.equal(parseQuickAdd('call Ann tomorrow', ctx).dueDate, day('2026-12-21'));
  assert.equal(parseQuickAdd('pay rent today', ctx).dueDate, day('2026-12-20'));
  assert.equal(parseQuickAdd('tax day after tomorrow', ctx).dueDate, day('2026-12-22'));
});

test('weekday names: next occurrence, never today', () => {
  assert.equal(parseQuickAdd('Zahnarzt am Montag', ctx).dueDate, day('2026-12-21'));
  assert.equal(parseQuickAdd('Zahnarzt am Montag', ctx).subject, 'Zahnarzt');
  assert.equal(parseQuickAdd('report on friday', ctx).dueDate, day('2026-12-25'));
  assert.equal(parseQuickAdd('Sonntag aufräumen', ctx).dueDate, day('2026-12-27'));
});

test('calendar dates: with and without year, past day without year goes to next year', () => {
  assert.deepEqual(parseQuickAdd('Geschenke 24.12.', ctx), { subject: 'Geschenke', dueDate: day('2026-12-24') });
  assert.equal(parseQuickAdd('Urlaub 03.01.2027', ctx).dueDate, day('2027-01-03'));
  assert.equal(parseQuickAdd('Rechnung 01.12.', ctx).dueDate, day('2027-12-01'));
  assert.equal(parseQuickAdd('x 2026-12-30', ctx).dueDate, day('2026-12-30'));
  assert.equal(parseQuickAdd('Fehler 31.02.', ctx).dueDate, undefined, 'invalid day is not a date');
});

test('times become the reminder (Berlin is UTC+1 in winter)', () => {
  assert.equal(parseQuickAdd('Anruf morgen 9 Uhr', ctx).reminder, '2026-12-21T08:00:00.000Z');
  assert.equal(parseQuickAdd('Anruf morgen um 9:30', ctx).reminder, '2026-12-21T08:30:00.000Z');
  assert.equal(parseQuickAdd('Anruf morgen 14h', ctx).reminder, '2026-12-21T13:00:00.000Z');
  assert.equal(parseQuickAdd('call tomorrow at 9am', ctx).reminder, '2026-12-21T08:00:00.000Z');
  assert.equal(parseQuickAdd('call tomorrow 5:15pm', ctx).reminder, '2026-12-21T16:15:00.000Z');
  assert.equal(parseQuickAdd('Anruf morgen um 9 Uhr', ctx).subject, 'Anruf');
});

test('a time alone means today when ahead, else tomorrow', () => {
  assert.deepEqual(parseQuickAdd('Tee 14:00', ctx), { subject: 'Tee', dueDate: day('2026-12-20'), reminder: '2026-12-20T13:00:00.000Z' });
  assert.equal(parseQuickAdd('Tee 9 Uhr', ctx).dueDate, day('2026-12-21'));
});

test('repeat rules', () => {
  assert.deepEqual(parseQuickAdd('Bericht jeden Montag', ctx), { subject: 'Bericht', dueDate: day('2026-12-21'), rrule: 'FREQ=WEEKLY;BYDAY=MO' });
  assert.equal(parseQuickAdd('report every sunday', ctx).dueDate, day('2026-12-20'), 'a repeat day counts today');
  assert.deepEqual(parseQuickAdd('Vitamine täglich', ctx), { subject: 'Vitamine', dueDate: day('2026-12-20'), rrule: 'FREQ=DAILY' });
  assert.equal(parseQuickAdd('stretch daily', ctx).rrule, 'FREQ=DAILY');
  assert.equal(parseQuickAdd('Putzen wöchentlich', ctx).rrule, 'FREQ=WEEKLY;BYDAY=SU');
  assert.equal(parseQuickAdd('Miete monatlich 01.01.', ctx).rrule, 'FREQ=MONTHLY;BYMONTHDAY=1');
  assert.equal(parseQuickAdd('Geburtstag jährlich 24.12.', ctx).rrule, 'FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=24');
});

test('! sets high priority; a lone ! inside a word does not', () => {
  assert.deepEqual(parseQuickAdd('Angebot ! morgen', ctx), { subject: 'Angebot', priority: 'HIGH', dueDate: day('2026-12-21') });
  assert.equal(parseQuickAdd('Hallo!', ctx).priority, undefined);
});

test('#list: case-insensitive, longest name wins, unknown stays in the title', () => {
  assert.deepEqual(parseQuickAdd('Spülmaschine #haushalt', ctx), { subject: 'Spülmaschine', listName: 'Haushalt' });
  assert.equal(parseQuickAdd('Steuer #Arbeit privat', ctx).listName, 'Arbeit privat');
  assert.deepEqual(parseQuickAdd('Idee #Urlaub', ctx), { subject: 'Idee #Urlaub' });
});

test('everything combined', () => {
  assert.deepEqual(parseQuickAdd('Bericht senden ! #Arbeit am Freitag um 9 Uhr', ctx), {
    subject: 'Bericht senden', priority: 'HIGH', listName: 'Arbeit', dueDate: day('2026-12-25'), reminder: '2026-12-25T08:00:00.000Z',
  });
});

test('only recognised words: the text stays the title', () => {
  assert.deepEqual(parseQuickAdd('morgen', ctx), { subject: 'morgen' });
  assert.deepEqual(parseQuickAdd('  ', ctx), { subject: '' });
});
