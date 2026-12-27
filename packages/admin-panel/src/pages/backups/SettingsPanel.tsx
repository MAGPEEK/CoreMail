import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, MinusCircle, PauseCircle, Pencil, Play, Plus, Trash2, XCircle } from 'lucide-react';
import { api } from '../../api/client.js';
import { Can } from '../../components/Can.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { EditPanel, useReportDirty } from '../../components/EditPanel.js';
import { NumberInput } from '../../components/NumberInput.js';
import { SaveBar } from '../../components/SaveBar.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { useAccessStore } from '../../store/access.js';
import { errorMessage } from '../../lib/errors.js';
import { backupCoverage, describeCron, formatLabel, needsRecommendedSetup, type CoverageState } from '../../lib/backupRestore.js';
import { isSwitchable, switchFigures } from '../../lib/backupImport.js';
import { fill, scheduleStatusLabel, withoutTiers, KEEP_FIELDS, KEEP_REASON_KEYS, RECOMMENDED_TIERS, type KeepField, type KeepReason, type RetentionPreview } from '../../lib/backupOverview.js';
import { ImportSection, IMPORT_SECTION_ID } from './ImportSection.js';
import { ProtectionTab } from './ProtectionTab.js';
import { ScheduleEditor } from './ScheduleEditor.js';
import { StorageBudget } from './StorageSettings.js';
import {
  BACKUPS_KEY, LoadError, Notice, StateText, useBackupUsers, useBackupWrite, useFmt, useRecommendedSetup, useSchedules, type BackupSchedule,
} from './shared.js';

interface RetentionSettings { manualRetentionDays: number | null }

/** "Einstellungen" of the backups (area servers read; changes as noted per section). */
export function SettingsPanel({ onClose, onStarted }: { onClose: () => void; onStarted: () => void }) {
  const t = useT();
  // these settings are changed by the organisation management only (API: 403 for everyone else)
  const orgAdmin = useAccessStore((s) => s.role) === 'ORGANIZATION_MANAGEMENT';
  return (
    <EditPanel kind="backups" title={t('bkp_settings')} subtitle={t('nav_backups')} onClose={onClose} tabs={[
      { id: 'schedules', label: t('bkp_set_schedules'), content: <Schedules onStarted={onStarted} /> },
      { id: 'manual', label: t('bkp_set_manual'), content: <ManualRetention canWrite={orgAdmin} /> },
      { id: 'storage', label: t('bkp_set_storage'), content: <StorageBudget canWrite={orgAdmin} /> },
      { id: 'protection', label: t('bkp_set_protection'), content: <ProtectionTab canWrite={orgAdmin} /> },
    ]} />
  );
}

// ─── Schedules ──────────────────────────────────────────────────────────────

const KEEP_REASON_OF: Record<KeepField, KeepReason> = { keepLast: 'last', keepDaily: 'daily', keepWeekly: 'weekly', keepMonthly: 'monthly', keepYearly: 'yearly' };

