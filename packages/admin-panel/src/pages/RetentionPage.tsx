import { useId, useState } from 'react';
import { Modal } from '../components/Modal.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { Tabs } from '../components/Tabs.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { translations, type TranslationKey } from '../i18n/translations.js';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Archive, Plus, Pencil, Trash2, Tag, ListChecks, Play, Loader2, Globe, User as UserIcon,
  X, Folder as FolderIcon, AlertCircle,
  Sparkles, Inbox, Send, Mail as MailIcon, ShieldCheck, FileText, Clock, Eye,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { errorMessage } from '../lib/errors.js';
import { parseRetentionDays, policyBody, tagChangePlan } from '../lib/retention.js';
import { useT } from '../i18n/useT.js';

// ─── Types ────────────────────────────────────────────────────────────────────

type TagType   = 'DPT' | 'RPT' | 'PERSONAL';
type TagAction = 'MOVE_TO_ARCHIVE' | 'DELETE_AND_ALLOW_RECOVERY' | 'PERMANENTLY_DELETE' | 'MARK_AS_PAST_RETENTION_LIMIT';
type FolderTarget = 'INBOX'|'SENT_ITEMS'|'DELETED_ITEMS'|'JUNK_EMAIL'|'DRAFTS'|'OUTBOX'|'RECOVERABLE_ITEMS'|'ARCHIVE'|'ALL_OTHER';

interface RetentionTag {
  id: string;
  name: string;
  description: string;
  type: TagType;
  action: TagAction;
  retentionDays: number;
  folderTarget: FolderTarget | null;
  enabled: boolean;
  isSystem: boolean;
  createdAt: string;
  _count?: { policyTags: number; messages: number; folders: number };
}

interface RetentionPolicy {
  id: string;
  name: string;
  description: string;
  retentionDays: number;
  action: 'ARCHIVE' | 'DELETE' | 'MOVE_TO_FOLDER';
  targetFolder?: string;
  scope: 'ALL_ITEMS' | 'INBOX' | 'SENT_ITEMS' | 'DELETED_ITEMS' | 'JUNK';
  enabled: boolean;
  /** 10.13: deactivated accounts count the age from User.deactivatedAt */
  countFromDeactivation?: boolean;
  /** 10.13: a GLOBAL assignment reaches inactive accounts / shared mailboxes too */
  includeInactive?: boolean;
  createdAt: string;
  _count?: { assignments: number };
  policyTags?: { policyId: string; tagId: string; tag: RetentionTag }[];
}

interface ManagedFolderRun {
  id: string;
  startedAt: string;
  completedAt: string | null;
  mailboxesScanned: number;
  itemsScanned: number;
  itemsArchived: number;
  itemsSoftDeleted: number;
  itemsHardDeleted: number;
  throttled: boolean;
  errorMessage: string | null;
  /** 10.13: preview / RETENTION_DRY_RUN run (nothing written) */
  dryRun?: boolean;
  itemsMarked?: number;
  policyId?: string | null;
}

// 10.13: response of POST /compliance/retention/:id/preview (backup-service RetentionPreview)
type PreviewAction = 'archive' | 'softDelete' | 'hardDelete' | 'mark';
type PreviewCounts = Record<PreviewAction, number>;
interface RetentionPreview {
  runId: string;
  totals: PreviewCounts & { mailboxes: number; itemsScanned: number };
  mailboxes: (PreviewCounts & { mailboxId: string; owner: string | null; folders: (PreviewCounts & { folderId: string; folder: string })[] })[];
  mailboxesTotal: number;
  sample: { mailboxId: string; owner: string | null; folder: string; messageId: string; deliveredAt: string; expiresAt: string; action: PreviewAction; tag: string }[];
  throttled: boolean;
  errors: string[];
}
const PREVIEW_ACTIONS: [PreviewAction, TranslationKey][] = [
  ['archive', 'rte_act_archive'], ['softDelete', 'rte_act_softDelete'], ['hardDelete', 'rte_act_hardDelete'], ['mark', 'rte_act_mark'],
];

function RunStats({ run }: { run: ManagedFolderRun }) {
  const t = useT();
  if (!run.completedAt) return <>{t('arx_rt_run_open')}</>;
  return (
    <>
      {run.dryRun && <span className="inline-flex items-center px-1.5 py-0.5 mr-1 rounded text-[10px] font-semibold bg-info-bg text-info-fg">{t('rte_dry_run')}</span>}
      {t('arx_rt_run_stats')
        .replace('{mb}', String(run.mailboxesScanned)).replace('{items}', String(run.itemsScanned))
        .replace('{arch}', String(run.itemsArchived)).replace('{del}', String(run.itemsSoftDeleted + run.itemsHardDeleted))}
      {run.itemsMarked ? ` · ${t('rte_marked').replace('{n}', String(run.itemsMarked))}` : ''}
      {run.throttled ? ` · ${t('arx_rt_run_throttled')}` : ''}
    </>
  );
}

