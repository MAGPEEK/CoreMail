import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropKeyOf, exceedsThreshold } from './usePointerDrag.ts';

test('exceedsThreshold: a click is not a drag', () => {
  assert.equal(exceedsThreshold(1, 1), false);
  assert.equal(exceedsThreshold(3, 3), true);
  assert.equal(exceedsThreshold(0, -4), true);
});

test('dropKeyOf reads the closest data-drop-key', () => {
  const target = { getAttribute: (n: string) => (n === 'data-drop-key' ? 'kpi-users' : null) };
  assert.equal(dropKeyOf({ closest: (s) => (s === '[data-drop-key]' ? target : null) }), 'kpi-users');
  assert.equal(dropKeyOf({ closest: () => null }), null);
  assert.equal(dropKeyOf(null), null);
});
