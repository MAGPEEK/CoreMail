import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Info, Loader2 } from 'lucide-react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/useT.js';
import { useLanguageStore } from '../../store/language.js';
import {
  calendarKeyTarget, cronIntervalDays, fill, healthReasonKey, monthWeeks, relativeDay, scopeKey, shiftMonth, storeCareIssues, utcToday,
  RESULT_LABELS, settingsTabOfReason, type SettingsTab, type SuggestionKind, type Tone as ToneName, type BackupOverview, type BackupRun, type CalendarDay, type HealthReason,
} from '../../lib/backupOverview.js';
import { dailyCopies } from '../../lib/backupImport.js';
import { useImportState } from './ImportSection.js';
import { BACKUPS_KEY, LoadError, StateText, ToneIcon, TONE_TEXT, useFmt, useSchedules, type Fmt } from './shared.js';

const DAY_KEYS = { today: 'bsc_today', tomorrow: 'bsc_tomorrow', yesterday: 'bsc_yesterday' } as const;
const LINK = 'rounded text-accent-fg underline underline-offset-4 hover:no-underline';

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
  /** Opens a tab of the settings, `create`: with the editor for a new schedule of that kind. */
  onSettings: ((tab: SettingsTab, create?: SuggestionKind) => void) | null;
}) {
  const t = useT();
  const fmt = useFmt();
  const lang = useLanguageStore((s) => s.lang);
  const [month, setMonth] = useState(() => utcToday().slice(0, 7));
  const { data, isError, refetch } = useOverview(month);
  const running = props.runs.find((r) => r.result === 'running');
  // schedules and the import belong to the operation of the server, like the settings
  const { data: schedules = [] } = useSchedules(props.onSettings !== null);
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
  const button = (label: string, onClick: () => void) => <button type="button" className="btn-secondary shrink-0 text-sm" onClick={onClick}>{label}</button>;
  const reasonAction = (r: HealthReason): ReactNode => {
    if (r.code === 'mailboxes-without-backup') return button(t('bkp_show_mailboxes'), () => props.onMailboxes('none'));
    if (r.code === 'no-full-schedule' || r.code === 'no-system-schedule') {
      if (props.canManage && props.onSettings) return button(t('bsc_create'), () => props.onSettings!('schedules', r.code === 'no-full-schedule' ? 'full' : 'system'));
    } else if (r.code.startsWith('last-run') || r.code === 'full-backup-stale') {
      return button(t('bkp_show_runs'), props.onAllRuns);
    } else if (r.code.startsWith('store-check') || r.code === 'store-verify-failed' || r.code.startsWith('store-gc')) {
      return null; // nothing in the settings helps
    }
    return props.onSettings && button(t('bkp_open_settings'), () => props.onSettings!(settingsTabOfReason(r.code)));
  };

  const { health, mailboxes, storage, lastRun, nextRunAt, failedRuns } = data;
  const { store, budgetBytes } = storage;
  const care = storeCareIssues(store, health.reasons);
  const allFine = !isError && health.reasons.length === 0 && care.length === 0 && failedRuns.failed + failedRuns.partial === 0;
  const when = (iso: string): string => {
    const at = new Date(iso);
    const day = relativeDay(at);
    if (!day) return fmt.date(iso);
    return fill(t('bkp_day_at'), { day: t(DAY_KEYS[day]), time: at.toLocaleTimeString(lang === 'de' ? 'de-DE' : 'en-GB', { hour: '2-digit', minute: '2-digit' }) });
  };
  const used = fmt.bytes(storage.bytes);
  const total = budgetBytes === null ? null : fmt.bytes(budgetBytes);
  // "3,3 von 15 GB": the unit once when both have the same
  const [usedNumber = used, usedUnit] = used.split(' ');
  const usedShort = total && total.split(' ')[1] === usedUnit ? usedNumber : used;
  const storageValue = total ? fill(t('bkp_fact_of'), { n: usedShort, total }) : used;

  return (
    <div className="space-y-6">
      {isError && <LoadError onRetry={() => void refetch()} />}
      <section aria-label={t('bkp_tab_overview')} className="card space-y-3 text-sm">
        <div role="status" className="space-y-2">
          {allFine && <Row icon={<Tone tone="ok" />}><span className="font-medium">{t('bkp_health_ok')}</span></Row>}
          {health.reasons.map((r) => (
            <Row key={`${r.code}-${r.scheduleId ?? ''}`} icon={<Tone tone={r.level === 'error' ? 'error' : 'warn'} />} action={reasonAction(r)}>
              <span className="font-medium">{reasonText(r)}</span>
            </Row>
          ))}
          {care.map((c) => (
            <Row key={c} icon={<Tone tone="warn" />}>
              <span className="font-medium">
                {fill(t(c === 'check' ? 'bkp_care_check_failed' : 'bkp_care_gc_failed'), { date: fmt.date((c === 'check' ? store?.lastCheckAt : store?.lastGc?.at) ?? null) })}
              </span>
            </Row>
          ))}
        </div>
        {failedRuns.failed + failedRuns.partial > 0 && (
          <Row icon={<Tone tone={failedRuns.failed > 0 ? 'error' : 'warn'} />} action={button(t('bkp_show_mailboxes'), () => props.onMailboxes('failed'))}>
            {fill(t('bkp_failed_runs'), { days: failedRuns.days, failed: failedRuns.failed, partial: failedRuns.partial })}
          </Row>
        )}
        {running && (
          <Row icon={<Tone tone="info" />}>
            {fill(t('bkp_health_running'), { what: t(scopeKey(running.scope)), date: fmt.date(running.createdAt) })} · {running.progress} %
          </Row>
        )}
        {importing && (
          <Row icon={<Tone tone="info" />}>{fill(t('bki_running'), { done: importing.done, total: importing.total, size: fmt.bytes(importing.bytesFreed) })}</Row>
        )}
        {copies.length > 0 && (
          <Row icon={<Info size={16} aria-hidden="true" className="text-fg-muted" />}
            action={props.onSettings && button(t('bkp_open_settings'), () => props.onSettings!('schedules'))}>
            <span className="text-fg-muted">{fill(t('bkp_daily_copies'), { names: copies.map((s) => s.name).join(', ') })}</span>
          </Row>
        )}
        {/* the gaps over the line colour draw the hairlines at every number of columns */}
        <dl className="-mx-3 -mb-3 !mt-4 grid grid-cols-1 gap-px bg-line pt-px min-[400px]:grid-cols-2 lg:grid-cols-4">
          <Fact label={t('bkp_fact_last')}
            value={lastRun ? <button type="button" className={LINK} onClick={() => props.onDay(lastRun.at.slice(0, 10))}>{when(lastRun.at)}</button> : t('bkp_fact_none')}
            sub={lastRun && (lastRun.result === 'ok' ? t(RESULT_LABELS.ok.key) : <StateText label={RESULT_LABELS[lastRun.result]} />)} />
          <Fact label={t('bkp_fact_next')} value={nextRunAt ? when(nextRunAt) : t('bkp_fact_no_next')} />
          <Fact label={t('bkp_fact_mailboxes')}
            value={<button type="button" className={LINK} onClick={() => props.onMailboxes(mailboxes.protected < mailboxes.total ? 'none' : null)}>
              {fill(t('bkp_fact_of'), { n: mailboxes.protected, total: mailboxes.total })}
            </button>}
            sub={t('bkp_fact_protected')} />
          <Fact label={t('bkp_fact_storage')}
            value={props.onSettings ? <button type="button" className={LINK} onClick={() => props.onSettings!('storage')}>{storageValue}</button> : storageValue}
            sub={total && (
              <span role="img" aria-label={fill(t('bkp_fact_storage_bar'), { used, total })} className="mt-1 block h-1 overflow-hidden rounded bg-surface-3">
                <span className="block h-full bg-accent" style={{ width: `${Math.min(100, (storage.bytes / Math.max(1, budgetBytes!)) * 100)}%` }} />
              </span>
            )} />
        </dl>
      </section>

      <Calendar month={month} onMonth={setMonth} fmt={fmt} onDay={props.onDay} onAllRuns={props.onAllRuns}
        days={data.calendar.month === month ? data.calendar.days : null} />
    </div>
  );
}

