import { useEffect, useId, useState, type MouseEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ChevronLeft, Loader2, MoreHorizontal, Settings } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { ActionMenu, type ActionItem } from '../components/ActionMenu.js';
import { Can, WriteGuard } from '../components/Can.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { NumberInput } from '../components/NumberInput.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { Toggle } from '../components/Toggle.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useT } from '../i18n/useT.js';
import { fill } from '../lib/backupOverview.js';
import { errorMessage } from '../lib/errors.js';
import {
  capitalize, dayAndTime, deliveredKey, durationText, retrySteps, shortReason, stateQuery, visibleFilters,
  type FilterId, type QueueCounts, type QueueState,
} from '../lib/queueView.js';
import { changeCount, clearUnsaved, hasUnsaved } from '../lib/unsaved.js';
import { useLanguageStore } from '../store/language.js';
import { LoadError } from './backups/shared.js';
import { ApiError } from '../lib/errors.js';

interface QueueJob {
  id: string;
  state: QueueState;
  messageId?: string;
  from?: string;
  to?: string[];
  attemptsMade: number;
  createdAt: string;
  processedAt?: string;
  nextRunAt?: string;
  failedReason?: string;
  stacktrace?: string[];
  dkimDomain?: string;
}

interface JobsResponse {
  jobs: QueueJob[];
  total: number;
  counts: QueueCounts;
  delivered: { hours: number; capped: boolean };
}

interface QueueSettings {
  maxRetryAttempts: number;
  retryBackoffDelaySec: number;
  deadLetterRetentionDays: number;
  outboundRetentionHours: number;
  completedRetentionHours: number;
  autoFlushDead: boolean;
  notifyOnDeadLetter: boolean;
}

const LIMIT = 50;
const JOBS_KEY = 'admin-queue-jobs';

/** Formats a time with "heute" / "morgen" / a date, in the page language. */
function useWhen() {
  const t = useT();
  const locale = useLanguageStore((s) => s.lang) === 'de' ? 'de-DE' : 'en-GB';
  return (iso: string) => dayAndTime(iso, locale, { today: t('queg_today'), tomorrow: t('queg_tomorrow'), yesterday: t('queg_yesterday') });
}

// ─── List ─────────────────────────────────────────────────────────────────────

function StateText({ job }: { job: QueueJob }) {
  const t = useT();
  const when = useWhen();
  const next = job.nextRunAt ? when(job.nextRunAt) : null;
  const title = job.state === 'failed' ? t('queg_failed')
    : job.state === 'active' ? t('queg_active')
    : job.state === 'scheduled' ? (next ? fill(t('queg_scheduled'), { day: next.day, time: next.time }) : t('queg_scheduled_open'))
    : job.state === 'retry' ? (next ? fill(t(next.today ? 'queg_retry_today' : 'queg_retry_day'), { day: next.day, time: next.time }) : t('queg_retry'))
    : t('queg_waiting');
  const attempts = job.state === 'retry' && job.attemptsMade > 0
    ? (job.attemptsMade === 1 ? t('queg_attempt_one') : fill(t('queg_attempts'), { n: job.attemptsMade })) : '';
  const detail = job.state === 'failed' || job.state === 'retry'
    ? [shortReason(job.failedReason), attempts].filter(Boolean).join(' · ') : '';
  return (
    <span className="block min-w-0">
      <span className={`block ${job.state === 'failed' ? 'text-danger-fg' : 'text-fg'}`}>{title}</span>
      {detail && <span className="block break-words text-xs text-fg-subtle">{detail}</span>}
    </span>
  );
}

function Details({ job }: { job: QueueJob }) {
  const t = useT();
  const when = useWhen();
  const stamp = (iso?: string) => { if (!iso) return undefined; const w = when(iso); return `${capitalize(w.day)}, ${w.time}`; };
  const rows: Array<[string, string | undefined]> = [
    [t('queg_id'), job.id],
    [t('queg_msgid'), job.messageId],
    [t('queg_dkim'), job.dkimDomain],
    [t('queg_recipients'), job.to?.join(', ')],
    [t('queg_last_attempt'), stamp(job.processedAt)],
    [t('queg_next_attempt'), stamp(job.nextRunAt)],
    [t('queg_error'), job.failedReason],
  ];
  return (
    <div className="space-y-2 px-4 pb-4 text-xs">
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[8rem_minmax(0,1fr)]">
        {rows.filter(([, v]) => v).map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-fg-subtle">{label}</dt>
            <dd className="min-w-0 whitespace-pre-wrap break-all font-mono text-fg-muted">{value}</dd>
          </div>
        ))}
      </dl>
      {!!job.stacktrace?.length && (
        <pre tabIndex={0} className="max-h-32 overflow-auto rounded bg-surface-3 p-2 leading-relaxed text-fg-muted">{job.stacktrace.join('\n')}</pre>
      )}
    </div>
  );
}

