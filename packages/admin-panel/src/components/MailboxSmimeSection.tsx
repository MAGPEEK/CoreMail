/**
 * Mailbox and shared-mailbox panel → Mail certificate (S/MIME). Server:
 * /admin/smime/{mailboxes|shared-mailboxes}/:id and /admin/smime/keys/:keyId —
 * writes need recipients write (admin accounts: ORGANIZATION_MANAGEMENT),
 * export and key deletion ORGANIZATION_MANAGEMENT; import, export and key
 * deletion need an MFA-verified session.
 */
import { useId, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api, downloadFileNamed } from '../api/client.js';
import { FormDialog } from './FormDialog.js';
import { useConfirm } from './ConfirmDialog.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useT } from '../i18n/useT.js';
import { useLanguageStore } from '../store/language.js';
import { ApiError, errorMessage } from '../lib/errors.js';
import { fill } from '../lib/backupOverview.js';
import { contentDispositionName } from '../lib/backupNames.js';
import { factorMissing } from '../lib/mfaPolicy.js';
import {
  P12_MIN_PASSWORD, exportPasswordProblem, mailboxCertState, smimeErrorKey,
  type SmimeCert, type SmimeMailbox,
} from '../lib/smime.js';

/** Toast text of a failed S/MIME request. */
export function useSmimeFail() {
  const t = useT();
  return (e: unknown) => {
    const key = smimeErrorKey(e instanceof ApiError ? e.code : undefined);
    toast.error(key ? t(key) : errorMessage(e));
  };
}

