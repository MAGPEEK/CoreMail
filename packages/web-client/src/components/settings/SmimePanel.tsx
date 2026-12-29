/**
 * 12.8: Settings → Sicherheit → Mail certificate (S/MIME): the own certificate
 * with its downloads, signing / encryption defaults and the accepted
 * certificates of contacts (docs/plans/smime-security.md 9.4).
 */
import { useId, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { KeyRound } from 'lucide-react';
import { api, apiFetch, fetchBlob, saveBlob } from '../../api/client.js';
import { listPasskeys, reauthOptions } from '../../api/passkeys.js';
import { Modal } from '../Modal.js';
import { ContactCertDialog } from '../smime/ContactCertDialog.js';
import { CheckField, Group, SelectField } from './controls.js';
import { ApiError, apiErrorFromBody, toastError } from '../../lib/errors.js';
import { confirmDialog } from '../../lib/confirm.js';
import { reauthBodyOf, reauthChoices, type ReauthBody } from '../../lib/reauthChoices.js';
import { clean } from '../../lib/smimeLine.js';
import { groupFingerprint, type ContactCert, type OwnCertificates, type SmimeSettings } from '../../lib/smime.js';
import { webauthnAuthenticate, webauthnErrorMessage, webauthnSupported } from '../../lib/webauthn.js';
import { useRegional } from '../../store/preferences.js';
import { formatDate } from '../../lib/regionalFormat.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

const SIGN_KEY = { off: 'stg_smime_sign_off', internal: 'stg_smime_sign_internal', all: 'stg_smime_sign_all' } as const;

const EXPORT_ERRORS: Record<string, TranslationKey> = {
  WEAK_PASSWORD: 'stg_smime_err_weak', STEP_UP_REQUIRED: 'stg_smime_err_stepup',
  STEP_UP_UNAVAILABLE: 'stg_smime_err_unavailable', SMIME_NO_OWN_CERT: 'stg_smime_no_own',
};

function ExportDialog({ certId, onClose }: { certId: string; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const titleId = useId();
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [secret, setSecret] = useState('');
  const [codeWanted, setCodeWanted] = useState(false);
  const [error, setError] = useState<string>();
  // the queries of the passkeys panel and of the MFA settings
  const mfa = useQuery({ queryKey: ['mfa-status'], queryFn: () => api.get<Parameters<typeof reauthChoices>[0]>('/auth/mfa/status'), staleTime: 0 });
  const passkeys = useQuery({ queryKey: ['passkeys'], queryFn: listPasskeys, staleTime: 0 });
  const by = reauthChoices(mfa.data, passkeys.data?.passwordLoginDisabled, webauthnSupported());
  const useCode = codeWanted || !by.password;
  const typed = by.password || by.mfaCode;
  const run = useMutation({
    mutationFn: async (withPasskey: boolean) => {
      let reauth: ReauthBody = reauthBodyOf(useCode ? secret.trim() : secret, useCode ? 'mfa' : 'password');
      if (withPasskey) {
        const o = await reauthOptions(`smime-export:${certId}`);
        reauth = { webauthnFlowId: o.flowId, webauthnResponse: await webauthnAuthenticate(o.publicKey).catch((err) => { throw new Error(webauthnErrorMessage(err)); }) };
      }
      const res = await apiFetch('/smime/certificate/export', {
        method: 'POST', body: JSON.stringify({ password, ...reauth }),
      }, 'application/json');
      if (!res.ok) throw apiErrorFromBody(await res.json().catch(() => null), res.status);
      saveBlob(await res.blob(), 'mail-certificate.p12');
    },
    onSuccess: onClose,
    onError: (err) => {
      void qc.invalidateQueries({ queryKey: ['smime-certificate'] }); // renewed meanwhile: the confirmation names the certificate
      const key = err instanceof ApiError ? EXPORT_ERRORS[err.code ?? ''] : undefined;
      setError(key ? t(key) : (err as Error).message);
    },
  });
  const start = (withPasskey: boolean) => {
    if (password.length < 12) setError(t('stg_smime_err_weak'));
    else if (password !== repeat) setError(t('stg_smime_err_mismatch'));
    else run.mutate(withPasskey);
  };
  const input = (label: TranslationKey, value: string, set: (v: string) => void, autoComplete: string, type = 'password') => (
    <label className="block mt-3">
      <span className="block text-fg-muted mb-1">{t(label)}</span>
      <input type={type} required className="input" value={value} autoComplete={autoComplete} onChange={(e) => { set(e.target.value); setError(undefined); }} />
    </label>
  );
  return (
    <Modal onClose={onClose} labelledBy={titleId} overlayClassName="fixed inset-0 z-[200] flex items-center justify-center bg-scrim/40 p-4"
      className="bg-surface text-fg rounded-xl border border-line shadow-2xl w-[28rem] max-w-full max-h-full overflow-y-auto p-5 text-sm">
      <form onSubmit={(e) => { e.preventDefault(); if (typed) start(false); }}>
        <h2 id={titleId} className="text-base font-semibold">{t('stg_smime_export_title')}</h2>
        <p className="mt-2 text-fg-muted">{t('stg_smime_export_hint')}</p>
        {input('stg_smime_file_password', password, setPassword, 'new-password')}
        {input('stg_smime_file_password2', repeat, setRepeat, 'new-password')}
        {typed && (useCode
          ? input('stg_smime_code', secret, setSecret, 'one-time-code', 'text')
          : input('stg_smime_current_password', secret, setSecret, 'current-password'))}
        {by.password && by.mfaCode && (
          <button type="button" className="mt-1 text-xs text-accent-fg hover:underline" onClick={() => { setCodeWanted((v) => !v); setSecret(''); }}>
            {t(useCode ? 'stg_smime_use_password' : 'stg_smime_use_code')}
          </button>
        )}
        {by.passkey && (
          <button type="button" onClick={() => start(true)} disabled={run.isPending} className="btn-secondary mt-3 text-xs inline-flex items-center gap-1.5 disabled:opacity-50">
            <KeyRound size={12} aria-hidden="true" /> {t('pk_reauth_with_passkey')}
          </button>
        )}
        {!typed && !by.passkey && mfa.isSuccess && <p className="mt-3">{t('stg_smime_err_unavailable')}</p>}
        {error && <p role="alert" className="mt-2 text-danger-fg">{error}</p>}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="btn-secondary">{t('cancel')}</button>
          {typed && <button type="submit" className="btn-primary" disabled={run.isPending}>{t('stg_smime_export_button')}</button>}
        </div>
      </form>
    </Modal>
  );
}

/** One file: what it is for on the left, its button on the right. */
function FileRow({ title, why, children }: { title: string; why: string; children: (describedBy: string) => ReactNode }) {
  const whyId = useId();
  return (
    <li className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-6 py-3">
      <div className="flex-1 min-w-0">
        <p className="text-sm text-fg">{title}</p>
        <p id={whyId} className="text-xs text-fg-subtle">{why}</p>
      </div>
      {children(whyId)}
    </li>
  );
}

const HEADING = 'text-sm font-medium text-fg pt-3';
const FILE_BUTTON = 'btn-secondary shrink-0 justify-center sm:w-52';

export function SmimeSettingsPanel() {
  const t = useT();
  const qc = useQueryClient();
  const regional = useRegional();
  const fileInput = useRef<HTMLInputElement>(null);
  const [exporting, setExporting] = useState(false);
  const [file, setFile] = useState<File>();
  const settings = useQuery({ queryKey: ['smime-settings'], queryFn: () => api.get<SmimeSettings>('/smime/settings') });
  const own = useQuery({ queryKey: ['smime-certificate'], queryFn: () => api.get<OwnCertificates>('/smime/certificate') });
  const contacts = useQuery({ queryKey: ['smime-contacts'], queryFn: () => api.get<ContactCert[]>('/smime/contacts') });
  const save = useMutation({
    mutationFn: (patch: Partial<Pick<SmimeSettings, 'sign' | 'autoEncrypt' | 'verifyIncoming'>>) => api.put<SmimeSettings>('/smime/settings', patch),
    onSuccess: (s) => { qc.setQueryData(['smime-settings'], s); toast.success(t('stg_smime_saved')); },
    onError: toastError,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/smime/contacts/${encodeURIComponent(id)}`),
    onSuccess: () => {
      for (const key of ['smime-contacts', 'smime-recipients', 'message']) void qc.invalidateQueries({ queryKey: [key] });
    },
    onError: toastError,
  });

  const data = settings.data;
  const active = own.data?.active;
  const date = (iso: string) => formatDate(new Date(iso), regional);
  const download = () => { fetchBlob('/smime/certificate.cer').then((b) => saveBlob(b, 'mail-certificate.cer'), toastError); };

  return (
    <Group title={t('stg_smime_title')}>
      {(settings.isError || own.isError) && <p role="alert" className="text-sm text-danger-fg">{t('stg_smime_load_error')}</p>}
      {own.data && (
        <p className="text-sm text-fg">
          {active ? fmt(t(new Date(active.notAfter) > new Date() ? 'stg_smime_own' : 'stg_smime_expired'), { date: date(active.notAfter) }) : t('stg_smime_no_own')}
        </p>
      )}
      <p className="text-xs text-fg-subtle">{t('stg_smime_server_key')}</p>
      {active && (
        <>
          <h3 className={HEADING}>{t('stg_smime_files')}</h3>
          <ul className="divide-y divide-line border-y border-line">
            <FileRow title={t('stg_smime_export_for')} why={t('stg_smime_export_why')}>
              {(id) => <button type="button" aria-describedby={id} className={FILE_BUTTON} onClick={() => setExporting(true)}>{t('stg_smime_export')}</button>}
            </FileRow>
            <FileRow title={t('stg_smime_download_for')} why={t('stg_smime_download_why')}>
              {(id) => <button type="button" aria-describedby={id} className={FILE_BUTTON} onClick={download}>{t('stg_smime_download')}</button>}
            </FileRow>
            {own.data?.ca && (
              <FileRow title={t('stg_smime_ca_for')} why={t('stg_smime_ca_why')}>
                {(id) => <a href="/pki/mail-ca.crt" download aria-describedby={id} className={FILE_BUTTON}>{t('stg_smime_download_ca')}</a>}
              </FileRow>
            )}
          </ul>
        </>
      )}
      {data && (
        <>
          <h3 className={HEADING}>{t('stg_smime_mail')}</h3>
          <SelectField
            label={t('stg_smime_sign_label')}
            value={data.sign}
            onChange={(sign) => save.mutate({ sign })}
            options={[
              { value: 'default' as const, label: fmt(t('stg_smime_sign_default'), { value: t(SIGN_KEY[data.signDefault] ?? 'stg_smime_sign_off') }) },
              ...(['off', 'internal', 'all'] as const).map((value) => ({ value, label: t(SIGN_KEY[value]) })),
            ]}
          />
          <CheckField label={t('stg_smime_encrypt')} hint={t('stg_smime_encrypt_hint')} checked={data.autoEncrypt}
            onChange={(autoEncrypt) => save.mutate({ autoEncrypt })} />
          <CheckField label={t('stg_smime_verify')} checked={data.verifyIncoming} onChange={(verifyIncoming) => save.mutate({ verifyIncoming })} />
        </>
      )}
      <h3 className={HEADING}>{t('stg_smime_contacts')}</h3>
      <p className="text-xs text-fg-subtle">{t('stg_smime_contacts_hint')}</p>
      {contacts.data && contacts.data.length > 0 && (
        <ul className="divide-y divide-line">
          {contacts.data.map((c) => {
            const address = clean(c.address) ?? '';
            return (
              <li key={c.id} className="flex items-center gap-3 py-2 text-sm">
                <div className="flex-1 min-w-0">
                  <p className="text-fg truncate" title={`${address}\n${groupFingerprint(c.fingerprint)}`}>{address}</p>
                  <p className="text-xs text-fg-subtle">
                    {fmt(t('stg_smime_contact_meta'), {
                      date: date(c.notAfter), trust: t(c.trust === 'VERIFIED' ? 'stg_smime_verified' : 'stg_smime_accepted'),
                    })}
                  </p>
                </div>
                <button type="button" className="btn-ghost text-xs" disabled={remove.isPending} aria-label={`${t('stg_smime_remove')}: ${address}`}
                  onClick={async () => {
                    const ok = await confirmDialog({
                      title: t('stg_smime_remove_title'), message: fmt(t('stg_smime_remove_body'), { address }), confirmLabel: t('stg_smime_remove'),
                    });
                    if (ok) remove.mutate(c.id);
                  }}>
                  {t('stg_smime_remove')}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <button type="button" className="btn-secondary" onClick={() => fileInput.current?.click()}>{t('stg_smime_import')}</button>
      <input ref={fileInput} type="file" accept=".cer,.crt,.p7b,.pem,.der" hidden
        onChange={(e) => { setFile(e.target.files?.[0]); e.target.value = ''; }} />
      {file && <ContactCertDialog source={{ kind: 'file', file }} onClose={() => setFile(undefined)} />}
      {exporting && active && <ExportDialog certId={active.id} onClose={() => setExporting(false)} />}
    </Group>
  );
}
