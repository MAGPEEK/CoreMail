import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idleRemainingMs } from './inactivity.ts';

test('idleRemainingMs: input in another tab keeps this one signed in; broken or future values do not', () => {
  const now = 1_000_000;
  const limit = 60_000;
  assert.equal(idleRemainingMs(now - 60_000, null, limit, now), 0, 'only this tab');
  assert.equal(idleRemainingMs(now - 60_000, String(now - 10_000), limit, now), 50_000, 'another tab was used later');
  assert.equal(idleRemainingMs(now - 5_000, String(now - 90_000), limit, now), 55_000, 'an old stored time (yesterday) does not count');
  assert.equal(idleRemainingMs(now - 60_000, 'abc', limit, now), 0);
  assert.equal(idleRemainingMs(now - 60_000, String(now + 9_999_999), limit, now), 60_000, 'clamped to now');
  assert.equal(idleRemainingMs(now + 9_999_999, null, limit, now), 60_000, 'this tab as well, after the clock was set back');
});