function Tone({ tone }: { tone: ToneName }) {
  return <span className={TONE_TEXT[tone]}><ToneIcon tone={tone} size={16} /></span>;
}

function Row({ icon, action, children }: { icon: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <div className="flex min-w-[12rem] flex-1 items-start gap-2">
        <span className="mt-0.5 flex shrink-0">{icon}</span>
        <p className="min-w-0 break-words text-fg">{children}</p>
      </div>
      {action}
    </div>
  );
}

function Fact({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="bg-surface px-3 py-3">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="text-lg font-medium tabular-nums text-fg">{value}</dd>
      {sub && <dd className="text-fg-muted">{sub}</dd>}
    </div>
  );
}

/** Month grid (role grid, one tab stop, arrow keys); a day opens its runs. */
function Calendar({ month, onMonth, days, onDay, onAllRuns, fmt }: {
  month: string; onMonth: (m: string) => void; /** null = still loading */ days: readonly CalendarDay[] | null; onDay: (day: string) => void; onAllRuns: () => void; fmt: Fmt;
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
        <h2 id="bk-cal-title" aria-live="polite" className="text-base font-semibold text-fg">{fmt.month(month)}</h2>
        <div className="flex items-center gap-1">
          <button type="button" className={`mr-2 text-sm ${LINK}`} onClick={onAllRuns}>{t('bkp_runs_all')}</button>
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
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted">
        {([['ok', 'bkp_result_ok'], ['partial', 'bkp_cal_partial'], ['failed', 'bkp_result_failed']] as const).map(([r, key]) => (
          <li key={r} className="inline-flex items-center gap-1.5"><DayMark result={r} />{t(key)}</li>
        ))}
        <li>{t('bkp_cal_legend_none')}</li>
        <li>{t('bkp_cal_utc')}</li>
      </ul>
    </section>
  );
}

