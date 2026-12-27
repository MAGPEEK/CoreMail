/** One schedule of the settings tab "Zeitpläne": what, when, how long and how the last run went. */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Clock, PauseCircle, Pencil, Play, Trash2 } from 'lucide-react';
import { api } from '../../api/client.js';
import { Can } from '../../components/Can.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { useLanguageStore } from '../../store/language.js';
import { formatLabel } from '../../lib/backupRestore.js';
import { isSwitchable, switchFigures } from '../../lib/backupImport.js';
import {
  dayOffset, fill, nextRun, parseCadence, scheduleStatusLabel, KEEP_FIELDS, KEEP_REASON_KEYS, RESULT_LABELS,
  type BackupRun, type KeepField, type KeepReason, type RetentionPreview,
} from '../../lib/backupOverview.js';
import { BACKUPS_KEY, ToneIcon, TONE_BOX, useFmt, type BackupSchedule, type UserItem } from './shared.js';

/** Weekday texts, index 0 = Sunday like cron; shown Monday first. */
export const WEEKDAYS: TranslationKey[] = ['arx_bk_wd_0', 'arx_bk_wd_1', 'arx_bk_wd_2', 'arx_bk_wd_3', 'arx_bk_wd_4', 'arx_bk_wd_5', 'arx_bk_wd_6'];
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

const KEEP_REASON_OF: Record<KeepField, KeepReason> = { keepLast: 'last', keepDaily: 'daily', keepWeekly: 'weekly', keepMonthly: 'monthly', keepYearly: 'yearly' };
const DAY_KEYS: Record<number, TranslationKey> = { [-1]: 'bsc_yesterday', 0: 'bsc_today', 1: 'bsc_tomorrow' };
const HOUR_MS = 3_600_000;

interface Props {
  schedule: BackupSchedule;
  users: UserItem[];
  now: Date;
  runBusy: boolean;
  removeBusy: boolean;
  switchBusy: boolean;
  onRun: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onSwitch: () => void;
  /** Opens the tab "Aufbewahrung" at this schedule. */
  onRetention: () => void;
}

export function ScheduleCard({ schedule: s, users, now, runBusy, removeBusy, switchBusy, onRun, onEdit, onDelete, onSwitch, onRetention }: Props) {
  const t = useT();
  const format = s.secondCopy ? t('bkp_fmt_copy') : s.format === 'snapshot' ? t('bkp_fmt_snapshot') : null;
  const what = s.scope === 'full' ? t('arx_bk_scope_full') : s.scope === 'system' ? t('arx_bk_scope_system')
    : t('arx_bk_scope_user').replace('{email}', users.find((u) => u.id === s.targetUserId)?.email ?? s.targetUserId ?? '—');
  const rules = [
    ...(s.retentionDays ? [fill(t('bkp_rules_short'), { days: s.retentionDays })] : []),
    ...KEEP_FIELDS.filter((k) => s[k]).map((k) => `${s[k]} ${t(KEEP_REASON_KEYS[KEEP_REASON_OF[k]])}`),
  ];
  const button = (label: string, icon: typeof Play, onClick: () => void, disabled = false, tone = '') => {
    const Icon = icon;
    return (
      <button type="button" className={`btn-secondary ${tone}`} disabled={disabled} onClick={onClick} aria-label={`${label}: ${s.name}`}>
        <Icon size={14} aria-hidden="true" />{label}
      </button>
    );
  };

  return (
    <li className="card space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h4 className="break-words text-base font-medium text-fg">{s.name}</h4>
          <span className={`gap-1 rounded-full ${s.enabled ? 'badge-green' : 'badge-gray'}`}>
            {s.enabled ? <CheckCircle2 size={14} aria-hidden="true" /> : <PauseCircle size={14} aria-hidden="true" />}{t(s.enabled ? 'arx_active' : 'bsc_paused')}
          </span>
        </div>
        <Can area="servers" access="write" mode="hide">
          <div className="flex flex-wrap gap-2">
            {button(t('arx_bk_run_now'), Play, onRun, runBusy)}
            {button(t('action_edit'), Pencil, onEdit)}
            {button(t('action_delete'), Trash2, onDelete, removeBusy, 'text-danger-fg')}
          </div>
        </Can>
      </div>

      <p className="text-fg-muted">
        {what} · {format ?? (s.scope === 'system' ? t('bsc_full_copy') : fill(t('bkp_fmt_full_copy'), { format: formatLabel(s.format, '') }))}
      </p>

      <CadenceRow schedule={s} now={now} />

      <dl className="grid grid-cols-1 gap-y-3 divide-line border-t border-line pt-3 sm:grid-cols-3 sm:divide-x">
        <div className="sm:pr-4">
          <dt className="text-xs text-fg-muted">{t('bkp_col_keep')}</dt>
          <dd className="text-fg">{s.secondCopy ? t('bkp_copy_keep') : rules.join(' · ') || t('bsc_unlimited')}{' '}
            <button type="button" className="text-accent-fg underline hover:no-underline" onClick={onRetention} aria-label={`${t('bsc_ret_change')}: ${s.name}`}>{t('bsc_ret_change')}</button>
          </dd>
        </div>
        <div className="sm:px-4">
          <dt className="text-xs text-fg-muted">{t('bsc_type')}</dt>
          <dd className="text-fg">{format ?? (s.scope === 'system' ? t('bsc_type_db') : fill(t('bsc_type_full'), { format: formatLabel(s.format, '') }))}</dd>
        </div>
        <div className="min-w-0 sm:pl-4">
          <dt className="text-xs text-fg-muted">{t('arx_rt_last_run')}</dt>
          <dd><LastRun schedule={s} now={now} runBusy={runBusy} onRetry={onRun} /></dd>
        </div>
      </dl>

      {isSwitchable(s) && <SwitchOffer schedule={s} busy={switchBusy} onSwitch={onSwitch} />}
    </li>
  );
}

