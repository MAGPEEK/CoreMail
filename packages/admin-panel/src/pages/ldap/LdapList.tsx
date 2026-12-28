/** The LDAP connections: one row per domain with its server, sign-in, last sync and actions. */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MoreHorizontal } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import { ActionMenu } from '../../components/ActionMenu.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useT } from '../../i18n/useT.js';
import { fill } from '../../lib/backupOverview.js';
import { errorMessage } from '../../lib/errors.js';
import { encryptionOf, intervalLabel, syncState, type LdapSummary, type LdapSyncResult } from '../../lib/ldap.js';
import { StateLine } from './StateLine.js';
import { useFmt } from '../backups/shared.js';

/** "48 Benutzer, 2 neu": what a finished run did. */
function useResultText() {
  const t = useT();
  return (r: LdapSyncResult): string => {
    if (!r.ok) return fill(t('ldp_sync_failed'), { error: r.error ?? '' });
    if (r.blocked) return fill(t('ldp_sync_blocked'), { n: r.blocked.wouldDeactivate, total: r.blocked.activeLdapUsers });
    const count = (n: number | undefined, text: string) => (n ? [fill(text, { n })] : []);
    const conflicts = r.conflicts?.length;
    return [
      r.found === 1 ? t('ldp_users_one') : fill(t('ldp_users_many'), { n: r.found ?? 0 }),
      ...count(r.created, t('ldp_created')), ...count(r.updated, t('ldp_updated')), ...count(r.deactivated, t('ldp_deactivated')),
      ...count(r.reactivated, t('ldp_reactivated')), ...count(conflicts, t(conflicts === 1 ? 'ldp_conflicts_one' : 'ldp_conflicts_many')),
    ].join(', ');
  };
}

export function LdapList({ configs, onOpen }: { configs: LdapSummary[]; onOpen: (domainId: string) => void }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const resultText = useResultText();
  const canWrite = usePermissions().can('identity', 'write');
  const reload = () => { void qc.invalidateQueries({ queryKey: ['admin-ldap'] }); };

  const sync = useMutation({
    mutationFn: ({ c, force }: { c: LdapSummary; force: boolean }) =>
      api.post<{ result: LdapSyncResult }>(`/admin/ldap/${c.domainId}/sync`, force ? { force: true } : {}),
    onSuccess: ({ result }, { c }) => {
      const message = `${c.domainName}: ${resultText({ ...result, ok: true })}`;
      if (result.blocked) toast.error(message); else toast.success(message);
    },
    onError: (e) => toast.error(errorMessage(e)),
    onSettled: reload, // a failed run is stored too
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/ldap/${id}`),
    onSuccess: () => { toast.success(t('ldp_deleted')); reload(); },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const askForce = async (c: LdapSummary, blocked: NonNullable<LdapSyncResult['blocked']>) => {
    if (await confirm({
      title: fill(t('ldp_force_title'), { domain: c.domainName }), confirmLabel: t('ldp_force'),
      message: fill(t('ldp_force_message'), { n: blocked.wouldDeactivate, total: blocked.activeLdapUsers }),
    })) sync.mutate({ c, force: true });
  };
  const askRemove = async (c: LdapSummary) => {
    if (await confirm({ title: fill(t('ldp_delete_title'), { domain: c.domainName }), message: t('ldp_delete_message'), confirmLabel: t('action_delete') })) {
      remove.mutate(c.domainId);
    }
  };

  if (configs.length === 0) return <p className="rounded border border-line bg-surface px-4 py-8 text-center text-sm text-fg-muted">{t('ldp_empty')}</p>;
  return (
    <ul className="divide-y divide-line rounded border border-line bg-surface">
      {configs.map((c) => {
        const state = syncState(c);
        const last = c.lastSyncResult;
        const at = last?.finishedAt ?? c.lastSyncAt;
        const running = sync.isPending && sync.variables.c.domainId === c.domainId;
        const problem = !!last && (!last.ok || !!last.blocked);
        const { key, n } = intervalLabel(c.syncIntervalMinutes);
        const interval = fill(t(key), { n });
        const open = t(canWrite ? 'action_edit' : 'ldp_view');
        return (
          <li key={c.domainId} className="grid gap-x-4 gap-y-2 px-4 py-3 text-sm md:grid-cols-[1.3fr_0.8fr_1.6fr_auto]">
            <div className="min-w-0 break-words">
              <p className="font-medium text-fg">{c.domainName}</p>
              <p className="text-fg-muted">{fill(t(encryptionOf(c) === 'none' ? 'ldp_plain' : 'ldp_encrypted'), { host: c.host })}</p>
              {c.transportRefused && <p className="text-warning-fg">{t('ldp_refused')}</p>}
            </div>
            <div><StateLine on={c.enabled}>{t(c.enabled ? 'ldp_login_on' : 'ldp_login_off')}</StateLine></div>
            <div className="min-w-0 break-words">
              <StateLine on={state === 'on'}>
                {state === 'on' ? fill(t('ldp_sync_every'), { interval: interval.charAt(0).toLowerCase() + interval.slice(1) })
                  : t(state === 'off' ? 'ldp_sync_off' : 'ldp_sync_waiting')}
              </StateLine>
              <p role="status" className={!running && problem ? 'text-warning-fg' : 'text-fg-muted'}>
                {running ? t('ldp_sync_running') : [...(at ? [fmt.when(at)] : []), last ? resultText(last) : at ? '' : t('ldp_sync_never')].filter(Boolean).join(' · ')}
              </p>
              {canWrite && last?.blocked && (
                <button type="button" className="btn-secondary mt-2" disabled={!c.enabled || sync.isPending} onClick={() => { void askForce(c, last.blocked!); }}>
                  {t('ldp_force')}
                </button>
              )}
            </div>
            <div className="flex items-start gap-1 justify-self-end">
              <button type="button" className="btn-secondary" aria-label={fill(t('ldp_edit_for'), { action: open, domain: c.domainName })} onClick={() => onOpen(c.domainId)}>
                {open}
              </button>
              {canWrite && (
                <ActionMenu label={fill(t('ldp_actions'), { domain: c.domainName })} className="btn-icon p-2" items={[
                  { label: t('ldp_sync_now'), disabled: !c.enabled || sync.isPending, onSelect: () => sync.mutate({ c, force: false }) },
                  { label: t('action_delete'), danger: true, disabled: remove.isPending, onSelect: () => { void askRemove(c); } },
                ]}>
                  <MoreHorizontal size={16} aria-hidden="true" />
                </ActionMenu>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
