import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Loader2, Pin, RotateCcw } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { ApiError } from '../../lib/errors.js';
import { fill, utcToday } from '../../lib/backupOverview.js';
import type { RestoreSource } from '../../lib/backupRestore.js';
import {
  deletedOwners, reachableStep, restoreItemsBody, sourceFields, targetsFor, NEW_FLOW, NO_FILTER,
  type BrowseFolders, type Confirmed, type RestoreFlow, type RestorePoint, type Selection, type Step, type Target,
} from '../../lib/backupItems.js';
import { KIND_NAMES, MessageStep, useSelectionSize } from './MessageStep.js';
import { useOverview } from './OverviewTab.js';
import { ResultCell, useRuns } from './RunsPanel.js';
import { RadioCard, StepNav, useBrowseFolders, useRestoreErrorText, type UpdateFlow } from './restoreParts.js';
import { ACTION_BTN, BACKUPS_KEY, LoadError, Notice, useFmt, useJobs } from './shared.js';

const STEPS: ReadonlyArray<{ step: Step; name: TranslationKey; question: TranslationKey }> = [
  { step: 1, name: 'bkr_step_1', question: 'bkr_q_1' },
  { step: 2, name: 'bkr_step_2', question: 'bkr_q_2' },
  { step: 3, name: 'bkr_step_3', question: 'bkr_q_3' },
  { step: 4, name: 'bkr_step_4', question: 'bkr_q_4' },
  { step: 5, name: 'bkr_step_5', question: 'bkr_q_5' },
];

const useMailboxes = () => useOverview(utcToday().slice(0, 7));

/** Guided restore of messages, contacts, notes or tasks of a backup, single ones or all: one question per step. */
export function GuidedRestore({ flow, update, sources }: { flow: RestoreFlow; update: UpdateFlow; sources: readonly RestoreSource[] }) {
  const t = useT();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const errorText = useRestoreErrorText();
  const reachable = reachableStep(flow);
  const folders = useBrowseFolders(sourceFields(flow), reachable >= 3 && !flow.run);
  const browse = folders.data?.status === 'ready' ? folders.data : null;
  const allowed = browse ? targetsFor(browse.owner.exists, flow.kind) : null;
  // a target from the address that this backup does not offer is no answer
  const step: Step = reachable === 5 && allowed && !allowed.includes(flow.target!) ? 4 : reachable;

  // the next question is read out and is where the keyboard continues
  const shown = flow.run ? 0 : step;
  const before = useRef(shown);
  useEffect(() => {
    if (before.current !== shown) heading.current?.focus();
    before.current = shown;
  }, [shown]);

  const goTo = (to: Step) => update({
    step: to,
    // opened from a stored file: from here on the backup is known by its ids
    ...(browse && !flow.mailbox ? { mailbox: browse.owner.mailboxId } : {}),
    ...(browse?.archive.jobId && !flow.job ? { job: browse.archive.jobId, key: null } : {}),
  }, 'push');

  return (
    <div className="space-y-4">
      {!flow.run && (
        <nav aria-label={t('bkr_steps')}>
          <ol className="flex flex-wrap items-center gap-1 text-sm">
            {STEPS.map((s) => (
              <li key={s.step} className="flex items-center gap-1" aria-current={s.step === step ? 'step' : undefined}>
                {s.step > 1 && <ChevronRight size={14} className="text-fg-subtle" aria-hidden="true" />}
                {s.step < step
                  ? <button type="button" className="rounded px-1 py-0.5 text-accent-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg" onClick={() => goTo(s.step)}>{t(s.name)}</button>
                  : <span className={`px-1 py-0.5 ${s.step === step ? 'font-semibold text-fg' : 'text-fg-muted'}`}>{t(s.name)}</span>}
              </li>
            ))}
          </ol>
        </nav>
      )}
      <h2 id={headingId} ref={heading} tabIndex={-1} className="text-lg font-semibold text-fg outline-none">{t(flow.run ? 'bkr_q_run' : STEPS[step - 1]!.question)}</h2>
      {flow.run ? <RunView jobId={flow.run} update={update} />
        : step === 1 ? <MailboxStep flow={flow} update={update} sources={sources} labelledBy={headingId} onNext={() => goTo(2)} />
          : step === 2 ? <BackupStep flow={flow} update={update} sources={sources} labelledBy={headingId} onBack={() => goTo(1)} />
            : folders.isError ? (
              <Notice tone="error" action={<button type="button" className="underline hover:no-underline" onClick={() => void folders.refetch()}>{t('bkp_retry_load')}</button>}>
                {errorText(folders.error)}
              </Notice>
            ) : !browse ? <PreparingLine progress={folders.data?.status === 'preparing' ? folders.data.progress : null} />
              : step === 3 ? <MessageStep flow={flow} update={update} browse={browse} onBack={() => goTo(2)} onNext={() => goTo(4)} />
                : step === 4 ? <TargetStep flow={flow} update={update} browse={browse} labelledBy={headingId} onBack={() => goTo(3)} onNext={() => goTo(5)} />
                  : <CheckStep flow={flow} update={update} browse={browse} selection={flow.selection!} target={flow.target!} onBack={() => goTo(4)} />}
    </div>
  );
}

