import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deleteAlreadyDone, deleteConfirmKeys } from './calendarDelete.ts';

test('a 404 on delete counts as done, other errors do not', () => {
  assert.equal(deleteAlreadyDone(Object.assign(new Error('Event not found'), { status: 404 })), true);
  assert.equal(deleteAlreadyDone(Object.assign(new Error('x'), { status: 403 })), false);
  assert.equal(deleteAlreadyDone(new Error('network')), false);
  assert.equal(deleteAlreadyDone(null), false);
});

test('12.7.1: the confirmation names who hears of the deletion', () => {
  assert.deepEqual(deleteConfirmKeys('event', null), ['confirm_event_delete_body']);
  assert.deepEqual(deleteConfirmKeys('series', undefined), ['cal_series_delete_body']);
  assert.deepEqual(deleteConfirmKeys('series', 'attendees'), ['confirm_event_delete_attendees']);
  assert.deepEqual(deleteConfirmKeys('event', 'organizer'), ['confirm_event_delete_body', 'confirm_event_delete_organizer']);
  assert.deepEqual(deleteConfirmKeys('occurrence', 'organizer'), ['confirm_occurrence_delete_body', 'confirm_event_delete_organizer']);
});