function Schedules({ onStarted }: { onStarted: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const { data: schedules, isError, refetch } = useSchedules(true);
  const { data: users = [] } = useBackupUsers();
  const [editing, setEditing] = useState<BackupSchedule | 'new' | null>(null);
  const setup = useRecommendedSetup();
  const runNow = useBackupWrite((id: string) => api.post(`/admin/backups/schedules/${id}/run-now`, {}), () => { onStarted(); return t('arx_bk_sched_triggered'); });
  const remove = useBackupWrite((id: string) => api.delete(`/admin/backups/schedules/${id}`), () => t('arx_bk_sched_deleted'));
  // only adds rules (they add up), so it can never remove a backup — no preview needed
  const applyTiers = useBackupWrite(async (list: BackupSchedule[]) => {
    for (const s of list) await api.put(`/admin/backups/schedules/${s.id}`, RECOMMENDED_TIERS);
  }, () => t('bkp_tiers_applied'));
  // future runs only; what the old ZIP backups would free is counted right away and shown below
  const toIncremental = useBackupWrite(async (s: BackupSchedule) => {
    await api.put(`/admin/backups/schedules/${s.id}`, { format: 'snapshot' });
    await api.post('/admin/backups/store/import?dryRun=1', {}).catch(() => undefined); // the section offers it again
  }, (_, s) => {
    document.getElementById(IMPORT_SECTION_ID)?.scrollIntoView({ block: 'nearest' });
    return fill(t('bkp_switched'), { name: s.name });
  });

  if (!schedules) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  const ageOnly = schedules.filter((s) => !s.secondCopy && withoutTiers(s));
  const rulesText = (s: BackupSchedule) => [
    fill(t('bkp_rules_short'), { days: s.retentionDays }), ...KEEP_FIELDS.filter((k) => s[k]).map((k) => `${s[k]} ${t(KEEP_REASON_KEYS[KEEP_REASON_OF[k]])}`),
  ].join(', ');
  const askDelete = async (s: BackupSchedule) => {
    if (await confirm({ title: t('arx_bk_sched_delete_title').replace('{name}', s.name), message: t('arx_bk_sched_delete_msg'), confirmLabel: t('action_delete') })) remove.mutate(s.id);
  };

  return (
    <>
      {ageOnly.length > 0 && (
        <Notice tone="info" action={
          <Can area="servers" access="write" mode="hide">
            <button type="button" className="btn-secondary" disabled={applyTiers.isPending} onClick={() => applyTiers.mutate(ageOnly)}>{t('bkp_tiers_apply')}</button>
          </Can>
        }>{fill(t('bkp_tiers_notice'), { names: ageOnly.map((s) => s.name).join(', ') })}</Notice>
      )}
      <ul className="divide-y divide-line rounded border border-line">
        {schedules.length === 0 && <li className="px-4 py-6 text-center text-sm text-fg-muted">{t('arx_bk_no_schedules')}</li>}
        {schedules.map((s) => (
          <li key={s.id} className="flex flex-wrap items-start gap-3 px-4 py-3 text-sm">
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="flex flex-wrap items-center gap-2 font-medium text-fg">
                {s.name}
                <span className={`inline-flex items-center gap-1 text-xs font-normal ${s.enabled ? 'text-success-fg' : 'text-fg-muted'}`}>
                  {s.enabled ? <CheckCircle2 size={14} aria-hidden="true" /> : <PauseCircle size={14} aria-hidden="true" />}{t(s.enabled ? 'arx_active' : 'bkp_sched_off')}
                </span>
              </p>
              <p className="text-fg-muted">
                {s.scope === 'full' ? t('arx_bk_scope_full') : s.scope === 'system' ? t('arx_bk_scope_system')
                  : t('arx_bk_scope_user').replace('{email}', users.find((u) => u.id === s.targetUserId)?.email ?? s.targetUserId ?? '—')}
                {s.scope !== 'system' && ` · ${s.secondCopy ? t('bkp_fmt_copy') : s.format === 'snapshot' ? t('bkp_fmt_snapshot') : fill(t('bkp_fmt_full_copy'), { format: formatLabel(s.format, '') })}`} · {describeCron(s.cron)} <code className="font-mono text-xs">({s.cron})</code>
              </p>
              <p className="text-fg-muted">{t('bkp_col_keep')}: {s.secondCopy ? t('bkp_copy_keep') : rulesText(s)}</p>
              <p className="flex flex-wrap items-center gap-2 text-fg-muted">
                {t('arx_rt_last_run')}: {s.lastRunAt && <span className="tabular-nums">{fmt.date(s.lastRunAt)}</span>} <StateText label={scheduleStatusLabel(s.lastStatus)} />
              </p>
              {isSwitchable(s) && <SwitchOffer schedule={s} busy={toIncremental.isPending} onSwitch={() => toIncremental.mutate(s)} />}
            </div>
            <Can area="servers" access="write" mode="hide">
              <div className="flex">
                <button type="button" className="btn-icon p-1.5" disabled={runNow.isPending} onClick={() => runNow.mutate(s.id)} title={t('arx_bk_run_now')} aria-label={`${t('arx_bk_run_now')}: ${s.name}`}><Play size={16} aria-hidden="true" /></button>
                <button type="button" className="btn-icon p-1.5" onClick={() => setEditing(s)} title={t('action_edit')} aria-label={`${t('action_edit')}: ${s.name}`}><Pencil size={16} aria-hidden="true" /></button>
                <button type="button" className="btn-icon p-1.5 hover:text-danger-fg" disabled={remove.isPending} onClick={() => void askDelete(s)} title={t('action_delete')} aria-label={`${t('action_delete')}: ${s.name}`}><Trash2 size={16} aria-hidden="true" /></button>
              </div>
            </Can>
          </li>
        ))}
      </ul>
      <Can area="servers" access="write" mode="hide">
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-secondary" onClick={() => setEditing('new')}><Plus size={14} aria-hidden="true" /> {t('arx_bk_sched_new')}</button>
          {needsRecommendedSetup(schedules) && (
            <button type="button" className="btn-secondary" disabled={setup.isPending} onClick={() => void setup.ask()}>{t('arx_bk_setup_recommended')}</button>
          )}
        </div>
      </Can>
      <ImportSection />
      <Coverage schedules={schedules} />
      {editing && <ScheduleEditor initial={editing === 'new' ? null : editing} users={users} onClose={() => setEditing(null)} />}
    </>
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
    <div className="space-y-1 pt-1">
      <p className="text-fg-muted">
        {figures ? fill(t('bkp_switch_saving'), { n: figures.n, total: fmt.bytes(figures.total), one: fmt.bytes(figures.one) }) : t('bkp_switch_hint')}
      </p>
      <Can area="servers" access="write" mode="hide">
        <button type="button" className="btn-secondary" disabled={busy} onClick={onSwitch} aria-label={`${t('bkp_switch')}: ${schedule.name}`}>{t('bkp_switch')}</button>
      </Can>
    </div>
  );
}

const COVERAGE_UI: Record<CoverageState, { label: TranslationKey; className: string; icon: ReactNode }> = {
  covered: { label: 'arx_bk_cov_covered', className: 'text-success-fg', icon: <CheckCircle2 size={14} aria-hidden="true" /> },
  partial: { label: 'arx_bk_cov_partial', className: 'text-warning-fg', icon: <AlertCircle size={14} aria-hidden="true" /> },
  missing: { label: 'arx_bk_cov_missing', className: 'text-danger-fg', icon: <XCircle size={14} aria-hidden="true" /> },
  manual: { label: 'arx_bk_cov_manual', className: 'text-fg-muted', icon: <MinusCircle size={14} aria-hidden="true" /> },
};

function Coverage({ schedules }: { schedules: BackupSchedule[] }) {
  const t = useT();
  return (
    <section aria-labelledby="bk-coverage">
      <h3 id="bk-coverage" className="text-sm font-semibold text-fg">{t('arx_bk_auto_title')}</h3>
      <p className="mt-0.5 text-sm text-fg-muted">{t('arx_bk_auto_desc')}</p>
      <ul className="mt-2 divide-y divide-line text-sm">
        {backupCoverage(schedules).map((c) => (
          <li key={c.what} className="flex items-start gap-2 py-1.5">
            <span className={`inline-flex w-36 shrink-0 items-center gap-1 ${COVERAGE_UI[c.state].className}`}>{COVERAGE_UI[c.state].icon}{t(COVERAGE_UI[c.state].label)}</span>
            <span className="text-fg">{c.what}<span className="block text-fg-muted">{c.detail}</span></span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ─── Manual backups ─────────────────────────────────────────────────────────

function ManualRetention({ canWrite }: { canWrite: boolean }) {
  const t = useT();
  const { data, isError, refetch } = useQuery<RetentionSettings>({
    queryKey: [BACKUPS_KEY, 'retention-settings'], queryFn: () => api.get<RetentionSettings>('/admin/backups/settings/retention'),
  });
  if (!data) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  return <ManualRetentionForm key={String(data.manualRetentionDays)} stored={data.manualRetentionDays} canWrite={canWrite} />;
}

function ManualRetentionForm({ stored, canWrite }: { stored: number | null; canWrite: boolean }) {
  const t = useT();
  const confirm = useConfirm();
  const [on, setOn] = useState(stored !== null);
  const [days, setDays] = useState(stored ?? 90);
  const value = on ? days : null;
  const dirty = value !== stored;
  useReportDirty(dirty);
  const valid = !on || (Number.isInteger(days) && days >= 1 && days <= 3650);
  const warning = fill(t('bkp_manual_warn'), { days });
  const save = useBackupWrite((v: number | null) => api.put('/admin/backups/settings/retention', { manualRetentionDays: v }), () => t('bkp_manual_saved'));
  const onSave = async () => {
    if (value !== null && !(await confirm({ title: t('bkp_manual_confirm_title'), message: warning, confirmLabel: t('bkp_manual_confirm_ok') }))) return;
    save.mutate(value);
  };
  return (
    <>
      {!canWrite && <p className="text-sm text-fg-muted">{t('bkp_manual_readonly')}</p>}
      <fieldset disabled={!canWrite} className="space-y-3">
        <legend className="mb-2 text-sm font-semibold text-fg">{t('bkp_manual_title')}</legend>
        <label className="flex items-center gap-2 text-sm text-fg">
          <input type="radio" name="bk-manual" className="accent-accent" checked={!on} onChange={() => setOn(false)} />{t('bkp_manual_keep')}
        </label>
        <label className="flex items-center gap-2 text-sm text-fg">
          <input type="radio" name="bk-manual" className="accent-accent" checked={on} onChange={() => setOn(true)} />{t('bkp_manual_expire')}
        </label>
        {on && (
          <div className="max-w-xs">
            <label htmlFor="bk-manual-days" className="field-label">{t('bkp_manual_days')}</label>
            <NumberInput id="bk-manual-days" className="input" min={1} max={3650} value={days} onValueChange={setDays} />
          </div>
        )}
      </fieldset>
      {on && <Notice tone="warn">{warning}</Notice>}
      {dirty && (
        <SaveBar count={1} saving={save.isPending} canWrite={canWrite && valid} error={save.error ? errorMessage(save.error) : null}
          onSave={() => void onSave()} onDiscard={() => { save.reset(); setOn(stored !== null); setDays(stored ?? 90); }} />
      )}
    </>
  );
}
