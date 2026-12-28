/**
 * LDAP directory (/ldap): one row per domain, and one form per connection.
 * Server: api-gateway routes/admin/ldap.ts (area identity).
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, Plus } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { WriteGuard } from '../components/Can.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { fill } from '../lib/backupOverview.js';
import { ApiError, errorMessage } from '../lib/errors.js';
import { invalidFields, ldapForm, ldapPayload, type LdapConfig, type LdapForm, type LdapSummary, type LdapTestResult } from '../lib/ldap.js';
import { changeCount, hasUnsaved } from '../lib/unsaved.js';
import { LoadError } from './backups/shared.js';
import { LdapFields } from './ldap/LdapFields.js';
import { LdapList } from './ldap/LdapList.js';
import { StateLine } from './ldap/StateLine.js';

interface Domain { id: string; name: string }

/** Refusals of the save and of the test that have a text here. */
const ERROR_TEXTS: Record<string, TranslationKey> = { BIND_PASSWORD_REQUIRED: 'ldp_password_again', LDAP_TLS_REQUIRED: 'ldp_enc_refused', LDAP_CHANGED: 'ldp_changed' };

function useErrorText() {
  const t = useT();
  return (e: unknown): string => {
    const key = e instanceof ApiError && e.code ? ERROR_TEXTS[e.code] : undefined;
    return key ? t(key) : errorMessage(e);
  };
}

function TestResult({ result: r }: { result: LdapTestResult }) {
  const t = useT();
  const failed = r.steps?.find((s) => !s.ok);
  const found = r.usersFound;
  const { lookup } = r;
  const text = r.success
    ? typeof found === 'string' ? t('ldp_test_ok_more')
      : fill(t(!found ? 'ldp_test_ok_none' : found === 1 ? 'ldp_test_ok_one' : 'ldp_test_ok_many'), { n: found ?? 0 })
    : t(failed?.step === 'search' ? 'ldp_test_search_failed' : 'ldp_test_bind_failed');
  return (
    <div className="min-w-0 break-words text-sm">
      <StateLine on={r.success && found !== 0} tone={r.success ? 'warning' : 'danger'}>{text}</StateLine>
      {!r.success && <p className="text-fg-muted">{failed?.detail ?? r.message}</p>}
      {lookup && (
        <p className={lookup.found && !lookup.ambiguous && lookup.mailMatches ? 'text-fg-muted' : 'text-warning-fg'}>
          {fill(t(!lookup.found ? 'ldp_lookup_none' : lookup.ambiguous ? 'ldp_lookup_ambiguous' : lookup.mailMatches ? 'ldp_lookup_found' : 'ldp_lookup_mismatch'), { email: lookup.email })}
        </p>
      )}
    </div>
  );
}