/** `progress` null = still asking whether the backup has to be prepared. */
function PreparingLine({ progress }: { progress: number | null }) {
  const t = useT();
  return (
    <div className="max-w-md space-y-2 py-6">
      <p role="status" className="flex items-center gap-2 text-sm text-fg-muted">
        <Loader2 size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />{t(progress === null ? 'bkp_loading' : 'bkr_preparing')}
      </p>
      {progress !== null && (
        <div className="h-1.5 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-label={t('bkp_progress')} aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full bg-accent" style={{ width: `${progress}%` }} />
        </div>
      )}
    </div>
  );
}

// ─── 1 Mailbox ──────────────────────────────────────────────────────────────

interface MailboxOption { id: string; email: string; badge: TranslationKey | null; hint: string | null }
const MAILBOXES_SHOWN = 50;

function MailboxPicker({ options, value, onChange, name, labelledBy }: {
  options: readonly MailboxOption[]; value: string | null; onChange: (id: string) => void; name: string; labelledBy: string;
}) {
  const t = useT();
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const hits = options.filter((o) => o.email.toLowerCase().includes(needle));
  const chosen = options.find((o) => o.id === value);
  const shown = hits.slice(0, MAILBOXES_SHOWN);
  if (chosen && !shown.includes(chosen)) shown.unshift(chosen); // the answer never disappears behind the search
  return (
    <div className="space-y-2">
      <input type="search" className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('bkp_mb_search')} aria-label={t('bkp_mb_search')} />
      <div role="radiogroup" aria-labelledby={labelledBy} className="max-h-[50vh] space-y-1 overflow-y-auto p-0.5">
        {shown.map((o) => (
          <RadioCard key={o.id} name={name} checked={o.id === value} onSelect={() => onChange(o.id)} hint={o.hint}
            title={<>{o.email}{o.badge && <span className="badge-gray ml-2">{t(o.badge)}</span>}</>} />
        ))}
      </div>
      <p role="status" className="text-sm text-fg-muted">
        {hits.length === 0 ? t('bkr_mb_none') : hits.length > MAILBOXES_SHOWN ? fill(t('bkr_mb_more'), { n: hits.length - MAILBOXES_SHOWN }) : ''}
      </p>
    </div>
  );
}

function MailboxStep({ flow, update, sources, labelledBy, onNext }: {
  flow: RestoreFlow; update: UpdateFlow; sources: readonly RestoreSource[]; labelledBy: string; onNext: () => void;
}) {
  const t = useT();
  const fmt = useFmt();
  const { data, isError, refetch } = useMailboxes();
  const mailboxes = data?.mailboxes.items;
  const options: MailboxOption[] = mailboxes ? [
    ...mailboxes.map((m) => ({
      id: m.mailboxId, email: m.email, badge: m.shared ? 'bkp_mb_shared' as const : null,
      hint: m.backups ? fill(t('bkr_mb_last'), { date: fmt.date(m.lastBackupAt) }) : t('bkp_mb_none'),
    })),
    ...deletedOwners(sources, mailboxes).map((o) => ({ id: o.id, email: o.email ?? `${t('bkp_unknown')} (${o.id})`, badge: 'bkr_mb_deleted' as const, hint: null })),
  ] : [];
  const link = 'text-sm text-accent-fg underline hover:no-underline';
  return (
    <div className="max-w-3xl space-y-4">
      {isError && !data ? <LoadError onRetry={() => void refetch()} /> : !data ? <PreparingLine progress={null} /> : (
        <MailboxPicker name="restore-mailbox" labelledBy={labelledBy} options={options} value={flow.mailbox}
          onChange={(mailbox) => update({ ...NEW_FLOW, mailbox })} />
      )}
      <StepNav onNext={onNext} problem={flow.mailbox ? null : 'bkr_need_mailbox'} />
      <div className="flex flex-col items-start gap-1 border-t border-line pt-3">
        <button type="button" className={link} onClick={() => update({ ...NEW_FLOW, view: 'file' }, 'push')}>{t('bkr_file_link')}</button>
        <button type="button" className={link} onClick={() => update({ ...NEW_FLOW, view: 'archive' }, 'push')}>{t('bkr_archive_link')}</button>
      </div>
    </div>
  );
}

