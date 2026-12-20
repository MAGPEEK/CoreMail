import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, KeyRound } from 'lucide-react';
import { verifyMfa, verifyMfaWebAuthn, startMfaWebAuthn, type MfaMethod } from '../api/client.js';
import { ApiError } from '../lib/errors.js';
import { mfaChallengeGone } from '../lib/mfaChallenge.js';
import { webauthnAuthenticate, webauthnErrorMessage, webauthnSupported } from '../lib/webauthn.js';
import { fmt, useT } from '../i18n/useT.js';
import { throttleSecondsOf } from '../lib/loginThrottle.js';
import { useCountdown } from '../hooks/useCountdown.js';
import { LoginThrottleAlert } from './LoginThrottleAlert.js';

type Tokens = { accessToken: string; refreshToken: string };
type Mode = 'totp' | 'backup' | 'webauthn';

interface Props {
  challengeToken: string;
  /** Method announced by /auth/login ('totp' | 'webauthn') */
  method: string;
  /** All second factors of the user (login response `methods`); falls back to `method` */
  methods?: MfaMethod[] | undefined;
  email: string;
  onSuccess: (tokens: Tokens) => Promise<void>;
  /** Back to the password step; `reason` is shown there (e.g. too many failed codes) */
  onBack: (reason?: string) => void;
  /** 10.6: days this browser may be remembered after the MFA step (absent/0 = not offered). */
  rememberDays?: number | undefined;
}

const EMPTY_DIGITS = ['', '', '', '', '', ''];

/** Normalises a typed backup code: letters, digits and dashes only. */
function cleanBackupCode(v: string): string {
  return v.replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
}

/**
 * Second login step: 6-digit TOTP, backup code (letters/digits/dashes) or a
 * WebAuthn security key, depending on the user's MFA setup.
 */
