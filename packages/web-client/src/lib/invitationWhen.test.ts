import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invitationWhen } from './invitationWhen.ts';

const r = { language: 'de', timeZone: 'Europe/Berlin', dateFormat: 'dd.MM.yyyy', timeFormat: '24h' } as const;
test('12.7.0: time of an invitation in the user\'s zone; all-day shows the last day, not the exclusive end', () => {
  assert.equal(invitationWhen({ start: '2027-01-11T09:00:00Z', end: '2027-01-11T10:30:00Z', allDay: false }, r), '11.01.2027, 10:00 – 11:30');
  assert.equal(invitationWhen({ start: '2027-01-11T22:00:00Z', end: '2027-01-11T23:30:00Z', allDay: false }, r), '11.01.2027, 23:00 – 12.01.2027, 00:30');
  assert.equal(invitationWhen({ start: '2027-01-11T00:00:00Z', end: '2027-01-12T00:00:00Z', allDay: true }, { ...r, timeZone: 'America/New_York' }), '11.01.2027');
  assert.equal(invitationWhen({ start: '2027-01-11T00:00:00Z', end: '2027-01-14T00:00:00Z', allDay: true }, r), '11.01.2027 – 13.01.2027');
});

test('12.7.1: a cancellation may name no time', () => {
  assert.equal(invitationWhen({ start: null, end: null, allDay: false }, r), '');
});