function JobRow({ job, open, onToggle, onSend, onDiscard }: {
  job: QueueJob; open: boolean; onToggle: () => void; onSend: () => void; onDiscard: () => void;
}) {
  const t = useT();
  const when = useWhen();
  const [first = '—', ...others] = job.to ?? [];
  const queued = when(job.createdAt);
  const items: ActionItem[] = [
    ...(job.state === 'failed' || job.state === 'retry' || job.state === 'scheduled' ? [{ label: t('queg_send_now'), onSelect: onSend }] : []),
    { label: t('queg_discard'), onSelect: onDiscard, danger: true },
  ];
  return (
    <li className="border-t border-line first:border-t-0">
      <div className="flex items-start gap-2 pr-2">
        <button type="button" aria-expanded={open} onClick={onToggle}
          className="grid min-w-0 flex-1 grid-cols-1 gap-x-4 gap-y-1 rounded-lg px-4 py-3 text-left text-sm outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-fg sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_8rem]">
          <span className="block min-w-0">
            <span className="block break-all font-medium text-fg">
              {first}{others.length > 0 && <span className="font-normal text-fg-muted"> {fill(t('queg_more'), { n: others.length })}</span>}
            </span>
            <span className="block break-all text-xs text-fg-subtle">{fill(t('queg_from'), { sender: job.from || '<>' })}</span>
          </span>
          <StateText job={job} />
          <span className="text-xs text-fg-subtle sm:text-right">{capitalize(queued.day)}, {queued.time}</span>
        </button>
        {/* a running delivery holds the job: it can be neither sent nor removed */}
        <Can area="servers" access="write" mode="hide">
          <div className="w-8 shrink-0 pt-2">
            {job.state !== 'active' && (
              <ActionMenu label={fill(t('queg_actions'), { name: first })} className="btn-icon p-2" items={items}>
                <MoreHorizontal size={16} aria-hidden="true" />
              </ActionMenu>
            )}
          </div>
        </Can>
      </div>
      {open && <Details job={job} />}
    </li>
  );
}