// ─── 2 Backup ───────────────────────────────────────────────────────────────

function BackupStep({ flow, update, sources, labelledBy, onBack }: {
  flow: RestoreFlow; update: UpdateFlow; sources: readonly RestoreSource[]; labelledBy: string; onBack: () => void;
}) {
  const t = useT();
  const fmt = useFmt();
  const mailbox = flow.mailbox!;
  const { data, isError, refetch } = useQuery({
    queryKey: [BACKUPS_KEY, 'restore-points', mailbox],
    queryFn: () => api.get<{ items: RestorePoint[] }>(`/admin/backups/restore-points?mailboxId=${encodeURIComponent(mailbox)}`),
    meta: { silentError: true },
  });
  const points = data?.items ?? [];
  const chosen = (points.find((p) => p.jobId === flow.job) ?? points.find((p) => p.browsable))?.jobId ?? null;
  /** Another backup has other folders and messages. */
  const choose = (job: string): Partial<RestoreFlow> => ({ job, key: null, ...(job !== flow.job ? { folder: null, filter: NO_FILTER, selection: null } : {}) });
  const openWhole = (jobId: string) => update({ ...NEW_FLOW, view: 'archive', key: sources.find((s) => s.jobId === jobId)?.key ?? null }, 'push');

  return (
    <div className="max-w-3xl space-y-4">
      {isError && !data ? <LoadError onRetry={() => void refetch()} /> : !data ? <PreparingLine progress={null} />
        : points.length === 0 ? <Notice tone="warn">{t('bkp_mb_empty')}</Notice> : (
          <div role="radiogroup" aria-labelledby={labelledBy} className="max-h-[55vh] space-y-1 overflow-y-auto p-0.5">
            {points.map((p) => {
              const details = [...(p.format === 'snapshot' ? [t('bkp_fmt_snapshot')] : []), fmt.bytes(p.format === 'snapshot' ? p.logicalBytes ?? null : p.sizeBytes), ...(p.messageCount !== null ? [fill(t('bkp_messages'), { n: p.messageCount })] : [])].join(' · ');
              return (
                <Fragment key={p.jobId}>
                  <RadioCard name="restore-backup" checked={p.jobId === chosen} disabled={!p.browsable} onSelect={() => update(choose(p.jobId))}
                    title={<span className="tabular-nums">{fmt.date(p.createdAt)}{p.pinned && <span className="badge-blue ml-2 gap-1"><Pin size={12} aria-hidden="true" />{t('bkp_state_pinned')}</span>}</span>}
                    hint={<><span className="tabular-nums">{details}</span>{!p.browsable && <span className="block">{t('bkr_mbox')}</span>}</>} />
                  {!p.browsable && <button type="button" className="ml-10 text-sm text-accent-fg underline hover:no-underline" onClick={() => openWhole(p.jobId)}>{t('bkr_mbox_whole')}</button>}
                </Fragment>
              );
            })}
          </div>
        )}
      <StepNav onBack={onBack} problem={chosen ? null : 'bkr_need_backup'} onNext={() => update({ ...choose(chosen!), step: 3 }, 'push')} />
    </div>
  );
}

// ─── 4 Target ───────────────────────────────────────────────────────────────

const TARGET_TEXTS: Record<Target, { title: TranslationKey; hint: TranslationKey }> = {
  original: { title: 'bkr_to_original', hint: 'bkr_to_original_hint' },
  'restore-folder': { title: 'bkr_to_folder', hint: 'bkr_to_folder_hint' },
  mailbox: { title: 'bkr_to_mailbox', hint: 'bkr_to_mailbox_hint' },
};

