import { useState, useEffect, useId } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  RefreshCw, Trash2, RotateCcw, AlertCircle, Clock, Mail,
  ChevronDown, ChevronRight, Settings, Layers, CheckCircle2, XCircle,
  AlertTriangle, Play, Hourglass,
} from 'lucide-react';
import { api } from '../api/client.js';
import toast from 'react-hot-toast';
import { Toggle } from '../components/Toggle.js';
import { useT } from '../i18n/useT.js';
import { fmtNum } from '../lib/format.js';
import { Can, WriteGuard } from '../components/Can.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SubNav } from '../components/SubNav.js';
import { SaveBar } from '../components/SaveBar.js';
import { DataTable, type Column } from '../components/DataTable.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { changeCount, hasUnsaved } from '../lib/unsaved.js';
import { errorMessage } from '../lib/errors.js';
import { usePermissions } from '../hooks/usePermissions.js';

// ─── Types ────────────────────────────────────────────────────────────────────

interface QueueStats {
  waiting:   number;
  active:    number;
  delayed:   number;
  failed:    number;
  completed: number;
  timestamp: string;
}

interface QueueJob {
  id:           string;
  name:         string;
  messageId?:   string;
  from?:        string;
  to?:          string[];
  attemptsMade: number;
  maxAttempts:  number;
  createdAt:    string;
  processedAt?: string;
  finishedAt?:  string;
  delay:        number;
  nextRunAt?:   string;
  failedReason?: string;
  stacktrace?:  string[];
  dkimDomain?:  string;
}

interface JobsResponse {
  jobs:   QueueJob[];
  total:  number;
  page:   number;
  limit:  number;
  counts: QueueStats;
}

interface QueueSettingsType {
  maxRetryAttempts:        number;
  retryBackoffDelaySec:    number;
  deadLetterRetentionDays: number;
  outboundRetentionHours:  number;
  completedRetentionHours: number;
  autoFlushDead:           boolean;
  notifyOnDeadLetter:      boolean;
}

// ─── Sub-Navigation ───────────────────────────────────────────────────────────

