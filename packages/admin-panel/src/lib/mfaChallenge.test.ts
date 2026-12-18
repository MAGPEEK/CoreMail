import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mfaChallengeGone } from './mfaChallenge.ts';

test('an exhausted or expired challenge sends the user back to the password step', () => {
  assert.equal(mfaChallengeGone('MFA_CHALLENGE_EXHAUSTED'), true);
  assert.equal(mfaChallengeGone('MFA_CHALLENGE_EXPIRED'), true);
});

test('a wrong code, a wait time or an unknown error keeps the MFA step', () => {
  for (const code of ['MFA_INVALID_CODE', 'LOGIN_THROTTLED', 'MFA_IP_BLOCKED', 'WEBAUTHN_UNAVAILABLE', undefined]) {
    assert.equal(mfaChallengeGone(code), false, String(code));
  }
});