function ConnectionForm({ stored, domains, onSaved }: { stored: LdapConfig | null; domains: Domain[]; onSaved: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const canWrite = usePermissions().can('identity', 'write');
  const [saved] = useState(() => ldapForm(stored, domains.length === 1 ? domains[0]!.id : ''));
  const [form, setForm] = useState<LdapForm>(saved);
  const [testEmail, setTestEmail] = useState('');
  const [tried, setTried] = useState(false);
  const invalid = invalidFields(stored, form);
  const count = changeCount(saved, form);
  const incomplete = tried && invalid.size > 0 ? t('ldp_incomplete') : null;

  const save = useMutation({
    mutationFn: () => api.put<LdapConfig>(`/admin/ldap/${form.domainId}`, ldapPayload(stored, form)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-ldap'] });
      toast.success(t('ldp_saved'));
      onSaved();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const test = useMutation({
    mutationFn: (v: { form: LdapForm; email: string }) => api.post<LdapTestResult>(`/admin/ldap/${v.form.domainId}/test`, {
      config: ldapPayload(stored, v.form), ...(v.email.trim() ? { email: v.email.trim() } : {}),
    }),
    meta: { silentError: true },
  });
  // a result belongs to the values it was made with
  const current = test.variables?.form === form && test.variables.email === testEmail;
  const whenValid = (run: () => void) => { if (invalid.size) setTried(true); else run(); };

  return (
    <>
      <WriteGuard area="identity">
        <div className="rounded border border-line bg-surface">
          <LdapFields stored={stored} domains={domains} form={form} onChange={setForm} invalid={tried ? invalid : new Set()}
            testEmail={testEmail} onTestEmail={setTestEmail} />
          {canWrite && (
            <div className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-3">
              <button type="button" className="btn-secondary" disabled={test.isPending} onClick={() => whenValid(() => test.mutate({ form, email: testEmail }))}>
                {t(test.isPending ? 'ldp_testing' : 'ldp_test')}
              </button>
              <div role="status" className="min-w-0 flex-1">
                {incomplete && count === 0 && <p className="text-sm text-danger-fg">{incomplete}</p>}
                {current && test.data ? <TestResult result={test.data} />
                  : current && test.isError && <p className="text-sm text-danger-fg">{errorText(test.error)}</p>}
              </div>
            </div>
          )}
        </div>
      </WriteGuard>
      <SaveBar count={count} saving={save.isPending} canWrite={canWrite} error={count > 0 ? incomplete : null}
        onSave={() => whenValid(() => save.mutate())} onDiscard={() => { setForm(saved); setTried(false); }} />
    </>
  );
}

/** Loads the values fresh on every opening; without them there is no form to save. */
function Connection({ domainId, domains, onSaved }: { domainId: string; domains: Domain[]; onSaved: () => void }) {
  const t = useT();
  const canWrite = usePermissions().can('identity', 'write');
  const { data, isError, refetch } = useQuery<LdapConfig>({
    queryKey: ['admin-ldap', domainId], queryFn: () => api.get(`/admin/ldap/${domainId}`), gcTime: 0, staleTime: Infinity,
  });
  if (!data) return isError ? <LoadError onRetry={() => { void refetch(); }} /> : <p role="status" className="text-sm text-fg-muted">{t('action_loading')}</p>;
  return (
    <>
      <h2 className="mb-3 break-words text-base font-semibold text-fg">{fill(t(canWrite ? 'ldp_edit_title' : 'ldp_view_title'), { domain: data.domainName })}</h2>
      <ConnectionForm stored={data} domains={domains} onSaved={onSaved} />
    </>
  );
}

export function LdapPage() {
  const t = useT();
  const confirm = useConfirm();
  const canWrite = usePermissions().can('identity', 'write');
  /** null = the list, 'new' = a new connection, else the domain. */
  const [open, setOpen] = useState<string | null>(null);
  const configs = useQuery<LdapSummary[]>({ queryKey: ['admin-ldap'], queryFn: () => api.get('/admin/ldap') });
  const domains = useQuery<Domain[]>({ queryKey: ['admin-sso-domains'], queryFn: () => api.get('/admin/sso/domains'), enabled: canWrite });
  const free = configs.data && domains.data?.filter((d) => !configs.data.some((c) => c.domainId === d.id));

  const back = async () => {
    if (hasUnsaved() && !(await confirm({
      title: t('unsaved_leave_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_leave_confirm'),
    }))) return;
    setOpen(null);
  };

  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_ldap" action={open === null && canWrite && configs.data && free?.length !== 0 && (
        <button type="button" className="btn-primary" onClick={() => setOpen('new')}><Plus size={14} aria-hidden="true" /> {t('ldp_new')}</button>
      )} />

      {open !== null && (
        <button type="button" onClick={() => { void back(); }} className="mb-4 flex items-center gap-1 text-sm text-accent-fg hover:underline">
          <ChevronLeft size={14} aria-hidden="true" /> {t('ldp_back')}
        </button>
      )}

      {open === null && (configs.data ? <LdapList configs={configs.data} onOpen={setOpen} />
        : configs.isError ? <LoadError onRetry={() => { void configs.refetch(); }} />
          : <p role="status" className="text-sm text-fg-muted">{t('action_loading')}</p>)}

      {open === 'new' && (free ? (
        <>
          <h2 className="mb-3 text-base font-semibold text-fg">{t('ldp_new_title')}</h2>
          <ConnectionForm stored={null} domains={free} onSaved={() => setOpen(null)} />
        </>
      ) : domains.isError ? <LoadError onRetry={() => { void domains.refetch(); }} />
        : <p role="status" className="text-sm text-fg-muted">{t('action_loading')}</p>)}

      {open !== null && open !== 'new' && <Connection key={open} domainId={open} domains={[]} onSaved={() => setOpen(null)} />}
    </div>
  );
}