function QueueList() {
  const t = useT();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const [filter, setFilter] = useState<FilterId>('all');
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);

  const { data, isError, refetch } = useQuery<JobsResponse>({
    queryKey: [JOBS_KEY, filter, page],
    queryFn: () => api.get(`/admin/queues/jobs?state=${stateQuery(filter)}&page=${page}&limit=${LIMIT}`),
    refetchInterval: 5_000,
    placeholderData: keepPreviousData,
  });

  const select = (id: FilterId) => { setFilter(id); setPage(1); setOpenId(null); };
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / LIMIT));
  const empty = !!data && visibleFilters(data.counts, 'all')[0]!.count === 0;
  // polling can empty the current page or the whole queue
  useEffect(() => { if (page > pages) setPage(pages); }, [page, pages]);
  useEffect(() => { if (empty) setFilter('all'); }, [empty]);

  const done = (message: string) => { void qc.invalidateQueries({ queryKey: [JOBS_KEY] }); toast.success(message); };
  const fail = (e: Error) => {
    void qc.invalidateQueries({ queryKey: [JOBS_KEY] });
    // sent or picked up since the last poll
    toast.error(e instanceof ApiError && (e.status === 404 || e.status === 409) ? t('queg_gone') : e.message);
  };
  const send = useMutation({ mutationFn: (id: string) => api.post(`/admin/queues/jobs/${id}/retry`), onSuccess: () => done(t('queg_sent')), onError: fail });
  const discard = useMutation({ mutationFn: (id: string) => api.delete(`/admin/queues/jobs/${id}`), onSuccess: () => done(t('queg_discarded')), onError: fail });
  const resendAll = useMutation({
    mutationFn: () => api.post<{ retried: number }>('/admin/queues/retry-failed'),
    onSuccess: (r) => done(r.retried === 1 ? t('queg_resent_one') : fill(t('queg_resent'), { n: r.retried })), onError: fail,
  });
  const discardAll = useMutation({
    mutationFn: (state: 'failed' | 'retry') => api.post('/admin/queues/flush', { state }),
    onSuccess: () => done(t('queg_discarded')), onError: fail,
  });

  const sendNow = async (job: QueueJob) => {
    if (job.state === 'scheduled' && !(await confirm({ title: t('queg_send_title'), message: t('queg_send_message'), confirmLabel: t('queg_send_now') }))) return;
    send.mutate(job.id);
  };
  const askDiscard = async (id: string) => {
    if (await confirm({ title: t('queg_discard_title'), message: t('queg_discard_message'), confirmLabel: t('queg_discard') })) discard.mutate(id);
  };
  const askDiscardAll = async (state: 'failed' | 'retry') => {
    if (await confirm({ title: t('queg_discard_all_title'), message: t('queg_discard_all_message'), confirmLabel: t('queg_discard_all') })) discardAll.mutate(state);
  };

  const error = isError && <div className="mb-3"><LoadError onRetry={() => void refetch()} /></div>;
  if (!data) return error || <p className="flex justify-center p-8 text-fg-subtle"><Loader2 size={16} className="animate-spin" aria-label={t('dt_loading')} /></p>;

  const delivered = (
    <span className="ml-auto text-xs text-fg-subtle">
      {fill(t(deliveredKey(data.delivered.hours, data.delivered.capped)), { n: data.counts.completed, hours: data.delivered.hours })}
    </span>
  );
  const emptyLine = (
    <p className="flex flex-wrap items-center gap-2 p-4 text-sm text-fg">
      <CheckCircle2 size={16} className="text-success-fg" aria-hidden="true" />{t('queg_empty')}
      {delivered}
    </p>
  );
  // never "nothing waits" from old data while the queue cannot be read
  if (empty) return <>{error}{!isError && <div className="rounded-xl border border-line bg-surface">{emptyLine}</div>}</>;

  const bulk = 'rounded-md px-2 py-1 text-sm hover:bg-surface-2 disabled:opacity-50';
  return (
    <>
      {error}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div role="group" aria-label={t('queg_filter_label')} className="flex flex-wrap gap-1">
          {visibleFilters(data.counts, filter).map((f) => (
            <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => select(f.id)}
              className={`rounded-md px-3 py-1 text-sm ${filter === f.id ? 'bg-surface-3 font-medium' : 'hover:bg-surface-2'} ${f.id === 'failed' ? 'text-danger-fg' : filter === f.id ? 'text-fg' : 'text-fg-muted'}`}>
              {t(`queg_filter_${f.id}`)} <span className="tabular-nums">{f.count}</span>
            </button>
          ))}
        </div>
        {delivered}
        <Can area="servers" access="write" mode="hide">
          {filter === 'failed' && data.counts.failed > 0 && (
            <button type="button" className={`${bulk} text-fg`} disabled={resendAll.isPending} onClick={() => resendAll.mutate()}>{t('queg_resend_all')}</button>
          )}
          {(filter === 'failed' || filter === 'retry') && data.counts[filter] > 0 && (
            <button type="button" className={`${bulk} text-danger-fg`} disabled={discardAll.isPending} onClick={() => void askDiscardAll(filter)}>{t('queg_discard_all')}</button>
          )}
        </Can>
      </div>

      {/* no overflow-hidden: it would clip the row menus */}
      <div className="rounded-xl border border-line bg-surface">
        {data.jobs.length === 0 ? <p className="p-4 text-sm text-fg-subtle">{t('queg_none_in_filter')}</p> : (
          <ul>
            {data.jobs.map((job) => (
              <JobRow key={job.id} job={job} open={openId === job.id} onToggle={() => setOpenId(openId === job.id ? null : job.id)}
                onSend={() => void sendNow(job)} onDiscard={() => void askDiscard(job.id)} />
            ))}
          </ul>
        )}
      </div>

      {pages > 1 && (
        <nav className="mt-3 flex items-center justify-end gap-2 text-sm text-fg-muted">
          <button type="button" className="btn-secondary" disabled={page <= 1} onClick={() => { setPage(page - 1); setOpenId(null); }}>{t('dt_prev_page')}</button>
          <span className="tabular-nums">{page} / {pages}</span>
          <button type="button" className="btn-secondary" disabled={page >= pages} onClick={() => { setPage(page + 1); setOpenId(null); }}>{t('dt_next_page')}</button>
        </nav>
      )}
    </>
  );
}

// ─── Settings ─────────────────────────────────────────────────────────────────

function NumberField({ label, hint, value, onChange, min, max }: {
  label: string; hint?: string; value: number; onChange: (v: number) => void; min: number; max: number;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4 py-3">
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-medium text-fg">{label}</label>
        {hint && <p id={`${id}-hint`} className="mt-1 text-xs text-fg-subtle">{hint}</p>}
      </div>
      <NumberInput id={id} min={min} max={max} value={value} onValueChange={onChange}
        {...(hint ? { 'aria-describedby': `${id}-hint` } : {})} className="input w-24 shrink-0 text-right" />
    </div>
  );
}

function SwitchField({ label, hint, active, onToggle }: { label: string; hint?: string; active: boolean; onToggle: () => void }) {
  return (
    <div className="flex items-start justify-between gap-4 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-fg">{label}</p>
        {hint && <p className="mt-1 text-xs text-fg-subtle">{hint}</p>}
      </div>
      <Toggle active={active} label={label} onToggle={onToggle} />
    </div>
  );
}

