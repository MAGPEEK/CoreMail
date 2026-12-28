/** One schedule of the settings tab "Zeitpläne": what, when, how the last run went, on or off. */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MoreHorizontal } from 'lucide-react';
import { api } from '../../api/client.js';
import { ActionMenu, type ActionItem } from '../../components/ActionMenu.js';
import { Can } from '../../components/Can.js';
import { Toggle } from '../../components/Toggle.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { isSwitchable } from '../../lib/backupImport.js';
import { browserZone, fill, hasSummerTime, scheduleStatusLabel, scheduleTime, waitText, RESULT_LABELS, type BackupRun } from '../../lib/backupOverview.js';
import { BACKUPS_KEY, StateText, useFmt, type BackupSchedule, type UserItem } from './shared.js';

/** Weekday texts, index 0 = Sunday like cron; shown Monday first. */
export const WEEKDAYS: TranslationKey[] = ['arx_bk_wd_0', 'arx_bk_wd_1', 'arx_bk_wd_2', 'arx_bk_wd_3', 'arx_bk_wd_4', 'arx_bk_wd_5', 'arx_bk_wd_6'];
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

const ROW = 'grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-3 px-4 py-3 text-sm md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_7rem]';
/** Below md the time and the last run move under the name and the switch. */
const CELL = 'order-1 col-span-2 min-w-0 md:order-none md:col-span-1';

interface Props {
  schedule: BackupSchedule;
  users: UserItem[];
  now: Date;
  busy: boolean;
  onToggle: () => void;
  onRun: () => void;
  onEdit: () => void;
  onDelete: () => void;
  /** To incremental backups. */
  onSwitch: () => void;
  /** Stores the time in the zone of the browser instead of UTC. */
  onLocalTime: (time: { cron: string; timeZone: string }) => void;
  /** Opens the tab "Aufbewahrung" at this schedule. */
  onRetention: () => void;
}

export function ScheduleRow({ schedule: s, users, now, busy, ...on }: Props) {
  const t = useT();
  const what = s.scope === 'full' ? t('bsc_what_full') : s.scope === 'system' ? t('bsc_what_system')
    : users.find((u) => u.id === s.targetUserId)?.email ?? s.targetUserId ?? '—';
  const local = scheduleTime(s);
  const c = local.cadence;
  const time = `${String(c.hour).padStart(2, '0')}:${String(c.minute).padStart(2, '0')}`;
  const days = WEEK_ORDER.filter((d) => c.weekdays.includes(d)).map((d) => t(WEEKDAYS[d]!).slice(0, 2)).join(', ');
  const zone = local.timeZone === browserZone() ? '' : ` (${local.timeZone ?? 'UTC'})`;
  const wait = s.enabled && s.nextRunAt ? waitText(new Date(s.nextRunAt), now) : null;
  const items: ActionItem[] = [
    { label: t('arx_bk_run_now'), onSelect: on.onRun, disabled: busy },
    { label: t('action_edit'), onSelect: on.onEdit },
    { label: t('bkp_col_keep'), onSelect: on.onRetention },
    ...(isSwitchable(s) ? [{ label: t('bkp_switch'), onSelect: on.onSwitch, disabled: busy }] : []),
    { label: t('action_delete'), onSelect: on.onDelete, danger: true },
  ];

  return (
    <li className={ROW}>
      <div className="min-w-0">
        <h2 className="break-words font-medium text-fg">{s.name}</h2>
        <p className="break-words text-fg-muted">{what}{s.scope !== 'system' && s.format !== 'snapshot' && ` · ${s.format.toUpperCase()}`}</p>
      </div>
      <div className={CELL}>
        <p className="tabular-nums text-fg">
          {c.kind === 'custom' ? <code className="font-mono">{s.cron}</code> : fill(t(`bsc_cad_${c.kind}`), { time, days, minute: c.minute, day: c.day })}{zone}
        </p>
        <p className="text-fg-muted">{!s.enabled ? t('bsc_paused') : wait && fill(t(wait.key), { n: wait.n })}</p>
      </div>
      <LastRun schedule={s} busy={busy} onRetry={on.onRun} />
      <div className="flex flex-col-reverse items-end gap-2 sm:flex-row sm:items-center sm:justify-end">
        <Can area="servers" access="write" mode="hide">
          <ActionMenu label={fill(t('bsc_actions'), { name: s.name })} className="btn-icon p-1.5" items={items}><MoreHorizontal size={16} aria-hidden="true" /></ActionMenu>
        </Can>
        <Can area="servers" access="write">
          <Toggle active={s.enabled} label={s.name} disabled={busy} onToggle={on.onToggle} />
        </Can>
      </div>
      {local.converted && c.kind !== 'hourly' && hasSummerTime() && (
        <p className="order-2 col-span-full text-fg-muted">
          {t('bsc_utc_hint')}{' '}
          <Can area="servers" access="write" mode="hide">
            <button type="button" className="text-accent-fg underline hover:no-underline" disabled={busy} aria-label={`${t('bsc_utc_fix')}: ${s.name}`}
              onClick={() => on.onLocalTime({ cron: local.cron, timeZone: local.timeZone! })}>{t('bsc_utc_fix')}</button>
          </Can>
        </p>
      )}
    </li>
  );
}

