/**
 * 10.13.1: the MFA sign-in step — error codes after which the challenge is gone and
 * the user must start again with the password (too many wrong codes, or the
 * 10-minute challenge expired). Pure helper so node:test can load it.
 */
export function mfaChallengeGone(code: string | undefined): boolean {
  return code === 'MFA_CHALLENGE_EXHAUSTED' || code === 'MFA_CHALLENGE_EXPIRED';
}
