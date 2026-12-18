/**
 * Reusable aliases section for the mailbox + shared mailbox modals.
 *
 * - mailboxType determines the API path (`/mailboxes` vs. `/shared-mailboxes`)
 * - mailboxId is the ID of the respective target mailbox
 * - defaultDomain is the mailbox's domain (for local-part-only input)
 * - allDomains: all system domains, so the user can change the alias domain
 */
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AtSign, Plus, Trash2, Loader2, AlertCircle } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { useConfirm } from './ConfirmDialog.js';

interface Alias {
  id:           string;
  address:      string;
  localPart:    string;
  description:  string;
  active:       boolean;
  domain:       { id: string; name: string };
  targetUser?:  { id: string; email: string; displayName: string } | null;
  targetShared?: { id: string; email: string; displayName: string } | null;
  createdAt:    string;
  updatedAt:    string;
}

interface DomainLite { id: string; name: string }

const LOCAL_PART_RE = /^[a-z0-9._+-]+$/;

export function MailboxAliasesSection({
  mailboxType, mailboxId, defaultDomainId, allDomains,
}: {
  mailboxType:     'user' | 'shared';
  mailboxId:       string;
  defaultDomainId: string;
  allDomains:      DomainLite[];
}) {
  const t = useT();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const basePath = mailboxType === 'user'
    ? `/admin/mailboxes/${mailboxId}/aliases`
    : `/admin/shared-mailboxes/${mailboxId}/aliases`;

  const [localPart, setLocalPart] = useState('');
  const [domainId, setDomainId]   = useState<string>(defaultDomainId);

  const { data: aliases = [], isLoading } = useQuery<Alias[]>({
    queryKey: ['mailbox-aliases', mailboxType, mailboxId],
    queryFn:  () => api.get(basePath),
  });

  const lc = localPart.trim().toLowerCase();
  const lpValid = lc.length > 0 && LOCAL_PART_RE.test(lc) && !lc.startsWith('.') && !lc.endsWith('.');
  const selectedDomain = allDomains.find((d) => d.id === domainId);
  const fullAddress = lpValid && selectedDomain ? `${lc}@${selectedDomain.name}` : '';

  const addMutation = useMutation({
    mutationFn: () => api.post<Alias>(basePath, { localPart: lc, domainId }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['mailbox-aliases', mailboxType, mailboxId] });
      setLocalPart('');
      toast.success(t('alias_added'));
    },
    onError: (e: Error) => toast.error(e.message || t('alias_add_error')),
  });

  const deleteMutation = useMutation({
    mutationFn: (aliasId: string) => api.delete(`/admin/aliases/${aliasId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['mailbox-aliases', mailboxType, mailboxId] });
      toast.success(t('alias_removed'));
    },
    onError: (e: Error) => toast.error(e.message || t('alias_delete_error')),
  });

  const toggleActiveMutation = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      api.patch(`/admin/aliases/${id}`, { active }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['mailbox-aliases', mailboxType, mailboxId] });
    },
    onError: (e: Error) => toast.error(e.message || t('alias_toggle_error')),
  });

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <AtSign size={14} className="text-fg-subtle" />
        <p className="text-xs font-semibold text-fg-muted uppercase tracking-wide">
          {t('alias_title')}
        </p>
        <span className="text-xs text-fg-subtle">({aliases.length})</span>
      </div>

      <p className="text-xs text-fg-subtle">{t('alias_hint')}</p>

      {/* Existing aliases */}
      {isLoading ? (
        <p className="text-xs text-fg-subtle">{t('alias_loading')}</p>
      ) : aliases.length === 0 ? (
        <p className="text-xs text-fg-subtle italic">{t('alias_empty')}</p>
      ) : (
        <div className="space-y-1.5">
          {aliases.map((a) => (
            <div
              key={a.id}
              className={`flex items-center gap-2 p-2 rounded border ${
                a.active ? 'border-line bg-surface-2' : 'border-warning-line bg-warning-bg'
              }`}
            >
              <AtSign size={12} className={a.active ? 'text-accent-fg' : 'text-warning-fg'} />
              <span title={a.address} className={`text-sm font-mono flex-1 truncate ${a.active ? 'text-fg' : 'text-fg-subtle line-through'}`}>
                {a.address}
              </span>
              {!a.active && (
                <span className="text-[10px] text-warning-fg bg-warning-bg px-1.5 py-0.5 rounded">
                  {t('alias_inactive')}
                </span>
              )}
              <button
                type="button"
                onClick={() => toggleActiveMutation.mutate({ id: a.id, active: !a.active })}
                disabled={toggleActiveMutation.isPending}
                title={a.active ? t('alias_disable') : t('alias_enable')}
                className="text-[11px] text-fg-subtle hover:text-accent-fg px-1.5"
              >
                {a.active ? t('alias_disable') : t('alias_enable')}
              </button>
              <button aria-label={`${t('alias_delete')}: ${a.address}`}
                type="button"
                onClick={async () => {
                  if (await confirm({
                    title: t('rcx_alias_delete_title'),
                    message: t('rcx_alias_delete_msg').replace('{address}', a.address),
                    confirmLabel: t('action_delete'),
                  })) {
                    deleteMutation.mutate(a.id);
                  }
                }}
                disabled={deleteMutation.isPending}
                title={t('alias_delete')}
                className="p-1 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Add new alias */}
      <div className="border-t border-line pt-3 space-y-2">
        <p className="text-[11px] font-semibold text-fg-subtle uppercase tracking-wide">
          {t('alias_add_title')}
        </p>
        <div className="flex items-stretch gap-0">
          <input
            type="text"
            value={localPart}
            onChange={(e) => setLocalPart(e.target.value)}
            placeholder={t('alias_placeholder')}
            aria-label={t('alias_add_title')}
            className="input flex-1 min-w-0 rounded-r-none border-r-0"
          />
          <span className="inline-flex items-center px-2 bg-surface-2 border border-line-strong text-fg-subtle text-sm select-none">
            @
          </span>
          <select
            value={domainId}
            onChange={(e) => setDomainId(e.target.value)}
            className="input rounded-l-none border-l-0 w-44 flex-shrink-0"
          >
            {allDomains.length === 0 ? (
              <option value="">{t('shared_no_domain')}</option>
            ) : (
              allDomains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)
            )}
          </select>
        </div>
        {fullAddress && (
          <p className="text-xs text-fg-subtle font-mono">→ {fullAddress}</p>
        )}
        {localPart && !lpValid && (
          <p className="text-xs text-danger-fg flex items-center gap-1">
            <AlertCircle size={11} aria-hidden="true" /> {t('alias_invalid')}
          </p>
        )}
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => addMutation.mutate()}
            disabled={addMutation.isPending || !lpValid || !domainId}
            title={!lpValid ? t('alias_pick_valid') : !domainId ? t('alias_pick_domain') : ''}
            className="btn-primary flex items-center gap-1.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {addMutation.isPending ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
            {t('alias_add_btn')}
          </button>
        </div>
      </div>
    </div>
  );
}