/** Contacts, notes and tasks have no mail folders. */
const ENTRY_TARGET_HINTS: Partial<Record<Target, TranslationKey>> = { original: 'bkr_to_original_kind_hint', mailbox: 'bkr_to_mailbox_kind_hint' };

function TargetStep({ flow, update, browse, labelledBy, onBack, onNext }: {
  flow: RestoreFlow; update: UpdateFlow; browse: BrowseFolders; labelledBy: string; onBack: () => void; onNext: () => void;
}) {
  const t = useT();
  const pickerId = useId();
  const { data, isError, refetch } = useMailboxes();
  const { exists, mailboxId } = browse.owner;
  const allowed = targetsFor(exists, flow.kind);
  const target = flow.target && allowed.includes(flow.target) ? flow.target : null;
  const options = (data?.mailboxes.items ?? []).filter((m) => m.mailboxId !== mailboxId && !(flow.kind && m.shared))
    .map((m) => ({ id: m.mailboxId, email: m.email, badge: m.shared ? 'bkp_mb_shared' as const : null, hint: null }));
  const folder = { folder: browse.restoreFolder };
  return (
    <div className="max-w-3xl space-y-4">
      {!exists && <Notice tone="warn">{t('bkr_gone')}</Notice>}
      <div role="radiogroup" aria-labelledby={labelledBy} className="space-y-2">
        {allowed.map((x) => (
          <RadioCard key={x} name="restore-target-kind" checked={target === x} onSelect={() => update({ target: x, to: null })}
            title={fill(t(TARGET_TEXTS[x].title), folder)} hint={fill(t((flow.kind && ENTRY_TARGET_HINTS[x]) || TARGET_TEXTS[x].hint), folder)} />
        ))}
      </div>
      {target === 'mailbox' && (
        <section className="space-y-2 pl-6">
          <h3 id={pickerId} className="text-sm font-medium text-fg">{t('bkr_which_target')}</h3>
          {isError && !data ? <LoadError onRetry={() => void refetch()} /> : !data ? <PreparingLine progress={null} />
            : <MailboxPicker name="restore-to" labelledBy={pickerId} options={options} value={flow.to} onChange={(to) => update({ to })} />}
        </section>
      )}
      <StepNav onBack={onBack} onNext={onNext} problem={!target ? 'bkr_need_target' : target === 'mailbox' && !flow.to ? 'bkr_need_mailbox' : null} />
    </div>
  );
}

// ─── 5 Check ────────────────────────────────────────────────────────────────