function PreviewModal({ policy, onClose }: { policy: RetentionPolicy; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const titleId = useId();
  const { data, isLoading, error } = useQuery<RetentionPreview>({
    queryKey: ['admin-retention-preview', policy.id],
    queryFn: async () => {
      try { return await api.post<RetentionPreview>(`/admin/compliance/retention/${policy.id}/preview`, {}); }
      finally { void qc.invalidateQueries({ queryKey: ['admin-retention-runs'] }); }
    },
    retry: false, staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false,
  });
  const total = data ? PREVIEW_ACTIONS.reduce((n, [a]) => n + data.totals[a], 0) : 0;
  const counts = (c: PreviewCounts) => PREVIEW_ACTIONS.filter(([a]) => c[a] > 0).map(([a, k]) => `${t(k)}: ${c[a]}`).join(' · ');
  return (
    <Modal onClose={onClose} labelledBy={titleId}
      overlayClassName="fixed inset-0 bg-scrim/40 flex items-center justify-center z-50 p-4"
      className="bg-surface rounded-lg shadow-xl w-full max-w-3xl max-h-[90vh] flex flex-col">
      <div className="px-6 py-4 border-b border-line flex items-center justify-between shrink-0">
        <h2 id={titleId} className="text-base font-semibold text-fg">{t('rte_preview_title').replace('{name}', policy.name)}</h2>
        <button type="button" onClick={onClose} aria-label={t('action_close')} className="text-fg-subtle hover:text-fg-muted"><X size={18} /></button>
      </div>
      <div className="px-6 py-4 space-y-4 overflow-y-auto flex-1 text-sm">
        <p className="text-xs text-fg-subtle">{t('rte_preview_hint')}</p>
        {isLoading && <p role="status" className="flex items-center gap-2 text-fg-muted"><Loader2 size={14} className="animate-spin" aria-hidden="true" /> {t('rte_preview_running')}</p>}
        {error && <p role="alert" className="text-danger-fg">{t('rte_preview_failed').replace('{msg}', errorMessage(error))}</p>}
        {data && (
          <>
            <p className="text-fg-muted">
              {t('rte_preview_totals').replace('{mb}', String(data.totals.mailboxes)).replace('{items}', String(data.totals.itemsScanned))}
              {total > 0 && ` · ${counts(data.totals)}`}
            </p>
            {data.throttled && <p role="status" className="px-3 py-2 rounded border border-warning-line bg-warning-bg text-warning-fg text-xs">{t('rte_preview_throttled')}</p>}
            {data.errors.length > 0 && <p role="alert" className="text-xs text-danger-fg">{data.errors.join(' · ')}</p>}
            {total === 0 ? <p className="text-fg-subtle italic">{t('rte_preview_none')}</p> : (
              <>
                <div>
                  <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide mb-1">
                    {t('rte_preview_mailboxes').replace('{shown}', String(data.mailboxes.length)).replace('{total}', String(data.mailboxesTotal))}
                  </p>
                  <ul className="space-y-1">
                    {data.mailboxes.map((m) => (
                      <li key={m.mailboxId} className="text-xs">
                        <span className="font-medium text-fg">{m.owner ?? m.mailboxId}</span> <span className="text-fg-muted">— {counts(m)}</span>
                        <ul className="ml-4 text-fg-subtle">
                          {m.folders.map((f) => <li key={f.folderId}>{f.folder}: {counts(f)}</li>)}
                        </ul>
                      </li>
                    ))}
                  </ul>
                </div>
                <div>
                  <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide mb-1">{t('rte_preview_sample').replace('{n}', String(data.sample.length))}</p>
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-fg-subtle border-b border-line">
                        <th className="py-1 pr-2">{t('rte_col_mailbox')}</th><th className="py-1 pr-2">{t('rte_col_folder')}</th>
                        <th className="py-1 pr-2">{t('rte_col_delivered')}</th><th className="py-1 pr-2">{t('rte_col_due')}</th>
                        <th className="py-1 pr-2">{t('rte_col_action')}</th><th className="py-1">{t('rte_col_tag')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.sample.map((s) => (
                        <tr key={s.messageId} className="border-b border-line text-fg-muted">
                          <td className="py-1 pr-2">{s.owner ?? s.mailboxId}</td><td className="py-1 pr-2">{s.folder}</td>
                          <td className="py-1 pr-2 whitespace-nowrap">{new Date(s.deliveredAt).toLocaleDateString('de-DE')}</td>
                          <td className="py-1 pr-2 whitespace-nowrap">{new Date(s.expiresAt).toLocaleDateString('de-DE')}</td>
                          <td className="py-1 pr-2">{t(PREVIEW_ACTIONS.find(([a]) => a === s.action)?.[1] ?? 'rte_act_mark')}</td><td className="py-1">{s.tag}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        )}
      </div>
      <div className="px-6 py-4 border-t border-line flex justify-end shrink-0">
        <button onClick={onClose} className="px-4 py-2 text-sm text-fg-muted border border-line-strong rounded hover:bg-surface-2">{t('action_close')}</button>
      </div>
    </Modal>
  );
}

interface PolicyAssignment { id: string; target: 'GLOBAL' | 'DOMAIN' | 'USER'; targetId: string; label?: string }
interface AssignTargets { domains: { id: string; name: string }[]; users: { id: string; email: string; displayName: string | null }[] }

// ─── Assignments (GLOBAL / DOMAIN / USER) ─────────────────────────────────────
function AssignmentsModal({ policy, onClose }: { policy: RetentionPolicy; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const titleId = useId();
  const [target, setTarget] = useState<'GLOBAL' | 'DOMAIN' | 'USER'>('DOMAIN');
  const [targetId, setTargetId] = useState('');
  const [q, setQ] = useState('');

  const { data: list = [], isLoading } = useQuery<PolicyAssignment[]>({
    queryKey: ['admin-retention-assignments', policy.id],
    queryFn:  () => api.get(`/admin/compliance/retention/${policy.id}/assignments`),
  });
  const { data: targets } = useQuery<AssignTargets>({
    queryKey: ['admin-retention-targets', q],
    queryFn:  () => api.get(`/admin/compliance/retention/targets?q=${encodeURIComponent(q)}`),
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['admin-retention-assignments', policy.id] });
    void qc.invalidateQueries({ queryKey: ['admin-retention'] });
  };
  const add = useMutation({
    mutationFn: () => api.post(`/admin/compliance/retention/${policy.id}/assignments`, { target, targetId: target === 'GLOBAL' ? '' : targetId }),
    onSuccess: () => { refresh(); setTargetId(''); toast.success(t('arx_rt_assign_added')); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (aid: string) => api.delete(`/admin/compliance/retention/${policy.id}/assignments/${aid}`),
    onSuccess: () => { refresh(); toast.success(t('arx_rt_assign_removed')); },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <Modal
      onClose={onClose}
      labelledBy={titleId}
      overlayClassName="fixed inset-0 bg-scrim/40 flex items-center justify-center z-50 p-4"
      className="bg-surface rounded-lg shadow-xl w-full max-w-lg max-h-[90vh] flex flex-col"
    >
      <div className="px-6 py-4 border-b border-line flex items-center justify-between shrink-0">
        <h2 id={titleId} className="text-base font-semibold text-fg">{t('arx_rt_assign_title').replace('{name}', policy.name)}</h2>
        <button type="button" onClick={onClose} aria-label={t('action_close')} className="text-fg-subtle hover:text-fg-muted"><X size={18} /></button>
      </div>
      <div className="px-6 py-4 space-y-4 overflow-y-auto">
        <p className="text-xs text-fg-subtle">{t('arx_rt_assign_intro')}</p>
        {isLoading ? (
          <p className="text-sm text-fg-subtle">{t('action_loading')}</p>
        ) : list.length === 0 ? (
          <p className="text-sm text-warning-fg">{t('arx_rt_assign_none')}</p>
        ) : (
          <ul className="divide-y divide-line border border-line rounded">
            {list.map((a) => (
              <li key={a.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                {a.target === 'GLOBAL' ? <Globe size={13} className="text-fg-subtle" /> : a.target === 'USER' ? <UserIcon size={13} className="text-fg-subtle" /> : <FolderIcon size={13} className="text-fg-subtle" />}
                <span className="text-xs text-fg-subtle w-16">{a.target === 'GLOBAL' ? t('arx_rt_global') : a.target === 'DOMAIN' ? t('arx_rt_domain') : t('arx_rt_user')}</span>
                <span className="flex-1 text-fg truncate" title={a.label ?? (a.targetId || t('arx_rt_all_mailboxes'))}>{a.label ?? (a.targetId || t('arx_rt_all_mailboxes'))}</span>
                <button aria-label={t('arx_rt_assign_remove')} onClick={() => remove.mutate(a.id)} disabled={remove.isPending}
                  className="p-1 text-fg-subtle hover:text-danger-fg disabled:opacity-40"><Trash2 size={13} /></button>
              </li>
            ))}
          </ul>
        )}

        <div className="border-t border-line pt-4 space-y-2">
          <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide">{t('arx_rt_assign_new')}</p>
          <div className="flex gap-2">
            {(['GLOBAL', 'DOMAIN', 'USER'] as const).map((k) => (
              <button key={k} type="button" onClick={() => { setTarget(k); setTargetId(''); }}
                className={`px-3 py-1.5 text-xs rounded border ${target === k ? 'border-accent-fg text-accent-fg bg-accent/10' : 'border-line-strong text-fg-muted hover:bg-surface-2'}`}>
                {k === 'GLOBAL' ? t('arx_rt_all_mailboxes') : k === 'DOMAIN' ? t('arx_rt_domain') : t('arx_rt_user')}
              </button>
            ))}
          </div>
          {target === 'DOMAIN' && (
            <select aria-label={t('arx_rt_domain')} value={targetId} onChange={(e) => setTargetId(e.target.value)}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
              <option value="">{t('arx_rt_pick_domain')}</option>
              {(targets?.domains ?? []).map((d) => <option key={d.id} value={d.name}>{d.name}</option>)}
            </select>
          )}
          {target === 'USER' && (
            <>
              <input aria-label={t('arx_rt_search_user')} value={q} onChange={(e) => setQ(e.target.value)} placeholder={`${t('arx_rt_search_user')}…`}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm" />
              <select aria-label={t('arx_rt_user')} value={targetId} onChange={(e) => setTargetId(e.target.value)}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                <option value="">{t('arx_rt_pick_user')}</option>
                {(targets?.users ?? []).map((u) => <option key={u.id} value={u.id}>{u.displayName ? `${u.displayName} — ${u.email}` : u.email}</option>)}
              </select>
            </>
          )}
          <div className="flex justify-end">
            <button onClick={() => add.mutate()} disabled={add.isPending || (target !== 'GLOBAL' && !targetId)}
              className="flex items-center gap-1.5 px-4 py-2 text-sm text-white bg-accent rounded hover:bg-accent/90 disabled:opacity-50">
              <Plus size={14} /> {t('arx_rt_assign')}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ─── Labels ──────────────────────────────────────────────────────────────────

const TAG_TYPE_LABELS: Record<TagType, TranslationKey> = {
  DPT: 'arx_rt_type_dpt', RPT: 'arx_rt_type_rpt', PERSONAL: 'arx_rt_type_personal',
};
const TAG_TYPE_COLORS: Record<TagType, string> = {
  DPT: 'bg-info-bg text-info-fg',
  RPT: 'bg-info-bg text-info-fg',
  PERSONAL: 'bg-warning-bg text-warning-fg',
};
const TAG_ACTION_LABELS: Record<TagAction, TranslationKey> = {
  MOVE_TO_ARCHIVE: 'arx_rt_act_archive',
  DELETE_AND_ALLOW_RECOVERY: 'arx_rt_act_delete_recoverable',
  PERMANENTLY_DELETE: 'arx_rt_act_delete_permanent',
  MARK_AS_PAST_RETENTION_LIMIT: 'arx_rt_act_mark',
};
const FOLDER_TARGET_LABELS: Record<FolderTarget, TranslationKey> = {
  INBOX: 'arx_rt_f_inbox', SENT_ITEMS: 'arx_rt_f_sent', DELETED_ITEMS: 'arx_rt_f_deleted',
  JUNK_EMAIL: 'arx_rt_f_junk', DRAFTS: 'arx_rt_f_drafts', OUTBOX: 'arx_rt_f_outbox',
  RECOVERABLE_ITEMS: 'arx_rt_f_recoverable', ARCHIVE: 'arx_rt_f_archive', ALL_OTHER: 'arx_rt_f_all_other',
};
const SCOPE_LABELS: Record<RetentionPolicy['scope'], TranslationKey> = {
  ALL_ITEMS: 'arx_rt_f_all_items', INBOX: 'arx_rt_f_inbox', SENT_ITEMS: 'arx_rt_f_sent',
  DELETED_ITEMS: 'arx_rt_f_deleted', JUNK: 'arx_rt_f_junk',
};
const LEGACY_ACTION_LABELS: Record<RetentionPolicy['action'], TranslationKey> = {
  ARCHIVE: 'arx_rt_legacy_archive', DELETE: 'action_delete', MOVE_TO_FOLDER: 'arx_rt_legacy_move',
};
const LEGACY_ACTION_COLORS: Record<RetentionPolicy['action'], string> = {
  ARCHIVE: 'bg-info-bg text-info-fg', DELETE: 'bg-danger-bg text-danger-fg', MOVE_TO_FOLDER: 'bg-warning-bg text-warning-fg',
};

type T = (key: TranslationKey) => string;

function daysLabel(t: T, d: number): string {
  if (d <= 0) return '—';
  const n = (one: TranslationKey, many: TranslationKey, v: number) => (v === 1 ? t(one) : t(many).replace('{n}', String(v)));
  if (d % 365 === 0) return n('arx_rt_year_one', 'arx_rt_years', d / 365);
  if (d % 30 === 0) return n('arx_rt_month_one', 'arx_rt_months', d / 30);
  return n('arx_rt_day_one', 'arx_rt_days', d);
}

// ─── Templates (typical retention scenarios) ─────────────────
// Each template consists of: a tag + a policy (bundling that tag)
// + GLOBAL assignment to all mailboxes. Created atomically with one click via
// frontend orchestration.

interface RetentionTemplate {
  id:          string;
  icon:        React.ElementType;
  iconClass:   string;
  name:        TranslationKey;
  description: TranslationKey;
  policyName:  string;
  tag: {
    name:          string;
    description:   string;
    type:          TagType;
    action:        TagAction;
    retentionDays: number;
    folderTarget:  FolderTarget;
  };
}

const RETENTION_TEMPLATES: RetentionTemplate[] = [
  {
    id: 'trash-30d',
    icon: Trash2, iconClass: 'text-danger-fg bg-danger-bg',
    name: 'arx_rt_tpl_trash', description: 'arx_rt_tpl_trash_desc',
    policyName: 'Standard — Papierkorb 30 Tage',
    tag: {
      name: 'Auto-Cleanup Papierkorb (30 Tage)',
      description: 'RPT für Gelöschte Elemente',
      type: 'RPT', action: 'DELETE_AND_ALLOW_RECOVERY',
      retentionDays: 30, folderTarget: 'DELETED_ITEMS',
    },
  },
  {
    id: 'junk-14d',
    icon: ShieldCheck, iconClass: 'text-warning-fg bg-warning-bg',
    name: 'arx_rt_tpl_junk', description: 'arx_rt_tpl_junk_desc',
    policyName: 'Standard — Junk 14 Tage',
    tag: {
      name: 'Auto-Purge Junk (14 Tage)',
      description: 'RPT für Junk-E-Mail',
      type: 'RPT', action: 'PERMANENTLY_DELETE',
      retentionDays: 14, folderTarget: 'JUNK_EMAIL',
    },
  },
  {
    id: 'inbox-archive-1y',
    icon: Inbox, iconClass: 'text-info-fg bg-info-bg',
    name: 'arx_rt_tpl_inbox', description: 'arx_rt_tpl_inbox_desc',
    policyName: 'Standard — Posteingang 1 Jahr → Archiv',
    tag: {
      name: 'Posteingang 1 Jahr → Archiv',
      description: 'RPT für Inbox',
      type: 'RPT', action: 'MOVE_TO_ARCHIVE',
      retentionDays: 365, folderTarget: 'INBOX',
    },
  },
  {
    id: 'sent-archive-2y',
    icon: Send, iconClass: 'text-info-fg bg-info-bg',
    name: 'arx_rt_tpl_sent', description: 'arx_rt_tpl_sent_desc',
    policyName: 'Standard — Gesendet 2 Jahre → Archiv',
    tag: {
      name: 'Gesendet 2 Jahre → Archiv',
      description: 'RPT für Sent Items',
      type: 'RPT', action: 'MOVE_TO_ARCHIVE',
      retentionDays: 730, folderTarget: 'SENT_ITEMS',
    },
  },
  {
    id: 'drafts-90d',
    icon: FileText, iconClass: 'text-fg-muted bg-surface-2',
    name: 'arx_rt_tpl_drafts', description: 'arx_rt_tpl_drafts_desc',
    policyName: 'Standard — Entwürfe 90 Tage',
    tag: {
      name: 'Entwürfe-Cleanup 90 Tage',
      description: 'RPT für Drafts',
      type: 'RPT', action: 'DELETE_AND_ALLOW_RECOVERY',
      retentionDays: 90, folderTarget: 'DRAFTS',
    },
  },
  {
    id: 'dpt-7y-compliance',
    icon: Clock, iconClass: 'text-info-fg bg-info-bg',
    name: 'arx_rt_tpl_mark7', description: 'arx_rt_tpl_mark7_desc',
    policyName: 'Compliance — 7 Jahre Aufbewahrung',
    tag: {
      name: 'Compliance 7 Jahre',
      description: 'DPT für alle Items',
      type: 'DPT', action: 'MARK_AS_PAST_RETENTION_LIMIT',
      retentionDays: 2555, folderTarget: 'ALL_OTHER',
    },
  },
  {
    id: 'dpt-3y-archive',
    icon: Archive, iconClass: 'text-success-fg bg-success-bg',
    name: 'arx_rt_tpl_archive3', description: 'arx_rt_tpl_archive3_desc',
    policyName: 'Standard — Alle Items 3 Jahre → Archiv',
    tag: {
      name: 'Mailbox-Default 3 Jahre → Archiv',
      description: 'DPT für alle Items',
      type: 'DPT', action: 'MOVE_TO_ARCHIVE',
      retentionDays: 1095, folderTarget: 'ALL_OTHER',
    },
  },
  {
    id: 'dpt-5y-delete',
    icon: MailIcon, iconClass: 'text-danger-fg bg-danger-bg',
    name: 'arx_rt_tpl_delete5', description: 'arx_rt_tpl_delete5_desc',
    policyName: 'Standard — Alle Items 5 Jahre löschen',
    tag: {
      name: 'Mailbox-Default 5 Jahre Delete',
      description: 'DPT für alle Items',
      type: 'DPT', action: 'DELETE_AND_ALLOW_RECOVERY',
      retentionDays: 1825, folderTarget: 'ALL_OTHER',
    },
  },
];

// ─── Template Picker ──────────────────────────────────────────────────────────
function TemplatePickerModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);

  async function applyTemplate(tpl: RetentionTemplate) {
    setBusyId(tpl.id);
    // 9.1.x: created objects are removed again when a later step fails (no half-applied template)
    let createdTagId: string | null = null;
    let createdPolicyId: string | null = null;
    try {
      // 1. Create tag
      const tag = await api.post<{ id: string }>('/admin/compliance/retention/tags', {
        ...tpl.tag,
        enabled: true,
      });
      createdTagId = tag.id;
      // 2. Create policy (legacy fields empty, tags control everything)
      const policy = await api.post<{ id: string }>('/admin/compliance/retention', {
        name: tpl.policyName,
        description: translations.de[tpl.description], // stored data stays German like the tag and policy names
        enabled: true,
        retentionDays: 0,
        action: 'ARCHIVE',
        scope: 'ALL_ITEMS',
      });
      createdPolicyId = policy.id;
      // 3. Attach tag to policy
      await api.post(`/admin/compliance/retention/${policy.id}/tags/${tag.id}`, {});
      // 4. GLOBAL assignment to all mailboxes
      await api.post(`/admin/compliance/retention/${policy.id}/assignments`, {
        target: 'GLOBAL', targetId: '',
      });

      void qc.invalidateQueries({ queryKey: ['admin-retention'] });
      void qc.invalidateQueries({ queryKey: ['admin-retention-tags'] });
      toast.success(t('arx_rt_tpl_applied').replace('{name}', t(tpl.name)));
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (createdPolicyId) await api.delete(`/admin/compliance/retention/${createdPolicyId}`).catch(() => undefined);
      if (createdTagId) await api.delete(`/admin/compliance/retention/tags/${createdTagId}`).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: ['admin-retention'] });
      void qc.invalidateQueries({ queryKey: ['admin-retention-tags'] });
      toast.error(t('arx_rt_tpl_failed').replace('{msg}', msg));
      setBusyId(null);
    }
  }

  const titleId = useId();
  return (
    <Modal
      onClose={onClose}
      labelledBy={titleId}

      closeOnBackdrop={false}
      overlayClassName="fixed inset-0 z-50 flex items-center justify-center bg-scrim/40 p-4"
      className="bg-surface rounded-xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col"
    >
        <div className="flex items-center justify-between px-5 py-4 border-b border-line shrink-0">
          <div>
            <h2 id={titleId} className="font-semibold text-fg flex items-center gap-2">
              <Sparkles size={17} className="text-accent-fg" /> {t('arx_rt_tpl_title')}
            </h2>
            <p className="text-xs text-fg-subtle mt-0.5">
              {t('arx_rt_tpl_intro')}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label={t('action_close')} className="text-fg-subtle hover:text-fg-muted"><X size={18} /></button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {RETENTION_TEMPLATES.map((tp) => {
              const Icon = tp.icon;
              const isBusy = busyId === tp.id;
              return (
                <button
                  key={tp.id}
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => applyTemplate(tp)}
                  className="text-left p-3 border border-line rounded-lg hover:border-accent-fg hover:bg-accent/5 transition-colors group disabled:opacity-50"
                >
                  <div className="flex items-start gap-2.5">
                    <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${tp.iconClass}`}>
                      <Icon size={16} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-fg mb-0.5 group-hover:text-accent-fg">{t(tp.name)}</p>
                      <p className="text-xs text-fg-muted leading-relaxed mb-1.5">{t(tp.description)}</p>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${TAG_TYPE_COLORS[tp.tag.type]}`}>{tp.tag.type}</span>
                        <span className="text-[10px] text-fg-subtle">
                          {t(TAG_ACTION_LABELS[tp.tag.action])} · {t('arx_rt_after').replace('{d}', daysLabel(t, tp.tag.retentionDays))}
                        </span>
                      </div>
                    </div>
                    {isBusy && <div className="text-xs text-fg-subtle">{t('arx_rt_creating')}</div>}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
        <div className="px-5 py-3 border-t border-line flex items-center justify-between shrink-0">
          <p className="text-xs text-fg-subtle">
            {t('arx_rt_tpl_footer')}
          </p>
          <button onClick={onClose}
            className="px-3 py-1.5 text-sm text-fg-muted border border-line-strong rounded hover:bg-surface-2">
            {t('action_close')}
          </button>
        </div>
    </Modal>
  );
}

// ─── Tag Modal ────────────────────────────────────────────────────────────────

function TagModal({ tag, onClose }: { tag: RetentionTag | null; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const isEdit = tag !== null;
  const [form, setForm] = useState({
    name:          tag?.name ?? '',
    description:   tag?.description ?? '',
    type:          tag?.type ?? 'DPT' as TagType,
    action:        tag?.action ?? 'DELETE_AND_ALLOW_RECOVERY' as TagAction,
    retentionDays: tag?.retentionDays?.toString() ?? '365',
    folderTarget:  tag?.folderTarget ?? 'INBOX' as FolderTarget,
    enabled:       tag?.enabled ?? true,
  });

  const set = <K extends keyof typeof form>(k: K, v: typeof form[K]) => setForm((f) => ({ ...f, [k]: v }));

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name:          form.name,
        description:   form.description,
        type:          form.type,
        action:        form.action,
        retentionDays: parseRetentionDays(form.retentionDays) ?? 0,
        enabled:       form.enabled,
        ...(form.type === 'RPT' ? { folderTarget: form.folderTarget } : {}),
        ...(form.type === 'DPT' ? { folderTarget: 'ALL_OTHER' } : {}),
      };
      return isEdit
        ? api.put(`/admin/compliance/retention/tags/${tag.id}`, body)
        : api.post('/admin/compliance/retention/tags', body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-retention-tags'] });
      void qc.invalidateQueries({ queryKey: ['admin-retention'] });
      toast.success(isEdit ? t('arx_rt_tag_updated') : t('arx_rt_tag_created'));
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const titleId = useId();
  return (
    <Modal
      onClose={onClose}
      labelledBy={titleId}

      closeOnBackdrop={false}
      overlayClassName="fixed inset-0 bg-scrim/40 flex items-center justify-center z-50 p-4"
      className="bg-surface rounded-lg shadow-xl w-full max-w-lg"
    >
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <h2 id={titleId} className="text-base font-semibold text-fg">{isEdit ? t('arx_rt_tag_edit') : t('arx_rt_tag_new_title')}</h2>
          <button type="button" onClick={onClose} aria-label={t('action_close')} className="text-fg-subtle hover:text-fg-muted"><X size={18} /></button>
        </div>
        <div className="px-6 py-4 space-y-3">
          <div>
            <label htmlFor="rt-tag-name" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_rt_name')} *</label>
            <input id="rt-tag-name" value={form.name} onChange={(e) => set('name', e.target.value)}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg"
              placeholder={t('arx_rt_tag_name_ph')} />
          </div>

          <div>
            <p className="block text-xs font-medium text-fg-muted mb-1">{t('arx_rt_type')} *</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {(['DPT', 'RPT', 'PERSONAL'] as const).map((k) => (
                <button key={k} type="button" onClick={() => set('type', k)} aria-pressed={form.type === k}
                  className={`px-3 py-2 text-sm rounded border ${
                    form.type === k ? 'bg-accent/10 border-accent-fg text-accent-fg font-medium' : 'bg-surface border-line-strong text-fg-muted hover:bg-surface-2'
                  }`}>
                  <p className="text-xs font-semibold">{k}</p>
                  <p className="text-[10px] text-fg-subtle mt-0.5">{t(TAG_TYPE_LABELS[k])}</p>
                </button>
              ))}
            </div>
            <p className="text-[11px] text-fg-subtle mt-1">
              {form.type === 'DPT' && t('arx_rt_type_dpt_hint')}
              {form.type === 'RPT' && t('arx_rt_type_rpt_hint')}
              {form.type === 'PERSONAL' && t('arx_rt_type_personal_hint')}
            </p>
          </div>

          {form.type === 'RPT' && (
            <div>
              <label htmlFor="rt-tag-folder" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_rt_default_folder')} *</label>
              <select id="rt-tag-folder" value={form.folderTarget} onChange={(e) => set('folderTarget', e.target.value as FolderTarget)}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg">
                {(['INBOX', 'SENT_ITEMS', 'DELETED_ITEMS', 'JUNK_EMAIL', 'DRAFTS', 'OUTBOX', 'ARCHIVE', 'RECOVERABLE_ITEMS'] as FolderTarget[]).map((k) => (
                  <option key={k} value={k}>{t(FOLDER_TARGET_LABELS[k])}</option>
                ))}
              </select>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="rt-tag-days" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_rt_retention_days')}</label>
              <input id="rt-tag-days" type="number" min="1" value={form.retentionDays}
                onChange={(e) => set('retentionDays', e.target.value)}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg" />
              <p className="text-[11px] text-fg-subtle mt-0.5">{daysLabel(t, parseInt(form.retentionDays) || 0)} · {t('hint_default')}: 365</p>
            </div>
            <div>
              <label htmlFor="rt-tag-action" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_rt_action')} *</label>
              <select id="rt-tag-action" value={form.action} onChange={(e) => set('action', e.target.value as TagAction)}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg">
                {(Object.entries(TAG_ACTION_LABELS) as [TagAction, TranslationKey][]).map(([v, l]) => (
                  <option key={v} value={v}>{t(l)}</option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="rt-tag-desc" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_rt_description')}</label>
            <textarea id="rt-tag-desc" value={form.description} onChange={(e) => set('description', e.target.value)}
              rows={2} className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg resize-none" />
          </div>

          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} className="accent-accent" />
            <span className="text-sm text-fg-muted">{t('arx_enabled')}</span>
          </label>
        </div>
        <div className="px-6 py-4 border-t border-line flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 text-sm text-fg-muted border border-line-strong rounded hover:bg-surface-2">{t('action_cancel')}</button>
          <button onClick={() => save.mutate()} disabled={save.isPending || !form.name.trim() || parseRetentionDays(form.retentionDays) === null}
            className="px-4 py-2 text-sm text-white bg-accent rounded hover:bg-accent/90 disabled:opacity-50">
            {save.isPending ? t('action_saving') : isEdit ? t('action_save') : t('arx_create')}
          </button>
        </div>
    </Modal>
  );
}

// ─── Policy modal with tag picker ─────────────────────────────────────────────

function PolicyModal({ policy, allTags, onClose }: { policy: RetentionPolicy | null; allTags: RetentionTag[]; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const isEdit = policy !== null;
  const [form, setForm] = useState({
    name:             policy?.name ?? '',
    description:      policy?.description ?? '',
    enabled:          policy?.enabled ?? true,
    countFromDeactivation: policy?.countFromDeactivation ?? false,
    includeInactive: policy?.includeInactive ?? false,
  });
  const [selectedTags, setSelectedTags] = useState<Set<string>>(
    new Set((policy?.policyTags ?? []).map((pt) => pt.tagId)),
  );

  const set = <K extends keyof typeof form>(k: K, v: typeof form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const toggleTag = (id: string) => {
    const next = new Set(selectedTags);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelectedTags(next);
  };

  // DPT validation: at most 1 DPT
  const dptCount = [...selectedTags].filter((id) => allTags.find((x) => x.id === id)?.type === 'DPT').length;

  const save = useMutation({
    mutationFn: async () => {
      // New policies are tag-based; editing keeps the stored legacy fields (lib/retention.ts)
      const body = policyBody(form, isEdit);
      const saved = isEdit
        ? await api.put<RetentionPolicy>(`/admin/compliance/retention/${policy.id}`, body)
        : await api.post<RetentionPolicy>('/admin/compliance/retention', body);

      // Reconcile tags — detach first, then attach (a DPT swap must not hit "already has a DPT")
      const { toRemove, toAdd } = tagChangePlan((policy?.policyTags ?? []).map((pt) => pt.tagId), selectedTags);
      for (const tagId of toRemove) await api.delete(`/admin/compliance/retention/${saved.id}/tags/${tagId}`);
      for (const tagId of toAdd) await api.post(`/admin/compliance/retention/${saved.id}/tags/${tagId}`, {});
      return saved;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-retention'] });
      void qc.invalidateQueries({ queryKey: ['admin-retention-tags'] });
      toast.success(isEdit ? t('arx_rt_policy_updated') : t('arx_rt_policy_created'));
      onClose();
    },
    onError: (e: Error) => {
      // the policy itself may already be saved — show the current state
      void qc.invalidateQueries({ queryKey: ['admin-retention'] });
      toast.error(e.message);
    },
  });

  const tagsByType = {
    DPT:      allTags.filter((x) => x.type === 'DPT'),
    RPT:      allTags.filter((x) => x.type === 'RPT'),
    PERSONAL: allTags.filter((x) => x.type === 'PERSONAL'),
  };

  const titleId = useId();
  return (
    <Modal
      onClose={onClose}
      labelledBy={titleId}

      closeOnBackdrop={false}
      overlayClassName="fixed inset-0 bg-scrim/40 flex items-center justify-center z-50 p-4"
      className="bg-surface rounded-lg shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col"
    >
        <div className="px-6 py-4 border-b border-line flex items-center justify-between shrink-0">
          <h2 id={titleId} className="text-base font-semibold text-fg">{isEdit ? t('arx_rt_policy_edit') : t('arx_rt_policy_new_title')}</h2>
          <button type="button" onClick={onClose} aria-label={t('action_close')} className="text-fg-subtle hover:text-fg-muted"><X size={18} /></button>
        </div>

        <div className="px-6 py-4 space-y-4 overflow-y-auto flex-1">
          <div>
            <label htmlFor="rt-policy-name" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_rt_name')} *</label>
            <input id="rt-policy-name" value={form.name} onChange={(e) => set('name', e.target.value)}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg"
              placeholder={t('arx_rt_policy_name_ph')} />
          </div>

          <div>
            <label htmlFor="rt-policy-desc" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_rt_description')}</label>
            <textarea id="rt-policy-desc" value={form.description} onChange={(e) => set('description', e.target.value)}
              rows={2} className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg resize-none" />
          </div>

          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} className="accent-accent" />
            <span className="text-sm text-fg-muted">{t('arx_enabled')}</span>
          </label>

          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" checked={form.countFromDeactivation} onChange={(e) => set('countFromDeactivation', e.target.checked)} className="accent-accent mt-0.5" />
            <span>
              <span className="block text-sm text-fg-muted">{t('rte_count_from_deactivation')}</span>
              <span className="block text-[11px] text-fg-subtle">{t('rte_count_from_deactivation_hint')}</span>
            </span>
          </label>

          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" checked={form.includeInactive} onChange={(e) => set('includeInactive', e.target.checked)} className="accent-accent mt-0.5" />
            <span>
              <span className="block text-sm text-fg-muted">{t('rte_include_inactive')}</span>
              <span className="block text-[11px] text-fg-subtle">{t('rte_include_inactive_hint')}</span>
            </span>
          </label>

          <div className="border-t border-line pt-4">
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide">{t('arx_rt_assign_tags')}</p>
              <span className="text-[11px] text-fg-subtle">{t('arx_rt_selected').replace('{n}', String(selectedTags.size))}</span>
            </div>
            {dptCount > 1 && (
              <div className="flex items-center gap-2 mb-3 px-3 py-2 bg-warning-bg border border-warning-line rounded text-xs text-warning-fg">
                <AlertCircle size={13} /> {t('arx_rt_one_dpt')}
              </div>
            )}

            {(['DPT', 'RPT', 'PERSONAL'] as TagType[]).map((tt) => (
              <div key={tt} className="mb-3">
                <p className="text-[11px] font-medium text-fg-subtle uppercase tracking-wider mb-1.5">
                  {t(TAG_TYPE_LABELS[tt])} {tt === 'DPT' && <span className="text-warning-fg">(max. 1)</span>}
                </p>
                {tagsByType[tt].length === 0 ? (
                  <p className="text-xs text-fg-subtle italic">{t('arx_rt_no_tags_of_type').replace('{type}', tt)}</p>
                ) : (
                  <div className="space-y-1">
                    {tagsByType[tt].map((tg) => (
                      <label key={tg.id} className="flex items-center gap-3 px-3 py-1.5 hover:bg-surface-2 rounded cursor-pointer">
                        <input type="checkbox" checked={selectedTags.has(tg.id)} onChange={() => toggleTag(tg.id)}
                          className="h-4 w-4 rounded border-line-strong text-accent-fg focus:ring-accent-fg" />
                        <div className="min-w-0 flex-1">
                          <p className="text-sm text-fg">{tg.name}</p>
                          <p className="text-[11px] text-fg-subtle">
                            {t(TAG_ACTION_LABELS[tg.action])} · {t('arx_rt_after').replace('{d}', daysLabel(t, tg.retentionDays))}
                            {tg.folderTarget && tg.type === 'RPT' ? ` · ${t('arx_rt_folder')}: ${t(FOLDER_TARGET_LABELS[tg.folderTarget])}` : ''}
                          </p>
                        </div>
                        {!tg.enabled && <span className="text-[10px] bg-surface-3 text-fg-muted rounded px-1.5">{t('arx_disabled')}</span>}
                      </label>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="px-6 py-4 border-t border-line flex justify-end gap-2 shrink-0">
          <button onClick={onClose} className="px-4 py-2 text-sm text-fg-muted border border-line-strong rounded hover:bg-surface-2">{t('action_cancel')}</button>
          <button onClick={() => save.mutate()} disabled={save.isPending || !form.name.trim() || dptCount > 1}
            className="px-4 py-2 text-sm text-white bg-accent rounded hover:bg-accent/90 disabled:opacity-50">
            {save.isPending ? t('action_saving') : isEdit ? t('action_save') : t('arx_create')}
          </button>
        </div>
    </Modal>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export function RetentionPage() {
  const t = useT();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const [tab, setTab] = useState<'policies' | 'tags'>('policies');
  const [policyModal, setPolicyModal] = useState<'create' | RetentionPolicy | null>(null);
  const [tagModal, setTagModal] = useState<'create' | RetentionTag | null>(null);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [assignPolicy, setAssignPolicy] = useState<RetentionPolicy | null>(null);
  const [previewPolicy, setPreviewPolicy] = useState<RetentionPolicy | null>(null);

  const { data: runs = [] } = useQuery<ManagedFolderRun[]>({
    queryKey: ['admin-retention-runs'],
    queryFn:  () => api.get('/admin/compliance/retention/runs'),
    // 10.9.6: "Jetzt anwenden" only starts the run — follow it until it completed
    refetchInterval: (q) => (q.state.data?.[0] && !q.state.data[0].completedAt ? 5000 : false),
  });
  const lastRun = runs[0];

  const runNow = useMutation({
    mutationFn: () => api.post('/admin/compliance/retention/run', {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-retention-runs'] });
      toast.success(t('arx_rt_run_started'));
    },
    onError: (e) => { void qc.invalidateQueries({ queryKey: ['admin-retention-runs'] }); toast.error(t('arx_rt_run_failed').replace('{msg}', errorMessage(e))); },
  });

  const { data: policies = [], isLoading: loadingPolicies } = useQuery<RetentionPolicy[]>({
    queryKey: ['admin-retention'],
    queryFn:  () => api.get('/admin/compliance/retention'),
  });

  const { data: tags = [], isLoading: loadingTags } = useQuery<RetentionTag[]>({
    queryKey: ['admin-retention-tags'],
    queryFn:  () => api.get('/admin/compliance/retention/tags'),
  });

  const toggle = useMutation({
    mutationFn: (p: RetentionPolicy) => api.post(`/admin/compliance/retention/${p.id}/toggle`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin-retention'] }),
    onError: (e: Error) => toast.error(e.message),
  });

  const deletePolicy = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/compliance/retention/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-retention'] });
      toast.success(t('arx_rt_policy_deleted'));
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteTag = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/compliance/retention/tags/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-retention-tags'] });
      void qc.invalidateQueries({ queryKey: ['admin-retention'] });
      toast.success(t('arx_rt_tag_deleted'));
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const askDeletePolicy = async (p: RetentionPolicy) => {
    if (!(await confirm({ title: t('arx_rt_policy_delete_title').replace('{name}', p.name), message: t('arx_rt_policy_delete_msg'), confirmLabel: t('action_delete') }))) return;
    deletePolicy.mutate(p.id);
  };
  const askDeleteTag = async (tg: RetentionTag) => {
    if (!(await confirm({ title: t('arx_rt_tag_delete_title').replace('{name}', tg.name), message: t('arx_rt_tag_delete_msg'), confirmLabel: t('action_delete') }))) return;
    deleteTag.mutate(tg.id);
  };

  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_retention" description={t('arx_rt_desc')} action={<>
        <button type="button" onClick={() => runNow.mutate()} disabled={runNow.isPending}
          title={t('arx_rt_run_now_title')} className="btn-secondary">
          {runNow.isPending ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />} {t('arx_rt_run_now')}
        </button>
        {tab === 'policies' && (
          <button type="button" onClick={() => setTemplatePickerOpen(true)} className="btn-secondary">
            <Sparkles size={14} aria-hidden="true" /> {t('arx_rt_from_template')}
          </button>
        )}
        <button type="button" onClick={() => tab === 'policies' ? setPolicyModal('create') : setTagModal('create')} className="btn-primary">
          <Plus size={15} aria-hidden="true" /> {tab === 'policies' ? t('arx_rt_policy_new') : t('arx_rt_tag_new')}
        </button>
      </>} />

      {lastRun && (
        <p className="text-xs text-fg-subtle mb-1">
          {t('arx_rt_last_run')}: {new Date(lastRun.startedAt).toLocaleString('de-DE')} · <RunStats run={lastRun} />
          {lastRun.errorMessage && <span className="text-danger-fg"> · {lastRun.errorMessage}</span>}
        </p>
      )}
      {/* 10.13: run history with dry-run badge, marked count and error */}
      {runs.length > 1 && (
        <details className="text-xs text-fg-subtle mb-3">
          <summary className="cursor-pointer hover:text-fg-muted">{t('rte_history')} ({runs.length})</summary>
          <table className="w-full mt-2">
            <thead>
              <tr className="text-left border-b border-line">
                <th className="py-1 pr-3">{t('rte_col_started')}</th><th className="py-1 pr-3">{t('rte_col_result')}</th><th className="py-1">{t('rte_col_error')}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} className="border-b border-line align-top">
                  <td className="py-1 pr-3 whitespace-nowrap">{new Date(r.startedAt).toLocaleString('de-DE')}</td>
                  <td className="py-1 pr-3"><RunStats run={r} /></td>
                  <td className="py-1 text-danger-fg">{r.errorMessage ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      <Tabs label={t('nav_retention')} active={tab} onSelect={setTab} tabs={[
        { id: 'policies', label: <span className="inline-flex items-center gap-1.5"><ListChecks size={13} aria-hidden="true" /> {t('arx_rt_policies')} ({policies.length})</span> },
        { id: 'tags', label: <span className="inline-flex items-center gap-1.5"><Tag size={13} aria-hidden="true" /> {t('arx_rt_tags')} ({tags.length})</span> },
      ]}>
      {/* Policies */}
      {tab === 'policies' && (
        <div className="bg-surface rounded-lg border border-line overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-surface-2 border-b border-line text-xs font-semibold text-fg-subtle uppercase tracking-wide">
                <th className="text-left px-4 py-3">{t('arx_rt_col_policy')}</th>
                <th className="text-left px-4 py-3">{t('arx_rt_tags')}</th>
                <th className="text-left px-4 py-3">{t('arx_rt_col_assignments')}</th>
                <th className="text-left px-4 py-3">{t('arx_col_status')}</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {loadingPolicies ? (
                <tr><td colSpan={5} className="text-center py-12 text-fg-subtle">{t('action_loading')}</td></tr>
              ) : policies.length === 0 ? (
                <tr><td colSpan={5} className="text-center py-12 text-fg-subtle">{t('arx_rt_no_policies')}</td></tr>
              ) : policies.map((p) => (
                <tr key={p.id} className="border-b border-line hover:bg-surface-2">
                  <td className="px-4 py-3">
                    <p className="font-medium text-fg">{p.name}</p>
                    {p.description && <p className="text-xs text-fg-subtle">{p.description}</p>}
                  </td>
                  <td className="px-4 py-3">
                    {p.policyTags && p.policyTags.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {p.policyTags.map((pt) => (
                          <span key={pt.tagId} className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] ${TAG_TYPE_COLORS[pt.tag.type]}`}>
                            <span className="font-semibold">{pt.tag.type}</span> {pt.tag.name}
                          </span>
                        ))}
                      </div>
                    ) : p.retentionDays > 0 ? (
                      <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] ${LEGACY_ACTION_COLORS[p.action]}`}>
                        {t('arx_rt_legacy')}: {t(LEGACY_ACTION_LABELS[p.action])} · {t('arx_rt_after').replace('{d}', daysLabel(t, p.retentionDays))} ({t(SCOPE_LABELS[p.scope])})
                      </span>
                    ) : (
                      <span className="text-xs text-fg-subtle italic">{t('arx_rt_no_tags')}</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-fg-muted">
                    <button onClick={() => setAssignPolicy(p)} className="text-accent-fg hover:underline" title={t('arx_rt_manage_assignments')}>
                      {p._count?.assignments ?? 0} {(p._count?.assignments ?? 0) === 0 ? `— ${t('arx_rt_assign_verb')}` : t('arx_rt_manage')}
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <button onClick={() => toggle.mutate(p)} disabled={toggle.isPending} title={p.enabled ? t('arx_disable') : t('arx_enable')}>
                      <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                        p.enabled ? 'bg-success-bg text-success-fg' : 'bg-surface-2 text-fg-subtle'
                      }`}>
                        {p.enabled ? t('arx_active') : t('arx_disabled_cap')}
                      </span>
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1">
                      <button aria-label={t('rte_preview')} title={t('rte_preview')} onClick={() => setPreviewPolicy(p)}
                        className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"><Eye size={13} /></button>
                      <button aria-label={t('action_edit')} onClick={() => setPolicyModal(p)}
                        className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"><Pencil size={13} /></button>
                      <button aria-label={t('action_delete')} onClick={() => void askDeletePolicy(p)}
                        className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded"><Trash2 size={13} /></button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Tags */}
      {tab === 'tags' && (
        <div className="bg-surface rounded-lg border border-line overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-surface-2 border-b border-line text-xs font-semibold text-fg-subtle uppercase tracking-wide">
                <th className="text-left px-4 py-3">{t('arx_rt_col_tag')}</th>
                <th className="text-left px-4 py-3">{t('arx_rt_type')}</th>
                <th className="text-left px-4 py-3">{t('arx_rt_action')}</th>
                <th className="text-left px-4 py-3">{t('arx_rt_col_period')}</th>
                <th className="text-left px-4 py-3">{t('arx_rt_col_folder')}</th>
                <th className="text-left px-4 py-3">{t('arx_rt_col_used_in')}</th>
                <th className="text-left px-4 py-3">{t('arx_col_status')}</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {loadingTags ? (
                <tr><td colSpan={8} className="text-center py-12 text-fg-subtle">{t('action_loading')}</td></tr>
              ) : tags.length === 0 ? (
                <tr><td colSpan={8} className="text-center py-12 text-fg-subtle">{t('arx_rt_no_tags_configured')}</td></tr>
              ) : tags.map((tg) => (
                <tr key={tg.id} className="border-b border-line hover:bg-surface-2">
                  <td className="px-4 py-3">
                    <p className="font-medium text-fg">{tg.name}</p>
                    {tg.description && <p className="text-xs text-fg-subtle">{tg.description}</p>}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold ${TAG_TYPE_COLORS[tg.type]}`}>{tg.type}</span>
                  </td>
                  <td className="px-4 py-3 text-xs text-fg-muted">{t(TAG_ACTION_LABELS[tg.action])}</td>
                  <td className="px-4 py-3 text-xs text-fg-muted font-medium">{daysLabel(t, tg.retentionDays)}</td>
                  <td className="px-4 py-3 text-xs text-fg-muted">
                    {tg.folderTarget ? <span className="inline-flex items-center gap-1"><FolderIcon size={11} /> {t(FOLDER_TARGET_LABELS[tg.folderTarget])}</span> : '—'}
                  </td>
                  <td className="px-4 py-3 text-xs text-fg-muted">
                    {t('arx_rt_n_policies').replace('{n}', String(tg._count?.policyTags ?? 0))}
                    {tg._count && tg._count.messages > 0 ? <span className="text-fg-subtle"> · {t('arx_rt_n_mails').replace('{n}', String(tg._count.messages))}</span> : null}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                      tg.enabled ? 'bg-success-bg text-success-fg' : 'bg-surface-2 text-fg-subtle'
                    }`}>
                      {tg.enabled ? t('arx_active') : t('arx_disabled_cap')}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1">
                      {!tg.isSystem && (
                        <>
                          <button aria-label={t('action_edit')} onClick={() => setTagModal(tg)}
                            className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"><Pencil size={13} /></button>
                          <button aria-label={t('action_delete')} onClick={() => void askDeleteTag(tg)}
                            className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded"><Trash2 size={13} /></button>
                        </>
                      )}
                      {tg.isSystem && (
                        <span className="text-[10px] text-fg-subtle italic">{t('arx_rt_system')}</span>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </Tabs>

      {policyModal !== null && <PolicyModal policy={policyModal === 'create' ? null : policyModal} allTags={tags} onClose={() => setPolicyModal(null)} />}
      {tagModal !== null && <TagModal tag={tagModal === 'create' ? null : tagModal} onClose={() => setTagModal(null)} />}
      {templatePickerOpen && <TemplatePickerModal onClose={() => setTemplatePickerOpen(false)} />}
      {assignPolicy && <AssignmentsModal policy={assignPolicy} onClose={() => setAssignPolicy(null)} />}
      {previewPolicy && <PreviewModal policy={previewPolicy} onClose={() => setPreviewPolicy(null)} />}
    </div>
  );
}
