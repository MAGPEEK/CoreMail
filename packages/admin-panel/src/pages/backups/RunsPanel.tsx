import { useMemo, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Pin, PinOff, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../../api/client.js';
import { Can } from '../../components/Can.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { DataTable, type Column } from '../../components/DataTable.js';
import { Modal } from '../../components/Modal.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useT } from '../../i18n/useT.js';
import { useAccessStore } from '../../store/access.js';
import { backupCapabilities } from '../../lib/permissions.js';
import { backupFileName } from '../../lib/backupNames.js';
import { skippedCount } from '../../lib/backupItems.js';
import { canDownloadJob, canRestoreJob, formatLabel, restoreSummary } from '../../lib/backupRestore.js';
import {
  fill, fullRunKeys, retentionChips, scopeKey, triggerKey, RESULT_LABELS, type BackupRun,
} from '../../lib/backupOverview.js';
import { Drawer } from './Drawer.js';
import {
  ACTION_BTN, ArchiveActions, BACKUPS_KEY, deleteArchives, LoadError, StateText, TONE_BOX, useBackupWrite, useFmt, useFreshArchiveKeys, useJobs,
  type BackupJob,
} from './shared.js';

interface RunsPage { items: BackupRun[]; nextCursor: string | null }

/** Runs of one day (with restores), or all backups page by page. */
export function useRuns(day: string | null) {
  return useInfiniteQuery({
    queryKey: [BACKUPS_KEY, 'runs', day],
    queryFn: ({ pageParam }) => {
      const q = new URLSearchParams({ ...(day ? { day } : {}), ...(pageParam ? { cursor: pageParam } : {}) }).toString();
      return api.get<RunsPage>(`/admin/backups/runs${q ? `?${q}` : ''}`);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: (q) => (q.state.data?.pages.some((p) => p.items.some((r) => r.result === 'running')) ? 3_000 : 60_000),
  });
}

/** Side panel: the runs of a day or all runs — the job log of the page. */
export function RunsPanel({ day, onClose, onRestore }: { day: string | null; onClose: () => void; onRestore: (key: string) => void }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const { can } = usePermissions();
  const caps = backupCapabilities(useAccessStore((s) => s.areas), useAccessStore((s) => s.actions));
  const role = useAccessStore((s) => s.role);
  const runsQuery = useRuns(day);
  const runs = useMemo(() => runsQuery.data?.pages.flatMap((p) => p.items) ?? [], [runsQuery.data]);
  // case reference, archive and restore result are only in the job rows
  // shortcut: the API returns the newest 200 job rows, older runs miss these details; add them to GET /runs when that matters
  const { data: jobs = [] } = useJobs();
  const jobById = useMemo(() => new Map(jobs.map((j) => [j.id, j])), [jobs]);
  const [pinning, setPinning] = useState<BackupRun | null>(null);
  const freshKeys = useFreshArchiveKeys();

  const unpin = useBackupWrite((id: string) => api.delete(`/admin/backups/jobs/${id}/pin`), () => t('bkp_unpinned'));
  const retry = useBackupWrite(({ userId, format }: { userId: string; format: string }) => api.post(`/admin/backups/mailbox/${userId}`, { format }), () => t('bkp_started'));
  const remove = useBackupWrite(async (list: BackupRun[]) => {
    const keys = list.some((r) => r.scope === 'full' && r.archives > 0) ? await freshKeys() : [];
    const plan = list.map((r) => ({ run: r, keys: r.scope === 'full' ? fullRunKeys(r.id, keys) : [] }));
    // the API deletes only the run's own row: a missing archive would stay behind without a run
    if (plan.some((p) => p.run.scope === 'full' && p.keys.length < p.run.archives)) throw new Error(t('bkp_delete_incomplete'));
    for (const p of plan) {
      await deleteArchives(p.keys);
      await api.delete(`/admin/backups/jobs/${p.run.id}`);
    }
  }, () => t('arx_bk_deleted'));

  const discard = useBackupWrite((id: string) => api.delete(`/admin/backups/jobs/${id}?discard=1`), () => t('bkp_discarded'));

  const askDelete = async (r: BackupRun) => {
    // on a storage this server no longer uses: only the entry can go, and the admin is told so
    if (r.keepReasons.includes('elsewhere')) {
      if (await confirm({ title: fill(t('bkp_discard_title'), { date: fmt.date(r.createdAt) }), message: t('bkp_discard_msg'), confirmLabel: t('bkp_discard_confirm') })) discard.mutate(r.id);
      return;
    }
    const size = fmt.bytes(r.sizeBytes);
    const what = r.archives === 0 ? t('bkp_delete_entry_msg') : r.scope === 'full' ? fill(t('bkp_delete_full_msg'), { n: r.archives, size }) : fill(t('bkp_delete_one_msg'), { size });
    if (await confirm({
      title: fill(t('bkp_delete_title'), { date: fmt.date(r.createdAt) }),
      message: what, confirmLabel: t('action_delete'),
    })) remove.mutate([r]);
  };
  const askDeleteMany = async (selected: BackupRun[], done: () => void) => {
    const list = selected.filter((r) => !r.pin); // the API refuses pinned runs
    if (await confirm({
      title: fill(t('bkp_delete_many_title'), { n: list.length }),
      message: fill(t('bkp_delete_many_msg'), {
        archives: list.reduce((n, r) => n + r.archives, 0), size: fmt.bytes(list.reduce((n, r) => n + r.sizeBytes, 0)), pinned: selected.length - list.length,
      }),
      confirmLabel: t('action_delete'),
    })) remove.mutate(list, { onSuccess: done });
  };

  const nameOf = (r: BackupRun) => r.userEmail ?? r.scheduleName ?? '';
  const canPin = caps.manage || caps.mailboxData;
  const columns: Column<BackupRun>[] = [
    {
      key: 'created', header: t('bkp_col_run'), sortValue: (r) => new Date(r.createdAt),
      cell: (r) => <RunCell run={r} job={jobById.get(r.id)} />,
    },
    {
      key: 'result', header: t('bkp_col_result'), sortValue: (r) => r.result,
      cell: (r) => <ResultCell run={r} job={jobById.get(r.id)} {...(caps.mailboxData ? { onRetry: (userId: string) => retry.mutate({ userId, format: r.format ?? 'zip' }) } : {})} busy={retry.isPending} />,
    },
    {
      key: 'size', header: t('bk_col_size'), sortValue: (r) => r.sizeBytes, headerClassName: 'text-right',
      className: 'whitespace-nowrap text-right tabular-nums text-fg-muted', cell: (r) => (r.archives ? fmt.bytes(r.sizeBytes) : '—'),
    },
    { key: 'keep', header: t('bkp_col_keep'), cell: (r) => <KeepCell run={r} /> },
    {
      key: 'actions', header: t('mbox_col_actions'), srOnlyHeader: true,
      cell: (r) => {
        const job = jobById.get(r.id);
        const key = job?.downloadUrl ?? null;
        const name = `${t(scopeKey(r.scope))} ${fmt.date(r.createdAt)}`;
        const pinnable = canPin && r.scope !== 'restore' && !r.expired;
        return (
          <div className="flex items-center justify-end">
            {pinnable && (r.pin ? (
              <button type="button" className="btn-icon p-1.5" disabled={unpin.isPending} onClick={() => unpin.mutate(r.id)} title={t('bkp_unpin')} aria-label={`${t('bkp_unpin')}: ${name}`}><PinOff size={16} aria-hidden="true" /></button>
            ) : r.archives > 0 && (
              <button type="button" className="btn-icon p-1.5" onClick={() => setPinning(r)} title={t('bkp_pin')} aria-label={`${t('bkp_pin')}: ${name}`}><Pin size={16} aria-hidden="true" /></button>
            ))}
            <ArchiveActions name={name} deleteLabel={t('bkp_delete_run')} busy={remove.isPending}
              {...(job && key && canRestoreJob(job) ? { onRestore: () => onRestore(key) } : {})}
              {...(job && key && job.status === 'COMPLETED' && canDownloadJob(role, job)
                ? { download: { path: `/admin/backups/download/${encodeURIComponent(job.id)}`, file: backupFileName(key) } } : {})}
              {...(r.result !== 'running' && !r.pin ? { onDelete: () => void askDelete(r) } : {})} />
          </div>
        );
      },
    },
  ];

  return (
    <Drawer onClose={onClose} title={day ? fill(t('bkp_runs_day'), { date: `${fmt.day(day)} (UTC)` }) : t('bkp_runs_all')} subtitle={t('bkp_runs_hint')}>
      {runsQuery.isError && !runsQuery.data ? <LoadError onRetry={() => void runsQuery.refetch()} /> : (
        <DataTable<BackupRun>
          caption={day ? fill(t('bkp_runs_day'), { date: fmt.day(day) }) : t('bkp_runs_all')}
          rows={runs} columns={columns} rowKey={(r) => r.id} loading={runsQuery.isLoading} initialSort={{ key: 'created', dir: 'desc' }}
          search={{ text: (r) => [t(scopeKey(r.scope)), nameOf(r), t(RESULT_LABELS[r.result].key), t(triggerKey(r.triggeredBy)), jobById.get(r.id)?.caseReference, r.errorMsg, r.pin?.note] }}
          selectable={can('servers', 'write')} emptyText={t('bkp_runs_none')}
          toolbar={({ selectedRows, clearSelection }) => (
            <>
              <Can area="servers" access="write">
                <button type="button" className="btn-secondary disabled:opacity-40" disabled={selectedRows.every((r) => r.pin) || remove.isPending || selectedRows.some((r) => r.result === 'running')}
                  onClick={() => void askDeleteMany(selectedRows, clearSelection)}>
                  <Trash2 size={14} aria-hidden="true" /> {t('tb_delete')}
                </button>
              </Can>
              <button type="button" className="btn-secondary" onClick={() => void runsQuery.refetch()}>
                <RefreshCw size={14} className={runsQuery.isRefetching ? 'animate-spin' : ''} aria-hidden="true" /> {t('tb_refresh')}
              </button>
            </>
          )} />
      )}
      {runsQuery.hasNextPage && (
        <button type="button" className="btn-secondary mt-3" disabled={runsQuery.isFetchingNextPage} onClick={() => void runsQuery.fetchNextPage()}>{t('bkp_runs_more')}</button>
      )}
      {pinning && <PinDialog run={pinning} onClose={() => setPinning(null)} />}
    </Drawer>
  );
}

function RunCell({ run, job }: { run: BackupRun; job: BackupJob | undefined }) {
  const t = useT();
  const fmt = useFmt();
  const format = job?.format ?? run.format;
  const details = [
    run.userEmail ?? run.scheduleName, run.scope === 'restore' ? null : t(triggerKey(run.triggeredBy)), format && formatLabel(format, t('bkp_fmt_snapshot')), job?.caseReference,
  ].filter(Boolean).join(' · ');
  return (
    <div className="min-w-[14rem]">
      <div className="font-medium text-fg">{t(scopeKey(run.scope))}</div>
      <div className="text-sm tabular-nums text-fg-muted">{fmt.date(run.createdAt)}</div>
      {run.completedAt && <div className="text-xs text-fg-muted">{fill(t('bkp_ended'), { date: fmt.date(run.completedAt), duration: fmt.duration(run.durationMs) })}</div>}
      {details && <div className="break-words text-xs text-fg-muted">{details}</div>}
    </div>
  );
}

/** Progress and result of a run. */
export function ResultCell({ run, job, onRetry, busy }: { run: BackupRun; job: BackupJob | undefined; onRetry?: (userId: string) => void; busy: boolean }) {
  const t = useT();
  const restored = run.scope === 'restore' ? restoreSummary(job?.progressMeta) : null;
  const skipped = run.scope === 'restore' ? skippedCount((job?.progressMeta as { skipped?: unknown } | null | undefined)?.skipped) : 0;
  return (
    <div className="max-w-md space-y-1 text-sm">
      <StateText label={RESULT_LABELS[run.result]} />
      {run.result === 'running' && (
        <div className="h-1.5 w-24 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-label={t('bkp_progress')} aria-valuenow={run.progress} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full bg-accent" style={{ width: `${run.progress}%` }} />
        </div>
      )}
      {run.mailboxes && <div className="text-xs text-fg-muted">{fill(t('bkp_run_mailboxes'), run.mailboxes)}</div>}
      {run.messageCount !== null && <div className="text-xs text-fg-muted">{fill(t('bkp_messages'), { n: run.messageCount })}</div>}
      {restored && <div className="text-xs text-fg-muted">{restored}</div>}
      {skipped > 0 && <div className="text-xs text-warning-fg">{fill(t('bkr_skipped_result'), { n: skipped })}</div>}
      {run.damaged > 0 && <div className="text-xs text-danger-fg">{fill(t('bkp_run_damaged'), { n: run.damaged })}</div>}
      {run.errorMsg && <div className="break-words text-xs text-danger-fg">{job?.errorClass ? `[${job.errorClass}] ` : ''}{run.errorMsg}</div>}
      {run.failures.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-danger-fg">{fill(t('bkp_failures'), { n: run.mailboxes?.failed ?? run.failures.length })}</summary>
          <ul className="mt-1 space-y-1">
            {run.failures.map((f, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-fg">{f.email ?? t('bkp_unknown')}</span>
                <span className="break-words text-fg-muted">{f.error || t('bkp_failure_unknown')}</span>
                {onRetry && f.userId && <button type="button" className="text-accent-fg underline hover:no-underline" disabled={busy} onClick={() => onRetry(f.userId!)}>{t('bkp_retry')}</button>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function KeepCell({ run }: { run: BackupRun }) {
  const t = useT();
  const fmt = useFmt();
  return (
    <div className="max-w-xs space-y-1 text-xs">
      {retentionChips(run).map((c) => (
        <div key={c.key} className={`w-fit rounded border px-2 py-0.5 ${TONE_BOX[c.tone]}`}>
          {fill(t(c.key), { date: fmt.date(c.date ?? null), reasons: (c.reasons ?? []).map((r) => t(r)).join(', ') })}
        </div>
      ))}
      {run.pin && (
        <p className="break-words text-fg-muted">
          {fill(t('bkp_pinned_by'), { date: fmt.date(run.pin.at), by: run.pin.by ?? t('bkp_unknown') })}{run.pin.note ? `: ${run.pin.note}` : ''}
        </p>
      )}
    </div>
  );
}

function PinDialog({ run, onClose }: { run: BackupRun; onClose: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const [note, setNote] = useState('');
  const pin = useBackupWrite(
    (text: string) => api.put(`/admin/backups/jobs/${run.id}/pin`, text ? { note: text } : {}),
    () => { onClose(); return t('bkp_pinned'); },
  );
  return (
    <Modal onClose={onClose} label={t('bkp_pin')} closeOnBackdrop={false} className="w-full max-w-md rounded-lg bg-surface p-6 shadow-xl">
      <form onSubmit={(e) => { e.preventDefault(); pin.mutate(note.trim()); }}>
        <h2 className="text-base font-semibold text-fg">{t('bkp_pin')}: {fmt.date(run.createdAt)}</h2>
        <p id="bk-pin-hint" className="mt-1 text-sm text-fg-muted">{t('bkp_pin_hint')}</p>
        <label htmlFor="bk-pin-note" className="field-label mt-4">{t('bkp_pin_note')}</label>
        <input id="bk-pin-note" autoFocus className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} aria-describedby="bk-pin-hint" />
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose}>{t('action_cancel')}</button>
          <button type="submit" className={ACTION_BTN} disabled={pin.isPending}>{t('bkp_pin')}</button>
        </div>
      </form>
    </Modal>
  );
}

