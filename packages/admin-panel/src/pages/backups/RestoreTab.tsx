import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Archive, Info, Loader2, RotateCcw, Upload } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import {
  confirmationQuery, restoreFolderPreview, restoreFormError, restoreRequestBody, sourceLabel, uploadQuery, withRestoreConfirmations,
  type RestoreMode, type RestoreSource,
} from '../../lib/backupRestore.js';
import { NEW_FLOW } from '../../lib/backupItems.js';
import { GuidedRestore } from './GuidedRestore.js';
import { useRestoreSources } from './MailboxesTab.js';
import { useRestoreFlow } from './restoreParts.js';
import { ACTION_BTN, BACKUPS_KEY, useBackupUsers, useFmt, type UserItem } from './shared.js';

// ─── Tab: Restore — guided flow, forms for a whole archive and for an uploaded file ───
const MODE_OPTIONS: Array<{ value: RestoreMode; label: TranslationKey }> = [
  { value: 'subfolder', label: 'arx_bk_mode_subfolder' },
  { value: 'original', label: 'arx_bk_mode_original' },
  { value: 'folder', label: 'arx_bk_mode_folder' },
];

type FolderItem = { id: string; name: string; displayName: string };

function useUserFolders(userId: string, enabled: boolean) {
  return useQuery<FolderItem[]>({
    queryKey: [BACKUPS_KEY, 'user-folders', userId],
    queryFn: () => api.get(`/admin/backups/users/${encodeURIComponent(userId)}/folders`),
    enabled: enabled && !!userId,
  });
}

/** Restore mode radios + folder picker (shared by both restore forms). */
function ModePicker(props: {
  name: string; mode: RestoreMode; onMode: (m: RestoreMode) => void;
  folderId: string; onFolder: (id: string) => void; folders: FolderItem[]; folderPreview: string | null; disabled?: boolean;
}) {
  const t = useT();
  return (
    <fieldset className="space-y-1.5">
      <legend className="field-label">{t('arx_bk_where')}</legend>
      {MODE_OPTIONS.map((o) => (
        <label key={o.value} className="flex items-start gap-2 text-sm text-fg-muted">
          <input type="radio" name={props.name} value={o.value} checked={props.mode === o.value}
            onChange={() => props.onMode(o.value)} className="mt-1" />
          <span>
            {t(o.label).replace('{folder}', o.value === 'subfolder' && props.folderPreview ? props.folderPreview : t('arx_bk_restored_folder'))}
          </span>
        </label>
      ))}
      {props.mode === 'folder' && (
        <select value={props.folderId} onChange={(e) => props.onFolder(e.target.value)} disabled={props.disabled}
          aria-label={t('arx_bk_target_folder')}
          className="input">
          <option value="">{t('arx_bk_pick_target_folder')}</option>
          {props.folders.map((f) => <option key={f.id} value={f.id}>{f.displayName || f.name}</option>)}
        </select>
      )}
    </fieldset>
  );
}

export function RestoreTab({ onStarted }: { onStarted: () => void }) {
  const t = useT();
  const [flow, update] = useRestoreFlow();
  const { data: users = [] } = useBackupUsers();
  const sources = useRestoreSources();
  if (flow.view === 'guided') return <GuidedRestore flow={flow} update={update} sources={sources} />;
  return (
    <div className="space-y-4">
      <button type="button" className="btn-secondary" onClick={() => update(NEW_FLOW, 'push')}>{t('bkr_to_guided')}</button>
      <div className="flex items-start gap-2 px-3 py-2 rounded border border-info-line bg-info-bg text-info-fg text-xs">
        <Info size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
        <span>{t('arx_bk_restore_info')}</span>
      </div>
      {flow.view === 'file'
        ? <UploadRestoreCard users={users} onStarted={onStarted} />
        : <ArchiveRestoreCard key={flow.key ?? ''} users={users} sources={sources} initialKey={flow.key} onStarted={onStarted} />}
    </div>
  );
}

