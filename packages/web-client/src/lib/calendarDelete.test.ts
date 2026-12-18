import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deleteAlreadyDone } from './calendarDelete.ts';

test('a 404 on delete counts as done, other errors do not', () => {
  assert.equal(deleteAlreadyDone(Object.assign(new Error('Event not found'), { status: 404 })), true);
  assert.equal(deleteAlreadyDone(Object.assign(new Error('x'), { status: 403 })), false);
  assert.equal(deleteAlreadyDone(new Error('network')), false);
  assert.equal(deleteAlreadyDone(null), false);
});
