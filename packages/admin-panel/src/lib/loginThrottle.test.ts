import { test } from 'node:test';
import assert from 'node:assert/strict';
import { secondsLeft, throttleSecondsOf, throttleTextKey } from './loginThrottle.ts';

test('10.8 throttle: only LOGIN_THROTTLED errors wait, retryAfter rounded up, 1 s … 1 h', () => {
  assert.equal(throttleSecondsOf({ code: 'LOGIN_THROTTLED', retryAfterSec: 5 }), 5);
  assert.equal(throttleSecondsOf({ code: 'LOGIN_THROTTLED', retryAfterSec: 4.2 }), 5);
  assert.equal(throttleSecondsOf({ code: 'LOGIN_THROTTLED', retryAfterSec: 0 }), 1);
  assert.equal(throttleSecondsOf({ code: 'LOGIN_THROTTLED' }), 1, 'missing retryAfter → 1 s');
  assert.equal(throttleSecondsOf({ code: 'LOGIN_THROTTLED', retryAfterSec: 1e9 }), 3600);
  assert.equal(throttleSecondsOf({ code: 'ACCOUNT_LOCKED', retryAfterSec: 300 }), 0);
  assert.equal(throttleSecondsOf(new Error('x')), 0);
  assert.equal(throttleSecondsOf(null), 0);
});

test('10.8 throttle: countdown seconds and text key', () => {
  assert.equal(secondsLeft(10_000, 5_000), 5);
  assert.equal(secondsLeft(10_000, 9_001), 1);
  assert.equal(secondsLeft(10_000, 10_000), 0);
  assert.equal(secondsLeft(10_000, 12_000), 0);
  assert.equal(throttleTextKey(1), 'auth_throttled_one');
  assert.equal(throttleTextKey(5), 'auth_throttled');
});
