/** Tab "Aufbewahrung" of the backup settings: how long the backups of every schedule and the manual ones are kept. */
import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../../api/client.js';
import { Can } from '../../components/Can.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useT } from '../../i18n/useT.js';
import { cronIntervalDays, estimateKeptRuns, fill, keepForm, parseKeepForm, retentionText, settingsPath } from '../../lib/backupOverview.js';
import { ManualRetentionDialog, RetentionDialog } from './RetentionDialog.js';
import { scheduleCardId, BACKUPS_KEY, LoadError, useBackupUsers, useFmt, useRetentionPreview, useSchedules, type BackupSchedule } from './shared.js';

const MANUAL = 'manual';

export function RetentionTab({ canWriteManual }: { canWriteManual: boolean }) {
  const t = useT();
  const { can } = usePermissions();
  const canWrite = can('servers', 'write');
  const { data: schedules, isError, refetch } = useSchedules(true);
  const manual = useQuery<{ manualRetentionDays: number | null }>({
    queryKey: [BACKUPS_KEY, 'retention-settings'], queryFn: () => api.get('/admin/backups/settings/retention'),
  });
  const [editing, setEditing] = useState<string | null>(null);
  const navigate = useNavigate();
  const { hash } = useLocation();
  // "Aufbewahrung" of a schedule opens its rules right away
  const linked = schedules?.find((s) => hash === `#${scheduleCardId(s.id)}`);
  const linkedId = linked?.id;
  const opens = !!linked && canWrite && !linked.secondCopy;
  useEffect(() => {
    if (!linkedId) return;
    if (opens) setEditing(linkedId);
    else document.getElementById(scheduleCardId(linkedId))?.focus();
  }, [linkedId, opens]);
  const close = () => { setEditing(null); if (hash) navigate(settingsPath('retention'), { replace: true }); };

  if (!schedules) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  const edited = schedules.find((s) => s.id === editing);
  const days = manual.data?.manualRetentionDays ?? null;
  return (
    <>
      {schedules.length === 0 && (
        <p className="text-sm text-fg-muted">
          {t('bsc_ret_none')}{' '}
          <button type="button" className="text-accent-fg underline hover:no-underline" onClick={() => navigate(settingsPath('schedules'))}>{t('bsc_ret_to_schedules')}</button>
        </p>
      )}
      <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
        {schedules.map((s) => <ScheduleRules key={s.id} schedule={s} onEdit={() => setEditing(s.id)} />)}
        {manual.data && (
          <Row id="bk-ret-manual" name={t('bkp_set_manual')} what={t('bsc_man_sub')}
            rule={days === null ? t('bsc_man_keep_title') : fill(t('bsc_man_rule'), { after: fill(t(days === 1 ? 'bsc_man_after_one' : 'bsc_man_after'), { n: days }) })}
            note={!canWriteManual && t('bkp_manual_readonly')} action={canWriteManual && <EditButton name={t('bkp_set_manual')} onClick={() => setEditing(MANUAL)} />} />
        )}
      </ul>
      {manual.isError && <LoadError onRetry={() => void manual.refetch()} />}
      {edited && <RetentionDialog schedule={edited} onClose={close} />}
      {editing === MANUAL && manual.data && <ManualRetentionDialog stored={days} onClose={close} />}
    </>
  );
}

function EditButton({ name, onClick }: { name: string; onClick: () => void }) {
  const t = useT();
  return <button type="button" className="btn-secondary text-sm" onClick={onClick} aria-label={`${t('action_edit')}: ${name}`}>{t('action_edit')}</button>;
}

/** One line of the list: what, the rule, what lies there, change. Below md the rule and the state move under the name. */
function Row({ id, name, what, rule, also, state, note, action }: {
  id: string; name: string; what: string; rule: string; also?: string | null; state?: string | null; note?: ReactNode; action?: ReactNode;
}) {
  const cell = 'order-1 col-span-2 min-w-0 md:order-none md:col-span-1';
  return (
    <li id={id} tabIndex={-1} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-3 px-4 py-3 text-sm md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.2fr)_minmax(0,1fr)_7rem]">
      <div className="min-w-0">
        <h2 className="break-words font-medium text-fg">{name}</h2>
        <p className="break-words text-fg-muted">{what}</p>
      </div>
      <div className={cell}>
        <p className="text-fg first-letter:uppercase">{rule}</p>
        {also && <p className="text-fg-muted">{also}</p>}
      </div>
      <div className={cell}>
        {state && <p className="tabular-nums text-fg">{state}</p>}
        {note && <p className="tabular-nums text-fg-muted">{note}</p>}
      </div>
      <div className="flex justify-end">{action}</div>
    </li>
  );
}

function ScheduleRules({ schedule: s, onEdit }: { schedule: BackupSchedule; onEdit: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const { data: users = [] } = useBackupUsers();
  const parsed = parseKeepForm(keepForm(s));
  const rules = 'rules' in parsed ? parsed.rules : null;
  const { data: preview, isError } = useRetentionPreview(s.id, rules);
  const what = s.scope === 'full' ? t('bsc_what_full') : s.scope === 'system' ? t('bsc_what_system')
    : users.find((u) => u.id === s.targetUserId)?.email ?? t('arx_bk_scope_single');
  const stored = isError ? t('bsc_ret_stored_failed') : preview && (preview.runs.length ? fill(t('bsc_ret_stored'), { n: preview.runs.length }) : t('bsc_ret_stored_none'));
  // the monthly ZIP copy has no rules: only the newest one is kept
  if (s.secondCopy || !rules) return <Row id={scheduleCardId(s.id)} name={s.name} what={what} rule={t('bkp_copy_keep')} state={stored ?? null} />;

  const interval = cronIntervalDays(s.cron);
  const { all, also } = retentionText(rules, interval, t);
  const daily = preview?.growth?.dailyBytes;
  return (
    <Row id={scheduleCardId(s.id)} name={s.name} what={what} rule={all} also={also} state={stored ?? null}
      note={!s.enabled ? t('bsc_ret_paused') : <>
        {interval && fill(t('bkp_estimate_count'), { n: estimateKeptRuns(rules, interval) })}
        {daily ? <span className="block">{fill(t('bsc_ret_growth'), { size: fmt.bytes(daily) })}</span> : null}
      </>}
      action={<Can area="servers" access="write" mode="hide"><EditButton name={s.name} onClick={onEdit} /></Can>} />
  );
}
