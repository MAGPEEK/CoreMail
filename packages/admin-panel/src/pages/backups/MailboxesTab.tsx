import { useMemo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { api } from '../../api/client.js';
import { Can } from '../../components/Can.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { DataTable } from '../../components/DataTable.js';
import { DetailPanel } from '../../components/DetailPanel.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useT } from '../../i18n/useT.js';
import { useAccessStore } from '../../store/access.js';
import { archiveKeyInfo, canDownloadJob, formatLabel, restoreSources, type ArchiveObjectLite } from '../../lib/backupRestore.js';
import { fill, mailboxLabel, mailboxSources, utcToday, type BackupRun, type OverviewMailbox } from '../../lib/backupOverview.js';
import { Drawer } from './Drawer.js';
import { useOverview } from './OverviewTab.js';
import {
  ArchiveActions, archiveDownload, deleteArchives, LoadError, StateText, useArchives, useBackupUsers, useBackupWrite, useDeleteArchive, useFmt, useJobs,
} from './shared.js';

export type MailboxFilter = 'none' | 'failed' | null;
const SYSTEM = 'system';

/** Restorable archives (stored files ∪ completed jobs), newest first. */
export function useRestoreSources() {
  const { data: objects = [] } = useArchives();
  const { data: jobs = [] } = useJobs();
  const { data: users = [] } = useBackupUsers();
  return useMemo(() => restoreSources(objects, jobs, users), [objects, jobs, users]);
}

export function MailboxesTab({ runs, show, onShow, onRestore }: { runs: readonly BackupRun[]; show: MailboxFilter; onShow: (f: MailboxFilter) => void; onRestore: (key: string) => void }) {
  const t = useT();
  const fmt = useFmt();
  const { data, isLoading, isError, refetch } = useOverview(utcToday().slice(0, 7));
  const sources = useRestoreSources();
  const { data: objects = [] } = useArchives();
  const dumps = useMemo(() => objects.filter((o) => /^system\/.*\.dump(\.enc)?$/.test(o.key)), [objects]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [files, setFiles] = useState(false);

  const lastSystem = runs.find((r) => r.scope === 'system' && r.result !== 'running');
  const systemRow: OverviewMailbox = {
    mailboxId: SYSTEM, userId: null, email: t('bkp_runs_system'), shared: false, backups: dumps.length,
    lastBackupAt: dumps[0]?.lastModified ?? null, lastBackupBytes: dumps[0]?.size ?? null,
    lastError: lastSystem?.result === 'failed' ? lastSystem.errorMsg ?? '' : null,
  };
  const all = data ? [systemRow, ...data.mailboxes.items] : [];
  const rows = all.filter((m) => (show === 'none' ? m.backups === 0 : show === 'failed' ? m.lastError !== null : true));
  const open = all.find((m) => m.mailboxId === openId);

  if (isError && !data) return <LoadError onRetry={() => void refetch()} />;
  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-4 lg:flex-row">
        <div className="min-w-0 flex-1">
          <DataTable<OverviewMailbox>
            caption={t('bkp_tab_mailboxes')} rows={rows} rowKey={(m) => m.mailboxId} loading={isLoading} emptyText={t('bkp_mb_no_rows')}
            search={{ text: (m) => [m.email], placeholder: t('bkp_mb_search') }}
            onActivate={(m) => setOpenId(m.mailboxId)} activeKey={openId}
            filters={
              <label className="flex items-center gap-2 text-sm text-fg-muted">
                {t('bkp_mb_filter')}
                <select className="input w-auto" value={show ?? ''} onChange={(e) => onShow((e.target.value || null) as MailboxFilter)}>
                  <option value="">{t('bkp_mb_all')}</option>
                  <option value="none">{t('bkp_mb_filter_none')}</option>
                  <option value="failed">{t('bkp_mb_filter_failed')}</option>
                </select>
              </label>
            }
            columns={[
              {
                key: 'email', header: t('arx_bk_mailbox'), sortValue: (m) => m.email,
                cell: (m) => (
                  <button type="button" className="text-left text-accent-fg hover:underline" aria-label={fill(t('bkp_mb_open'), { email: m.email })} onClick={() => setOpenId(m.mailboxId)}>
                    {m.email}{m.shared && <span className="badge-gray ml-2">{t('bkp_mb_shared')}</span>}
                  </button>
                ),
              },
              {
                key: 'state', header: t('bkp_col_result'), sortValue: (m) => t(mailboxLabel(m).key),
                cell: (m) => <><StateText label={mailboxLabel(m)} />{m.lastError && <span className="block break-words text-xs text-fg-muted">{m.lastError}</span>}</>,
              },
              { key: 'last', header: t('bkp_mb_col_last'), sortValue: (m) => m.lastBackupAt, className: 'whitespace-nowrap tabular-nums text-fg-muted', cell: (m) => fmt.date(m.lastBackupAt) },
              { key: 'size', header: t('bk_col_size'), sortValue: (m) => m.lastBackupBytes, headerClassName: 'text-right', className: 'text-right tabular-nums text-fg-muted', cell: (m) => fmt.bytes(m.lastBackupBytes) },
              { key: 'count', header: t('bkp_mb_col_count'), sortValue: (m) => m.backups, headerClassName: 'text-right', className: 'text-right tabular-nums text-fg-muted', cell: (m) => m.backups },
            ]} />
        </div>
        {open && (
          <DetailPanel title={open.email} subtitle={open.mailboxId === SYSTEM ? undefined : t('bkp_mb_backups')} onClose={() => setOpenId(null)}>
            {open.mailboxId === SYSTEM ? <SystemBackups dumps={dumps} /> : (
              <MailboxBackups key={open.mailboxId} sources={mailboxSources(open, sources)} onRestore={onRestore} />
            )}
          </DetailPanel>
        )}
      </div>
      <button type="button" className="btn-secondary" onClick={() => setFiles(true)}>{t('bkp_files_link')}</button>
      {files && <FilesPanel onClose={() => setFiles(false)} onRestore={onRestore} />}
    </div>
  );
}

function MailboxBackups({ sources, onRestore }: { sources: ReturnType<typeof mailboxSources>; onRestore: (key: string) => void }) {
  const t = useT();
  const fmt = useFmt();
  const remove = useDeleteArchive();
  if (sources.length === 0) return <p className="text-fg-muted">{t('bkp_mb_empty')}</p>;
  return (
    <ul className="max-h-[60vh] divide-y divide-line overflow-y-auto">
      {sources.map((s) => (
        <li key={s.key} className="flex items-center gap-2 py-2">
          <div className="min-w-0 flex-1">
            <div className="tabular-nums text-fg">{fmt.date(s.date)}</div>
            <div className="text-xs text-fg-muted">{t(s.kind === 'full' ? 'bkp_mb_part' : 'bkp_mb_single')} · {formatLabel(s.format, t('bkp_fmt_snapshot'))} · {fmt.bytes(s.size)}</div>
          </div>
          <ArchiveActions name={fmt.date(s.date)} download={archiveDownload(s.key)} onRestore={() => onRestore(s.key)}
            onDelete={() => void remove.ask(s.key)} deleteLabel={t('arx_bk_archive_delete')} busy={remove.busy} />
        </li>
      ))}
    </ul>
  );
}

function SystemBackups({ dumps }: { dumps: readonly ArchiveObjectLite[] }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const role = useAccessStore((s) => s.role);
  // the job, not the file: it also removes the object list stored next to the dump
  const remove = useBackupWrite((jobId: string) => api.delete(`/admin/backups/jobs/${encodeURIComponent(jobId)}`), () => t('arx_bk_deleted'));
  const ask = async (o: ArchiveObjectLite) => {
    if (await confirm({
      title: fill(t('bkp_delete_title'), { date: fmt.date(o.lastModified) }), message: fill(t('bkp_delete_one_msg'), { size: fmt.bytes(o.size) }), confirmLabel: t('action_delete'),
    })) remove.mutate(o.key.split('/')[2]!);
  };
  return (
    <>
      <p className="text-fg-muted">{t('bkp_runs_system_hint')}</p>
      <ul className="max-h-[60vh] divide-y divide-line overflow-y-auto">
        {dumps.map((o) => (
          <li key={o.key} className="flex items-center gap-2 py-2">
            <div className="min-w-0 flex-1">
              <div className="tabular-nums text-fg">{fmt.date(o.lastModified)}</div>
              <div className="text-xs text-fg-muted">{fmt.bytes(o.size)}</div>
            </div>
            <ArchiveActions name={fmt.date(o.lastModified)} deleteLabel={t('bkp_delete_run')} busy={remove.isPending} onDelete={() => void ask(o)}
              {...(canDownloadJob(role, { scope: 'system', downloadUrl: o.key }) ? { download: archiveDownload(o.key) } : {})} />
          </li>
        ))}
      </ul>
    </>
  );
}

/** Every stored file, also those that belong to no mailbox any more. */
function FilesPanel({ onClose, onRestore }: { onClose: () => void; onRestore: (key: string) => void }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const { can } = usePermissions();
  const role = useAccessStore((s) => s.role);
  const { data: objects = [], isLoading } = useArchives();
  const remove = useDeleteArchive();
  const removeMany = useBackupWrite((keys: string[]) => deleteArchives(keys), () => t('arx_bk_archive_deleted'));
  return (
    <Drawer title={t('bkp_files_title')} onClose={onClose}
      subtitle={`${objects.length === 1 ? t('arx_bk_archive_count_one') : t('arx_bk_archive_count').replace('{n}', String(objects.length))} ${t('arx_bk_archive_note')}`}>
      <DataTable<ArchiveObjectLite>
        caption={t('bkp_files_title')} rows={objects} rowKey={(o) => o.key} loading={isLoading} emptyText={t('arx_bk_archive_empty')}
        initialSort={{ key: 'modified', dir: 'desc' }} search={{ text: (o) => [o.key] }} selectable={can('servers', 'write')}
        toolbar={({ selectedRows, clearSelection }) => (
          <Can area="servers" access="write">
            <button type="button" className="btn-secondary disabled:opacity-40" disabled={selectedRows.length === 0 || removeMany.isPending}
              onClick={async () => {
                if (await confirm({
                  title: fill(t('bkp_files_delete_title'), { n: selectedRows.length }),
                  message: fill(t('bkp_files_delete_msg'), { size: fmt.bytes(selectedRows.reduce((n, o) => n + o.size, 0)) }), confirmLabel: t('action_delete'),
                })) removeMany.mutate(selectedRows.map((o) => o.key), { onSuccess: clearSelection });
              }}>
              <Trash2 size={14} aria-hidden="true" /> {t('tb_delete')}
            </button>
          </Can>
        )}
        columns={[
          { key: 'key', header: t('arx_bk_col_location'), sortValue: (o) => o.key, className: 'break-all font-mono text-xs text-fg-muted', cell: (o) => o.key },
          { key: 'size', header: t('bk_col_size'), sortValue: (o) => o.size, headerClassName: 'text-right', className: 'whitespace-nowrap text-right tabular-nums text-fg-muted', cell: (o) => fmt.bytes(o.size) },
          { key: 'modified', header: t('arx_bk_col_modified'), sortValue: (o) => o.lastModified, className: 'whitespace-nowrap tabular-nums text-fg-muted', cell: (o) => fmt.date(o.lastModified) },
          {
            key: 'actions', header: t('mbox_col_actions'), srOnlyHeader: true,
            cell: (o) => (
              <div className="flex justify-end">
                <ArchiveActions name={o.key} deleteLabel={t('arx_bk_archive_delete')} busy={remove.busy} onDelete={() => void remove.ask(o.key)}
                  {...(archiveKeyInfo(o.key).format !== null ? { onRestore: () => onRestore(o.key) } : {})}
                  {...(canDownloadJob(role, { scope: '', downloadUrl: o.key }) ? { download: archiveDownload(o.key) } : {})} />
              </div>
            ),
          },
        ]} />
    </Drawer>
  );
}
