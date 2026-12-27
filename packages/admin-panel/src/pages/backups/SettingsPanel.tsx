import { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, KeyRound, MinusCircle, Plus, XCircle } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import { Can } from '../../components/Can.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { EditPanel, useReportDirty } from '../../components/EditPanel.js';
import { NumberInput } from '../../components/NumberInput.js';
import { SaveBar } from '../../components/SaveBar.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { useAccessStore } from '../../store/access.js';
import { backupCoverage, type CoverageState } from '../../lib/backupRestore.js';
import { copiesAtOnce } from '../../lib/backupImport.js';
import { fill } from '../../lib/backupOverview.js';
import { ImportSection, IMPORT_SECTION_ID } from './ImportSection.js';
import { RetentionTab } from './RetentionTab.js';
import { ScheduleCard } from './ScheduleCard.js';
import { ScheduleEditor } from './ScheduleEditor.js';
import { StorageBudget } from './StorageSettings.js';
import {
  openSettingsTab, scheduleCardId, BACKUPS_KEY, LoadError, Notice, useBackupUsers, useBackupWrite, useFmt, useErrorText, useSchedules, useStorageRoom, type BackupSchedule,
} from './shared.js';

interface EncryptionState { encrypted: boolean; keySource: 'env' | 'derived' | null; keyId?: string; error?: string }
type LockMode = 'GOVERNANCE' | 'COMPLIANCE';
interface ObjectLockSettings { enabled: boolean; mode: LockMode; days: number }
interface ObjectLockState {
  settings: ObjectLockSettings;
  bucket: { available: true } | { available: false; reason: 'not-enabled' | 'unreachable'; detail?: string };
}

/** "Einstellungen" of the backups (area servers read; changes as noted per section). */
export function SettingsPanel({ onClose, onStarted }: { onClose: () => void; onStarted: () => void }) {
  const t = useT();
  // these settings are changed by the organisation management only (API: 403 for everyone else)
  const orgAdmin = useAccessStore((s) => s.role) === 'ORGANIZATION_MANAGEMENT';
  return (
    <EditPanel kind="backups" title={t('bkp_settings')} subtitle={t('nav_backups')} onClose={onClose} tabs={[
      { id: 'schedules', label: t('bkp_set_schedules'), content: <Schedules onStarted={onStarted} /> },
      { id: 'retention', label: t('bsc_ret_title'), content: <RetentionTab canWriteManual={orgAdmin} /> },
      { id: 'storage', label: t('bkp_set_storage'), content: <StorageBudget canWrite={orgAdmin} /> },
      { id: 'protection', label: t('bkp_set_protection'), content: <><Encryption /><ObjectLock canWrite={orgAdmin} /></> },
    ]} />
  );
}

// ─── Schedules ──────────────────────────────────────────────────────────────