function CheckStep({ flow, update, browse, selection, target, onBack }: {
  flow: RestoreFlow; update: UpdateFlow; browse: BrowseFolders; selection: Selection; target: Target; onBack: () => void;
}) {
  const t = useT();
  const fmt = useFmt();
  const qc = useQueryClient();
  const errorText = useRestoreErrorText();
  const size = useSelectionSize(flow);
  const { data, isError, refetch } = useMailboxes();
  const other = target === 'mailbox';
  const address = data?.mailboxes.items.find((m) => m.mailboxId === (other ? flow.to : browse.owner.mailboxId))?.email ?? (other ? null : browse.owner.email);
  const [confirmed, setConfirmed] = useState<Confirmed>({});
  const start = useMutation({
    mutationFn: (c: Confirmed) => api.post<{ jobId: string }>('/admin/backups/restore-items', restoreItemsBody(flow, selection, target, c)),
    onSuccess: () => {
      toast.success(t('arx_bk_restore_started'));
      void qc.invalidateQueries({ queryKey: [BACKUPS_KEY, 'jobs'] });
      void qc.invalidateQueries({ queryKey: [BACKUPS_KEY, 'runs'] });
    },
    onError: (err) => {
      // the target step then offers another mailbox only
      if (err instanceof ApiError && err.code === 'ORIGINAL_MAILBOX_GONE') void qc.invalidateQueries({ queryKey: [BACKUPS_KEY, 'browse', sourceFields(flow), 'folders'] });
    },
  });
  // the summary goes away on success: only then the address names the job
  const send = (c: Confirmed) => { setConfirmed(c); start.mutate(c, { onSuccess: (r) => update({ run: r.jobId }) }); };
  const failure = start.error instanceof ApiError ? start.error : null;
  const retry = failure?.code === 'RESTORE_OVER_QUOTA' ? { label: 'bkr_force' as const, extra: { force: true as const } }
    : failure?.code === 'RESTORE_TARGET_MISMATCH' && failure.existingId ? { label: 'bkr_confirm_target' as const, extra: { confirmTarget: failure.existingId } } : null;
  const wholeFolder = 'folder' in selection ? browse.folders.find((f) => f.id === selection.folder)?.name : undefined;
  const kindName = t(KIND_NAMES[flow.kind ?? 'mail']);
  const rows: Array<{ label: TranslationKey; value: string; strong?: boolean }> = [
    { label: 'bkr_sum_backup', value: fill(t('bkr_sum_backup_of'), { date: fmt.date(browse.archive.createdAt), email: browse.owner.email ?? t('bkp_unknown') }) },
    {
      label: 'bkr_sum_what',
      value: [
        ...('all' in selection ? [fill(t('bkr_sel_all'), { kind: kindName })] : wholeFolder ? [fill(t('bkr_sel_folder'), { name: wholeFolder })] : []),
        fill(t('bkr_sum_messages'), { kind: kindName, n: size.count ?? '…', size: fmt.bytes(size.bytes) }),
      ].join(' · '),
    },
    { label: 'bkr_sum_mailbox', value: address ?? t('bkp_unknown'), strong: other },
    ...(flow.kind ? [] : [{ label: 'bkr_sum_folder' as const, value: target === 'original' ? t('bkr_sum_original') : browse.restoreFolder }]),
  ];

  return (
    <div className="max-w-3xl space-y-4">
      <dl className="divide-y divide-line rounded border border-line text-sm">
        {rows.map((r) => (
          <div key={r.label} className="grid gap-1 px-3 py-2 sm:grid-cols-[10rem_minmax(0,1fr)]">
            <dt className="text-fg-muted">{t(r.label)}</dt>
            <dd className={`break-words tabular-nums text-fg ${r.strong ? 'font-bold' : ''}`}>{r.value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-sm text-fg-muted">{t('bkr_sum_hint')}{flow.kind && ` ${t('bkr_sum_hint_changed')}`}</p>
      {isError && !data && <LoadError onRetry={() => void refetch()} />}
      {start.isError && (
        <Notice tone={retry ? 'warn' : 'error'} action={retry && <button type="button" className="btn-secondary" onClick={() => send({ ...confirmed, ...retry.extra })}>{t(retry.label)}</button>}>
          {errorText(start.error, { owner: browse.owner.email, target: address })}
        </Notice>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" disabled={start.isPending} onClick={onBack}>{t('bkr_back')}</button>
        {/* another mailbox is never written to before its address is on the screen */}
        <button type="button" className={ACTION_BTN} disabled={start.isPending || (other && !address)} onClick={() => send(confirmed)}>
          {start.isPending ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RotateCcw size={14} aria-hidden="true" />}
          {t(start.isPending ? 'arx_bk_starting' : 'arx_bk_restore_start')}
        </button>
      </div>
    </div>
  );
}

// ─── Progress and result ────────────────────────────────────────────────────

function RunView({ jobId, update }: { jobId: string; update: UpdateFlow }) {
  const t = useT();
  const jobs = useJobs();
  const job = jobs.data?.find((j) => j.id === jobId);
  const runs = useRuns(job ? job.createdAt.slice(0, 10) : null); // restores are listed on their day only
  const run = runs.data?.pages.flatMap((p) => p.items).find((r) => r.id === jobId);
  const failed = (jobs.isError && !jobs.data) || (runs.isError && !runs.data);
  const missing = !run && !jobs.isFetching && !runs.isFetching;
  return (
    <div className="max-w-3xl space-y-4">
      <div role="status">
        {run ? <><p className="mb-2 text-sm font-medium text-fg">{run.userEmail}</p><ResultCell run={run} job={job} busy={false} /></>
          : failed ? null : missing ? <p className="text-sm text-fg-muted">{t('bkr_run_missing')}</p> : <p className="text-sm text-fg-muted">{t('bkp_loading')}</p>}
      </div>
      {!run && failed && <LoadError onRetry={() => { void jobs.refetch(); void runs.refetch(); }} />}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" onClick={() => update({ run: null, step: 3, selection: null, target: null, to: null }, 'push')}>{t('bkr_run_more')}</button>
        <button type="button" className="btn-secondary" onClick={() => update(NEW_FLOW, 'push')}>{t('bkr_run_new')}</button>
      </div>
    </div>
  );
}
