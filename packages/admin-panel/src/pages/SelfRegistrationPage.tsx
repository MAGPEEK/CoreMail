/**
 * 10.6: BCP → Authentifizierung → Selbstregistrierung (docs/self-registration.md).
 * Server: api-gateway routes/admin/self-registration.ts (area recipients).
 *
 *  - Settings (switch, allowed domains, approval): organisation-wide admins only
 *    (a scoped admin gets 403 from the server; the section is not shown).
 *  - Pending approvals: every admin with read access to recipients sees the
 *    accounts of its scope; approve / reject need write access.
 *  - 12.4: invite codes are no longer managed here (API only). An installation that
 *    still requires one keeps the requirement and can switch it off on this page.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { Toggle } from '../components/Toggle.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { useT } from '../i18n/useT.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useLanguageStore } from '../store/language.js';
import { needsDomain, sameIds, type PendingView, type SelfRegistrationMode, type SelfRegistrationView } from '../lib/selfRegistration.js';
import { LoadError } from './backups/shared.js';

function SwitchRow({ label, hint, active, disabled, onToggle }: {
  label: string; hint: ReactNode; active: boolean; disabled: boolean; onToggle: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div>
        <p className="text-sm font-medium text-fg">{label}</p>
        <p className="text-sm text-fg-subtle">{hint}</p>
      </div>
      <Toggle active={active} disabled={disabled} label={label} onToggle={onToggle} />
    </div>
  );
}

export function SelfRegistrationPage() {
  const t = useT();
  const lang = useLanguageStore((x) => x.lang);
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { can, scoped, ready } = usePermissions();
  const canWrite = can('recipients', 'write');
  const orgWide = ready && !scoped;

  const settings = useQuery<SelfRegistrationView>({
    queryKey: ['admin-selfreg-settings'],
    queryFn: () => api.get('/admin/self-registration/settings'),
    enabled: orgWide,
  });
  const s = settings.data;
  const pendingQuery = useQuery<{ pending: PendingView[] }>({
    queryKey: ['admin-selfreg-pending'],
    queryFn: () => api.get('/admin/self-registration/pending'),
    refetchInterval: 60_000,
  });

  // Local draft of the settings form
  const [enabled, setEnabled] = useState(false);
  const [domainIds, setDomainIds] = useState<string[]>([]);
  const [mode, setMode] = useState<SelfRegistrationMode>('approval');
  const [inviteOnly, setInviteOnly] = useState(false);
  const resetDraft = (v: SelfRegistrationView) => {
    setEnabled(v.enabled); setDomainIds(v.domainIds); setMode(v.mode); setInviteOnly(v.inviteOnly);
  };
  // keyed on the editable values: a background refetch keeps the draft
  useEffect(() => { if (s) resetDraft(s); }, [s && JSON.stringify([s.enabled, s.domainIds, s.mode, s.inviteOnly])]); // eslint-disable-line react-hooks/exhaustive-deps
  // 10.12: SaveBar count = number of changed settings
  const count = s ? [enabled !== s.enabled, mode !== s.mode, inviteOnly !== s.inviteOnly, !sameIds(domainIds, s.domainIds)].filter(Boolean).length : 0;
  const noDomain = !!s && needsDomain(enabled, domainIds, s.domains);

  const saveSettings = useMutation({
    mutationFn: () => api.put<SelfRegistrationView>('/admin/self-registration/settings', { enabled, domainIds, mode, inviteOnly }),
    onSuccess: (v) => { toast.success(t('sr_saved')); qc.setQueryData(['admin-selfreg-settings'], v); },
    onError: (e: Error) => toast.error(e.message),
  });
  const decide = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'approve' | 'reject' }) =>
      api.post(`/admin/self-registration/pending/${encodeURIComponent(id)}/${action}`, {}),
    onSuccess: (_r, v) => {
      toast.success(t(v.action === 'approve' ? 'sr_approved' : 'sr_rejected'));
      void qc.invalidateQueries({ queryKey: ['admin-selfreg-pending'] });
      void qc.invalidateQueries({ queryKey: ['admin-mailboxes'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const reject = async (id: string) => {
    if (await confirm({ title: t('aux_sr_reject_title'), message: t('aux_sr_reject_message'), confirmLabel: t('sr_reject') })) decide.mutate({ id, action: 'reject' });
  };

  const pending = pendingQuery.data?.pending ?? [];
  const toggleDomain = (id: string) =>
    setDomainIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  return (
    <div className={`${PAGE_CLASS} space-y-6`}>
      <PageHeader titleKey="nav_self_registration" />

      {ready && scoped && <p className="text-sm text-fg-subtle">{t('sr_org_only_hint')}</p>}

      {orgWide && !s && settings.isError && <LoadError onRetry={() => { void settings.refetch(); }} />}
      {orgWide && s && (
        <section className="bg-surface border border-line rounded divide-y divide-line">
          <SwitchRow label={t('sr_switch_label')} hint={t('sr_switch_hint')}
            active={enabled} disabled={!canWrite} onToggle={() => setEnabled((v) => !v)} />
          {enabled && (
            <>
              <div role="group" aria-labelledby="sr-domains" className="flex flex-col gap-2 sm:flex-row sm:justify-between sm:gap-8 px-4 py-3">
                <div className="shrink-0">
                  <p id="sr-domains" className="text-sm font-medium text-fg">{t('sr_domains')}</p>
                  {noDomain && <p role="status" className="text-sm text-warning-fg">{t('sr_warn_no_domain')}</p>}
                </div>
                <div className="flex flex-wrap gap-x-6 gap-y-2 sm:justify-end">
                  {s.domains.map((d) => (
                    <label key={d.id} className="flex items-center gap-2 text-sm text-fg-muted">
                      <input type="checkbox" checked={domainIds.includes(d.id)} disabled={!canWrite} onChange={() => toggleDomain(d.id)} />
                      {d.name}
                      {!d.active && <span className="text-fg-subtle">({t('sr_domain_inactive')})</span>}
                    </label>
                  ))}
                </div>
              </div>
              <SwitchRow label={t('sr_approval')} hint={t(mode === 'approval' ? 'sr_approval_on' : 'sr_approval_off')}
                active={mode === 'approval'} disabled={!canWrite} onToggle={() => setMode((m) => (m === 'approval' ? 'immediate' : 'approval'))} />
              {s.inviteOnly && (
                <SwitchRow label={t('sr_invite_only')} hint={t('sr_invite_only_hint')}
                  active={inviteOnly} disabled={!canWrite} onToggle={() => setInviteOnly((v) => !v)} />
              )}
            </>
          )}
        </section>
      )}

      {pendingQuery.isError && !pendingQuery.data && <LoadError onRetry={() => { void pendingQuery.refetch(); }} />}
      {scoped && pendingQuery.data && pending.length === 0 && <p className="text-sm text-fg-subtle">{t('sr_pending_none')}</p>}
      {pending.length > 0 && (
        <section aria-labelledby="sr-pending" className="space-y-2">
          <h2 id="sr-pending" className="text-base font-semibold text-fg">{t('sr_pending_title')}</h2>
          <ul className="bg-surface border border-line rounded divide-y divide-line">
            {pending.map((p) => (
              <li key={p.id} className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-fg break-words">{p.displayName}</p>
                  <p className="text-sm text-fg-subtle break-words">
                    {[p.email, new Date(p.createdAt).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }), p.ipAddress].filter(Boolean).join(' · ')}
                  </p>
                </div>
                {canWrite && (
                  <div className="flex gap-2 shrink-0">
                    <button type="button" className="btn-secondary" disabled={decide.isPending}
                      aria-label={`${t('sr_reject')}: ${p.email}`} onClick={() => { void reject(p.id); }}>
                      {t('sr_reject')}
                    </button>
                    <button type="button" className="btn-secondary" disabled={decide.isPending}
                      aria-label={`${t('sr_approve')}: ${p.email}`} onClick={() => decide.mutate({ id: p.id, action: 'approve' })}>
                      {t('sr_approve')}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {orgWide && s && (
        <SaveBar count={count} saving={saveSettings.isPending} canWrite={canWrite && !noDomain}
          onSave={() => saveSettings.mutate()} onDiscard={() => resetDraft(s)} />
      )}
    </div>
  );
}
