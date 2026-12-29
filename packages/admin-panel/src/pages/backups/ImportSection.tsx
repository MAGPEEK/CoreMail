import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { useT } from '../../i18n/useT.js';
import { useAccessStore } from '../../store/access.js';
import { fill } from '../../lib/backupOverview.js';
import { importView, skipReasonKey, type ImportRun, type ImportState } from '../../lib/backupImport.js';
import { BACKUPS_KEY, LoadError, Notice, useBackupWrite, useFmt } from './shared.js';

export const IMPORT_SECTION_ID = 'bk-import';

/** `enabled`: COMPLIANCE_MANAGEMENT may not read it (403). */
export function useImportState(enabled: boolean) {
  return useQuery<ImportState>({
    queryKey: [BACKUPS_KEY, 'store-import'], queryFn: () => api.get<ImportState>('/admin/backups/store/import'), enabled,
    refetchInterval: (q) => (q.state.data?.run?.status === 'RUNNING' || q.state.data?.dryRun?.status === 'RUNNING' ? 3_000 : 60_000),
  });
}

/** Import of old ZIP backups: always a dry run first, the import only from its figures. */
export function ImportSection() {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const { data, isError, refetch } = useImportState(true);
  // it deletes ZIP files (API: 403 for everyone else); the dry run is for every reader
  const mayImport = useAccessStore((s) => s.role) === 'ORGANIZATION_MANAGEMENT';
  const check = useBackupWrite((_: void) => api.post('/admin/backups/store/import?dryRun=1', {}));
  const start = useBackupWrite((_: void) => api.post('/admin/backups/store/import', {}), () => t('bki_started'));
  const stop = useBackupWrite((_: void) => api.delete('/admin/backups/store/import'), () => t('bki_stopping'));

  if (!data) return isError ? <LoadError onRetry={() => void refetch()} /> : null;
  const view = importView(data);
  // nothing to take over, nothing going on and nothing to tell: no section. The result of an import stays for a day.
  const told = view.kind === 'idle' ? false : view.kind !== 'result' || !!view.run.errorMsg || view.run.pending > 0
    || Date.now() - Date.parse(view.run.finishedAt ?? view.run.startedAt) < 86_400_000;
  if (!data.available && !told) return null;
  const busy = view.kind === 'running' || view.kind === 'checking';
  const askStart = async (plan: ImportRun) => {
    if (await confirm({
      title: t('bki_confirm_title'), message: fill(t('bki_confirm'), { n: plan.imported, size: fmt.bytes(plan.bytesBefore) }), confirmLabel: t('bki_start'),
    })) start.mutate();
  };

  return (
    <section id={IMPORT_SECTION_ID} aria-labelledby="bk-import-title" className="space-y-3 border-t border-line pt-4">
      <div>
        <h3 id="bk-import-title" className="text-base font-semibold text-fg">{t('bki_title')}</h3>
        <p className="mt-0.5 text-sm text-fg-muted">{t('bki_desc')}</p>
      </div>
      <div aria-live="polite" className="space-y-2 text-sm text-fg">
        {(view.kind === 'running' || view.kind === 'checking') && <>
          <p>{fill(t(view.kind === 'running' ? 'bki_running' : 'bki_checking'), { done: view.run.done, total: view.run.total, size: fmt.bytes(view.run.bytesFreed) })}</p>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-label={t('bkp_progress')} aria-valuenow={view.run.done} aria-valuemin={0} aria-valuemax={view.run.total}>
            <div className="h-full bg-accent" style={{ width: `${view.run.total ? (view.run.done / view.run.total) * 100 : 0}%` }} />
          </div>
          {view.run.stopping && <p className="text-fg-muted">{t('bki_stopping')}</p>}
        </>}
        {view.kind === 'plan' && (view.run.imported === 0 ? <p>{t('bki_plan_none')}</p> : (
          <p>{view.run.bytesFreedMin === undefined
            ? fill(t('bki_plan'), { n: view.run.imported, size: fmt.bytes(view.run.bytesBefore), freed: fmt.bytes(view.run.bytesFreed) })
            : fill(t('bki_plan_range'), { n: view.run.imported, size: fmt.bytes(view.run.bytesBefore), min: fmt.bytes(view.run.bytesFreedMin), max: fmt.bytes(view.run.bytesFreed) })}</p>
        ))}
        {view.kind === 'check-failed' && <Notice tone="error">{t('bki_check_failed')} {view.run.errorMsg}</Notice>}
        {view.kind === 'result' && <>
          <p>{fill(t(view.run.status === 'COMPLETED' ? 'bki_done' : 'bki_done_part'), {
            date: fmt.date(view.run.finishedAt ?? view.run.startedAt), n: view.run.imported, total: view.run.total, freed: fmt.bytes(view.run.bytesFreed),
          })}</p>
          {view.run.errorMsg && <Notice tone="error">{view.run.errorMsg}</Notice>}
          {view.run.pending > 0 && view.run.status !== 'ABORTED' && <p className="text-fg-muted">{fill(t('bki_pending'), { n: view.run.pending })}</p>}
        </>}
      </div>
      {(view.kind === 'plan' || view.kind === 'result') && <Skipped run={view.run} />}
      <div className="flex flex-wrap items-center gap-2">
        {!busy && <button type="button" className="btn-secondary" disabled={check.isPending} onClick={() => check.mutate()}>{t(view.kind === 'idle' ? 'bki_open' : 'bki_check_again')}</button>}
        {view.kind === 'plan' && view.run.imported > 0 && mayImport && (
          <button type="button" className="btn-primary" disabled={start.isPending} onClick={() => void askStart(view.run)}>{t('bki_start')}</button>
        )}
        {view.kind === 'running' && mayImport && !view.run.stopping && (
          <button type="button" className="btn-secondary" disabled={stop.isPending} onClick={() => stop.mutate()}>{t('bki_stop')}</button>
        )}
      </div>
      {!mayImport && <p className="text-sm text-fg-muted">{t('bki_readonly')}</p>}
    </section>
  );
}

