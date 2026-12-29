/**
 * 10.6: BCP → Authentifizierung → Passwort-Zurücksetzung. Self-service password
 * reset: the switch, the two delivery methods (confirmed external recovery
 * address; own mailbox — skipped automatically while others can read it), the
 * admin exclusion, and how many accounts have a confirmed recovery address.
 * Server: api-gateway GET/PUT /admin/settings/password-reset (area organisation),
 * docs/password-reset.md. 10.12: the switches change a draft, saved via the SaveBar
 * (only the changed fields are sent; audited server-side).
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { AlertTriangle, Info, RefreshCw } from 'lucide-react';
import { api } from '../api/client.js';
import { Toggle } from '../components/Toggle.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { useT } from '../i18n/useT.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { changeCount, changedKeys } from '../lib/unsaved.js';

interface SsprView {
  enabled: boolean;
  recoveryEmail: boolean;
  ownMailbox: boolean;
  allowAdmins: boolean;
  available: boolean;
  stats: { usersWithRecoveryEmail: number | null; localUsers: number | null; adminAccounts: number | null };
}

type SsprDraft = Pick<SsprView, 'enabled' | 'recoveryEmail' | 'ownMailbox' | 'allowAdmins'>;

function SwitchRow({ id, title, hint, active, disabled, onToggle }: {
  id: string; title: string; hint: string; active: boolean; disabled: boolean; onToggle: () => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <p id={id} className="text-sm font-medium text-fg">{title}</p>
        <p className="text-xs text-fg-subtle mt-0.5">{hint}</p>
      </div>
      <Toggle active={active} disabled={disabled} label={title} onToggle={onToggle} />
    </div>
  );
}

const num = (n: number | null | undefined): string => (n === null || n === undefined ? '—' : String(n));

export function SsprPage() {
  const t = useT();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const canWrite = can('organisation', 'write');

  const { data: s, refetch, isError } = useQuery<SsprView>({
    queryKey: ['admin-sspr'],
    queryFn: () => api.get('/admin/settings/password-reset'),
  });

  const saved = useMemo<SsprDraft | null>(() => (s
    ? { enabled: s.enabled, recoveryEmail: s.recoveryEmail, ownMailbox: s.ownMailbox, allowAdmins: s.allowAdmins }
    : null), [s?.enabled, s?.recoveryEmail, s?.ownMailbox, s?.allowAdmins]); // eslint-disable-line react-hooks/exhaustive-deps
  const [draft, setDraft] = useState<SsprDraft | null>(saved);
  useEffect(() => { setDraft(saved); }, [saved]);
  const count = changeCount(saved, draft);

  const save = useMutation({
    mutationFn: (patch: Partial<SsprDraft>) => api.put<SsprView>('/admin/settings/password-reset', patch),
    onSuccess: (r) => { qc.setQueryData(['admin-sspr'], r); toast.success(t('sspr_saved')); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isError) return <div className="p-6 text-sm text-danger-fg">{t('sspr_load_failed')}</div>;
  if (!s || !draft || !saved) return <div className="p-6 text-sm text-fg-subtle">…</div>;

  const busy = !canWrite || save.isPending;
  const noMethod = draft.enabled && !draft.recoveryEmail && !draft.ownMailbox;
  const toggle = (k: keyof SsprDraft) => setDraft((d) => (d ? { ...d, [k]: !d[k] } : d));
  const onSave = () => save.mutate(Object.fromEntries(changedKeys(saved, draft).map((k) => [k, draft[k]])) as Partial<SsprDraft>);

  return (
    <div className={`${PAGE_CLASS} space-y-4`}>
      <PageHeader titleKey="nav_password_reset" description={t('aux_sspr_desc')}
        action={(
          <button
            type="button" aria-label={t('action_refresh')} title={t('action_refresh')}
            onClick={() => { void refetch(); }}
            className="p-2 text-fg-subtle border border-line-strong rounded hover:bg-surface-2"
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        )} />

      {/* Master switch */}
      <section className="bg-surface border border-line rounded p-5 space-y-3" aria-labelledby="sspr-switch">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="sspr-switch" className="text-base font-semibold text-fg">{t('sspr_switch_title')}</h2>
            <p className="text-xs text-fg-subtle mt-0.5">{t('sspr_switch_hint')}</p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <span className={`text-xs px-2 py-0.5 rounded-full ${s.available ? 'bg-success-bg text-success-fg' : 'bg-surface-2 text-fg-subtle'}`}>
              {s.available ? t('sspr_status_on') : t('sspr_status_off')}
            </span>
            <Toggle active={draft.enabled} disabled={busy} label={t('sspr_switch_title')} onToggle={() => toggle('enabled')} />
          </div>
        </div>
        {noMethod && (
          <div role="status" className="flex items-center gap-2 text-xs text-warning-fg bg-warning-bg border border-warning-line rounded px-3 py-2">
            <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
            {t('sspr_no_method_warn')}
          </div>
        )}
      </section>

      {/* Methods */}
      <section className="bg-surface border border-line rounded p-5 space-y-4" aria-labelledby="sspr-methods">
        <h2 id="sspr-methods" className="text-base font-semibold text-fg">{t('sspr_methods_title')}</h2>
        <SwitchRow
          id="sspr-recovery" title={t('sspr_method_recovery')} hint={t('sspr_method_recovery_hint')}
          active={draft.recoveryEmail} disabled={busy} onToggle={() => toggle('recoveryEmail')}
        />
        <SwitchRow
          id="sspr-mailbox" title={t('sspr_method_mailbox')} hint={t('sspr_method_mailbox_hint')}
          active={draft.ownMailbox} disabled={busy} onToggle={() => toggle('ownMailbox')}
        />
      </section>

      {/* Admin accounts */}
      <section className="bg-surface border border-line rounded p-5 space-y-3" aria-labelledby="sspr-admins">
        <h2 id="sspr-admins" className="text-base font-semibold text-fg">{t('sspr_admins_title')}</h2>
        <SwitchRow
          id="sspr-admins-switch" title={t('sspr_admins_switch')} hint={t('sspr_admins_hint')}
          active={draft.allowAdmins} disabled={busy} onToggle={() => toggle('allowAdmins')}
        />
        {draft.allowAdmins && (
          <div role="status" className="flex items-center gap-2 text-xs text-warning-fg bg-warning-bg border border-warning-line rounded px-3 py-2">
            <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
            {t('sspr_admins_warn')}
          </div>
        )}
      </section>

      {/* Figures */}
      <section className="bg-surface border border-line rounded p-5" aria-labelledby="sspr-stats">
        <h2 id="sspr-stats" className="text-base font-semibold text-fg mb-3">{t('sspr_stats_title')}</h2>
        <dl className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
          <div className="bg-surface-2 rounded px-3 py-2">
            <dt className="text-xs text-fg-subtle">{t('sspr_stats_recovery')}</dt>
            <dd className="text-lg font-semibold text-fg">{num(s.stats.usersWithRecoveryEmail)}</dd>
          </div>
          <div className="bg-surface-2 rounded px-3 py-2">
            <dt className="text-xs text-fg-subtle">{t('sspr_stats_local')}</dt>
            <dd className="text-lg font-semibold text-fg">{num(s.stats.localUsers)}</dd>
          </div>
          <div className="bg-surface-2 rounded px-3 py-2">
            <dt className="text-xs text-fg-subtle">{s.allowAdmins ? t('sspr_stats_admins_included') : t('sspr_stats_admins_excluded')}</dt>
            <dd className="text-lg font-semibold text-fg">{num(s.stats.adminAccounts)}</dd>
          </div>
        </dl>
      </section>

      {/* Notes */}
      <section className="bg-surface border border-line rounded p-5" aria-labelledby="sspr-notes">
        <h2 id="sspr-notes" className="flex items-center gap-2 text-base font-semibold text-fg mb-2">
          <Info size={14} aria-hidden="true" /> {t('sspr_notes_title')}
        </h2>
        <ul className="list-disc pl-5 space-y-1 text-xs text-fg-muted">
          <li>{t('sspr_note_mfa')}</li>
          <li>{t('sspr_note_directory')}</li>
          <li>{t('sspr_note_link')}</li>
          <li>{t('sspr_note_notify')}</li>
          <li>{t('sspr_note_users')}</li>
        </ul>
      </section>

      <SaveBar count={count} saving={save.isPending} canWrite={canWrite}
        onSave={onSave} onDiscard={() => setDraft(saved)} />
    </div>
  );
}