export function MfaChallengeForm({ challengeToken, method, methods, email, onSuccess, onBack, rememberDays }: Props) {
  const t = useT();
  const available: MfaMethod[] = methods && methods.length > 0
    ? methods
    : [method === 'webauthn' ? 'webauthn' : 'totp', 'backup_code'];
  const hasTotp = available.includes('totp');
  const canWebAuthn = available.includes('webauthn') && webauthnSupported();
  const [mode, setMode] = useState<Mode>(canWebAuthn ? 'webauthn' : hasTotp ? 'totp' : 'backup');
  const [digits, setDigits] = useState<string[]>(EMPTY_DIGITS);
  const [backupCode, setBackupCode] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [remember, setRemember] = useState(false);
  const rememberOn = remember && (rememberDays ?? 0) > 0;
  // 10.8: wait time after failed codes (429 LOGIN_THROTTLED) — confirm disabled until 0
  const throttle = useCountdown();
  const waiting = throttle.remaining > 0;
  const digitRefs = useRef<(HTMLInputElement | null)[]>([]);
  const backupRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (mode === 'totp') digitRefs.current[0]?.focus();
      if (mode === 'backup') backupRef.current?.focus();
    }, 50);
    return () => clearTimeout(timer);
  }, [mode]);

  const run = async (fn: () => Promise<Tokens>, onFail?: () => void) => {
    if (waiting) return;
    setError('');
    setLoading(true);
    try {
      await onSuccess(await fn());
    } catch (err) {
      // After 5 failed codes or 10 minutes the challenge is dead → back to the password step
      if (err instanceof ApiError && mfaChallengeGone(err.code)) {
        onBack(err.message);
        return;
      }
      const wait = throttleSecondsOf(err);
      if (wait > 0) {
        throttle.start(wait);
        onFail?.();
        return;
      }
      setError(err instanceof Error ? err.message : t('auth_mfa_failed'));
      onFail?.();
    } finally {
      setLoading(false);
    }
  };

  const submitCode = (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'totp') {
      const code = digits.join('');
      if (code.length < 6) { setError(t('auth_mfa_enter_digits')); return; }
      void run(() => verifyMfa(challengeToken, code, rememberOn), () => {
        setDigits(EMPTY_DIGITS);
        setTimeout(() => digitRefs.current[0]?.focus(), 50);
      });
    } else if (mode === 'backup') {
      const code = backupCode.trim();
      if (code.length < 6) { setError(t('auth_mfa_enter_backup')); return; }
      void run(() => verifyMfa(challengeToken, code, rememberOn), () => backupRef.current?.select());
    }
  };

  const signInWithKey = () => {
    void run(async () => {
      try {
        const options = await startMfaWebAuthn(challengeToken);
        const assertion = await webauthnAuthenticate(options);
        return await verifyMfaWebAuthn(challengeToken, assertion, rememberOn);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        throw new Error(webauthnErrorMessage(err));
      }
    });
  };

  const handleDigitChange = (i: number, val: string) => {
    const digit = val.replace(/\D/g, '').slice(-1);
    const next = [...digits];
    next[i] = digit;
    setDigits(next);
    if (digit && i < 5) digitRefs.current[i + 1]?.focus();
  };

  const handleDigitKeyDown = (i: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !digits[i] && i > 0) digitRefs.current[i - 1]?.focus();
  };

  const handleDigitPaste = (e: React.ClipboardEvent) => {
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    if (pasted.length === 6) {
      e.preventDefault();
      setDigits(pasted.split(''));
      digitRefs.current[5]?.focus();
    }
  };

  const switchMode = (m: Mode) => { setMode(m); setError(''); };

  return (
    <form onSubmit={submitCode} className="space-y-5">
      <div className="text-center">
        <p className="text-sm text-fg-muted">
          {mode === 'totp' && t('auth_mfa_hint_totp')}
          {mode === 'backup' && t('auth_mfa_hint_backup')}
          {mode === 'webauthn' && t('auth_mfa_hint_webauthn')}
        </p>
        <p className="text-xs text-fg-subtle mt-1">{email}</p>
      </div>

      {mode === 'totp' && (
        <div className="flex justify-center gap-2" onPaste={handleDigitPaste}>
          {digits.map((d, i) => (
            <input
              key={i}
              ref={(el) => { digitRefs.current[i] = el; }}
              type="text"
              inputMode="numeric"
              autoComplete={i === 0 ? 'one-time-code' : 'off'}
              aria-label={`${t('auth_mfa_digit')} ${i + 1}`}
              maxLength={1}
              value={d}
              onChange={(e) => handleDigitChange(i, e.target.value)}
              onKeyDown={(e) => handleDigitKeyDown(i, e)}
              className="w-10 h-12 text-center text-xl font-semibold tabular-nums border-2 border-line-strong rounded-lg focus:outline-none focus:border-accent-fg focus-visible:ring-2 focus-visible:ring-accent-fg transition-colors"
              style={{ borderColor: d ? 'var(--color-accent)' : undefined }}
            />
          ))}
        </div>
      )}

      {mode === 'backup' && (
        <input
          ref={backupRef}
          type="text"
          value={backupCode}
          onChange={(e) => setBackupCode(cleanBackupCode(e.target.value))}
          autoComplete="one-time-code"
          spellCheck={false}
          aria-label={t('auth_mfa_backup_code')}
          placeholder={t('auth_mfa_backup_placeholder')}
          className="input text-center font-mono tracking-wider"
        />
      )}

      {mode === 'webauthn' && (
        <button
          type="button"
          onClick={signInWithKey}
          disabled={loading || waiting}
          className="btn-primary w-full justify-center disabled:opacity-60"
        >
          <KeyRound size={16} /> {loading ? t('auth_mfa_waiting_key') : t('auth_mfa_sign_in_key')}
        </button>
      )}

      {(rememberDays ?? 0) > 0 && (
        <label className="flex items-center justify-center gap-2 text-sm text-fg-muted">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          {fmt(t('auth_mfa_remember'), { days: rememberDays ?? 0 })}
        </label>
      )}

      {waiting ? (
        <LoginThrottleAlert remaining={throttle.remaining} started={throttle.started} center />
      ) : error && (
        <div role="alert" className="bg-danger-bg border border-danger-line rounded px-3 py-2 text-sm text-danger-fg text-center">
          {error}
        </div>
      )}

      {mode !== 'webauthn' && (
        <button
          type="submit"
          disabled={loading || waiting || (mode === 'totp' ? digits.join('').length < 6 : backupCode.trim().length < 6)}
          className="btn-primary w-full justify-center disabled:opacity-60"
        >
          {loading ? t('auth_verifying') : t('auth_confirm')}
        </button>
      )}

      <div className="flex flex-col items-center gap-1 text-xs">
        {mode !== 'backup' && (
          <button type="button" onClick={() => switchMode('backup')} className="text-accent-fg hover:underline">
            {t('auth_mfa_use_backup')}
          </button>
        )}
        {mode !== 'totp' && hasTotp && (
          <button type="button" onClick={() => switchMode('totp')} className="text-accent-fg hover:underline">
            {t('auth_mfa_use_totp')}
          </button>
        )}
        {mode !== 'webauthn' && canWebAuthn && (
          <button type="button" onClick={() => switchMode('webauthn')} className="text-accent-fg hover:underline">
            {t('auth_mfa_use_key')}
          </button>
        )}
      </div>

      <button
        type="button"
        onClick={() => onBack()}
        className="w-full flex items-center justify-center gap-1.5 text-sm text-fg-subtle hover:text-fg-muted py-1"
      >
        <ArrowLeft size={16} /> {t('auth_back_to_login')}
      </button>
    </form>
  );
}
