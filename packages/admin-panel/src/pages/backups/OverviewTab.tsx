import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Loader2, Minus } from 'lucide-react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/useT.js';
import { fmtNum } from '../../lib/format.js';
import {
  calendarKeyTarget, cronIntervalDays, fill, healthReasonKey, monthWeeks, scopeKey, shiftMonth, utcToday,
  HEALTH_LABELS, RESULT_LABELS, type SuggestionKind, type BackupOverview, type BackupRun, type CalendarDay, type HealthReason,
} from '../../lib/backupOverview.js';
import { dailyCopies } from '../../lib/backupImport.js';
import { useImportState } from './ImportSection.js';
import { ScheduleEditor } from './ScheduleEditor.js';
import { BACKUPS_KEY, LoadError, Notice, StateText, ToneIcon, TONE_BOX, TONE_TEXT, useFmt, useSchedules, openSettingsTab, scheduleCardId, type Fmt } from './shared.js';

const LINK = 'underline hover:no-underline';

export function useOverview(month: string) {
  return useQuery<BackupOverview>({
    queryKey: [BACKUPS_KEY, 'overview', month],
    queryFn: () => api.get<BackupOverview>(`/admin/backups/overview?month=${month}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
}

export function OverviewTab(props: {
  /** Newest runs (first page): the running one is not part of the overview. */
  runs: readonly BackupRun[];
  canManage: boolean;
  onDay: (day: string) => void;
  onAllRuns: () => void;
  onMailboxes: (show: 'none' | 'failed' | null) => void;
  onSettings: (() => void) | null;
}) {
  const t = useT();
  const fmt = useFmt();
  const [month, setMonth] = useState(() => utcToday().slice(0, 7));
  const { data, isError, refetch } = useOverview(month);
  const [creating, setCreating] = useState<SuggestionKind | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const running = props.runs.find((r) => r.result === 'running');
  // schedules and the import belong to the operation of the server, like the settings
  const { data: loaded } = useSchedules(props.onSettings !== null);
  const schedules = loaded ?? [];
  const { data: imports } = useImportState(props.onSettings !== null);
  const importing = imports?.run?.status === 'RUNNING' ? imports.run : null;
  const copies = dailyCopies(schedules, cronIntervalDays);

  if (!data) {
    return isError ? <LoadError onRetry={() => void refetch()} />
      : <p role="status" className="flex items-center gap-2 py-8 text-sm text-fg-muted"><Loader2 size={16} className="animate-spin" aria-hidden="true" />{t('bkp_loading')}</p>;
  }

  const reasonText = (r: HealthReason): string => fill(t(healthReasonKey(r)), {
    name: r.scheduleName ?? '—', date: fmt.date(r.lastFullBackupAt ?? null), count: r.count ?? 0, size: fmt.bytes(r.freeBytes ?? null),
    missing: fmt.bytes(r.missingBytes ?? null), copyDate: fmt.date(r.lastCopyAt ?? null),
  });
  const reasonAction = (r: HealthReason): ReactNode => {
    if (r.code === 'mailboxes-without-backup') return <button type="button" className={LINK} onClick={() => props.onMailboxes('none')}>{t('bkp_show_mailboxes')}</button>;
    if (r.code === 'no-full-schedule' || r.code === 'no-system-schedule') {
      // the editor reads the schedules once: the suggestion needs them
      if (props.canManage) return <button type="button" className={LINK} disabled={!loaded} onClick={() => setCreating(r.code === 'no-full-schedule' ? 'full' : 'system')}>{t('bsc_create')}</button>;
    } else if (r.code.startsWith('last-run') || r.code === 'full-backup-stale') {
      return <button type="button" className={LINK} onClick={props.onAllRuns}>{t('bkp_show_runs')}</button>;
    } else if (r.code.startsWith('store-check') || r.code === 'store-verify-failed' || r.code.startsWith('store-gc')) {
      return null; // nothing in the settings helps
    }
    return props.onSettings && <button type="button" className={LINK} onClick={props.onSettings}>{t('bkp_open_settings')}</button>;
  };

  const { health, mailboxes, storage, lastRun, nextRunAt, failedRuns } = data;
  const state = HEALTH_LABELS[health.state];
  const { store } = storage;
  return (
    <div className="space-y-6">
      <section aria-label={t(state.key)} className={`rounded-lg border px-4 py-3 text-sm ${TONE_BOX[state.tone]}`}>
        <p role="status" className="flex flex-wrap items-center gap-2">
          <ToneIcon tone={state.tone} size={18} />
          <strong className="font-semibold">{t(state.key)}</strong>
          {health.lastFullBackupAt && <span>· {fill(t('bkp_health_last_full'), { date: fmt.date(health.lastFullBackupAt) })}</span>}
        </p>
        {health.reasons.length > 0 && (
          <ul className="mt-2 space-y-1">
            {health.reasons.map((r) => (
              <li key={`${r.code}-${r.scheduleId ?? ''}`} className="flex flex-wrap gap-x-3">
                <span>{reasonText(r)}</span>{reasonAction(r)}
              </li>
            ))}
          </ul>
        )}
        {running && (
          <p className="mt-2 flex items-center gap-2">
            <ToneIcon tone="info" />
            {fill(t('bkp_health_running'), { what: t(scopeKey(running.scope)), date: fmt.date(running.createdAt) })} · {running.progress} %
          </p>
        )}
        {importing && (
          <p className="mt-2 flex items-center gap-2">
            <ToneIcon tone="info" />
            {fill(t('bki_running'), { done: importing.done, total: importing.total, size: fmt.bytes(importing.bytesFreed) })}
          </p>
        )}
      </section>
      {created && props.onSettings && (
        <Notice tone="info" action={<button type="button" className={LINK} onClick={() => { props.onSettings!(); openSettingsTab('retention', scheduleCardId(created)); }}>{t('bsc_ret_set')}</button>}>
          {t('bsc_ret_created')}
        </Notice>
      )}
      {copies.length > 0 && (
        <Notice tone="info" action={props.onSettings && <button type="button" className={LINK} onClick={props.onSettings}>{t('bkp_open_settings')}</button>}>
          {fill(t('bkp_daily_copies'), { names: copies.map((s) => s.name).join(', ') })}
        </Notice>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card title={t('bkp_card_mailboxes')} value={`${mailboxes.protected} / ${mailboxes.total}`}
          sub={fill(t('bkp_card_coverage'), { percent: mailboxes.total ? Math.floor((mailboxes.protected / mailboxes.total) * 100) : 0 })}
          action={{ label: t('bkp_show_mailboxes'), onClick: () => props.onMailboxes(mailboxes.protected < mailboxes.total ? 'none' : null) }} />
        <Card title={t('bkp_card_storage')} value={fmt.bytes(storage.bytes)}
          sub={<>
            <span className="block">{fill(t('bkp_card_storage_runs'), { n: storage.runs })}</span>
            {storage.budgetBytes !== null && <span className="block">{fill(t('bkp_card_budget'), { size: fmt.bytes(storage.budgetBytes) })}</span>}
            {storage.copyBytes > 0 && <span className="block">{fill(t('bkp_card_copy'), { size: fmt.bytes(storage.copyBytes) })}</span>}
            {store && store.bytes !== null && <span className="block">{fill(t('bkp_card_store'), { size: fmt.bytes(store.bytes), factor: fmtNum(store.dedupFactor ?? 1) })}</span>}
            {store?.lastCheckAt && <span className="block">{fill(t(store.checkFailed ? 'bkp_card_store_check_failed' : 'bkp_card_store_check'), { date: fmt.date(store.lastCheckAt) })}</span>}
            {store?.lastGc && <span className="block">{fill(t(store.lastGc.status === 'COMPLETED' ? 'bkp_card_store_gc' : 'bkp_card_store_gc_failed'), { date: fmt.date(store.lastGc.at), size: fmt.bytes(store.lastGc.deletedBytes) })}</span>}
          </>} />
        <Card title={t('bkp_card_last')}
          value={lastRun ? <span className="text-base"><StateText label={RESULT_LABELS[lastRun.result]} /></span> : t('bkp_card_last_none')}
          sub={<>
            {lastRun && <span className="block">{t(scopeKey(lastRun.scope))} · {fmt.date(lastRun.at)}</span>}
            <span className="block">{nextRunAt ? fill(t('bkp_card_next'), { date: fmt.date(nextRunAt) }) : t('bkp_card_next_none')}</span>
          </>}
          {...(lastRun ? { action: { label: t('bkp_show_runs'), onClick: () => props.onDay(lastRun.at.slice(0, 10)) } } : {})} />
        <Card title={t('bkp_card_failed')} value={failedRuns.failed}
          sub={fill(t('bkp_card_failed_sub'), { days: failedRuns.days, partial: failedRuns.partial })}
          {...(failedRuns.failed + failedRuns.partial > 0 ? { action: { label: t('bkp_show_mailboxes'), onClick: () => props.onMailboxes('failed') } } : {})} />
      </div>

      <Calendar month={month} onMonth={setMonth} fmt={fmt} onDay={props.onDay}
        days={data.calendar.month === month ? data.calendar.days : null} />
      <button type="button" className="btn-secondary" onClick={props.onAllRuns}>{t('bkp_all_runs')}</button>
      {creating && <ScheduleEditor initial={null} prefill={creating} onClose={() => setCreating(null)} onCreated={setCreated} />}
    </div>
  );
}

function Card({ title, value, sub, action }: { title: string; value: ReactNode; sub: ReactNode; action?: { label: string; onClick: () => void } }) {
  return (
    <section className="card flex flex-col gap-1" aria-label={title}>
      <h2 className="text-sm text-fg-muted">{title}</h2>
      <p className="text-2xl font-semibold tabular-nums text-fg">{value}</p>
      <div className="text-sm text-fg-muted">{sub}</div>
      {action && <button type="button" className={`mt-auto self-start pt-1 text-sm text-accent-fg ${LINK}`} onClick={action.onClick}>{action.label}</button>}
    </section>
  );
}

/** Month grid (role grid, one tab stop, arrow keys); a day opens its runs. */
function Calendar({ month, onMonth, days, onDay, fmt }: {
  month: string; onMonth: (m: string) => void; /** null = still loading */ days: readonly CalendarDay[] | null; onDay: (day: string) => void; fmt: Fmt;
}) {
  const t = useT();
  const today = utcToday();
  const [active, setActive] = useState(today);
  const gridRef = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  // the one tab stop: the active day, or the 1st when another month is shown
  const stop = active.startsWith(month) ? active : `${month}-01`;
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    gridRef.current?.querySelector<HTMLElement>(`[data-day="${active}"]`)?.focus();
  }, [active, month]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const day = (e.target as HTMLElement).dataset['day'];
    const next = day ? calendarKeyTarget(day, e.key, today) : null;
    if (!next) return;
    e.preventDefault();
    if (next === day) return;
    moveFocus.current = true;
    setActive(next);
    if (!next.startsWith(month)) onMonth(next.slice(0, 7));
  };
  const byDay = new Map(days?.map((d) => [d.date, d]));

  return (
    <section className="card" aria-labelledby="bk-cal-title">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="bk-cal-title" aria-live="polite" className="text-base font-semibold text-fg">{fill(t('bkp_cal_title'), { month: fmt.month(month) })}</h2>
          <p className="text-sm text-fg-muted">{t('bkp_cal_utc')}</p>
        </div>
        <div className="flex gap-1">
          <button type="button" className="btn-icon p-2" aria-label={t('bkp_cal_prev')} onClick={() => onMonth(shiftMonth(month, -1))}><ChevronLeft size={18} aria-hidden="true" /></button>
          <button type="button" className="btn-icon p-2 disabled:opacity-40" aria-label={t('bkp_cal_next')} disabled={month >= today.slice(0, 7)} onClick={() => onMonth(shiftMonth(month, 1))}><ChevronRight size={18} aria-hidden="true" /></button>
        </div>
      </div>
      <div role="grid" aria-busy={!days} aria-labelledby="bk-cal-title" ref={gridRef} onKeyDown={onKey}>
        <div role="row" className="grid grid-cols-7 gap-1 pb-1">
          {(['arx_bk_wd_1', 'arx_bk_wd_2', 'arx_bk_wd_3', 'arx_bk_wd_4', 'arx_bk_wd_5', 'arx_bk_wd_6', 'arx_bk_wd_0'] as const).map((k) => (
            <div key={k} role="columnheader" aria-label={t(k)} className="px-1 text-xs font-medium text-fg-muted">{t(k).slice(0, 2)}</div>
          ))}
        </div>
        {monthWeeks(month).map((week, w) => (
          <div key={w} role="row" className="grid grid-cols-7 gap-1 pb-1">
            {week.map((day, i) => (
              <div key={day ?? i} role="gridcell" {...(day === today ? { 'aria-current': 'date' as const } : {})}>
                {day && <DayButton day={day} info={byDay.get(day)} loading={!days} future={day > today} today={day === today} tabStop={day === stop} fmt={fmt}
                  onOpen={() => { setActive(day); onDay(day); }} />}
              </div>
            ))}
          </div>
        ))}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {(['ok', 'partial', 'failed'] as const).map((r) => <li key={r}><StateText label={RESULT_LABELS[r]} /></li>)}
        <li className="inline-flex items-center gap-1.5 text-fg-muted"><Minus size={14} aria-hidden="true" />{t('bkp_cal_none')}</li>
      </ul>
    </section>
  );
}

function DayButton({ day, info, loading, future, today, tabStop, fmt, onOpen }: {
  day: string; info: CalendarDay | undefined; loading: boolean; future: boolean; today: boolean; tabStop: boolean; fmt: Fmt; onOpen: () => void;
}) {
  const t = useT();
  const state = info ? RESULT_LABELS[info.result] : null;
  const text = state ? t(state.key) : loading ? t('bkp_loading') : t('bkp_cal_none');
  return (
    <button type="button" data-day={day} tabIndex={tabStop ? 0 : -1} disabled={future} onClick={onOpen}
      aria-label={fill(t('bkp_cal_day'), { date: fmt.day(day), result: text, runs: info?.runs ?? 0 })}
      className={`flex min-h-[3rem] w-full flex-col items-start gap-0.5 rounded border px-1.5 py-1 text-left text-xs ${
        today ? 'border-accent-fg' : 'border-line'} ${future ? 'opacity-40' : 'hover:bg-surface-2 active:bg-surface-3'}`}>
      <span className="font-medium tabular-nums text-fg">{Number(day.slice(8))}</span>
      {!future && !loading && (
        <span className={`inline-flex max-w-full items-center gap-1 ${state ? TONE_TEXT[state.tone] : 'text-fg-subtle'}`}>
          {state ? <ToneIcon tone={state.tone} size={13} /> : <Minus size={13} className="shrink-0" aria-hidden="true" />}
          <span className="hidden truncate lg:inline">{text}</span>
        </span>
      )}
    </button>
  );
}
