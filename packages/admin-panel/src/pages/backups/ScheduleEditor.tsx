import { useEffect, useId, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { api } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { Modal } from '../../components/Modal.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { errorMessage } from '../../lib/errors.js';
import {
  cronIntervalDays, estimateKeptRuns, fill, keepForm, parseKeepForm, KEEP_FIELDS, KEEP_PRESETS, KEEP_REASON_KEYS,
  type KeepField, type KeepForm, type KeepRules, type RetentionPreview,
} from '../../lib/backupOverview.js';
import { scheduleFormat } from '../../lib/backupRestore.js';
import { BACKUPS_KEY, Notice, useBackupWrite, useFmt, useStorageRoom, type BackupSchedule, type UserItem } from './shared.js';

type ScheduleFreq = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom';

const WEEKDAYS: TranslationKey[] = ['arx_bk_wd_0', 'arx_bk_wd_1', 'arx_bk_wd_2', 'arx_bk_wd_3', 'arx_bk_wd_4', 'arx_bk_wd_5', 'arx_bk_wd_6'];

const RULE_LABELS: Record<KeepField, TranslationKey> = {
  keepLast: 'bkp_rule_last', keepDaily: 'bkp_rule_daily', keepWeekly: 'bkp_rule_weekly', keepMonthly: 'bkp_rule_monthly', keepYearly: 'bkp_rule_yearly',
};

/** Splits a cron expression into the fields of the form; anything else stays 'custom'. */
function parseCron(cron: string): { freq: ScheduleFreq; minute: number; hour: number; weekday: number; day: number } {
  const [m, h, dom, , dow] = cron.trim().split(/\s+/);
  const num = (v: string | undefined, fallback: number) => (/^\d+$/.test(v ?? '') ? Number(v) : fallback);
  const every = cronIntervalDays(cron);
  const freq = every === null ? 'custom' : every < 1 ? 'hourly' : every === 1 ? 'daily' : every === 7 ? 'weekly' : 'monthly';
  return { freq, minute: num(m, 0), hour: num(h, 2), weekday: num(dow, 1) % 7, day: num(dom, 1) };
}

function buildCron(freq: ScheduleFreq, minute: number, hour: number, weekday: number, day: number, raw: string): string {
  switch (freq) {
    case 'custom':  return raw.trim();
    case 'hourly':  return `${minute} * * * *`;
    case 'daily':   return `${minute} ${hour} * * *`;
    case 'weekly':  return `${minute} ${hour} * * ${weekday}`;
    case 'monthly': return `${minute} ${hour} ${day} * *`;
  }
}

const previewOf = (id: string, rules: Partial<KeepRules>) => api.post<RetentionPreview>(`/admin/backups/schedules/${id}/retention-preview`, rules);

export function ScheduleEditor({ initial, users, onClose }: { initial: BackupSchedule | null; users: UserItem[]; onClose: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const titleId = useId();
  const parsed = parseCron(initial?.cron ?? '0 2 * * *');

  const [name, setName] = useState(initial?.name ?? '');
  const [freq, setFreq] = useState<ScheduleFreq>(parsed.freq);
  const [minute, setMinute] = useState(parsed.minute);
  const [hour, setHour] = useState(parsed.hour);
  const [weekday, setWeekday] = useState(parsed.weekday);
  const [day, setDay] = useState(parsed.day);
  const [customCron, setCustomCron] = useState(initial?.cron ?? '0 2 * * *');
  const [scope, setScope] = useState(initial?.scope ?? 'full');
  const [targetUserId, setTargetUserId] = useState(initial?.targetUserId ?? '');
  const [enabled, setEnabled] = useState(initial?.enabled !== false);
  // a new schedule starts with the recommended stages, like the recommended setup
  const [keep, setKeep] = useState<KeepForm>(() => keepForm(initial ?? { ...KEEP_PRESETS[1]!.rules }));

  const sentFormat = scheduleFormat(initial, scope);
  // the monthly ZIP copy: always all mailboxes, only the newest one is kept
  const copy = initial?.secondCopy === true;
  const cron = buildCron(freq, minute, hour, weekday, day, customCron);
  const keepResult = parseKeepForm(keep);
  const rules = 'rules' in keepResult ? keepResult.rules : null;
  const invalid = 'invalid' in keepResult ? keepResult.invalid : [];
  const rulesChanged = !!initial && !!rules && (['retentionDays', ...KEEP_FIELDS] as const).some((k) => rules[k] !== initial[k]);
  const missing = !name.trim() ? 'bkp_err_name' : !cron ? 'bkp_err_cron' : scope === 'user' && !targetUserId ? 'bkp_err_mailbox' : null;

  // stored rules: only for the size of the last run and the growth
  const { data: stored } = useQuery<RetentionPreview>({
    queryKey: [BACKUPS_KEY, 'retention-preview', initial?.id], queryFn: () => previewOf(initial!.id, {}),
    enabled: !!initial, staleTime: Infinity, meta: { silentError: true },
  });
  const preview = useMutation({ mutationFn: (r: KeepRules) => previewOf(initial!.id, r), meta: { silentError: true } });
  const rulesKey = JSON.stringify(rules);
  const resetPreview = preview.reset;
  useEffect(() => { resetPreview(); }, [rulesKey, resetPreview]);

  const save = useBackupWrite(async (r: KeepRules) => {
    if (initial && rulesChanged) {
      // a rule that deletes backups is saved only after the numbers were confirmed
      const { expiring } = await previewOf(initial.id, r);
      if (expiring.archives > 0 && !(await confirm({
        title: t('bkp_rules_confirm_title'), confirmLabel: t('bkp_rules_confirm_ok'),
        message: fill(t('bkp_rules_confirm'), { ...expiring, size: fmt.bytes(expiring.bytes) }),
      }))) return false;
    }
    const body = {
      name: name.trim(), cron, scope, enabled, ...r,
      format: sentFormat,
      targetUserId: scope === 'user' ? targetUserId : null,
    };
    if (initial) await api.put(`/admin/backups/schedules/${initial.id}`, body);
    else await api.post('/admin/backups/schedules', body);
    return true;
  }, (saved) => {
    if (!saved) return;
    onClose();
    return t(initial ? 'arx_bk_sched_updated' : 'arx_bk_sched_created');
  });

  const interval = cronIntervalDays(cron);
  const kept = rules && interval ? estimateKeptRuns(rules, interval) : null;
  const lastSize = stored?.lastRunBytes ?? null;
  const growth = stored?.growth;
  const estimate = (n: number): string => {
    if (sentFormat === 'snapshot') {
      return growth?.storeBytes && growth.dailyBytes !== null
        ? fill(t('bkp_estimate_growth'), { n, size: fmt.bytes(growth.storeBytes), growth: fmt.bytes(growth.dailyBytes) }) : fill(t('bkp_estimate_shared'), { n });
    }
    return lastSize ? fill(t('bkp_estimate'), { n, size: fmt.bytes(lastSize), total: fmt.bytes(n * lastSize) }) : fill(t('bkp_estimate_count'), { n });
  };

  return (
    <Modal onClose={onClose} labelledBy={titleId} closeOnBackdrop={false}
      className="flex max-h-[92vh] w-full max-w-2xl flex-col rounded-lg bg-surface shadow-xl">
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 id={titleId} className="text-base font-semibold text-fg">{t(initial ? 'arx_bk_sched_edit' : 'arx_bk_sched_new')}</h2>
        <button type="button" onClick={onClose} aria-label={t('action_close')} className="btn-icon"><X size={16} aria-hidden="true" /></button>
      </div>

      <div className="space-y-4 overflow-y-auto px-5 py-4">
        <div>
          <label htmlFor="bk-sched-name" className="field-label">{t('arx_rt_name')}</label>
          <input id="bk-sched-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('arx_bk_sched_name_ph')} />
        </div>
        <label className="flex items-center gap-2 text-sm text-fg">
          <input type="checkbox" className="accent-accent" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />{t('arx_enabled')}
        </label>

        <div>
          <label htmlFor="bk-sched-scope" className="field-label">{t('arx_bk_what')}</label>
          <select id="bk-sched-scope" className="input" value={scope} disabled={copy} onChange={(e) => setScope(e.target.value)}>
            <option value="full">{t('arx_bk_scope_full')}</option>
            <option value="user">{t('arx_bk_scope_single')}</option>
            <option value="system">{t('arx_bk_scope_system')}</option>
          </select>
          <p className="mt-1 text-xs text-fg-muted">
            {copy ? t('bkp_copy_form') : scope === 'system' ? t('arx_bk_system_is_dump')
              : sentFormat === 'snapshot' ? t('bkp_start_full_hint') : fill(t('bkp_sched_keeps_format'), { format: sentFormat.toUpperCase() })}
          </p>
        </div>
        {scope === 'user' && (
          <div>
            <label htmlFor="bk-sched-user" className="field-label">{t('arx_bk_mailbox')}</label>
            <select id="bk-sched-user" className="input" value={targetUserId} onChange={(e) => setTargetUserId(e.target.value)}>
              <option value="">{t('arx_bk_please_choose')}</option>
              {users.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
            </select>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="bk-sched-freq" className="field-label">{t('arx_bk_how_often')}</label>
            <select id="bk-sched-freq" className="input" value={freq} onChange={(e) => { setCustomCron(cron); setFreq(e.target.value as ScheduleFreq); }}>
              <option value="hourly">{t('arx_bk_hourly')}</option>
              <option value="daily">{t('arx_bk_daily')}</option>
              <option value="weekly">{t('arx_bk_weekly')}</option>
              <option value="monthly">{t('arx_bk_monthly')}</option>
              <option value="custom">{t('arx_bk_custom')}</option>
            </select>
          </div>
          {freq === 'weekly' && (
            <div>
              <label htmlFor="bk-sched-weekday" className="field-label">{t('arx_bk_weekday')}</label>
              <select id="bk-sched-weekday" className="input" value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
                {WEEKDAYS.map((d, i) => <option key={d} value={i}>{t(d)}</option>)}
              </select>
            </div>
          )}
          {freq === 'monthly' && (
            <div>
              <label htmlFor="bk-sched-day" className="field-label">{t('arx_bk_day_of_month')}</label>
              <select id="bk-sched-day" className="input" value={day} onChange={(e) => setDay(Number(e.target.value))}>
                {Array.from({ length: Math.max(28, day) }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}.</option>)}
              </select>
            </div>
          )}
          {freq !== 'custom' && freq !== 'hourly' && (
            <div>
              <label htmlFor="bk-sched-hour" className="field-label">{t('arx_bk_hour_utc')}</label>
              <select id="bk-sched-hour" className="input" value={hour} onChange={(e) => setHour(Number(e.target.value))}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
              </select>
            </div>
          )}
          {freq === 'custom' ? (
            <div>
              <label htmlFor="bk-sched-cron" className="field-label">{t('arx_bk_cron_label')}</label>
              <input id="bk-sched-cron" className="input font-mono" value={customCron} onChange={(e) => setCustomCron(e.target.value)} placeholder="0 2 * * *" />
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
        <p className="text-xs text-fg-muted">{t('arx_bk_active_cron')}: <code className="font-mono">{cron}</code></p>

        {copy ? <CopyRoom /> : <fieldset className="space-y-3 border-t border-line pt-4" aria-describedby="bk-rules-hint">
          <legend className="float-left mb-1 w-full text-sm font-semibold text-fg">{t('bkp_rules_title')}</legend>
          <p id="bk-rules-hint" className="clear-both text-sm text-fg-muted">{t('bkp_rules_hint')}</p>
          <div role="group" aria-label={t('bkp_presets')} className="flex flex-wrap gap-2">
            {KEEP_PRESETS.map((p) => (
              <button key={p.key} type="button" className="btn-secondary text-xs" onClick={() => setKeep({ ...keepForm(p.rules), retentionDays: keep.retentionDays })}>{t(p.key)}</button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {(['retentionDays', ...KEEP_FIELDS] as const).map((k) => {
              const bad = invalid.includes(k);
              return (
                <div key={k}>
                  <label htmlFor={`bk-${k}`} className="field-label">{t(k === 'retentionDays' ? 'bkp_rule_days' : RULE_LABELS[k])}</label>
                  <input id={`bk-${k}`} inputMode="numeric" autoComplete="off" className="input tabular-nums" value={keep[k]} onChange={(e) => setKeep({ ...keep, [k]: e.target.value })}
                    aria-invalid={bad} {...(bad ? { 'aria-describedby': `bk-${k}-err` } : {})} />
                  {bad && <p id={`bk-${k}-err`} className="mt-1 text-xs text-danger-fg">{t('bkp_rule_invalid')}</p>}
                </div>
              );
            })}
          </div>
          {kept !== null && (
            <p className="text-sm text-fg-muted">
              {estimate(kept)}
            </p>
          )}
          {initial && (
            <button type="button" className="btn-secondary" disabled={!rules || preview.isPending} onClick={() => preview.mutate(rules!)}>{t('bkp_preview')}</button>
          )}
          <div aria-live="polite">
            {preview.isError && <p className="text-sm text-danger-fg">{t('bkp_preview_failed')} {errorMessage(preview.error)}</p>}
            {preview.data && <PreviewList preview={preview.data} />}
          </div>
        </fieldset>}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
        {missing && <p className="mr-auto text-sm text-fg-muted">{t(missing)}</p>}
        <button type="button" className="btn-secondary" onClick={onClose}>{t('action_cancel')}</button>
        <button type="button" className="btn-primary" disabled={!!missing || !rules || save.isPending} onClick={() => save.mutate(rules!)}>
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
      {data.storageBudgetBytes === null ? <p>{t('bks_no_budget')}</p> : !data.copy.fits && <Notice tone="warn">{fill(t('bks_copy_missing'), { size: fmt.bytes(data.copy.missingBytes) })}</Notice>}
    </div>
  );
}

function PreviewList({ preview }: { preview: RetentionPreview }) {
  const t = useT();
  const fmt = useFmt();
  const { expiring, runs } = preview;
  if (runs.length === 0) return <p className="text-sm text-fg-muted">{t('bkp_preview_empty')}</p>;
  return (
    <div className="space-y-2">
      <p className={`text-sm ${expiring.archives ? 'text-warning-fg' : 'text-fg'}`}>
        {expiring.archives ? fill(t('bkp_preview_expiring'), { ...expiring, size: fmt.bytes(expiring.bytes) }) : t('bkp_preview_none')}
      </p>
      <ul tabIndex={0} aria-label={t('bkp_preview')} className="max-h-48 divide-y divide-line overflow-y-auto rounded border border-line text-sm">
        {runs.map((r) => (
          <li key={r.id} className="flex flex-wrap justify-between gap-x-3 px-3 py-1.5">
            <span className="tabular-nums text-fg">{fmt.date(r.createdAt)}</span>
            {r.expiringArchives > 0 ? (
              <span className="text-warning-fg">
                {r.expiringArchives === r.archives ? t('bkp_preview_goes') : fill(t('bkp_preview_part'), { n: r.expiringArchives, total: r.archives })}
              </span>
            ) : r.keepReasons.length > 0 && (
              <span className="text-fg-muted">{fill(t('bkp_preview_kept'), { reasons: r.keepReasons.map((k) => t(KEEP_REASON_KEYS[k])).join(', ') })}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
