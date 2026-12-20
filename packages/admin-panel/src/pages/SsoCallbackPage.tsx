import { useEffect, useRef, useState } from 'react';
import { MfaChallengeForm } from '../components/MfaChallengeForm.js';
import { useNavigate, Link } from 'react-router-dom';
import { Shield, Loader2 } from 'lucide-react';
import { setToken, setRefreshToken, exchangeSsoCode, type MfaMethod } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { AuthShell, AuthBrandHeader } from '../components/AuthShell.js';

/**
 * v6.1: BCP landing page after the OIDC callback (/bcp/sso/callback?code=…).
 * Trades the one-time code for tokens via POST /auth/sso/exchange (bound to
 * the HttpOnly SSO cookie — tokens never travel in a URL). If the provider
 * requires CoreMail MFA, asks for the TOTP / backup code.
 */
export function SsoCallbackPage() {
  const navigate = useNavigate();
  const t = useT();
  const [error, setError] = useState('');
  const [challengeToken, setChallengeToken] = useState('');
  const [mfaMethod, setMfaMethod] = useState('totp');
  const [mfaMethods, setMfaMethods] = useState<MfaMethod[] | undefined>(undefined);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // StrictMode double effect — the code is single use
    started.current = true;
    const oneTime = new URLSearchParams(window.location.search).get('code') ?? '';
    window.history.replaceState(null, '', '/bcp/sso/callback');
    if (!oneTime) { setError(t('auth_sso_cancelled')); return; }
    void (async () => {
      try {
        const { ok, body } = await exchangeSsoCode(oneTime);
        if (!ok) {
          setError(body['error'] === 'maintenance' ? String(body['message'] ?? t('auth_maintenance_active')) : String(body['error'] ?? t('auth_sso_failed')));
          return;
        }
        if (body['mfaRequired']) {
          // 9.1.x: all second factors of the account (security key too), like the password login
          setMfaMethod(String(body['method'] ?? 'totp'));
          setMfaMethods(Array.isArray(body['methods']) ? body['methods'] as MfaMethod[] : undefined);
          setChallengeToken(String(body['challengeToken']));
          return;
        }
        if (typeof body['refreshToken'] === 'string') setRefreshToken(body['refreshToken']);
        setToken(String(body['accessToken']));
        navigate('/dashboard', { replace: true });
      } catch {
        setError(t('auth_sso_failed'));
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  return (
    <AuthShell>
      <div className="bg-surface rounded-lg shadow-sm border border-line p-8 w-full max-w-sm space-y-4">
        <AuthBrandHeader
          nameSuffix=" BCP"
          subtitle={t('auth_subtitle')}
          icon={
            <div className="w-10 h-10 bg-accent rounded-lg flex items-center justify-center">
              <Shield size={22} className="text-white" aria-hidden="true" />
            </div>
          }
        />
        {challengeToken ? (
          <MfaChallengeForm
            challengeToken={challengeToken}
            method={mfaMethod}
            methods={mfaMethods}
            email=""
            onSuccess={(accessToken) => { setToken(accessToken); navigate('/dashboard', { replace: true }); }}
            onBack={(reason) => { setChallengeToken(''); setError(reason ?? t('auth_sso_aborted')); }}
          />
        ) : error ? (
          <>
            <div role="alert" className="bg-danger-bg border border-danger-line rounded px-3 py-2 text-sm text-danger-fg">{error}</div>
            <Link to="/login" className="text-sm text-accent-fg hover:underline">{t('auth_back_to_login')}</Link>
          </>
        ) : (
          <p role="status" className="text-sm text-fg-subtle flex items-center gap-2">
            <Loader2 size={16} className="animate-spin" aria-hidden="true" />{t('auth_completing')}
          </p>
        )}
      </div>
    </AuthShell>
  );
}
