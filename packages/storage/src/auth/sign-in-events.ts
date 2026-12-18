/**
 * 10.13: successful sign-ins for the log forwarder (category `authentication`)
 * — web/API sessions (issueSession: password, MFA, remembered device, passkey,
 * SSO) and every mail-protocol login (verifyMailCredentials). Forwarding only:
 * no database row per login (an IMAP client signs in on every connection);
 * the persisted "last sign-in" stays User.lastLoginAt (last-login.ts).
 */
import { emitLogEvent } from '../log-forwarding/index.js';

export type SignInMethod = 'password' | 'app-password' | 'passkey' | 'sso' | 'external';

export interface SignIn {
  userId: string;
  email: string;
  ip: string;
  /** web | imap | pop3 | smtp | activesync | jmap | caldav | mapi | autodiscover */
  protocol: string;
  method: SignInMethod;
  /** Web sessions: the second factor was checked (or the device remembered). */
  mfa?: boolean | undefined;
  userAgent?: string | undefined;
  /** Web sessions: webmail | bcp | admin. */
  surface?: string | undefined;
}

/** Pure: the forwarded fields of one sign-in. */
export function signInFields(s: SignIn): Record<string, unknown> {
  return {
    user: { id: s.userId, name: s.email },
    source: { ip: s.ip },
    network: { protocol: s.protocol },
    authentication: { method: s.method, ...(s.mfa !== undefined ? { mfa: s.mfa } : {}) },
    ...(s.userAgent ? { user_agent: { original: s.userAgent } } : {}),
    ...(s.surface ? { labels: { surface: s.surface } } : {}),
  };
}

/**
 * Mail-protocol sign-ins of the same user, protocol, address and method are
 * forwarded at most once per window: ActiveSync, DAV and MAPI send credentials
 * with every HTTP request, an IMAP client on every connection. Web sign-ins
 * (one per session) are always forwarded.
 */
export const SIGN_IN_REPEAT_WINDOW_MS = 5 * 60_000;
const MAX_TRACKED = 20_000;
const lastSent = new Map<string, number>();

/** Clears the repeat window (tests). */
export function resetSignInThrottle(): void {
  lastSent.clear();
}

/** Hands one successful sign-in to the forwarder. Never throws, never blocks. Returns false when throttled. */
export function emitSignIn(s: SignIn, now: number = Date.now()): boolean {
  if (s.protocol !== 'web') {
    const key = `${s.userId}\0${s.protocol}\0${s.ip}\0${s.method}`;
    const prev = lastSent.get(key);
    if (prev !== undefined && now - prev < SIGN_IN_REPEAT_WINDOW_MS) return false;
    if (lastSent.size >= MAX_TRACKED) {
      for (const [k, t] of lastSent) if (now - t >= SIGN_IN_REPEAT_WINDOW_MS) lastSent.delete(k);
      if (lastSent.size >= MAX_TRACKED) lastSent.clear();
    }
    lastSent.set(key, now);
  }
  emitLogEvent({ category: 'authentication', action: 'user.login', outcome: 'success', fields: signInFields(s) });
  return true;
}
