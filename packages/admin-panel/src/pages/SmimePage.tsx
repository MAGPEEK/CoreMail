/**
 * BCP → Mail certificates (S/MIME): the organisation mail CA and its two
 * settings. Server: /admin/smime (area servers, organisation-wide admins; the CA
 * is changed by ORGANIZATION_MANAGEMENT with an MFA-verified session).
 * Contract: docs/plans/smime-security.md 9.3 / 9.4.
 */
import { Fragment, useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Download, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { FormDialog } from '../components/FormDialog.js';
import { Toggle } from '../components/Toggle.js';
import { useSmimeDate, useSmimeFail } from '../components/MailboxSmimeSection.js';
import { LoadError, Notice } from './backups/shared.js';
import { fill } from '../lib/backupOverview.js';
import { factorMissing } from '../lib/mfaPolicy.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { fingerprintText, type SmimeOverview, type SmimeSign } from '../lib/smime.js';

const KEY = ['admin-smime'];
const SIGN_KEYS = { off: 'smime_sign_off', internal: 'smime_sign_internal', all: 'smime_sign_all' } as const;

export function SmimePage() {
  const t = useT();
  const { data, isError, refetch } = useQuery({
    queryKey: KEY,
    queryFn: () => api.get<SmimeOverview>('/admin/smime'),
    refetchInterval: (q) => (q.state.data?.running ? 3000 : false),
  });
  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_smime" description={t('smime_server_note')} />
      {isError && <LoadError onRetry={() => void refetch()} />}
      {data && (data.ca ? <Authority data={data} ca={data.ca} /> : <CreateAuthority />)}
    </div>
  );
}

/** Calls that answer "as GET" put the answer into the cache. */
function useOverviewMutation<V>(call: (v: V) => Promise<SmimeOverview>, message: string) {
  const qc = useQueryClient();
  const fail = useSmimeFail();
  return useMutation({
    mutationFn: call,
    onSuccess: (next) => { qc.setQueryData(KEY, next); toast.success(message); },
    onError: fail,
  });
}

function CreateAuthority() {
  const t = useT();
  const id = useId();
  const permissions = usePermissions();
  const orgAdmin = permissions.role === 'ORGANIZATION_MANAGEMENT';
  const noFactor = factorMissing(permissions);
  const [typed, setTyped] = useState<string | null>(null);
  const { data: settings } = useQuery({
    queryKey: ['admin-settings-orgname'], queryFn: () => api.get<{ orgName?: string }>('/admin/settings'),
    enabled: orgAdmin, meta: { silentError: true },
  });
  const name = typed ?? settings?.orgName ?? '';
  const create = useOverviewMutation(() => api.post<SmimeOverview>('/admin/smime/ca', { name: name.trim() }), t('smime_created'));

  return (
    <section className="card max-w-2xl space-y-4 text-sm">
      <p className="text-fg-muted">{t('smime_no_ca')}</p>
      {orgAdmin && (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !noFactor) create.mutate(undefined); }}>
          <div>
            <label className="field-label" htmlFor={id}>{t('smime_org_name')}</label>
            <input id={id} className="input" maxLength={64} value={name} onChange={(e) => setTyped(e.target.value)} />
          </div>
          {noFactor && <p className="text-xs text-fg-muted">{t('smime_needs_factor')}</p>}
          <button type="submit" className="btn-primary" disabled={!name.trim() || noFactor || create.isPending}>{t('smime_create')}</button>
        </form>
      )}
    </section>
  );
}