/** `Heute` / `Morgen` / `Gestern`, else the date. `utc`: the zone the time next to it is shown in. */
function useDayName(): (at: Date, now: Date, utc: boolean) => string {
  const t = useT();
  const locale = useLanguageStore((s) => s.lang) === 'de' ? 'de-DE' : 'en-GB';
  return (at, now, utc) => {
    const date = at.toLocaleDateString(locale, { day: '2-digit', month: '2-digit', year: 'numeric', ...(utc ? { timeZone: 'UTC' } : {}) });
    const key = DAY_KEYS[dayOffset(at, now, utc)];
    if (!key) return date;
    return utc ? t(key) : `${t(key)}, ${date}`;
  };
}

const clock = (hour: number, minute: number): string => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

function CadenceRow({ schedule, now }: { schedule: BackupSchedule; now: Date }) {
  const t = useT();
  const dayName = useDayName();
  const c = parseCadence(schedule.cron);
  const short = (d: number) => t(WEEKDAYS[d]!).slice(0, 2);
  const runsOn = c.kind === 'weekly' ? c.weekdays : c.kind === 'daily' || c.kind === 'hourly' ? WEEK_ORDER : null;
  const vars = { time: clock(c.hour, c.minute), minute: c.minute, day: c.day, days: c.weekdays.map(short).join(', ') };
  const next = schedule.enabled ? nextRun(schedule.cron, now) : null;
  const wait = next ? next.getTime() - now.getTime() : 0;
  const minutes = Math.ceil(wait / 60_000);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <Clock size={14} className="shrink-0 text-fg-muted" aria-hidden="true" />
        <span className="text-fg-muted">{t('bsc_schedule')}</span>
        {c.kind === 'custom' ? <code className="font-mono text-fg">{schedule.cron}</code> : <span className="text-fg">{fill(t(`bsc_cad_${c.kind}`), vars)}</span>}
      </span>
      {runsOn && (
        <span role="img" aria-label={fill(t('bsc_runs_on'), { days: WEEK_ORDER.filter((d) => runsOn.includes(d)).map((d) => t(WEEKDAYS[d]!)).join(', ') })} className="inline-flex gap-1">
          {WEEK_ORDER.map((d) => (
            <span key={d} className={`inline-flex h-6 w-7 items-center justify-center rounded border text-xs ${
              runsOn.includes(d) ? 'border-accent-fg font-semibold text-accent-fg' : 'border-line text-fg-muted'}`}>{short(d)}</span>
          ))}
        </span>
      )}
      {c.kind === 'monthly' && <span className="rounded border border-accent-fg px-2 py-0.5 text-xs font-semibold text-accent-fg">{fill(t('bsc_month_day'), vars)}</span>}
      {next && (
        <span className="ml-auto rounded bg-surface-2 px-3 py-1.5 text-fg-muted">
          {t('bsc_next')}{' '}
          <span className="font-medium tabular-nums text-fg">
            {fill(t('bsc_next_at'), { day: dayName(next, now, true), time: clock(next.getUTCHours(), next.getUTCMinutes()) })}
          </span>{' '}
          ({wait < 48 * HOUR_MS ? fill(t('bsc_in_hours'), { h: Math.floor(minutes / 60), mm: String(minutes % 60).padStart(2, '0') })
            : fill(t('bsc_in_days'), { n: Math.floor(wait / (24 * HOUR_MS)) })})
        </span>
      )}
    </div>
  );
}

