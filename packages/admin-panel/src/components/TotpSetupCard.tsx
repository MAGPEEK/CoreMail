import { useRef, useState } from 'react';
import { Check, Copy, Loader2, ShieldCheck } from 'lucide-react';
import { api } from '../api/client.js';
import { ApiError, errorMessage } from '../lib/errors.js';
import { totpSetupRestarts } from '../lib/totpSetup.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { useT } from '../i18n/useT.js';

interface SetupData { secret: string; qrCodeDataUrl: string; setupId?: string; replacedPending?: boolean }
type Step = 'start' | 'scan' | 'done';

/**
 * 10.13.1: minimal TOTP setup on the BCP MFA page (MfaRequiredPage) — an admin whose
 * webmail access is off had no way to enrol. Same /auth/mfa routes as the webmail
 * (they accept the BCP session): start with the password, scan, confirm the code,
 * show the backup codes once. Security keys and passkeys stay in the webmail.
 */
export function TotpSetupCard() {
  const t = useT();
  const [step, setStep] = useState<Step>('start');
  const [password, setPassword] = useState('');
  const [setup, setSetup] = useState<SetupData | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  // the password is reused once for the backup codes right after the confirmation
  const passwordRef = useRef('');

  const guarded = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await fn(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  };

  const start = (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;
    void guarded(async () => {
      const data = await api.post<SetupData>('/auth/mfa/totp/setup', { currentPassword: password });
      passwordRef.current = password;
      setPassword('');
      setSetup(data);
      setStep('scan');
    });
  };

  const confirm = (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(code)) return;
    void guarded(async () => {
      try {
        await api.post('/auth/mfa/totp/confirm', { code, ...(setup?.setupId ? { setupId: setup.setupId } : {}) });
      } catch (err) {
        setCode('');
        if (err instanceof ApiError && totpSetupRestarts(err.code)) { passwordRef.current = ''; setSetup(null); setStep('start'); }
        throw err;
      }
      try {
        const r = await api.post<{ codes: string[] }>('/auth/mfa/backup-codes/generate', { currentPassword: passwordRef.current });
        setCodes(r.codes);
      } catch {
        setCodes([]);
      } finally {
        passwordRef.current = '';
      }
      setStep('done');
    });
  };

  const copyCodes = () => {
    if (!codes?.length) return;
    void copyToClipboard(codes.join('\n')).then(() => setCopied(true)).catch(() => undefined);
  };

  return (
    <div className="mt-5 p-4 bg-surface-2 rounded border border-line space-y-3">
      <h2 className="text-sm font-medium text-fg flex items-center gap-2">
        <ShieldCheck size={15} className="text-fg-subtle" aria-hidden="true" /> {t('mfa_setup_title')}
      </h2>

      {step === 'start' && (
        <form onSubmit={start} className="space-y-2">
          <p className="text-sm text-fg-muted">{t('mfa_setup_intro')}</p>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)}
            aria-label={t('mfa_setup_password')} placeholder={t('mfa_setup_password')} className="input" />
          <button type="submit" disabled={busy || !password} className="btn-primary text-sm inline-flex items-center gap-1.5 disabled:opacity-60">
            {busy && <Loader2 size={13} className="animate-spin" aria-hidden="true" />} {t('mfa_setup_start')}
          </button>
        </form>
      )}

      {step === 'scan' && setup && (
        <form onSubmit={confirm} className="space-y-2">
          {setup.replacedPending && <p role="alert" className="text-xs text-warning-fg">{t('mfa_setup_replaced')}</p>}
          <p className="text-sm text-fg-muted">{t('mfa_setup_step1')}</p>
          <img src={setup.qrCodeDataUrl} alt={t('mfa_setup_qr_alt')} className="w-40 h-40 border border-line rounded" />
          <p className="text-xs text-fg-subtle">{t('mfa_setup_manual')}</p>
          <code className="block text-xs font-mono text-fg-muted bg-surface border border-line rounded px-3 py-1.5 select-all break-all">{setup.secret}</code>
          <p className="text-sm text-fg-muted">{t('mfa_setup_step2')}</p>
          <input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            aria-label={t('mfa_setup_code')} placeholder="123456" className="input font-mono tracking-widest w-40" />
          <div>
            <button type="submit" disabled={busy || code.length !== 6} className="btn-primary text-sm inline-flex items-center gap-1.5 disabled:opacity-60">
              {busy ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Check size={13} aria-hidden="true" />} {t('mfa_setup_confirm')}
            </button>
          </div>
        </form>
      )}

      {step === 'done' && (
        <div className="space-y-2">
          <p role="status" className="text-sm text-success-fg flex items-center gap-1.5"><ShieldCheck size={14} aria-hidden="true" /> {t('mfa_setup_done')}</p>
          {codes && codes.length > 0 ? (
            <>
              <p className="text-sm font-medium text-fg">{t('mfa_setup_codes')}</p>
              <p className="text-xs text-fg-subtle">{t('mfa_setup_codes_hint')}</p>
              <div className="grid grid-cols-2 gap-1 bg-surface border border-line rounded p-3 font-mono text-xs text-fg-muted">
                {codes.map((c) => <span key={c}>{c}</span>)}
              </div>
              <button type="button" onClick={copyCodes} className="text-xs text-fg-subtle hover:text-fg-muted inline-flex items-center gap-1">
                <Copy size={11} aria-hidden="true" /> {copied ? t('mfa_setup_copied') : t('mfa_setup_copy')}
              </button>
            </>
          ) : (
            <p className="text-xs text-warning-fg">{t('mfa_setup_codes_failed')}</p>
          )}
          <div>
            <button type="button" onClick={() => { window.location.href = '/bcp/'; }} className="btn-primary text-sm">
              {t('mfa_setup_continue')}
            </button>
          </div>
        </div>
      )}

      {error && <p role="alert" className="text-xs text-danger-fg">{error}</p>}
    </div>
  );
}
