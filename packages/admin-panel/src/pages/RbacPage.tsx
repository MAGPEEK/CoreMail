import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, MoreHorizontal, Plus } from 'lucide-react';
import toast from 'react-hot-toast';
import { api, getToken } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { ActionMenu } from '../components/ActionMenu.js';
import { AdminRoleDialog, useRoleError } from '../components/AdminRoleDialog.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { decodeJwtPayload } from '../components/TopBar.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { ADMIN_ROLES, adminRows, areaOf, matchesAccount, type RoleAccount } from '../lib/adminRoles.js';
import { canAssignRoles } from '../lib/permissions.js';

/** The search appears above this number of admins. */
const SEARCH_FROM = 10;
const cell = 'block sm:table-cell sm:py-2 sm:pr-3 text-fg-muted';

/** Permissions: the accounts with an admin role. Only full access (server: ORGANIZATION_MANAGEMENT) changes them. */
export function RbacPage() {
  const t = useT();
  const confirm = useConfirm();
  const errorText = useRoleError();
  const qc = useQueryClient();
  const mayAssign = canAssignRoles(usePermissions().role);
  const token = getToken();
  const ownId = token ? decodeJwtPayload(token).sub : undefined;
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState<'add' | RoleAccount | null>(null);

  const list = useQuery<RoleAccount[]>({
    queryKey: ['admin-rbac-users'],
    queryFn: () => api.get<RoleAccount[]>('/admin/organisation/role-assignments').then((r) => (Array.isArray(r) ? r : [])),
  });
  const accounts = list.data ?? [];
  const admins = adminRows(accounts);
  const searchable = admins.length > SEARCH_FROM;
  const rows = searchable ? admins.filter((a) => matchesAccount(a, query)) : admins;

  const saved = (text: string) => {
    for (const key of ['admin-rbac-users', 'admin-mailboxes', 'admin-mailbox-detail']) void qc.invalidateQueries({ queryKey: [key] });
    toast.success(text);
  };
  const revokeRole = useMutation({
    mutationFn: (id: string) => api.put(`/admin/organisation/role-assignments/${id}`, { role: 'USER', domainIds: [] }),
    onSuccess: () => saved(t('rbac_revoked')),
    onError: (e) => toast.error(errorText(e)),
  });
  const revoke = async (a: RoleAccount) => {
    if (await confirm({
      title: t('rbac_revoke_title').replace('{name}', () => a.displayName || a.email),
      message: [...(a.id === ownId ? [t('rbac_own_warning')] : []), t('mox_sessions_end_message')].join(' '),
      confirmLabel: t('rbac_revoke'),
    })) revokeRole.mutate(a.id);
  };

  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_rbac" description={t('rbac_desc')} action={mayAssign && (
        <button type="button" className="btn-primary flex items-center gap-2" disabled={!list.data} onClick={() => setDialog('add')}>
          <Plus size={16} aria-hidden="true" /> {t('rbac_add')}
        </button>
      )} />
      {!mayAssign && <p className="mb-3 text-sm text-fg-subtle">{t('rbac_readonly_hint')}</p>}

      {searchable && (
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder={t('rbac_search')} aria-label={t('rbac_search')} className="input mb-3 w-full sm:max-w-xs" />
      )}
      {/* no overflow-hidden: it would clip the row menus */}
      <div className="rounded-xl border border-line bg-surface px-4">
        {!list.data ? (list.isError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 py-4 text-sm text-danger-fg">
            <span>{t('mcp_load_failed')}</span>
            <button type="button" className="btn-secondary" onClick={() => { void list.refetch(); }}>{t('mcp_retry')}</button>
          </div>
        ) : (
          <p className="flex justify-center p-8 text-fg-subtle"><Loader2 size={16} role="status" className="animate-spin" aria-label={t('dt_loading')} /></p>
        )) : rows.length === 0 ? (
          <p className="py-8 text-center text-sm text-fg-subtle">{t('rbac_no_match')}</p>
        ) : (
          <table className="block sm:table w-full text-sm">
            <thead className="sr-only sm:not-sr-only">
              <tr className="text-left text-xs text-fg-subtle border-b border-line">
                <th className="py-2 pr-3 font-medium">{t('rbac_account')}</th>
                <th className="py-2 pr-3 font-medium">{t('rbac_role')}</th>
                <th className="py-2 pr-3 font-medium">{t('rbac_area')}</th>
                {mayAssign && <th className="py-2"><span className="sr-only">{t('rbac_change')}</span></th>}
              </tr>
            </thead>
            <tbody className="block sm:table-row-group divide-y divide-line">
              {rows.map((a) => {
                const area = areaOf(a);
                const role = ADMIN_ROLES.find((r) => r === a.role);
                return (
                  <tr key={a.id} className="relative block sm:table-row py-3 sm:py-0 align-top">
                    <td className="block sm:table-cell sm:py-2 sm:pr-3 pr-10 break-words">
                      <span className="font-medium text-fg">{a.displayName || a.email}</span>
                      <span className="block text-xs text-fg-subtle break-all">{a.email}</span>
                    </td>
                    <td className={cell}>
                      {role ? t(`role_label_${role}`) : a.role}
                      {!a.active ? <span className="block text-xs text-fg-subtle">{t('rbac_inactive')}</span>
                        : a.secondFactor === false && <span className="block text-xs text-warning-fg">{t('rbac_no_factor')}</span>}
                    </td>
                    <td className={`${cell} break-words`} title={area?.full}>{area ? area.text : t('rbac_all_domains')}</td>
                    {mayAssign && (
                      <td className="absolute right-0 top-2 sm:static sm:table-cell sm:py-1 sm:w-10">
                        <ActionMenu label={t('rbac_actions').replace('{name}', () => a.displayName || a.email)}
                          className="rounded p-2 text-fg-subtle outline-none hover:bg-surface-3 hover:text-fg focus-visible:ring-2 focus-visible:ring-accent-fg"
                          items={[
                            { label: t('rbac_change'), onSelect: () => setDialog(a) },
                            { label: t('rbac_revoke'), onSelect: () => { void revoke(a); }, danger: true, disabled: revokeRole.isPending },
                          ]}>
                          <MoreHorizontal size={16} aria-hidden="true" />
                        </ActionMenu>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {dialog && (
        <AdminRoleDialog admin={dialog === 'add' ? null : dialog} accounts={accounts} ownId={ownId}
          onSaved={() => saved(t('rbac_saved'))} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}