export function useSmimeDate() {
  const lang = useLanguageStore((s) => s.lang);
  return (iso: string) => new Date(iso).toLocaleDateString(lang === 'de' ? 'de-DE' : 'en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

type Dialog = { kind: 'import' } | { kind: 'revoke' | 'export'; cert: SmimeCert };

export function MailboxSmimeSection({ kind, id, role }: {
  kind: 'mailboxes' | 'shared-mailboxes';
  id: string;
  /** Role of a user mailbox: admin accounts are changed by ORGANIZATION_MANAGEMENT only. */
  role?: string;
}) {
  const t = useT();
  const date = useSmimeDate();
  const fail = useSmimeFail();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const permissions = usePermissions();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const base = `/admin/smime/${kind}/${id}`;
  const key = ['admin-smime-mailbox', kind, id];
  const { data, isError, error } = useQuery({ queryKey: key, queryFn: () => api.get<SmimeMailbox>(base) });

  const done = (message: string) => {
    toast.success(message);
    setDialog(null);
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ['admin-smime'] });
  };
  const issue = useMutation({ mutationFn: () => api.post(`${base}/issue`, {}), onSuccess: () => done(t('smime_issued')), onError: fail });
  const wipe = useMutation({
    mutationFn: (keyId: string) => api.delete(`/admin/smime/keys/${keyId}/key`),
    onSuccess: () => done(t('smime_key_deleted')), onError: fail,
  });

  if (isError) return <p className="text-sm text-danger-fg" role="alert">{errorMessage(error)}</p>;
  if (!data) return <p className="text-sm text-fg-muted">…</p>;

  const mayWrite = permissions.can('recipients', 'write') && permissions.canManage(role);
  const orgAdmin = permissions.role === 'ORGANIZATION_MANAGEMENT';
  const noFactor = factorMissing(permissions);
  const state = mailboxCertState(data);
  const statusText = state.kind === 'valid'
    ? fill(t(state.cert.source === 'IMPORTED' ? 'smime_st_valid_imported' : 'smime_st_valid_issued'), { date: date(state.cert.notAfter) })
    : state.kind === 'expired' ? fill(t('smime_st_expired'), { date: date(state.cert.notAfter) })
      : t(state.kind === 'revoked' ? 'smime_st_revoked' : 'smime_st_none');
  const active = data.active;

  const exportButton = (cert: SmimeCert) => orgAdmin && cert.hasKey !== false && (
    <button type="button" className="btn-secondary text-xs" disabled={noFactor} onClick={() => setDialog({ kind: 'export', cert })}>
      {t('smime_export')}
    </button>
  );

  return (
    <div className="space-y-3 text-sm">
      <p className={state.kind === 'expired' || state.kind === 'revoked' ? 'font-medium text-warning-fg' : 'font-medium text-fg'}>{statusText}</p>
      {data.uncoveredAddresses.length > 0 && (
        <p className="text-warning-fg break-words">{fill(t('smime_uncovered_addresses'), { list: data.uncoveredAddresses.join(', ') })}</p>
      )}

      {mayWrite && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-primary" disabled={issue.isPending} onClick={() => issue.mutate()}>
            {t(active ? 'smime_renew' : 'smime_issue')}
          </button>
          <button type="button" className="btn-secondary" disabled={noFactor} onClick={() => setDialog({ kind: 'import' })}>
            {t('smime_import')}
          </button>
          {active && (
            <button type="button" className="btn-secondary text-danger-fg" onClick={() => setDialog({ kind: 'revoke', cert: active })}>
              {t('smime_revoke')}
            </button>
          )}
        </div>
      )}
      {noFactor && (mayWrite || orgAdmin) && <p className="text-xs text-fg-muted">{t('smime_needs_factor')}</p>}

      {((orgAdmin && active) || data.earlier.length > 0) && (
        <details className="border-t border-line pt-3">
          <summary className="cursor-pointer text-fg-muted">{t('smime_more')}</summary>
          <div className="mt-3 space-y-3">
            {active && exportButton(active)}
            {data.earlier.length > 0 && (
              <>
                <h3 className="font-semibold text-fg">{t('smime_earlier')}</h3>
                <ul className="divide-y divide-line">
                  {data.earlier.map((c) => (
                    <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <div className="min-w-0">
                        <p className="text-fg">{fill(t('smime_valid_until'), { date: date(c.notAfter) })}</p>
                        <p className="break-all text-xs text-fg-muted">
                          {[t(c.status === 'REVOKED' ? 'smime_st_revoked' : 'smime_st_superseded'),
                            ...(c.hasKey === false ? [t('smime_no_key')] : []), c.addresses.join(', ')].join(' · ')}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {exportButton(c)}
                        {mayWrite && c.status === 'SUPERSEDED' && (
                          <button type="button" className="btn-secondary text-xs text-danger-fg" onClick={() => setDialog({ kind: 'revoke', cert: c })}>
                            {t('smime_revoke')}
                          </button>
                        )}
                        {orgAdmin && c.hasKey !== false && (
                          <button type="button" className="btn-secondary text-xs text-danger-fg" disabled={noFactor || wipe.isPending}
                            onClick={async () => {
                              if (await confirm({ title: t('smime_delete_key_title'), message: t('smime_delete_key_text'), confirmLabel: t('smime_delete_key_ok') })) wipe.mutate(c.id);
                            }}>
                            {t('smime_delete_key')}
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </details>
      )}

      {dialog?.kind === 'import' && <ImportDialog path={`${base}/import`} onClose={() => setDialog(null)} onDone={() => done(t('smime_imported'))} />}
      {dialog?.kind === 'revoke' && <RevokeDialog cert={dialog.cert} onClose={() => setDialog(null)} onDone={() => done(t('smime_revoked_toast'))} />}
      {dialog?.kind === 'export' && <ExportDialog cert={dialog.cert} onClose={() => setDialog(null)} onDone={() => { setDialog(null); void qc.invalidateQueries({ queryKey: key }); }} />}
    </div>
  );
}

// ── Dialogs ──────────────────────────────────────────────────────────────────

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div>
      <label className="field-label" htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  );
}

function ImportDialog({ path, onClose, onDone }: { path: string; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const fail = useSmimeFail();
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const save = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.append('password', password);
      form.append('file', file!);
      return api.postForm(path, form);
    },
    onSuccess: onDone, onError: fail,
  });
  return (
    <FormDialog title={t('smime_import_title')} onClose={onClose} onSubmit={() => save.mutate()} canSave={!!file} busy={save.isPending} submitLabel={t('smime_import_ok')}>
      <Field label={t('smime_import_file')}>
        {(id) => <input id={id} type="file" accept=".p12,.pfx,application/x-pkcs12" className="input" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />}
      </Field>
      <Field label={t('smime_password')}>
        {(id) => <input id={id} type="password" autoComplete="off" className="input" value={password} onChange={(e) => setPassword(e.target.value)} />}
      </Field>
    </FormDialog>
  );
}

function RevokeDialog({ cert, onClose, onDone }: { cert: SmimeCert; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const fail = useSmimeFail();
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: () => api.post(`/admin/smime/keys/${cert.id}/revoke`, { reason: reason.trim() }),
    onSuccess: onDone, onError: fail,
  });
  return (
    <FormDialog title={t('smime_revoke_title')} onClose={onClose} onSubmit={() => save.mutate()} canSave={reason.trim() !== ''} busy={save.isPending} submitLabel={t('smime_revoke_ok')}>
      <p className="text-fg-muted">{t('smime_revoke_text')}</p>
      <Field label={t('smime_revoke_reason')}>
        {(id) => <input id={id} autoFocus className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />}
      </Field>
    </FormDialog>
  );
}

function ExportDialog({ cert, onClose, onDone }: { cert: SmimeCert; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const fail = useSmimeFail();
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const problem = exportPasswordProblem(password, repeat);
  // the password goes in the body, never into a URL
  const save = useMutation({
    mutationFn: () => downloadFileNamed(`/admin/smime/keys/${cert.id}/export`, `${cert.addresses[0] ?? 'certificate'}.p12`, contentDispositionName,
      { method: 'POST', body: JSON.stringify({ password }) }),
    onSuccess: onDone, onError: fail,
  });
  return (
    <FormDialog title={t('smime_export_title')} onClose={onClose} onSubmit={() => save.mutate()} canSave={!problem} busy={save.isPending} submitLabel={t('smime_export_ok')}>
      <p className="text-fg-muted">{t('smime_export_hint')}</p>
      <Field label={t('smime_password')}>
        {(id) => <input id={id} type="password" autoComplete="new-password" autoFocus minLength={P12_MIN_PASSWORD} className="input" value={password} onChange={(e) => setPassword(e.target.value)} />}
      </Field>
      <Field label={t('smime_password_repeat')}>
        {(id) => <input id={id} type="password" autoComplete="new-password" className="input" value={repeat} onChange={(e) => setRepeat(e.target.value)} />}
      </Field>
      {repeat !== '' && problem && <p className="text-xs text-danger-fg" role="alert">{t(problem)}</p>}
    </FormDialog>
  );
}
