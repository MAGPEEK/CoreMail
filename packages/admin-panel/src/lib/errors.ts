import toast from 'react-hot-toast';

/** Error with the machine-readable code of the auth/API error body (e.g. REAUTH_FAILED). */
export class ApiError extends Error {
  /** 10.8: `retryAfter` of the error body in seconds (e.g. LOGIN_THROTTLED), undefined when absent. */
  retryAfterSec: number | undefined = undefined;
  /** 10.8.2: `id` of the error body — the existing object a 409 names (CERTIFICATE_EXISTS / ORDER_IN_PROGRESS). */
  existingId: string | undefined = undefined;
  constructor(message: string, readonly code: string | undefined, readonly status: number, readonly errors?: unknown[]) {
    super(message);
    this.name = 'ApiError';
  }
}

// Readable texts for the error codes of the auth API contract
const CODE_MESSAGES: Record<string, string> = {
  MFA_INVALID_CODE:        'Der Code ist ungültig.',
  MFA_CHALLENGE_EXHAUSTED: 'Zu viele Fehlversuche. Bitte melden Sie sich erneut an.',
  REAUTH_REQUIRED:         'Bitte bestätigen Sie die Änderung mit Ihrem aktuellen Passwort.',
  REAUTH_FAILED:           'Das Passwort ist falsch.',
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
  // 10.8: wait time after failed sign-ins (the login page shows a translated countdown)
  LOGIN_THROTTLED:         'Bitte warten Sie, bevor Sie es erneut versuchen.',
  // 10.13.1: sign-in and MFA step answers that used to show the English server text
  INVALID_CREDENTIALS:     'E-Mail-Adresse oder Passwort ist falsch.',
  MFA_CHALLENGE_EXPIRED:   'Der Anmeldeschritt ist abgelaufen. Bitte melden Sie sich erneut an.',
  MFA_IP_BLOCKED:          'Zu viele fehlgeschlagene Bestätigungen. Bitte versuchen Sie es später erneut.',
  WEBAUTHN_UNAVAILABLE:    'Für diese Anmeldung ist kein Sicherheitsschlüssel verfügbar. Bitte wählen Sie einen anderen Weg.',
  // 10.13.1: TOTP setup in the BCP (MFA page)
  TOTP_INVALID_CODE:       'Der Code passt nicht. Prüfen Sie die Uhrzeit des Geräts und verwenden Sie den neuesten Code.',
  TOTP_SETUP_REPLACED:     'Diese Einrichtung wurde durch eine neuere ersetzt. Bitte löschen Sie den Eintrag in der App und beginnen Sie erneut.',
  TOTP_NO_SETUP:           'Es läuft keine Einrichtung. Bitte beginnen Sie erneut.',
  MFA_NOT_OFFERED:         'Die Zwei-Faktor-Anmeldung wird für dieses Konto nicht angeboten. Bitte wenden Sie sich an einen Administrator mit Organisationsrechten.',
};

/**
 * Builds an ApiError from a JSON error body. Understands `{ error, code, message }`
 * where `error` may itself be a code (e.g. `{ error: 'MFA_INVALID_CODE' }`).
 */
export function apiErrorFromBody(body: unknown, status: number, fallback = `HTTP ${status}`): ApiError {
  const b = (body && typeof body === 'object' ? body : {}) as { error?: unknown; code?: unknown; message?: unknown; errors?: unknown; retryAfter?: unknown; id?: unknown };
  const error = typeof b.error === 'string' ? b.error : undefined;
  const code = typeof b.code === 'string' ? b.code
    : error && /^[A-Z][A-Z0-9_]+$/.test(error) ? error : undefined;
  if (status === 429 && !code) return new ApiError('Zu viele Versuche. Bitte warten Sie kurz.', 'RATE_LIMITED', status);
  const known = code ? CODE_MESSAGES[code] : undefined;
  const message = known
    ?? (typeof b.message === 'string' && b.message ? b.message : undefined)
    ?? error
    ?? fallback;
  // per-item errors of a bulk request (e.g. the sender-list CSV import: { line, error }[])
  const out = Array.isArray(b.errors) ? new ApiError(message, code, status, b.errors) : new ApiError(message, code, status);
  if (typeof b.retryAfter === 'number' && Number.isFinite(b.retryAfter)) out.retryAfterSec = b.retryAfter;
  if (typeof b.id === 'string' && b.id) out.existingId = b.id;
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