type Section = 'overview' | 'outbound' | 'retry' | 'deadletter' | 'settings';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmtDt(iso?: string) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function fmtAge(iso?: string) {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}min`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
}

function NumInput({
  label, value, onChange, min, max, unit, description, defaultValue,
}: {
  label: string; value: number; onChange: (v: number) => void;
  min: number; max: number; unit?: string; description?: string; defaultValue?: number;
}) {
  const t = useT();
  const id = useId();
  return (
    <div className="flex items-start justify-between py-3 border-b border-line last:border-0">
      <div>
        <label htmlFor={id} className="text-sm font-medium text-fg">{label}</label>
        {description && <p className="text-xs text-fg-subtle mt-0.5 max-w-md">{description}</p>}
        {(unit || defaultValue !== undefined) && (
          <p className="text-xs text-fg-subtle mt-0.5">
            {[unit, defaultValue !== undefined ? `${t('hint_default')}: ${defaultValue}` : null].filter(Boolean).join(' · ')}
          </p>
        )}
      </div>
      <div className="flex items-center gap-2 ml-4">
        <input
          id={id}
          type="number" min={min} max={max} value={value}
          onChange={e => onChange(Math.max(min, Math.min(max, parseInt(e.target.value) || min)))}
          className="w-20 text-right border border-line-strong rounded px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
        />
        {unit && <span className="text-xs text-fg-subtle w-10">{unit}</span>}
      </div>
    </div>
  );
}

/** Address list with the full text as a tooltip (the cell truncates). */
function Addr({ text, max = 'max-w-[160px]' }: { text: string; max?: string }) {
  return <span className={`block text-xs font-mono text-fg-muted truncate ${max}`} title={text}>{text}</span>;
}

// ─── Jobs Section (Outbound / Retry / Dead Letter) ────────────────────────────

const LIMIT = 50;

function JobsSection({
  stateFilter, title, description, badge, emptyText, showRetry = false, showRetryAll = false,
}: {
  stateFilter: string; title: string; description: string; badge?: string;
  emptyText?: string; showRetry?: boolean; showRetryAll?: boolean;
}) {
  const t = useT();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const { data, isLoading, isError, error } = useQuery<JobsResponse>({
    queryKey: ['admin-queue-jobs', stateFilter, page],
    queryFn:  () => api.get(`/admin/queues/jobs?state=${stateFilter}&page=${page}&limit=${LIMIT}`),
    refetchInterval: 10_000,
  });

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['admin-queue-jobs'] });
    void qc.invalidateQueries({ queryKey: ['admin-queue-stats'] });
    void qc.invalidateQueries({ queryKey: ['admin-queue-overview-jobs'] });
  };

  const retryMut = useMutation({
    mutationFn: (id: string) => api.post<unknown>(`/admin/queues/jobs/${id}/retry`),
    onSuccess: () => { invalidate(); toast.success(t('queue_msg_retried')); },
    onError:   (e: Error) => toast.error(e.message),
  });

  const retryAllMut = useMutation({
    mutationFn: () => api.post<{ retried: number }>('/admin/queues/retry-failed'),
    onSuccess: (r) => { invalidate(); toast.success(`${r.retried} ${t('queue_msg_retried')}`); },
    onError:   (e: Error) => toast.error(e.message),
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => api.delete<unknown>(`/admin/queues/jobs/${id}`),
    onSuccess: () => { invalidate(); toast.success(t('queue_msg_deleted')); },
    onError:   (e: Error) => toast.error(e.message),
  });

  const flushMut = useMutation({
    mutationFn: () => api.post<unknown>('/admin/queues/flush', { state: stateFilter }),
    onSuccess: () => { invalidate(); toast.success(t('queue_flushed')); },
    onError:   (e: Error) => toast.error(e.message),
  });

  const discard = async (id: string) => {
    if (!(await confirm({ title: t('mox_q_discard_title'), message: t('mox_q_discard_message'), confirmLabel: t('queue_discard') }))) return;
    deleteMut.mutate(id);
  };
  const flush = async () => {
    if (!(await confirm({ title: t('mox_q_flush_title'), message: t('mox_q_flush_message'), confirmLabel: t('mox_q_flush') }))) return;
    flushMut.mutate();
  };

  const jobs  = data?.jobs  ?? [];
  const total = data?.total ?? 0;

  const columns: Column<QueueJob>[] = [
    {
      key: 'expand', header: t('mox_q_col_details'), srOnlyHeader: true, className: 'w-6 text-fg-subtle',
      cell: (job) => (expandedId === job.id ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />),
    },
    {
      key: 'from', header: t('queue_job_from'),
      cell: (job) => (
        <div className="flex items-center gap-1.5">
          <Mail size={11} className="text-fg-subtle shrink-0" aria-hidden="true" />
          <Addr text={job.from ?? '—'} />
        </div>
      ),
    },
    { key: 'to', header: t('queue_job_to'), cell: (job) => <Addr text={(job.to ?? []).join(', ') || '—'} /> },
    {
      key: 'queued', header: t('queue_job_queued'), className: 'text-xs text-fg-subtle whitespace-nowrap',
      cell: (job) => (
        <>
          <div>{fmtDt(job.createdAt)}</div>
          <div className="text-fg-subtle">{fmtAge(job.createdAt)} {t('queue_job_ago')}</div>
        </>
      ),
    },
    {
      key: 'attempts', header: t('queue_job_attempts'), headerClassName: 'text-center', className: 'text-center',
      cell: (job) => {
        const cls = job.attemptsMade >= job.maxAttempts ? 'bg-danger-bg text-danger-fg'
          : job.attemptsMade > 2 ? 'bg-warning-bg text-warning-fg' : 'bg-surface-2 text-fg-muted';
        return <span className={`inline-block px-1.5 py-0.5 rounded text-xs font-medium ${cls}`}>{job.attemptsMade} / {job.maxAttempts}</span>;
      },
    },
    ...(showRetry ? [{
      key: 'next', header: t('queue_job_next_retry'), className: 'text-xs text-fg-subtle',
      cell: (job: QueueJob) => (job.nextRunAt ? fmtDt(job.nextRunAt) : '—'),
    }] : []),
    {
      key: 'actions', header: t('mox_q_col_actions'), srOnlyHeader: true,
      cell: (job) => (
        <Can area="servers" access="write" mode="hide">
          <div className="flex items-center gap-1.5">
            {showRetry && (
              <button
                type="button"
                title={t('queue_retry_now')}
                onClick={() => retryMut.mutate(job.id)}
                className="px-2 py-1 text-xs text-info-fg border border-info-line rounded hover:bg-info-bg transition-colors"
              >
                <RotateCcw size={11} className="inline mr-1" aria-hidden="true" />
                {t('queue_retry_now')}
              </button>
            )}
            <button
              type="button"
              title={t('queue_discard')}
              onClick={() => { void discard(job.id); }}
              className="px-2 py-1 text-xs text-danger-fg border border-danger-line rounded hover:bg-danger-bg transition-colors"
            >
              <Trash2 size={11} className="inline mr-1" aria-hidden="true" />
              {t('queue_discard')}
            </button>
          </div>
        </Can>
      ),
    },
  ];

  const renderDetail = (job: QueueJob) => {
    if (expandedId !== job.id) return null;
    const to = (job.to ?? []).join(', ') || '—';
    return (
      <div className="space-y-2 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-1.5">
          <div><span className="text-fg-subtle inline-block w-28">{t('mox_q_job_id')}</span><span className="font-mono text-fg-muted">{job.id}</span></div>
          {job.messageId && <div className="min-w-0 flex"><span className="text-fg-subtle inline-block w-28 shrink-0">{t('queue_job_msgid')}</span><span className="font-mono text-fg-muted truncate" title={job.messageId}>{job.messageId}</span></div>}
          {job.dkimDomain && <div><span className="text-fg-subtle inline-block w-28">{t('queue_job_dkimdomain')}</span><span className="font-mono text-fg-muted">{job.dkimDomain}</span></div>}
          {job.processedAt && <div><span className="text-fg-subtle inline-block w-28">{t('queue_job_processed')}</span><span className="text-fg-muted">{fmtDt(job.processedAt)}</span></div>}
          {job.nextRunAt && <div><span className="text-fg-subtle inline-block w-28">{t('queue_job_next')}</span><span className="text-fg-muted">{fmtDt(job.nextRunAt)}</span></div>}
          <div><span className="text-fg-subtle inline-block w-28">{t('queue_job_recipients')}</span><span className="font-mono text-fg-muted break-all">{to}</span></div>
        </div>
        {job.failedReason && (
          <div className="mt-2 p-2.5 bg-danger-bg border border-danger-line rounded">
            <p className="text-danger-fg font-medium mb-0.5">{t('queue_job_failed_reason')}</p>
            <p className="text-danger-fg font-mono">{job.failedReason}</p>
          </div>
        )}
        {(job.stacktrace ?? []).length > 0 && (
          <pre className="mt-1 p-2 bg-surface-3 text-fg-muted rounded text-xs overflow-auto max-h-28 leading-relaxed">
            {job.stacktrace?.join('\n')}
          </pre>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-fg">{title}</h2>
            {badge && <span className="text-xs px-2 py-0.5 rounded-full bg-surface-2 text-fg-muted">{badge}</span>}
            <span className="text-xs text-fg-subtle">{total} {t('queue_messages')}</span>
          </div>
          <p className="text-xs text-fg-subtle mt-0.5">{description}</p>
        </div>
        <Can area="servers" access="write" mode="hide">
        <div className="flex items-center gap-2">
          {showRetryAll && jobs.length > 0 && (
            <button
              type="button"
              onClick={() => retryAllMut.mutate()}
              disabled={retryAllMut.isPending}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-info-fg border border-info-line rounded hover:bg-info-bg"
            >
              <RotateCcw size={12} aria-hidden="true" /> {t('queue_retry_all')}
            </button>
          )}
          {jobs.length > 0 && (
            <button
              type="button"
              onClick={() => { void flush(); }}
              disabled={flushMut.isPending}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-danger-fg border border-danger-line rounded hover:bg-danger-bg"
            >
              <Trash2 size={12} aria-hidden="true" /> {t('mox_q_flush')}
            </button>
          )}
        </div>
        </Can>
      </div>

      {isError && <p role="alert" className="text-sm text-danger-fg">{t('mox_q_load_error')}: {errorMessage(error)}</p>}

      <DataTable<QueueJob>
        rows={jobs}
        columns={columns}
        rowKey={(job) => job.id}
        caption={title}
        loading={isLoading}
        emptyText={(
          <>
            <CheckCircle2 size={28} className="mx-auto text-fg-subtle mb-2" aria-hidden="true" />
            {emptyText ?? t('queue_job_empty')}
          </>
        )}
        server={{ page, pageSize: LIMIT, total, onPageChange: (p) => { setExpandedId(null); setPage(p); } }}
        onActivate={(job) => setExpandedId((id) => (id === job.id ? null : job.id))}
        activeKey={expandedId}
        renderExpanded={renderDetail}
      />
    </div>
  );
}

// ─── Overview Section ─────────────────────────────────────────────────────────

function OverviewSection({
  stats, onSectionChange,
}: {
  stats?: QueueStats; onSectionChange: (s: Section) => void;
}) {
  const t = useT();
  const confirm = useConfirm();
  const qc = useQueryClient();

  // Fetch all pending jobs for inline overview
  const { data: allJobsData, isLoading: jobsLoading } = useQuery<JobsResponse>({
    queryKey: ['admin-queue-overview-jobs'],
    queryFn:  () => api.get('/admin/queues/jobs?state=all&page=1&limit=25'),
    refetchInterval: 10_000,
  });

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: ['admin-queue-overview-jobs'] });
    void qc.invalidateQueries({ queryKey: ['admin-queue-jobs'] });
    void qc.invalidateQueries({ queryKey: ['admin-queue-stats'] });
  };

  const deleteMut = useMutation({
    mutationFn: (id: string) => api.delete<unknown>(`/admin/queues/jobs/${id}`),
    onSuccess: () => { invalidateAll(); toast.success(t('queue_msg_deleted')); },
    onError:   (e: Error) => toast.error(e.message),
  });

  const retryMut = useMutation({
    mutationFn: (id: string) => api.post<unknown>(`/admin/queues/jobs/${id}/retry`),
    onSuccess: () => { invalidateAll(); toast.success(t('queue_msg_retried')); },
    onError:   (e: Error) => toast.error(e.message),
  });

  const jobs = allJobsData?.jobs ?? [];
  const totalPending = allJobsData?.total ?? 0;

  // Determine state badge for a job
  function jobStateBadge(job: QueueJob): { label: string; cls: string } {
    if (job.delay > 0 && !job.finishedAt)         return { label: t('queue_stat_retry'),   cls: 'bg-warning-bg text-warning-fg' };
    if (job.failedReason)                         return { label: t('queue_stat_failed'),  cls: 'bg-danger-bg text-danger-fg' };
    if (job.processedAt && !job.finishedAt)       return { label: t('queue_stat_active'),  cls: 'bg-success-bg text-success-fg' };
    return                                               { label: t('queue_stat_waiting'), cls: 'bg-info-bg text-info-fg' };
  }

  const statItems = [
    { label: t('queue_stat_waiting'),   value: stats?.waiting   ?? 0, color: 'text-info-fg',   ring: 'hover:ring-2 hover:ring-info-line',   click: () => onSectionChange('outbound'),   icon: <Hourglass size={14} /> },
    { label: t('queue_stat_active'),    value: stats?.active    ?? 0, color: 'text-success-fg',  ring: 'hover:ring-2 hover:ring-success-line',  click: () => onSectionChange('outbound'),   icon: <Play size={14} /> },
    { label: t('queue_stat_retry'),     value: stats?.delayed   ?? 0, color: 'text-warning-fg', ring: 'hover:ring-2 hover:ring-warning-line', click: () => onSectionChange('retry'),      icon: <Clock size={14} /> },
    { label: t('queue_stat_failed'),    value: stats?.failed    ?? 0, color: 'text-danger-fg',    ring: 'hover:ring-2 hover:ring-danger-line',    click: () => onSectionChange('deadletter'), icon: <XCircle size={14} /> },
    { label: t('queue_stat_delivered'), value: stats?.completed ?? 0, color: 'text-fg-subtle',   ring: '',                                  click: undefined,                           icon: <CheckCircle2 size={14} /> },
  ];

  return (
    <div className="space-y-4">

      {/* ── Compact Stats Strip ─────────────────────────────────────── */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 bg-surface rounded-xl border border-line divide-x divide-line overflow-hidden">
        {statItems.map((s, i) => (
          <button
            key={i}
            onClick={s.click}
            disabled={!s.click}
            className={`flex flex-col items-center justify-center py-4 px-2 transition-all ${s.ring} disabled:cursor-default group`}
          >
            <div className={`flex items-center gap-1.5 ${s.color} mb-1`}>
              {s.icon}
              <span className="text-xl font-semibold tabular-nums">{fmtNum(s.value)}</span>
            </div>
            <span className="text-xs text-fg-subtle group-hover:text-fg-muted">{s.label}</span>
          </button>
        ))}
      </div>

      {/* ── Dead-Letter Warning ─────────────────────────────────────── */}
      {(stats?.failed ?? 0) > 0 && (
        <div className="flex items-start gap-3 bg-danger-bg border border-danger-line rounded-lg p-3">
          <AlertCircle size={15} className="shrink-0 text-danger-fg mt-0.5" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-danger-fg">
              {stats!.failed} {t('queue_dead_warning')}
            </p>
            <p className="text-xs text-danger-fg mt-0.5">{t('queue_dead_hint')}</p>
          </div>
          <button
            onClick={() => onSectionChange('deadletter')}
            className="shrink-0 text-xs font-medium text-danger-fg border border-danger-line rounded px-3 py-1.5 hover:bg-danger-bg whitespace-nowrap"
          >
            {t('queue_dead_open')}
          </button>
        </div>
      )}

      {/* ── Pending Messages Table ──────────────────────────────────── */}
      <div className="bg-surface rounded-xl border border-line overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-line bg-surface-2">
          <p className="text-sm font-semibold text-fg-muted">{t('queue_overview_pending')}</p>
          <span className="text-xs text-fg-subtle">{totalPending} {t('queue_messages')}</span>
        </div>

        {jobsLoading ? (
          <div className="py-10 text-center text-sm text-fg-subtle">{t('queue_job_loading')}</div>
        ) : jobs.length === 0 ? (
          <div className="py-10 text-center">
            <CheckCircle2 size={28} className="mx-auto text-fg-subtle mb-2" />
            <p className="text-sm text-fg-subtle">{t('queue_overview_all_ok')}</p>
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-xs font-semibold text-fg-subtle border-b border-line">
                <th className="text-left px-4 py-2">{t('mox_q_col_status')}</th>
                <th className="text-left px-4 py-2">{t('queue_job_from')}</th>
                <th className="text-left px-4 py-2">{t('queue_job_to')}</th>
                <th className="text-left px-4 py-2">{t('mox_q_col_age')}</th>
                <th className="text-center px-4 py-2">{t('queue_job_attempts')}</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody>
              {jobs.map(job => {
                const badge = jobStateBadge(job);
                const isFailed  = !!job.failedReason;
                const isDelayed = job.delay > 0 && !job.processedAt;
                const attempts  = `${job.attemptsMade}/${job.maxAttempts}`;
                const attCls    = job.attemptsMade >= job.maxAttempts ? 'bg-danger-bg text-danger-fg'
                  : job.attemptsMade > 2 ? 'bg-warning-bg text-warning-fg' : 'bg-surface-2 text-fg-muted';
                return (
                  <tr key={job.id} className="border-t border-line hover:bg-surface-2">
                    <td className="px-4 py-2.5">
                      <span className={`inline-block px-1.5 py-0.5 rounded text-xs font-medium whitespace-nowrap ${badge.cls}`}>
                        {badge.label}
                      </span>
                    </td>
                    <td className="px-4 py-2.5">
                      <Addr text={job.from ?? '—'} max="max-w-[150px]" />
                    </td>
                    <td className="px-4 py-2.5">
                      <Addr text={(job.to ?? []).join(', ') || '—'} max="max-w-[150px]" />
                    </td>
                    <td className="px-4 py-2.5 text-xs text-fg-subtle whitespace-nowrap">{fmtAge(job.createdAt)}</td>
                    <td className="px-4 py-2.5 text-center">
                      <span className={`inline-block px-1.5 py-0.5 rounded text-xs font-medium ${attCls}`}>{attempts}</span>
                    </td>
                    <td className="px-4 py-2.5">
                      <Can area="servers" access="write" mode="hide">
                      <div className="flex items-center gap-1.5 justify-end">
                        {(isFailed || isDelayed) && (
                          <button
                            onClick={() => retryMut.mutate(job.id)}
                            disabled={retryMut.isPending}
                            className="px-2 py-1 text-xs text-info-fg border border-info-line rounded hover:bg-info-bg transition-colors disabled:opacity-50"
                          >
                            <RotateCcw size={11} className="inline mr-1" />
                            {t('queue_retry_now')}
                          </button>
                        )}
                        <button
                          onClick={async () => {
                            if (!(await confirm({ title: t('mox_q_discard_title'), message: t('mox_q_discard_message'), confirmLabel: t('queue_discard') }))) return;
                            deleteMut.mutate(job.id);
                          }}
                          disabled={deleteMut.isPending}
                          className="px-2 py-1 text-xs text-danger-fg border border-danger-line rounded hover:bg-danger-bg transition-colors disabled:opacity-50"
                        >
                          <Trash2 size={11} className="inline mr-1" />
                          {t('queue_discard')}
                        </button>
                      </div>
                      </Can>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {totalPending > 25 && (
          <div className="px-4 py-2 border-t border-line text-xs text-fg-subtle bg-surface-2 text-center">
            {t('queue_overview_more')} ·&nbsp;
            <button onClick={() => onSectionChange('outbound')} className="text-accent-fg hover:underline">
              {t('queue_section_outbound')}
            </button>
            {' / '}
            <button onClick={() => onSectionChange('retry')} className="text-accent-fg hover:underline">
              {t('queue_section_retry')}
            </button>
            {' / '}
            <button onClick={() => onSectionChange('deadletter')} className="text-accent-fg hover:underline">
              {t('queue_section_deadletter')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Settings Section ─────────────────────────────────────────────────────────

function SettingsSection() {
  const t = useT();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const { data, isLoading } = useQuery<QueueSettingsType>({
    queryKey: ['admin-queue-settings'],
    queryFn:  () => api.get('/admin/queues/settings'),
  });

  // Saved values from the query, the draft re-initialised when they change (load, save).
  const [vals, setVals] = useState<QueueSettingsType | null>(null);
  useEffect(() => { if (data) setVals(data); }, [data]);

  const save = useMutation({
    mutationFn: (v: QueueSettingsType) => api.put<QueueSettingsType>('/admin/queues/settings', v),
    onSuccess: (d) => { qc.setQueryData(['admin-queue-settings'], d); toast.success(t('queue_settings_saved')); },
    onError:   () => undefined, // shown in the SaveBar
  });

  if (isLoading || !vals) return <div className="py-12 text-center text-fg-subtle text-sm">{t('action_loading')}</div>;

  const set = (k: keyof QueueSettingsType, v: number | boolean) =>
    setVals(prev => prev ? { ...prev, [k]: v } : prev);

  return (
    <div className="space-y-5 max-w-2xl">
      <WriteGuard area="servers" className="space-y-5">
      {/* Retry behaviour */}
      <div className="card p-5">
        <p className="text-sm font-semibold text-fg-muted mb-1">{t('queue_settings_title')}</p>
        <p className="text-xs text-fg-subtle mb-4">
          {t('queue_settings_retry_desc')}
        </p>
        <div className="divide-y divide-line">
          <NumInput
            label={t('queue_settings_max_retry')}
            value={vals.maxRetryAttempts}
            onChange={v => set('maxRetryAttempts', v)}
            min={1} max={50} unit={t('queue_unit_attempts')} defaultValue={10}
            description={t('queue_settings_max_retry_desc')}
          />
          <NumInput
            label={t('queue_settings_backoff')}
            value={vals.retryBackoffDelaySec}
            onChange={v => set('retryBackoffDelaySec', v)}
            min={10} max={3600} unit={t('queue_unit_sec')} defaultValue={60}
            description={t('queue_settings_backoff_desc')}
          />
        </div>
        {/* Visual example */}
        <div className="mt-4 p-3 bg-surface-2 rounded-lg">
          <p className="text-xs font-medium text-fg-muted mb-2">{t('queue_settings_example')}</p>
          <div className="flex flex-wrap gap-1.5">
            {/* v8.1 schedule (storage queue-options.ts): first retry after the base delay,
                then 5 / 15 / every 30 min until outboundRetentionHours → final NDR 5.4.7 */}
            {[vals.retryBackoffDelaySec, 300, 900, 1800].map((step, i) => {
              const delay = Math.max(vals.retryBackoffDelaySec, step);
              const label = delay >= 3600 ? `${(delay/3600).toFixed(1)}h` : delay >= 60 ? `${Math.round(delay/60)}min` : `${delay}s`;
              return (
                <span key={i} className="text-xs px-2 py-1 bg-surface border border-line rounded">
                  #{i + 2}: +{label}
                </span>
              );
            })}
            <span className="text-xs text-fg-subtle px-1 py-1">{t('queue_settings_until_expiry')}</span>
          </div>
        </div>
      </div>

      {/* Retention */}
      <div className="card p-5">
        <p className="text-sm font-semibold text-fg-muted mb-1">{t('queue_settings_retention')}</p>
        <p className="text-xs text-fg-subtle mb-4">
          {t('queue_settings_retention_desc')}
        </p>
        <div className="divide-y divide-line">
          <NumInput
            label={t('queue_settings_dead_ret')}
            value={vals.deadLetterRetentionDays}
            onChange={v => set('deadLetterRetentionDays', v)}
            min={1} max={365} unit={t('queue_unit_days')} defaultValue={7}
            description={t('queue_settings_dead_ret_desc')}
          />
          <NumInput
            label={t('queue_settings_outbound_ret')}
            value={vals.outboundRetentionHours}
            onChange={v => set('outboundRetentionHours', v)}
            min={1} max={720} unit={t('queue_unit_hours')} defaultValue={48}
            description={t('queue_settings_outbound_ret_desc')}
          />
          <NumInput
            label={t('queue_settings_completed_ret')}
            value={vals.completedRetentionHours}
            onChange={v => set('completedRetentionHours', v)}
            min={1} max={720} unit={t('queue_unit_hours')} defaultValue={24}
            description={t('queue_settings_completed_ret_desc')}
          />
        </div>
      </div>

      {/* Auto-flush + Notifications — saved with the SaveBar like every other field */}
      <div className="card p-5 space-y-4">
        <p className="text-sm font-semibold text-fg-muted">{t('queue_settings_automation')}</p>
        <div className="flex items-start justify-between py-2">
          <div>
            <p className="text-sm font-medium text-fg">{t('queue_settings_autoflush')}</p>
            <p className="text-xs text-fg-subtle mt-0.5">
              {t('queue_settings_autoflush_desc')}
            </p>
          </div>
          <Toggle active={vals.autoFlushDead} label={t('queue_settings_autoflush')} onToggle={() => set('autoFlushDead', !vals.autoFlushDead)} />
        </div>
        <div className="flex items-start justify-between py-2 border-t border-line">
          <div>
            <p className="text-sm font-medium text-fg">{t('queue_settings_notify')}</p>
            <p className="text-xs text-fg-subtle mt-0.5">
              {t('queue_settings_notify_desc')}
            </p>
          </div>
          <Toggle active={vals.notifyOnDeadLetter} label={t('queue_settings_notify')} onToggle={() => set('notifyOnDeadLetter', !vals.notifyOnDeadLetter)} />
        </div>
      </div>
      </WriteGuard>

      {/* RFC note */}
      <div className="flex gap-2 bg-info-bg border border-info-line rounded-lg p-3 text-xs text-info-fg">
        <AlertTriangle size={13} className="shrink-0 mt-0.5 text-info-fg" aria-hidden="true" />
        <p>{t('queue_settings_rfc_note')}</p>
      </div>

      <SaveBar
        count={changeCount(data, vals)}
        saving={save.isPending}
        onSave={() => save.mutate(vals)}
        onDiscard={() => { save.reset(); if (data) setVals(data); }}
        error={save.isError ? errorMessage(save.error) : null}
        canWrite={can('servers', 'write')}
      />
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export function QueuesPage() {
  const t = useT();
  const confirm = useConfirm();
  const [section, setSection] = useState<Section>('overview');
  const qc = useQueryClient();

  const { data: stats, refetch } = useQuery<QueueStats>({
    queryKey: ['admin-queue-stats'],
    queryFn:  () => api.get('/admin/queues/stats'),
    refetchInterval: 5_000,
  });

  const deadCount = stats?.failed ?? 0;
  // SubNav labels are plain text: the dead-letter count goes into the label.
  const deadLabel = deadCount > 0
    ? `${t('queue_section_deadletter')} (${deadCount > 99 ? '99+' : deadCount})`
    : t('queue_section_deadletter');

  // Leaving the settings section with unsaved changes asks first (the draft is discarded).
  async function select(next: Section) {
    if (next === section) return;
    if (hasUnsaved() && !(await confirm({
      title: t('unsaved_switch_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_switch_confirm'),
    }))) return;
    setSection(next);
  }

  return (
    <div className="h-full flex">
      <SubNav<Section>
        label={t('nav_queues')}
        groups={[{
          items: [
            { id: 'overview',   label: t('queue_section_overview'), icon: Layers },
            { id: 'outbound',   label: t('queue_section_outbound'), icon: Mail },
            { id: 'retry',      label: t('queue_section_retry'),    icon: RotateCcw },
            { id: 'deadletter', label: deadLabel,                   icon: XCircle },
            { id: 'settings',   label: t('queue_section_settings'), icon: Settings },
          ],
        }]}
        active={section}
        onSelect={(id) => { void select(id); }}
      />

      {/* ── Content ───────────────────────────────────────────────────── */}
      <div className="flex-1 overflow-y-auto">
        <div className={PAGE_CLASS}>
          <PageHeader
            titleKey="nav_queues"
            description={t('mox_q_desc')}
            action={(
              <button
                type="button"
                onClick={() => {
                  void refetch();
                  void qc.refetchQueries({ queryKey: ['admin-queue-jobs'] });
                  void qc.refetchQueries({ queryKey: ['admin-queue-stats'] });
                  void qc.refetchQueries({ queryKey: ['admin-queue-overview-jobs'] });
                }}
                className="btn-secondary flex items-center gap-1.5 text-sm"
              >
                <RefreshCw size={13} aria-hidden="true" /> {t('action_refresh')}
              </button>
            )}
          />

          {/* Section content */}
          {section === 'overview'    && <OverviewSection stats={stats} onSectionChange={(s) => { void select(s); }} />}
          {section === 'outbound'    && (
            <JobsSection
              stateFilter="waiting"
              title={t('queue_outbound_title')}
              description={t('queue_outbound_desc')}
              badge={t('queue_outbound_badge')}
              emptyText={t('queue_outbound_empty')}
            />
          )}
          {section === 'retry'       && (
            <JobsSection
              stateFilter="delayed"
              title={t('queue_retry_title')}
              description={t('queue_retry_desc')}
              badge={t('queue_retry_badge')}
              emptyText={t('queue_retry_empty')}
              showRetry
            />
          )}
          {section === 'deadletter'  && (
            <JobsSection
              stateFilter="failed"
              title={t('queue_dead_title')}
              description={t('queue_dead_desc')}
              badge={t('queue_dead_badge')}
              emptyText={t('queue_dead_empty')}
              showRetry showRetryAll
            />
          )}
          {section === 'settings'    && <SettingsSection />}
        </div>
      </div>
    </div>
  );
}