/** A dot for a good day; partial and failed differ by shape too. */
function DayMark({ result }: { result: CalendarDay['result'] }) {
  const { tone } = RESULT_LABELS[result];
  return (
    <span aria-hidden="true" className={`flex h-3 w-3 shrink-0 items-center justify-center ${TONE_TEXT[tone]}`}>
      {result === 'ok' ? <span className="h-2 w-2 rounded-full bg-current" /> : <ToneIcon tone={tone} size={12} />}
    </span>
  );
}

function DayButton({ day, info, loading, future, today, tabStop, fmt, onOpen }: {
  day: string; info: CalendarDay | undefined; loading: boolean; future: boolean; today: boolean; tabStop: boolean; fmt: Fmt; onOpen: () => void;
}) {
  const t = useT();
  const text = info ? t(RESULT_LABELS[info.result].key) : loading ? t('bkp_loading') : t('bkp_cal_none');
  const label = fill(t('bkp_cal_day'), { date: fmt.day(day), result: text, runs: info?.runs ?? 0 });
  return (
    <button type="button" data-day={day} tabIndex={tabStop ? 0 : -1} disabled={future} onClick={onOpen} aria-label={label} title={label}
      className={`flex h-10 w-full items-center justify-between gap-1 rounded border px-1 text-left text-xs sm:px-2 ${
        today ? 'border-accent-fg' : 'border-line'} ${future ? 'opacity-40' : 'hover:bg-surface-2 active:bg-surface-3'}`}>
      <span className="font-medium tabular-nums text-fg">{Number(day.slice(8))}</span>
      {info && !future && <DayMark result={info.result} />}
    </button>
  );
}
