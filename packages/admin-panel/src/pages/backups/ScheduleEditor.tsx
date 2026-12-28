import { useId, useState } from 'react';
import { Info, X } from 'lucide-react';
import { api } from '../../api/client.js';
import { Modal } from '../../components/Modal.js';
import { useT } from '../../i18n/useT.js';
import { browserZone, cadenceCron, fill, parseCadence, scheduleTime, suggestSchedule, copyScheduleBody, copyTaken, KEEP_FIELDS, type Cadence, type Suggestion, type SuggestionKind } from '../../lib/backupOverview.js';
import { formatLabel, scheduleFormat } from '../../lib/backupRestore.js';
import { WEEKDAYS, WEEK_ORDER } from './ScheduleRow.js';
import { Notice, useBackupUsers, useBackupWrite, useConfirmExpiry, useFmt, useSchedules, useStorageRoom, type BackupSchedule } from './shared.js';

const clock = (hour: number, minute: number): string => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

export function ScheduleEditor({ initial, prefill, onClose, onCreated }: {
  initial: BackupSchedule | null;
  /** A new schedule opened for this kind, its suggestion already filled in. */
  prefill?: SuggestionKind;
  onClose: () => void;
  /** A new schedule was saved. */
  onCreated?: (id: string) => void;
}) {
  const t = useT();
  const titleId = useId();
  const confirmExpiry = useConfirmExpiry();
  const { data: users = [] } = useBackupUsers();
  const { data: schedules = [] } = useSchedules(true);
  const inLocalTime = schedules.map((s) => ({ ...s, cron: scheduleTime(s).cron }));
  const [first] = useState(() => (prefill ? { kind: prefill, ...suggestSchedule(prefill, inLocalTime) } : null));
  // null = a time that stays UTC
  const [stored] = useState(() => (initial ? scheduleTime(initial) : null));
  const timeZone = stored ? stored.timeZone : browserZone();
  const zoneLabel = timeZone === browserZone() ? '' : ` (${timeZone ?? 'UTC'})`;
  const startCron = stored?.cron ?? first?.cron ?? '0 3 * * *';
  const parsed = parseCadence(startCron);

  const [name, setName] = useState(initial?.name ?? (first ? t(first.nameKey) : ''));
  const [freq, setFreq] = useState<Cadence['kind']>(parsed.kind);
  const [minute, setMinute] = useState(parsed.minute); // hourly only
  const [time, setTime] = useState(clock(parsed.hour, parsed.minute));
  const [weekdays, setWeekdays] = useState(parsed.weekdays);
  const [day, setDay] = useState(parsed.day);
  const [customCron, setCustomCron] = useState(startCron);
  const [scope, setScope] = useState(initial?.scope ?? prefill ?? 'full');
  const [targetUserId, setTargetUserId] = useState(initial?.targetUserId ?? '');
  // the suggestion that was used: a new schedule takes its retention from it
  const [applied, setApplied] = useState(first);

  // the monthly ZIP copy: always all mailboxes, only the newest one is kept; fixed once saved
  const [copy, setCopy] = useState(initial?.secondCopy === true);
  const taken = !initial && copyTaken(schedules);
  const chooseCopy = (on: boolean) => {
    setCopy(on);
    setFreq(on ? 'monthly' : 'daily');
    setDay(1);
    setTime(on ? '05:00' : '03:00');
    const copyName = t('bsc_name_copy');
    if (on && !name.trim()) setName(copyName);
    if (!on && name === copyName) setName('');
  };

  const suggestion = !initial && applied?.kind !== scope && !copy && (scope === 'full' || scope === 'system') ? { kind: scope as SuggestionKind, ...suggestSchedule(scope, inLocalTime) } : null;
  const applySuggestion = (sg: Suggestion & { kind: SuggestionKind }) => {
    setName(t(sg.nameKey));
    setFreq('daily');
    setTime(clock(sg.hour, sg.minute));
    setApplied(sg);
  };

  const [hour = 0, timeMinute = 0] = time.split(':').map(Number);
  const sentFormat = scheduleFormat(initial, scope);
  const cron = freq === 'custom' ? customCron.trim() : cadenceCron({ kind: freq, minute: freq === 'hourly' ? minute : timeMinute, hour, weekdays, day });
  const missing = !name.trim() ? 'bkp_err_name' : freq === 'weekly' && !weekdays.length ? 'bsc_err_days' : !cron ? 'bkp_err_cron' : freq !== 'custom' && freq !== 'hourly' && !time ? 'bsc_err_time' : scope === 'user' && !targetUserId ? 'bkp_err_mailbox' : null;

  // retention: an existing schedule sends its stored values back unchanged (the tab "Aufbewahrung" sets them);
  // a new one without a used suggestion gets the server's default
  const save = useBackupWrite(async (_: void) => {
    if (copy) {
      const body = { ...copyScheduleBody({ name, day, hour, minute: timeMinute }, !initial), timeZone };
      if (initial) { await api.put(`/admin/backups/schedules/${initial.id}`, body); return null; }
      return (await api.post<{ id: string }>('/admin/backups/schedules', body)).id;
    }
    const body = {
      name: name.trim(), cron, timeZone, scope,
      format: sentFormat,
      targetUserId: scope === 'user' ? targetUserId : null,
    };
    if (initial) {
      // the days, weeks and months of the keep rules follow the zone
      if ((initial.timeZone ?? null) !== timeZone && !(await confirmExpiry(initial.id, { cron, timeZone }))) return false;
      const stored = Object.fromEntries((['retentionDays', ...KEEP_FIELDS] as const).map((k) => [k, initial[k]]));
      await api.put(`/admin/backups/schedules/${initial.id}`, { ...body, ...stored });
      return null;
    }
    const retention = applied && applied.kind === scope ? { retentionDays: applied.retentionDays, ...applied.keep } : {};
    return (await api.post<{ id: string }>('/admin/backups/schedules', { ...body, ...retention })).id;
  }, (id) => {
    if (id === false) return undefined;
    onClose();
    if (id) onCreated?.(id);
    return t(initial ? 'arx_bk_sched_updated' : 'arx_bk_sched_created');
  });

  return (
    <Modal onClose={onClose} labelledBy={titleId} closeOnBackdrop={false}
      className="flex max-h-[92vh] w-full max-w-2xl flex-col rounded-lg bg-surface shadow-xl">
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 id={titleId} className="text-base font-semibold text-fg">{t(initial ? 'arx_bk_sched_edit' : 'arx_bk_sched_new')}</h2>
        <button type="button" onClick={onClose} aria-label={t('action_close')} className="btn-icon"><X size={16} aria-hidden="true" /></button>
      </div>

      <div className="space-y-4 overflow-y-auto px-5 py-4">
        {suggestion && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface-2 p-4 text-sm">
            <p className="min-w-[14rem] flex-1 text-fg-muted">
              <span className="block font-medium text-fg">{t('bsc_suggestion')}</span>
              {fill(t(scope === 'full' ? 'bsc_suggest_full' : 'bsc_suggest_system'), {
                name: t(suggestion.nameKey), days: suggestion.retentionDays,
                time: clock(suggestion.hour, suggestion.minute),
              })}
              {suggestion.shifted && ` ${t('bsc_suggest_shifted')}`}
            </p>
            <button type="button" className="btn-secondary" onClick={() => applySuggestion(suggestion)}>{t('bsc_apply')}</button>
          </div>
        )}
        <div>
          <label htmlFor="bk-sched-name" className="field-label">{t('arx_rt_name')}</label>
          <input id="bk-sched-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('arx_bk_sched_name_ph')} />
        </div>
        <div>
          <label htmlFor="bk-sched-scope" className="field-label">{t('arx_bk_what')}</label>
          <select id="bk-sched-scope" className="input" value={scope} disabled={initial?.secondCopy === true}
            onChange={(e) => { if (copy) chooseCopy(false); setScope(e.target.value); }}>
            <option value="full">{t('arx_bk_scope_full')}</option>
            <option value="user">{t('arx_bk_scope_single')}</option>
            <option value="system">{t('arx_bk_scope_system')}</option>
          </select>
          {scope !== 'full' && (
            <p className="mt-1 text-xs text-fg-muted">
              {scope === 'system' ? t('arx_bk_system_is_dump')
                : sentFormat === 'snapshot' ? t('bkp_start_full_hint') : fill(t('bkp_sched_keeps_format'), { format: sentFormat.toUpperCase() })}
            </p>
          )}
        </div>
        {scope === 'full' && (
          <fieldset disabled={!!initial} className="space-y-2">
            <legend className="field-label">{t('bsc_kind')}</legend>
            {[false, true].map((isCopy) => {
              // the stored kind of an existing schedule cannot be switched
              if (initial && isCopy !== copy) return null;
              const off = isCopy && taken;
              return (
                <label key={String(isCopy)} className={`flex items-start gap-3 rounded-lg border p-3 text-sm ${copy === isCopy ? 'border-accent-fg bg-surface-2' : 'border-line'} ${off ? '' : 'cursor-pointer'}`}>
                  <input type="radio" name="bk-sched-kind" className="mt-1 accent-accent" checked={copy === isCopy} disabled={off} onChange={() => chooseCopy(isCopy)} />
                  <span>
                    <span className="block font-medium text-fg">
                      {isCopy ? t('bsc_kind_copy') : sentFormat === 'snapshot' ? t('bkp_fmt_snapshot') : fill(t('bkp_fmt_full_copy'), { format: formatLabel(sentFormat, '') })}
                    </span>
                    <span className="block text-fg-muted">
                      {isCopy ? t('bsc_kind_copy_text') : sentFormat === 'snapshot' ? t('bkp_start_full_hint') : fill(t('bkp_sched_keeps_format'), { format: sentFormat.toUpperCase() })}
                    </span>
                    {off && <span className="mt-1 flex items-start gap-1.5 text-fg"><Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />{t('bsc_kind_taken')}</span>}
                  </span>
                </label>
              );
            })}
          </fieldset>
        )}
        {scope === 'user' && (
          <div>
            <label htmlFor="bk-sched-user" className="field-label">{t('arx_bk_mailbox')}</label>
            <select id="bk-sched-user" className="input" value={targetUserId} onChange={(e) => setTargetUserId(e.target.value)}>
              <option value="">{t('arx_bk_please_choose')}</option>
              {users.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
            </select>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 rounded-lg border border-line p-4 sm:grid-cols-2">
          {!copy && <div>
            <label htmlFor="bk-sched-freq" className="field-label">{t('arx_bk_how_often')}</label>
            <select id="bk-sched-freq" className="input" value={freq} onChange={(e) => { setCustomCron(cron); setFreq(e.target.value as Cadence['kind']); }}>
              <option value="hourly">{t('arx_bk_hourly')}</option>
              <option value="daily">{t('arx_bk_daily')}</option>
              <option value="weekly">{t('arx_bk_weekly')}</option>
              <option value="monthly">{t('arx_bk_monthly')}</option>
              <option value="custom">{t('arx_bk_custom')}</option>
            </select>
          </div>}
          {freq === 'weekly' && (
            <fieldset className="sm:col-span-2">
              <legend className="field-label">{t('bsc_weekdays')}</legend>
              <div className="flex flex-wrap gap-1">
                {WEEK_ORDER.map((d) => {
                  const on = weekdays.includes(d);
                  return (
                    <button key={d} type="button" aria-pressed={on} aria-label={t(WEEKDAYS[d]!)}
                      onClick={() => setWeekdays(on ? weekdays.filter((x) => x !== d) : [...weekdays, d].sort((a, b) => a - b))}
                      className={`h-8 w-10 rounded border text-xs ${on ? 'border-accent-fg bg-surface-2 font-semibold text-accent-fg' : 'border-line text-fg-muted hover:text-fg'}`}>
                      {t(WEEKDAYS[d]!).slice(0, 2)}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          )}
          {freq === 'monthly' && (
            <div>
              <label htmlFor="bk-sched-day" className="field-label">{t('arx_bk_day_of_month')}</label>
              <select id="bk-sched-day" className="input" value={day} onChange={(e) => setDay(Number(e.target.value))}>
                {Array.from({ length: copy ? 28 : Math.max(28, day) }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}.</option>)}
              </select>
              {copy && <p className="mt-1 text-xs text-fg-muted">{t('bsc_day_hint')}</p>}
            </div>
          )}
          {freq === 'custom' ? (
            <div>
              <label htmlFor="bk-sched-cron" className="field-label">{t('arx_bk_cron_label')}{zoneLabel}</label>
              <input id="bk-sched-cron" className="input font-mono" value={customCron} onChange={(e) => setCustomCron(e.target.value)} placeholder="0 2 * * *" />
            </div>
          ) : freq !== 'hourly' ? (
            <div>
              <label htmlFor="bk-sched-time" className="field-label">{t('bsc_time')}{zoneLabel}</label>
              <input id="bk-sched-time" type="time" className="input" value={time} onChange={(e) => setTime(e.target.value)} />
            </div>
          ) : (
            <div>
              <label htmlFor="bk-sched-minute" className="field-label">{t('arx_bk_minute')}</label>
              <select id="bk-sched-minute" className="input" value={minute} onChange={(e) => setMinute(Number(e.target.value))}>
                {Array.from({ length: 60 }, (_, m) => <option key={m} value={m}>{String(m).padStart(2, '0')}</option>)}
              </select>
            </div>
          )}
        </div>
        {copy && <CopyRoom />}
        {!initial && !copy && <p className="text-sm text-fg-muted">{t('bsc_ret_later')}</p>}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
        {missing && <p className="mr-auto text-sm text-fg-muted">{t(missing)}</p>}
        <button type="button" className="btn-secondary" onClick={onClose}>{t('action_cancel')}</button>
        <button type="button" className="btn-primary" disabled={!!missing || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? t('action_saving') : t('action_save')}
        </button>
      </div>
    </Modal>
  );
}

/** Size of the monthly ZIP copy: two exist while a run writes and checks the new one. */
function CopyRoom() {
  const t = useT();
  const fmt = useFmt();
  const { data } = useStorageRoom();
  if (!data) return null;
  return (
    <div className="space-y-2 border-t border-line pt-4 text-sm text-fg-muted">
      <p>{t('bks_copy')}: <span className="tabular-nums text-fg">{fmt.bytes(data.copy.expectedBytes)}</span>. {t('bks_copy_two')}</p>
      {data.budgetBytes === null ? <p>{t('bks_no_budget')}</p> : !data.copy.fits && <Notice tone="warn">{fill(t('bks_copy_missing'), { size: fmt.bytes(data.copy.missingBytes) })}</Notice>}
    </div>
  );
}