function Authority({ data, ca }: { data: SmimeOverview; ca: NonNullable<SmimeOverview['ca']> }) {
  const t = useT();
  const date = useSmimeDate();
  const fail = useSmimeFail();
  const qc = useQueryClient();
  const permissions = usePermissions();
  const signId = useId();
  const [deleting, setDeleting] = useState(false);
  const orgAdmin = permissions.role === 'ORGANIZATION_MANAGEMENT';
  const noFactor = factorMissing(permissions);
  const canSettings = permissions.can('servers', 'write');

  const renew = useOverviewMutation(() => api.post<SmimeOverview>('/admin/smime/ca/renew', {}), t('smime_renewed_ca'));
  const save = useOverviewMutation(
    (patch: { autoIssue?: boolean; signDefault?: SmimeSign }) => api.put<SmimeOverview>('/admin/smime/settings', patch), t('smime_saved'));
  const issueAll = useMutation({
    mutationFn: () => api.post('/admin/smime/issue-all', {}),
    // no immediate reload: it could still answer "not running" and polling would never start
    onSuccess: () => qc.setQueryData<SmimeOverview>(KEY, (old) => old && { ...old, running: true }),
    onError: fail,
  });
  const fingerprint = fingerprintText(ca.fingerprint);

  return (
    <div className="max-w-2xl space-y-6 text-sm">
      {data.keys === 'unreadable' && <Notice tone="error">{t('smime_keys_unreadable')}</Notice>}
      {!data.rsaV15 && <Notice tone="warn">{t('smime_rsa_v15')}</Notice>}
      <div className="card divide-y divide-line !py-0 max-sm:!px-3">
        <section className="space-y-3 py-5">
          <div>
            <h2 className="break-words text-base font-semibold text-fg">{ca.name}</h2>
            <p className="text-fg-muted">{fill(t('smime_valid_until'), { date: date(ca.notAfter) })}</p>
          </div>
          <div>
            <p className="field-label">{t('smime_fingerprint')}</p>
            <div className="flex items-start gap-2">
              {/* breaks between pairs only, so it can be compared by phone */}
              <code className="min-w-0 font-mono text-xs text-fg">
                {fingerprint.split(':').map((pair, i) => <Fragment key={i}>{i > 0 && <>:<wbr /></>}{pair}</Fragment>)}
              </code>
              <button type="button" className="btn-icon shrink-0" title={t('smime_copy_fingerprint')} aria-label={t('smime_copy_fingerprint')}
                onClick={() => { void copyToClipboard(fingerprint).then(() => toast.success(t('smime_copied'))); }}>
                <Copy size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
          {/* public file of this server, not under /api */}
          <a href="/pki/mail-ca.crt" download="mail-ca.crt" className="btn-secondary inline-flex max-w-full items-center gap-1.5 max-sm:!px-1.5">
            <Download size={14} className="shrink-0 max-sm:hidden" aria-hidden="true" />
            <span className="min-w-0 break-words">{t('smime_download_ca')}</span>
          </a>
          {ca.uncoveredDomains.length > 0 && (
            <Notice tone="warn" action={orgAdmin && (
              <button type="button" className="btn-secondary" disabled={noFactor || renew.isPending} onClick={() => renew.mutate(undefined)}>
                {t('smime_renew_ca')}
              </button>
            )}>
              {fill(t('smime_uncovered_domains'), { list: ca.uncoveredDomains.join(', ') })}
            </Notice>
          )}
        </section>

        <section className="space-y-3 py-5">
          <div className="flex items-center justify-between gap-4">
            <span className="text-fg">{t('smime_auto_issue')}</span>
            {canSettings
              ? <Toggle active={data.autoIssue} label={t('smime_auto_issue')} disabled={save.isPending} onToggle={() => save.mutate({ autoIssue: !data.autoIssue })} />
              : <span className="text-fg-muted">{t(data.autoIssue ? 'smime_on' : 'smime_sign_off')}</span>}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={signId} className="text-fg">{t('smime_sign_default')}</label>
            {canSettings ? (
              <select id={signId} className="input w-60 max-w-full" value={data.signDefault} disabled={save.isPending}
                onChange={(e) => save.mutate({ signDefault: e.target.value as SmimeSign })}>
                {(Object.keys(SIGN_KEYS) as SmimeSign[]).map((v) => <option key={v} value={v}>{t(SIGN_KEYS[v])}</option>)}
              </select>
            ) : <span id={signId} className="text-fg-muted">{t(SIGN_KEYS[data.signDefault])}</span>}
          </div>
        </section>

        <section className="flex flex-wrap items-center justify-between gap-3 py-5">
          <p className="text-fg" role="status">{fill(t('smime_count'), { n: data.mailboxes.withCertificate, total: data.mailboxes.total })}</p>
          {permissions.can('recipients', 'write') && (
            <button type="button" className="btn-secondary inline-flex items-center gap-1.5" disabled={data.running || issueAll.isPending} onClick={() => issueAll.mutate()}>
              {data.running && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              {t(data.running ? 'smime_issuing' : 'smime_issue_missing')}
            </button>
          )}
        </section>
      </div>

      {orgAdmin && (
        <div className="space-y-1">
          <button type="button" className="btn-secondary text-danger-fg" disabled={noFactor} onClick={() => setDeleting(true)}>{t('smime_delete_ca')}</button>
          {noFactor && <p className="text-xs text-fg-muted">{t('smime_needs_factor')}</p>}
        </div>
      )}
      {deleting && <DeleteAuthority name={ca.name} onClose={() => setDeleting(false)} />}
    </div>
  );
}

function DeleteAuthority({ name, onClose }: { name: string; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const fail = useSmimeFail();
  const qc = useQueryClient();
  const [typed, setTyped] = useState('');
  const remove = useMutation({
    mutationFn: () => api.deleteWithBody('/admin/smime/ca', { confirmName: typed }),
    onSuccess: () => { toast.success(t('smime_deleted_ca')); onClose(); void qc.invalidateQueries({ queryKey: KEY }); },
    onError: fail,
  });
  return (
    <FormDialog title={t('smime_delete_ca')} onClose={onClose} onSubmit={() => remove.mutate()} canSave={typed === name} busy={remove.isPending} submitLabel={t('smime_delete_ca')}>
      <p className="text-fg-muted">{t('smime_delete_ca_text')}</p>
      <div>
        <label className="field-label break-words" htmlFor={id}>{fill(t('smime_delete_ca_type'), { name })}</label>
        <input id={id} autoFocus autoComplete="off" spellCheck={false} className="input" value={typed} onChange={(e) => setTyped(e.target.value)} />
      </div>
    </FormDialog>
  );
}
