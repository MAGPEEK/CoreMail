import { Shield, AlertTriangle, ExternalLink, LogOut, RefreshCw } from 'lucide-react';
import { logoutSession } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { TotpSetupCard } from '../components/TotpSetupCard.js';
import { AuthShell, AuthBrandHeader } from '../components/AuthShell.js';

/**
 * v3.18.19 D5: Mandatory 2FA setup page.
 * Shown when the API returns a 403 with code=MFA_REQUIRED — i.e.
 * when requireMfaForAdmins=true and the admin has no MFA enabled (10.5: the
 * default of fresh installations) — or MFA_ENROLMENT_REQUIRED ("MFA für alle
 * Benutzer erzwingen", grace period over).
 *
 * 10.14.0: an authenticator app (TOTP) can be set up right here (TotpSetupCard) —
 * an admin whose webmail access is off had no way to enrol. The webmail's
 * Settings → Account & security → Password & MFA stays linked (security keys,
 * passkeys). After activation "Erneut prüfen" leads back to /bcp/, which asks
 * for a sign-in with the second factor.
 */
export function MfaRequiredPage() {
  const t = useT();
  return (
    <AuthShell>
      <div className="bg-surface rounded-lg shadow-sm border border-line max-w-lg w-full p-8">
        <AuthBrandHeader
          nameSuffix=" BCP"
          subtitle={t('auth_subtitle')}
          icon={
            <div className="w-10 h-10 bg-accent rounded-lg flex items-center justify-center">
              <Shield size={22} className="text-white" aria-hidden="true" />
            </div>
          }
        />
        <div>
          <div>
            <h2 className="text-lg font-semibold text-fg flex items-center gap-2">
              <AlertTriangle size={16} className="shrink-0 text-warning-fg" aria-hidden="true" />
              {t('mfa_req_title')}
            </h2>
            <p className="text-sm text-fg-muted mt-2">
              {t('mfa_req_text')}
            </p>
            <p className="text-sm text-fg-muted mt-2">
              {t('mfa_req_webmail_note')}
            </p>

            <TotpSetupCard />

            <div className="mt-5 p-4 bg-surface-2 rounded border border-line">
              <h2 className="text-sm font-medium text-fg mb-2">
                {t('mfa_req_howto')}
              </h2>
              <ol className="text-sm text-fg-muted space-y-1 list-decimal pl-5">
                <li>{t('mfa_req_step_open')}</li>
                <li>{t('mfa_req_step_settings')}</li>
                <li>{t('mfa_req_step_setup')}</li>
                <li>{t('mfa_req_step_recheck')}</li>
              </ol>
            </div>

            <div className="mt-5 flex flex-wrap gap-2">
              <a
                href="/settings#signin"
                target="_blank"
                rel="noopener noreferrer"
                className="btn-primary"
              >
                <ExternalLink size={16} aria-hidden="true" />
                {t('mfa_req_step_open')}
              </a>
              <button
                onClick={() => { window.location.href = '/bcp/'; }}
                className="btn-secondary"
              >
                <RefreshCw size={16} aria-hidden="true" />
                {t('mfa_req_recheck')}
              </button>
              <button
                onClick={() => {
                  void logoutSession().finally(() => { window.location.href = '/bcp/login'; });
                }}
                className="btn-secondary ml-auto"
              >
                <LogOut size={16} aria-hidden="true" />
                {t('topbar_sign_out')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </AuthShell>
  );
}
