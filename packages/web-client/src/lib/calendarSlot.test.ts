import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onFreeSpace, rangeHolds, slotOf } from './calendarSlot.ts';

test('12.7.0: a grid cell becomes one slot or one whole day, also across midnight and month ends', () => {
  assert.deepEqual(slotOf('2027-01-11', '10:30:00', 30), { start: '2027-01-11T10:30:00', end: '2027-01-11T11:00:00', allDay: false });
  assert.deepEqual(slotOf('2027-01-31', '23:30:00', 30), { start: '2027-01-31T23:30:00', end: '2027-02-01T00:00:00', allDay: false });
  assert.deepEqual(slotOf('2027-02-28', null, 30), { start: '2027-02-28', end: '2027-03-01', allDay: true });
});

test('12.7.0: a right-click inside the marked range keeps it, the exclusive end is outside', () => {
  const timed = { startStr: '2027-01-11T10:00:00+01:00', endStr: '2027-01-11T12:00:00+01:00', allDay: false };
  assert.equal(rangeHolds(timed, slotOf('2027-01-11', '11:30:00', 30)), true);
  assert.equal(rangeHolds(timed, slotOf('2027-01-11', '12:00:00', 30)), false);
  assert.equal(rangeHolds(timed, slotOf('2027-01-11', null, 30)), false);
  const days = { startStr: '2027-01-11', endStr: '2027-01-13', allDay: true };
  assert.equal(rangeHolds(days, slotOf('2027-01-12', null, 30)), true);
  assert.equal(rangeHolds(days, slotOf('2027-01-13', null, 30)), false);
});

test('12.7.1: a double click creates an event only on free space', () => {
  const inside = (...names: string[]) => ({ closest: (s: string) => (names.some((n) => s.split(', ').includes(n)) ? {} : null) }) as unknown as Element;
  assert.equal(onFreeSpace(inside()), true);
  assert.equal(onFreeSpace(inside('td', 'div')), true);
  for (const name of ['a', '.fc-event', '.fc-more-link', '.fc-popover', '.fc-col-header']) assert.equal(onFreeSpace(inside(name)), false, name);
});