function QueueSettingsView() {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const { can } = usePermissions();
  const { data, isError, refetch } = useQuery<QueueSettings>({
    queryKey: ['admin-queue-settings'],
    queryFn: () => api.get('/admin/queues/settings'),
  });

  // Saved values from the query, the draft re-initialised when they change (load, save).
  const [vals, setVals] = useState<QueueSettings | null>(null);
  useEffect(() => { if (data) setVals(data); }, [data]);

  const save = useMutation({
    mutationFn: (v: QueueSettings) => api.put<QueueSettings>('/admin/queues/settings', v),
    onSuccess: (d) => { qc.setQueryData(['admin-queue-settings'], d); toast.success(t('queg_saved')); },
    onError: () => undefined, // shown in the SaveBar
  });

  const back = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!hasUnsaved() || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    void confirm({ title: t('unsaved_leave_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_leave_confirm') })
      .then((ok) => { if (ok) { clearUnsaved(); navigate('/queues'); } });
  };
  const steps = retrySteps(vals?.retryBackoffDelaySec ?? 60);
  const set = (k: keyof QueueSettings, v: number | boolean) => setVals((prev) => (prev ? { ...prev, [k]: v } : prev));
  const card = 'card divide-y divide-line px-4';
  const heading = 'mb-2 text-sm font-semibold text-fg-muted';

  return (
    <div className={PAGE_CLASS}>
      <nav className="mb-3">
        <Link to="/queues" onClick={back} className="inline-flex items-center gap-1 text-xs text-fg-muted hover:underline">
          <ChevronLeft size={14} aria-hidden="true" />{t('nav_queues')}
        </Link>
      </nav>
      <h1 className="mb-6 text-xl font-semibold leading-tight tracking-tight text-fg">{t('queg_settings')}</h1>
      {isError && <div className="mb-3"><LoadError onRetry={() => void refetch()} /></div>}
      {!vals ? !isError && <p className="text-sm text-fg-subtle">{t('action_loading')}</p> : (
        <div className="max-w-2xl">
          <WriteGuard area="servers" className="space-y-6">
            <section>
              <h2 className={heading}>{t('queg_set_retry')}</h2>
              <div className={card}>
                <NumberField label={t('queg_max_retry')} hint={t('queg_max_retry_hint')} min={1} max={50}
                  value={vals.maxRetryAttempts} onChange={(v) => set('maxRetryAttempts', v)} />
                <NumberField label={t('queg_backoff')} min={10} max={3600}
                  value={vals.retryBackoffDelaySec} onChange={(v) => set('retryBackoffDelaySec', v)} />
              </div>
              <p className="mt-2 text-xs text-fg-subtle">
                {fill(t('queg_steps'), { steps: steps.first.map(durationText).join(', '), every: durationText(steps.every) })}
              </p>
            </section>
            <section>
              <h2 className={heading}>{t('queg_set_retention')}</h2>
              <div className={card}>
                <NumberField label={t('queg_outbound')} hint={t('queg_outbound_hint')} min={1} max={720}
                  value={vals.outboundRetentionHours} onChange={(v) => set('outboundRetentionHours', v)} />
                <NumberField label={t('queg_dead')} hint={t('queg_dead_hint')} min={1} max={365}
                  value={vals.deadLetterRetentionDays} onChange={(v) => set('deadLetterRetentionDays', v)} />
                <NumberField label={t('queg_completed')} hint={t('queg_completed_hint')} min={1} max={720}
                  value={vals.completedRetentionHours} onChange={(v) => set('completedRetentionHours', v)} />
              </div>
            </section>
            <section>
              <h2 className={heading}>{t('queg_set_more')}</h2>
              <div className={card}>
                <SwitchField label={t('queg_autoflush')} active={vals.autoFlushDead} onToggle={() => set('autoFlushDead', !vals.autoFlushDead)} />
                <SwitchField label={t('queg_notify')} hint={t('queg_notify_hint')} active={vals.notifyOnDeadLetter}
                  onToggle={() => set('notifyOnDeadLetter', !vals.notifyOnDeadLetter)} />
              </div>
            </section>
          </WriteGuard>
          <SaveBar
            count={changeCount(data, vals)}
            saving={save.isPending}
            onSave={() => save.mutate(vals)}
            onDiscard={() => { save.reset(); if (data) setVals(data); }}
            error={save.isError ? errorMessage(save.error) : null}
            canWrite={can('servers', 'write')}
          />
        </div>
      )}
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export function QueuesPage() {
  const t = useT();
  const [params] = useSearchParams();
  if (params.get('view') === 'settings') return <QueueSettingsView />;
  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_queues" description={t('queg_desc')} action={
        <Link to="/queues?view=settings" className="btn-secondary inline-flex items-center gap-2">
          <Settings size={16} aria-hidden="true" />{t('queg_settings')}
        </Link>
      } />
      <QueueList />
    </div>
  );
}
