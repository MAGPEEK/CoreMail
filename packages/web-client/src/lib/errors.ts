import toast from 'react-hot-toast';
import { tooLargeText } from './errorTexts.js';
import { useLanguageStore } from '../store/language.js';

/** Error with the machine-readable code of the auth/API error body (e.g. REAUTH_FAILED). */
export class ApiError extends Error {
  /** 10.8: `retryAfter` of the error body in seconds (e.g. LOGIN_THROTTLED), undefined when absent. */
  retryAfterSec: number | undefined = undefined;
  /** 12.8: `missing` of SMIME_RECIPIENT_CERT_MISSING (addresses without a certificate). */
  missing: string[] | undefined = undefined;
  constructor(message: string, readonly code: string | undefined, readonly status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

// Readable texts for the error codes of the auth API contract
const CODE_MESSAGES: Record<string, string> = {
  MFA_INVALID_CODE:        'Der Code ist ungültig.',
  MFA_CHALLENGE_EXHAUSTED: 'Zu viele Fehlversuche. Bitte melden Sie sich erneut an.',
  REAUTH_REQUIRED:         'Bitte bestätigen Sie die Änderung mit Ihrem aktuellen Passwort.',
  // 10.14.0: the confirmation may also be a code or a passkey
  REAUTH_FAILED:           'Die Bestätigung ist fehlgeschlagen. Bitte prüfen Sie Passwort oder Code.',
  REAUTH_LOCKED:           'Zu viele Fehlversuche. Bitte warten Sie einige Minuten.',
  TOTP_ALREADY_ENABLED:    'Die Zwei-Faktor-Authentifizierung ist bereits aktiv.',
  MFA_NOT_VERIFIED:        'Diese Aktion erfordert eine Anmeldung mit zweitem Faktor.',
  // 10.5: "MFA für alle Benutzer erzwingen" — the grace period is over
  MFA_ENROLMENT_REQUIRED:  'Bitte richten Sie zuerst die Zwei-Faktor-Anmeldung ein.',
  SESSION_REVOKED:         'Ihre Sitzung wurde beendet. Bitte melden Sie sich erneut an.',
  REFRESH_INVALID:         'Sitzung abgelaufen',
  REFRESH_EXPIRED:         'Sitzung abgelaufen',
  REFRESH_REUSED:          'Sitzung abgelaufen',
  REFRESH_INACTIVE:        'Sitzung abgelaufen',
  // 9.4: the Webmail protocol switch is off for the account
  PROTOCOL_DISABLED:       'Webmail ist für dieses Konto deaktiviert. Bitte wenden Sie sich an Ihren Administrator.',
  // 10.6: passkeys
  PASSWORD_LOGIN_DISABLED: 'Dieses Konto meldet sich nur mit Passkeys an.',
  LAST_PASSKEY:            'Der letzte Passkey eines Kontos, das sich nur mit Passkeys anmeldet, kann nicht entfernt werden.',
  PASSKEYS_DISABLED:       'Passkeys sind für dieses Konto nicht freigeschaltet.',
  // 10.8: wait time after failed sign-ins (the login pages show a translated countdown)
  LOGIN_THROTTLED:         'Bitte warten Sie, bevor Sie es erneut versuchen.',
  // 10.12.1: the directory (LDAP) could not be reached — not counted as a failed sign-in
  LOGIN_UNAVAILABLE:       'Die Anmeldung ist vorübergehend nicht möglich. Bitte versuchen Sie es in Kürze erneut.',
  // 10.14.0: sign-in and MFA step answers that used to show the English server text
  INVALID_CREDENTIALS:     'E-Mail-Adresse oder Passwort ist falsch.',
  MFA_CHALLENGE_EXPIRED:   'Der Anmeldeschritt ist abgelaufen. Bitte melden Sie sich erneut an.',
  MFA_IP_BLOCKED:          'Zu viele fehlgeschlagene Bestätigungen. Bitte versuchen Sie es später erneut.',
  // 10.23: sharing task lists and notebooks
  SHARE_GRANTEE_INVALID:   'Diese Person kann nicht ausgewählt werden. Bitte prüfen Sie die Angabe.',
  ASSIGNEE_INVALID:        'Die Aufgabe kann dieser Person nicht zugewiesen werden.',
  CROSS_OWNER_MOVE:        'Das Verschieben in eine Liste oder ein Notizbuch einer anderen Person ist nicht möglich.',
  SMIME_LOOKUP_LIMIT:      'Es wurden zu viele verschiedene Empfänger geprüft. Bitte versuchen Sie es später erneut.',
  WEBAUTHN_UNAVAILABLE:    'Für diese Anmeldung ist kein Sicherheitsschlüssel verfügbar. Bitte wählen Sie einen anderen Weg.',
};

// 10.14.0: plain English server errors (no code) that reach users
const RAW_MESSAGES: Record<string, string> = {
  'Event not found':      'Der Termin wurde nicht gefunden.',
  'Occurrence not found': 'Das Vorkommen des Termins wurde nicht gefunden.',
};

/**
 * Builds an ApiError from a JSON error body. Understands `{ error, code, message }`
 * where `error` may itself be a code (e.g. `{ error: 'MFA_INVALID_CODE' }`).
 */
export function apiErrorFromBody(body: unknown, status: number, fallback = `HTTP ${status}`): ApiError {
  const b = (body && typeof body === 'object' ? body : {}) as { error?: unknown; code?: unknown; message?: unknown; retryAfter?: unknown; missing?: unknown };
  const error = typeof b.error === 'string' ? b.error : undefined;
  const code = typeof b.code === 'string' ? b.code
    : error && /^[A-Z][A-Z0-9_]+$/.test(error) ? error : undefined;
  if (status === 429 && !code) return new ApiError('Zu viele Versuche. Bitte warten Sie kurz.', 'RATE_LIMITED', status);
  // 9.4: message / draft over the size limit (body: { maxBytes }) — say what to do, in the UI language
  if (status === 413 && !code) {
    return new ApiError(tooLargeText((b as { maxBytes?: unknown }).maxBytes, useLanguageStore.getState().lang), 'MESSAGE_TOO_LARGE', status);
  }
  const known = (code ? CODE_MESSAGES[code] : undefined) ?? (error ? RAW_MESSAGES[error] : undefined);
  const message = known
    ?? (typeof b.message === 'string' && b.message ? b.message : undefined)
    ?? error
    ?? fallback;
  const out = new ApiError(message, code, status);
  if (typeof b.retryAfter === 'number' && Number.isFinite(b.retryAfter)) out.retryAfterSec = b.retryAfter;
  if (Array.isArray(b.missing)) out.missing = b.missing.filter((a): a is string => typeof a === 'string');
  return out;
}

/** Human-readable message of an unknown error value. */
export function errorMessage(err: unknown, fallback = 'Unbekannter Fehler'): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

/** Shows an error toast; usable directly as `.catch(toastError)`. Deduplicated per message. */
export function toastError(err: unknown): void {
  const msg = errorMessage(err);
  // Redirects after an expired session are not worth a toast
  if (msg === 'Session expired' || msg === 'Sitzung abgelaufen') return;
  toast.error(msg, { id: `err:${msg}` });
}
