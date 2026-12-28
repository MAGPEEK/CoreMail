import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayAndTime, deliveredKey, retrySteps, shortReason, stateQuery, visibleFilters } from './queueView.ts';

const counts = { waiting: 1, active: 0, retry: 1, scheduled: 0, failed: 2, completed: 7 };

test('filters: empty ones are hidden, the selected one stays; "moving" is waiting and active', () => {
  assert.deepEqual(visibleFilters(counts, 'all'), [
    { id: 'all', count: 4 }, { id: 'moving', count: 1 }, { id: 'retry', count: 1 }, { id: 'failed', count: 2 },
  ]);
  assert.deepEqual(visibleFilters(counts, 'scheduled').find((f) => f.id === 'scheduled'), { id: 'scheduled', count: 0 });
  assert.equal(stateQuery('moving'), 'waiting,active');
});

test('the short reason is the first non-empty line, truncated', () => {
  assert.equal(shortReason('\n  550 User unknown \nat relay.ts'), '550 User unknown');
  assert.equal(shortReason('x'.repeat(20), 10), `${'x'.repeat(9)}…`);
  assert.equal(shortReason(undefined), '');
});

test('times are named relative to today, otherwise dated', () => {
  const words = { today: 'heute', tomorrow: 'morgen', yesterday: 'gestern' };
  const now = new Date(2026, 11, 28, 12);
  assert.deepEqual(dayAndTime(new Date(2026, 11, 29, 8).toISOString(), 'de-DE', words, now), { day: 'morgen', time: '08:00', today: false });
  assert.equal(dayAndTime(new Date(2027, 0, 2, 8).toISOString(), 'de-DE', words, now).day, '02.01.2027');
});

test('the delivered figure says when the count is capped; the retry steps never undercut the base delay', () => {
  assert.equal(deliveredKey(24, false), 'queg_delivered');
  assert.equal(deliveredKey(1, true), 'queg_delivered_capped_hour');
  assert.deepEqual(retrySteps(600), { first: [600, 600, 900], every: 1800 });
  assert.equal(retrySteps(3600).every, 3600);
});