/** The time, again every minute: the cards count down to the next run. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function Schedules({ onStarted }: { onStarted: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  const now = useNow();
  const { data: schedules, isError, refetch } = useSchedules(true);
  const { data: users = [] } = useBackupUsers();
  const [editing, setEditing] = useState<BackupSchedule | 'new' | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const runNow = useBackupWrite((id: string) => api.post(`/admin/backups/schedules/${id}/run-now`, {}), () => { onStarted(); return t('arx_bk_sched_triggered'); });
  const remove = useBackupWrite((id: string) => api.delete(`/admin/backups/schedules/${id}`), () => t('arx_bk_sched_deleted'));
  // future runs only; what the old ZIP backups would free is counted right away and shown below
  const toIncremental = useBackupWrite(async (s: BackupSchedule) => {
    await api.put(`/admin/backups/schedules/${s.id}`, { format: 'snapshot' });
    await api.post('/admin/backups/store/import?dryRun=1', {}).catch(() => undefined); // the section offers it again
  }, (_, s) => {
    document.getElementById(IMPORT_SECTION_ID)?.scrollIntoView({ block: 'nearest' });
    return fill(t('bkp_switched'), { name: s.name });
  });

  if (!schedules) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  const askDelete = async (s: BackupSchedule) => {
    if (await confirm({ title: t('arx_bk_sched_delete_title').replace('{name}', s.name), message: t('arx_bk_sched_delete_msg'), confirmLabel: t('action_delete') })) remove.mutate(s.id);
  };
  const create = (className: string) => (
    <Can area="servers" access="write" mode="hide">
      <button type="button" className={className} onClick={() => setEditing('new')}><Plus size={14} aria-hidden="true" />{t('bsc_create')}</button>
    </Can>
  );

  return (
    <>
      {created && (
        <Notice tone="info" action={<button type="button" className="underline hover:no-underline" onClick={() => openSettingsTab('retention', scheduleCardId(created))}>{t('bsc_ret_set')}</button>}>
          {t('bsc_ret_created')}
        </Notice>
      )}
      {schedules.length === 0 ? (
        <div className="card flex flex-col items-center gap-3 py-8 text-center">
          <p className="text-sm text-fg-muted">{t('bsc_empty')}</p>
          {create('btn-primary')}
        </div>
      ) : (
        <>
          <div className="flex justify-end">{create('btn-secondary')}</div>
          <ul className="space-y-3">
            {schedules.map((s) => (
              <ScheduleCard key={s.id} schedule={s} users={users} now={now}
                runBusy={runNow.isPending} removeBusy={remove.isPending} switchBusy={toIncremental.isPending}
                onRun={() => runNow.mutate(s.id)} onEdit={() => setEditing(s)} onDelete={() => void askDelete(s)} onRetention={() => openSettingsTab('retention', scheduleCardId(s.id))} onSwitch={() => toIncremental.mutate(s)} />
            ))}
          </ul>
        </>
      )}
      <ImportSection />
      <Coverage schedules={schedules} />
      {editing && <ScheduleEditor initial={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onCreated={setCreated} />}
    </>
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

// ─── Protection ─────────────────────────────────────────────────────────────

function Encryption() {
  const t = useT();
  // the state of the key, never the key itself
  const { data } = useQuery<EncryptionState>({
    queryKey: [BACKUPS_KEY, 'encryption'], queryFn: () => api.get<EncryptionState>('/admin/backups/encryption'), staleTime: 5 * 60_000, meta: { silentError: true },
  });
  if (!data) return null;
  return (
    <section aria-labelledby="bk-enc" className="space-y-2">
      <h3 id="bk-enc" className="text-sm font-semibold text-fg">{t('bkp_enc_title')}</h3>
      {!data.encrypted ? <Notice tone="error">{t('arx_bk_enc_missing')}: {data.error}</Notice> : (
        <div className="space-y-2 text-sm text-fg-muted">
          <p className="flex items-start gap-2">
            <KeyRound size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{t('arx_bk_enc_on')} <code className="font-mono">{data.keyId?.slice(0, 8)}</code>). {data.keySource === 'env' && t('arx_bk_enc_env')}</span>
          </p>
          {data.keySource !== 'env' && <Notice tone="warn">{t('arx_bk_enc_derived')}</Notice>}
        </div>
      )}
    </section>
  );
}

function ObjectLock({ canWrite }: { canWrite: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const queryKey = [BACKUPS_KEY, 'object-lock'];
  const { data } = useQuery<ObjectLockState>({
    queryKey, queryFn: () => api.get<ObjectLockState>('/admin/backups/object-lock'), staleTime: 60_000, meta: { silentError: true },
  });
  const errorText = useErrorText();
  const fmt = useFmt();
  const { data: room } = useStorageRoom();
  const [form, setForm] = useState<ObjectLockSettings | null>(null);
  useEffect(() => { if (data) setForm(data.settings); }, [data]);
  const save = useMutation({
    mutationFn: (s: ObjectLockSettings) => api.put<ObjectLockState>('/admin/backups/object-lock', s),
    onSuccess: () => { toast.success(t('rte_lock_saved')); void qc.invalidateQueries({ queryKey }); },
  });
  const dirty = !!data && !!form && (form.enabled !== data.settings.enabled || form.mode !== data.settings.mode || form.days !== data.settings.days);
  useReportDirty(dirty);
  if (!data || !form) return null;
  // enabling needs a lock-capable bucket; switching it off always works
  const locked = !canWrite || (!data.bucket.available && !data.settings.enabled);
  const daysValid = Number.isInteger(form.days) && form.days >= 1 && form.days <= 3650;
  return (
    <section aria-labelledby="bk-lock" className="space-y-3 border-t border-line pt-4">
      <div>
        <h3 id="bk-lock" className="text-sm font-semibold text-fg">{t('rte_lock_title')}</h3>
        <p className="mt-0.5 text-sm text-fg-muted">{t('rte_lock_desc')}</p>
      </div>
      {!data.bucket.available && (
        <Notice tone="warn">{t(data.bucket.reason === 'not-enabled' ? 'rte_lock_unavailable_not_enabled' : 'rte_lock_unavailable_unreachable')}</Notice>
      )}
      {!canWrite && <p className="text-sm text-fg-muted">{t('rte_lock_readonly')}</p>}
      <fieldset disabled={locked} className="space-y-3 disabled:opacity-60">
        <label className="flex items-center gap-2 text-sm text-fg">
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} className="accent-accent" />{t('rte_lock_enabled')}
        </label>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div>
            <label htmlFor="bk-lock-mode" className="field-label">{t('rte_lock_mode')}</label>
            <select id="bk-lock-mode" className="input" value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value as LockMode })}>
              <option value="GOVERNANCE">{t('rte_lock_mode_governance')}</option>
              <option value="COMPLIANCE">{t('rte_lock_mode_compliance')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="bk-lock-days" className="field-label">{t('rte_lock_days')}</label>
            <NumberInput id="bk-lock-days" className="input" min={1} max={3650} value={form.days} onValueChange={(n) => setForm({ ...form, days: n })} />
          </div>
        </div>
        {form.enabled && form.mode === 'COMPLIANCE' && <p className="text-sm text-warning-fg">{t('rte_lock_compliance_warn')}</p>}
        {form.enabled && daysValid && room && (
          <p className="text-sm text-fg-muted">
            {fill(t('bks_lock_copies'), { n: copiesAtOnce(form.days), one: fmt.bytes(room.copy.expectedBytes), size: fmt.bytes(copiesAtOnce(form.days) * room.copy.expectedBytes) })}
            {room.storageBudgetBytes !== null && ` ${fill(t('bks_lock_budget'), { size: fmt.bytes(room.storageBudgetBytes), used: fmt.bytes(room.usedBytes) })}`}
          </p>
        )}
      </fieldset>
      {dirty && (
        <SaveBar count={1} saving={save.isPending} canWrite={canWrite && daysValid} error={save.error ? errorText(save.error) : null}
          onSave={() => save.mutate(form)} onDiscard={() => { save.reset(); setForm(data.settings); }} />
      )}
    </section>
  );
}