/** Archives that stay files, by reason and one by one. */
function Skipped({ run }: { run: ImportRun }) {
  const t = useT();
  const fmt = useFmt();
  const reasons = Object.entries(run.skipped).filter(([, n]) => n > 0);
  if (!reasons.length) return null;
  const listed = run.items.length;
  const all = reasons.reduce((sum, [, n]) => sum + n, 0);
  return (
    <div className="space-y-1 text-sm">
      <p className="text-fg">{fill(t('bki_skipped'), { n: all })}</p>
      <ul className="list-disc space-y-0.5 pl-5 text-fg-muted">
        {reasons.map(([reason, n]) => <li key={reason}>{n} × {t(skipReasonKey(reason))}</li>)}
      </ul>
      {listed > 0 && (
        <details>
          <summary className="cursor-pointer text-accent-fg">{t('bki_show_items')}</summary>
          <ul tabIndex={0} aria-label={t('bki_show_items')} className="mt-1 max-h-48 divide-y divide-line overflow-y-auto rounded border border-line">
            {run.items.map((i) => (
              <li key={i.jobId} className="px-3 py-1.5">
                <span className="break-words text-fg">{i.email ?? t('bkp_unknown')}</span> <span className="tabular-nums text-fg-muted">· {fmt.date(i.createdAt)}</span>
                <span className="block break-words text-fg-muted">
                  {t(skipReasonKey(i.reason))}{i.until ? ` ${fill(t('bki_until'), { date: fmt.date(i.until) })}` : ''}{i.detail ? ` (${i.detail})` : ''}
                </span>
              </li>
            ))}
          </ul>
          {listed < all && <p className="mt-1 text-fg-muted">{fill(t('bki_items_part'), { n: listed, total: all })}</p>}
        </details>
      )}
    </div>
  );
}
