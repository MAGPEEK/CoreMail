import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deletePath, eventMenuEntries } from './calendarEventMenu.ts';

test('single event: open, then delete after a divider', () => {
  const e = eventMenuEntries({ id: 'ev1', recurrenceId: null, readOnly: false })!;
  assert.deepEqual(e.map((x) => `${x.action.kind}:${x.action.scope}`), ['open:event', 'delete:event']);
  assert.deepEqual(e.map((x) => x.separatorBefore), [false, true]);
  assert.ok(e.every((x) => !x.disabled));
});

test('occurrence of a series: this occurrence and the whole series for open and delete', () => {
  const e = eventMenuEntries({ id: 'ev1', recurrenceId: '2026-12-21T09:00:00.000Z', readOnly: false })!;
  assert.deepEqual(e.map((x) => `${x.action.kind}:${x.action.scope}`),
    ['open:occurrence', 'open:series', 'delete:occurrence', 'delete:series']);
  assert.deepEqual(e.map((x) => x.separatorBefore), [false, false, true, false]);
});

test('read-only calendar: delete entries disabled, open stays', () => {
  const e = eventMenuEntries({ id: 'ev1', recurrenceId: null, readOnly: true })!;
  assert.equal(e[0]!.disabled, false);
  assert.equal(e[1]!.disabled, true);
});

test('tasks in the calendar get no menu', () => {
  assert.equal(eventMenuEntries({ id: 'task-1', recurrenceId: null, readOnly: false }), null);
});

test('delete path: an occurrence carries its original start, the series and a single event do not', () => {
  const r = '2026-12-21T09:00:00.000Z';
  assert.equal(deletePath('ev1', 'occurrence', r), `/calendar/events/ev1?occurrence=${encodeURIComponent(r)}`);
  assert.equal(deletePath('ev1', 'series', r), '/calendar/events/ev1');
  assert.equal(deletePath('ev1', 'event', null), '/calendar/events/ev1');
});