function LastRun({ schedule: s, now, runBusy, onRetry }: { schedule: BackupSchedule; now: Date; runBusy: boolean; onRetry: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const dayName = useDayName();
  const [open, setOpen] = useState(false);
  // size and error message are only in the run, not in the schedule
  const { data } = useQuery<{ items: BackupRun[] }>({
    queryKey: [BACKUPS_KEY, 'schedule-runs', s.id],
    queryFn: () => api.get<{ items: BackupRun[] }>(`/admin/backups/runs?scheduleId=${s.id}`),
    enabled: !!s.lastJobId, meta: { silentError: true },
    refetchInterval: (q) => (q.state.data?.items.some((r) => r.result === 'running') ? 3_000 : false),
  });
  if (!s.lastStatus && !s.lastRunAt) return <span className="text-fg-muted">{t('bkp_sched_never')}</span>;

  const found = data?.items.find((r) => r.id === s.lastJobId);
  const running = s.lastStatus === 'RUNNING';
  const label = running && found ? RESULT_LABELS[found.result] : scheduleStatusLabel(s.lastStatus);
  // a start that failed leaves the older job id: only a run with the same result belongs to this state
  const run = found && RESULT_LABELS[found.result].key === label.key ? found : undefined;
  const at = running ? run?.completedAt ?? run?.createdAt ?? null : s.lastRunAt;
  const failed = label.key === 'bkp_result_failed';
  const size = run && run.archives > 0 && !run.expired
    ? fill(t(run.archives === 1 ? 'bsc_archive_one' : 'bsc_archives'), { size: fmt.bytes(run.sizeBytes), n: run.archives }) : null;
  const time = at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
  return (
    <div className="space-y-1">
      {at && <span className="mr-2 tabular-nums text-fg">{fill(t('bsc_last_at'), { day: dayName(new Date(at), now, false), time })}</span>}
      <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_BOX[label.tone === 'info' ? 'muted' : label.tone]}`}>
        <ToneIcon tone={label.tone} />
        {t(label.key === 'bkp_result_partial' ? 'bsc_partial' : label.key)}{size && ` (${size})`}
      </span>
      {failed && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="text-accent-fg underline hover:no-underline" aria-expanded={open} onClick={() => setOpen(!open)}>
              {t(open ? 'bsc_error_hide' : 'bsc_error_show')}
            </button>
            <Can area="servers" access="write" mode="hide">
              <button type="button" className="btn-secondary text-xs" disabled={runBusy} onClick={onRetry} aria-label={`${t('bkp_retry')}: ${s.name}`}>{t('bkp_retry')}</button>
            </Can>
          </div>
          {open && <p className="break-words rounded bg-surface-2 px-3 py-2 text-fg">{run?.errorMsg || t('bsc_error_none')}</p>}
        </div>
      )}
    </div>
  );
}

/** A schedule that writes a complete copy every time: what it uses and the button to change it. */
function SwitchOffer({ schedule, busy, onSwitch }: { schedule: BackupSchedule; busy: boolean; onSwitch: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const { data } = useQuery<RetentionPreview>({
    queryKey: [BACKUPS_KEY, 'retention-preview', schedule.id], queryFn: () => api.post<RetentionPreview>(`/admin/backups/schedules/${schedule.id}/retention-preview`, {}),
    staleTime: 5 * 60_000, meta: { silentError: true },
  });
  const figures = data ? switchFigures(data) : null;
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3">
      <Can area="servers" access="write" mode="hide">
        <button type="button" className="btn-secondary" disabled={busy} onClick={onSwitch} aria-label={`${t('bkp_switch')}: ${schedule.name}`}>{t('bkp_switch')}</button>
      </Can>
      <p className="min-w-[16rem] flex-1 text-fg-muted">
        {figures ? fill(t('bkp_switch_saving'), { n: figures.n, total: fmt.bytes(figures.total), one: fmt.bytes(figures.one) }) : t('bkp_switch_hint')}
      </p>
    </div>
  );
}
