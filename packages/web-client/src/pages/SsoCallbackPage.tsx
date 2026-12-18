import { useEffect, useRef, useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { api, exchangeSsoCode, type MfaMethod } from '../api/client.js';
import { useAuthStore } from '../store/auth.js';
import type { UserProfile } from '../api/types.js';
import { useT } from '../i18n/useT.js';
import { MfaChallengeForm } from '../components/MfaChallengeForm.js';
import { ssoExchangeError } from '../lib/ssoCallback.js';

interface MfaStep { challengeToken: string; method: string; methods: MfaMethod[] | undefined }

/**
 * v6.1: landing page after the OIDC callback (/sso/callback?code=…).
 * Trades the one-time code for tokens via POST /auth/sso/exchange (bound to
 * the HttpOnly SSO cookie — tokens never travel in a URL). If the provider
 * requires CoreMail MFA, the second step of the normal login follows.
 * 10.13.1: that step offers every factor of the account (passkey / security
 * key, authenticator code, backup code); a missing code and server errors are
 * shown as translated texts with a way back to the login page.
 */
export function SsoCallbackPage() {
  const navigate = useNavigate();
  const t = useT();
  const { setTokens, setProfile } = useAuthStore();
  const [error, setError] = useState('');
  const [mfa, setMfa] = useState<MfaStep | null>(null);
  const started = useRef(false);

  const finalize = async (accessToken: string, refreshToken: string) => {
    setTokens(accessToken, refreshToken);
    const profile = await api.get<UserProfile>('/user/profile');
    setProfile(profile.id, profile.email, profile.displayName, profile.role);
    navigate('/mail', { replace: true });
  };

  useEffect(() => {
    if (started.current) return; // StrictMode double effect — the code is single use
    started.current = true;
    const oneTime = new URLSearchParams(window.location.search).get('code') ?? '';
    window.history.replaceState(null, '', '/sso/callback'); // drop the code from the address bar/history
    if (!oneTime) { setError(t('auth_sso_err_missing_code')); return; }
    void (async () => {
      try {
        const { ok, body } = await exchangeSsoCode(oneTime);
        if (!ok) {
          const e = ssoExchangeError(body);
          setError('text' in e ? e.text : t(e.key));
          return;
        }
        if (body['mfaRequired']) {
          setMfa({
            challengeToken: String(body['challengeToken']),
            method: typeof body['method'] === 'string' ? body['method'] : 'totp',
            methods: Array.isArray(body['methods']) ? body['methods'] as MfaMethod[] : undefined,
          });
          return;
        }
        // v8.1: the refresh token is the HttpOnly cookie; only an older server sends it in the body
        await finalize(String(body['accessToken']), typeof body['refreshToken'] === 'string' ? body['refreshToken'] : '');
      } catch {
        setError(t('auth_sso_err_failed'));
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // MFA step: "back" returns to the login; a reason (e.g. too many failed codes) stays visible here
  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-accent to-blue-800">
      <div className="bg-surface rounded-lg shadow-2xl p-8 w-full max-w-sm space-y-4">
        <h1 className="text-lg font-bold text-fg flex items-center gap-2">
          <ShieldCheck size={18} /> Single Sign-On
        </h1>
        {mfa && !error ? (
          <MfaChallengeForm
            challengeToken={mfa.challengeToken}
            method={mfa.method}
            methods={mfa.methods}
            email=""
            onSuccess={(tokens) => finalize(tokens.accessToken, tokens.refreshToken)}
            onBack={(reason) => { if (reason) setError(reason); else navigate('/login', { replace: true }); }}
          />
        ) : error ? (
          <>
            <div role="alert" className="bg-danger-bg border border-danger-line rounded px-3 py-2 text-sm text-danger-fg">{error}</div>
            <Link to="/login" className="text-sm text-accent-fg hover:underline">{t('auth_back_to_login')}</Link>
          </>
        ) : (
          <p className="text-sm text-fg-subtle animate-pulse">{t('auth_completing')}</p>
        )}
      </div>
    </div>
  );
}
