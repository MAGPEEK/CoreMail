import { test } from 'node:test';
import assert from 'node:assert/strict';
import { droppedEventBody } from './calendarPrefs.ts';

test('droppedEventBody: all-day dates, timed offsets, default length when the drop has no end', () => {
  assert.deepEqual(droppedEventBody({ allDay: true, startStr: '2026-03-02', endStr: '2026-03-04' }, 30),
    { allDay: true, dtStart: '2026-03-02', dtEnd: '2026-03-04' });
  assert.deepEqual(droppedEventBody({ allDay: false, startStr: '2026-03-02T09:00:00+01:00', endStr: '2026-03-02T10:30:00+01:00' }, 30),
    { allDay: false, dtStart: '2026-03-02T09:00:00+01:00', dtEnd: '2026-03-02T10:30:00+01:00' });
  // all-day event dragged into the time grid: no end → default length, never zero
  assert.deepEqual(droppedEventBody({ allDay: false, startStr: '2026-03-02T09:00:00+01:00', endStr: '' }, 45),
    { allDay: false, dtStart: '2026-03-02T09:00:00+01:00', dtEnd: '2026-03-02T08:45:00.000Z' });
});