function ArchiveRestoreCard(props: { users: UserItem[]; sources: RestoreSource[]; initialKey: string | null; onStarted: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const [key, setKey] = useState(props.initialKey ?? '');
  const [filter, setFilter] = useState('');
  const [targetUserId, setTargetUserId] = useState('');
  const [mode, setMode] = useState<RestoreMode>('subfolder');
  const [folderId, setFolderId] = useState('');
  const [busy, setBusy] = useState(false);
  const source = props.sources.find((s) => s.key === key) ?? null;
  const effectiveTarget = targetUserId || source?.ownerUserId || '';
  const { data: folders = [] } = useUserFolders(effectiveTarget, mode === 'folder');

  const q = filter.trim().toLowerCase();
  const visible = props.sources.filter((s) => !q || (s.ownerEmail ?? '').toLowerCase().includes(q) || s.key.toLowerCase().includes(q)).slice(0, 300);
  if (source && !visible.includes(source)) visible.unshift(source);

  const start = async () => {
    const form = { source, targetUserId, mode, folderId };
    const err = restoreFormError(form);
    if (err) { toast.error(err); return; }
    setBusy(true);
    try {
      const r = await withRestoreConfirmations(
        (extra) => api.post<{ jobId: string; targetEmail?: string; targetFolder?: string | null }>('/admin/backups/restore', { ...restoreRequestBody(form), ...extra }),
        (message) => confirm({ title: t('arx_bk_restore_anyway_title'), message, confirmLabel: t('arx_bk_restore_anyway') }),
      );
      if (!r) return;
      toast.success(`${t('arx_bk_restore_started')}${r.targetEmail ? ` → ${r.targetEmail}` : ''}${r.targetFolder ? ` („${r.targetFolder}“)` : ''}`);
      props.onStarted();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('arx_bk_restore_failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-surface border border-line rounded p-5">
      <div className="flex items-start gap-3 mb-4">
        <Archive size={20} className="text-accent-fg mt-0.5" />
        <div>
          <h3 className="text-base font-semibold text-fg">{t('arx_bk_from_archive_title')}</h3>
          <p className="text-xs text-fg-subtle mt-1">
            {t('arx_bk_from_archive_desc')}
          </p>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
        <div className="md:col-span-2">
          <label className="field-label" htmlFor="restore-archive">{t('arx_bk_tab_archive')}</label>
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t('arx_bk_filter_ph')}
            aria-label={t('arx_bk_filter')}
            className="input mb-1.5" />
          <select id="restore-archive" value={key} onChange={(e) => { setKey(e.target.value); setFolderId(''); }}
            className="input">
            <option value="">{t('arx_bk_pick_archive').replace('{n}', String(props.sources.length))}</option>
            {visible.map((s) => <option key={s.key} value={s.key}>{sourceLabel(s, fmt.date)}</option>)}
          </select>
          {source && (
            <p className="text-xs text-fg-subtle mt-1 font-mono truncate" title={source.key}>{source.key} · {fmt.bytes(source.size)}</p>
          )}
        </div>
        <div>
          <label className="field-label" htmlFor="restore-target">{t('arx_bk_target_mailbox')}</label>
          <select id="restore-target" value={targetUserId} onChange={(e) => { setTargetUserId(e.target.value); setFolderId(''); }}
            className="input">
            <option value="">{source?.ownerEmail ? `${t('arx_bk_original_mailbox')} (${source.ownerEmail})` : t('arx_bk_original_mailbox')}</option>
            {props.users.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
          </select>
        </div>
        <div>
          <ModePicker name="restore-archive-mode" mode={mode} onMode={setMode} folderId={folderId} onFolder={setFolderId}
            folders={folders} folderPreview={source ? restoreFolderPreview(source.date) : null} disabled={!effectiveTarget} />
        </div>
      </div>
      <div className="flex justify-end">
        <button onClick={() => void start()} disabled={busy || !source}
          className={ACTION_BTN}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
          {busy ? t('arx_bk_starting') : t('arx_bk_restore_start')}
        </button>
      </div>
    </div>
  );
}

function UploadRestoreCard(props: { users: UserItem[]; onStarted: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  const [importUserId, setImportUserId] = useState('');
  const [mode, setMode] = useState<RestoreMode>('subfolder');
  const [importFolderId, setImportFolderId] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const { data: folders = [] } = useUserFolders(importUserId, mode === 'folder');

  const handleImport = async () => {
    if (!importUserId.trim()) { toast.error(t('arx_bk_need_target')); return; }
    if (mode === 'folder' && !importFolderId) { toast.error(t('arx_bk_need_folder')); return; }
    const file = fileRef.current?.files?.[0];
    if (!file) { toast.error(t('arx_bk_need_file')); return; }
    if (file.size > 500 * 1024 * 1024) { toast.error(t('arx_bk_file_too_large')); return; }
    setImporting(true);
    try {
      // Send the File itself as raw bytes — the browser streams it; file.text()
      // would load up to 500 MB into a JS string and corrupt encrypted (.enc)
      // backups and non-UTF-8 mailboxes.
      const result = await withRestoreConfirmations(
        (extra) => api.postFile<{ jobId?: string; encrypted?: boolean; format?: string; targetFolder?: string | null }>(
          `/admin/backups/import/${encodeURIComponent(importUserId.trim())}?${uploadQuery(mode, importFolderId)}${confirmationQuery(extra)}`,
          file,
          'application/octet-stream',
        ),
        (message) => confirm({ title: t('arx_bk_restore_anyway_title'), message, confirmLabel: t('arx_bk_restore_anyway') }),
      );
      if (!result) return;
      toast.success(`${t('arx_bk_restore_started')} (${(result.format ?? t('arx_bk_file')).toUpperCase()}${result.encrypted ? `, ${t('arx_bk_encrypted')}` : ''})${result.targetFolder ? ` → „${result.targetFolder}“` : ''}`);
      setImportUserId('');
      setImportFolderId('');
      if (fileRef.current) fileRef.current.value = '';
      props.onStarted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('arx_bk_import_failed'));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="bg-surface border border-line rounded p-5">
      <div className="flex items-start gap-3 mb-4">
        <Upload size={20} className="text-accent-fg mt-0.5" />
        <div>
          <h3 className="text-base font-semibold text-fg">{t('arx_bk_upload_title')}</h3>
          <p className="text-xs text-fg-subtle mt-1">
            {t('arx_bk_upload_desc')}
          </p>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
        <div>
          <label className="field-label" htmlFor="upload-target">{t('arx_bk_target_mailbox')}</label>
          <select id="upload-target" value={importUserId}
            onChange={(e) => { setImportUserId(e.target.value); setImportFolderId(''); }}
            className="input">
            <option value="">{t('arx_bk_please_choose')}</option>
            {props.users.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
          </select>
          <label className="field-label mt-3" htmlFor="upload-file">{t('arx_bk_file_label')}</label>
          <input id="upload-file" ref={fileRef} type="file" accept=".zip,.mbox,.enc,.txt"
            className="w-full text-sm text-fg-muted file:mr-3 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-sm file:font-medium file:bg-accent/10 file:text-accent-fg hover:file:bg-accent/20" />
        </div>
        <div>
          <ModePicker name="restore-upload-mode" mode={mode} onMode={setMode} folderId={importFolderId} onFolder={setImportFolderId}
            folders={folders} folderPreview={null} disabled={!importUserId} />
        </div>
      </div>
      <div className="flex justify-end">
        <button onClick={() => void handleImport()} disabled={importing || !importUserId}
          className={ACTION_BTN}>
          {importing ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
          {importing ? t('arx_bk_uploading') : t('arx_bk_upload_start')}
        </button>
      </div>
    </div>
  );
}