/** Mailboxes or the database without a schedule. */
export function MissingRow({ scope, onCreate }: { scope: 'full' | 'system'; onCreate: () => void }) {
  const t = useT();
  const what = t(scope === 'full' ? 'bsc_what_full' : 'bsc_what_system');
  return (
    <li className={ROW}>
      <div className="min-w-0">
        <h2 className="font-medium text-fg">{what}</h2>
        <p className="text-fg-muted">{t(scope === 'full' ? 'bsc_what_full_sub' : 'bsc_what_system_sub')}</p>
      </div>
      <p className="order-1 col-span-2 text-warning-fg md:order-none">{t('bsc_missing')}</p>
      <div className="flex justify-end">
        <Can area="servers" access="write" mode="hide">
          <button type="button" className="btn-secondary text-sm" onClick={onCreate} aria-label={`${t('bsc_set_up')}: ${what}`}>{t('bsc_set_up')}</button>
        </Can>
      </div>
    </li>
  );
}

function LastRun({ schedule: s, busy, onRetry }: { schedule: BackupSchedule; busy: boolean; onRetry: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const [open, setOpen] = useState(false);
  // the error text is only in the run; and a run the server did not survive is still RUNNING in the schedule
  const { data } = useQuery<{ items: BackupRun[] }>({
    queryKey: [BACKUPS_KEY, 'schedule-runs', s.id],
    queryFn: () => api.get<{ items: BackupRun[] }>(`/admin/backups/runs?scheduleId=${s.id}`),
    enabled: !!s.lastJobId && s.lastStatus !== 'COMPLETED', meta: { silentError: true },
    refetchInterval: (q) => (q.state.data?.items.some((r) => r.result === 'running') ? 3_000 : false),
  });
  const found = data?.items.find((r) => r.id === s.lastJobId);
  const running = s.lastStatus === 'RUNNING';
  const label = running && found ? RESULT_LABELS[found.result] : scheduleStatusLabel(s.lastStatus);
  // a start that failed leaves the older job id: only a run with the same result belongs to this state
  const run = found && RESULT_LABELS[found.result].key === label.key ? found : undefined;
  const at = running ? run?.completedAt ?? run?.createdAt ?? null : s.lastRunAt;
  const reason = run?.errorMsg || run?.failures[0]?.error;
  return (
    <div className={CELL}>
      <p><StateText label={label} /></p>
      <p className="tabular-nums text-fg-muted">
        {at && fmt.when(at)}
        {(label.tone === 'error' || label.tone === 'warn') && <>
          {' · '}<button type="button" className="text-accent-fg underline hover:no-underline" aria-expanded={open} aria-label={`${t('bsc_reason')}: ${s.name}`}
            onClick={() => setOpen(!open)}>{t('bsc_reason')}</button>
        </>}
      </p>
      {open && (
        <div className="mt-2 space-y-2">
          <p className="break-words text-fg">{reason || t('bsc_error_none')}</p>
          <Can area="servers" access="write" mode="hide">
            <button type="button" className="btn-secondary text-sm" disabled={busy} onClick={onRetry} aria-label={`${t('bkp_retry')}: ${s.name}`}>{t('bkp_retry')}</button>
          </Can>
        </div>
      )}
    </div>
  );
}
