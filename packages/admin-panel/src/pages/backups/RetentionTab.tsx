/** Tab "Aufbewahrung" of the backup settings: how long the backups of every schedule and the manual ones are kept. */
import { useCallback, useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { Calendar, ChevronDown, History, Lock, type LucideIcon } from 'lucide-react';
import { api } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { WriteGuard } from '../../components/Can.js';
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { errorMessage } from '../../lib/errors.js';
import {
  cronIntervalDays, estimateKeptRuns, fill, keepForm, parseKeepForm, retentionSentence, settingsPath, KEEP_FIELDS, KEEP_REASON_KEYS,
  type KeepField, type KeepForm, type KeepRules, type RetentionPreview,
} from '../../lib/backupOverview.js';
import { ManualRetention } from './ManualRetention.js';
import { scheduleCardId, BACKUPS_KEY, LoadError, useBackupWrite, useFmt, useSchedules, type BackupSchedule } from './shared.js';

const RULE_LABELS: Record<KeepField, TranslationKey> = {
  keepLast: 'bsc_ret_last', keepDaily: 'bsc_ret_daily', keepWeekly: 'bsc_ret_weekly', keepMonthly: 'bsc_ret_monthly', keepYearly: 'bsc_ret_yearly',
};

type Report = (id: string, dirty: boolean) => void;

export function RetentionTab({ canWriteManual }: { canWriteManual: boolean }) {
  const t = useT();
  const { data: schedules, isError, refetch } = useSchedules(true);
  // one leave guard for all cards and the manual rule
  const [dirty, setDirty] = useState<ReadonlySet<string>>(new Set());
  const report = useCallback<Report>((id, isDirty) => setDirty((prev) => {
    if (prev.has(id) === isDirty) return prev;
    const next = new Set(prev);
    if (isDirty) next.add(id); else next.delete(id);
    return next;
  }), []);
  useUnsavedChanges(dirty.size > 0);
  const navigate = useNavigate();
  const { hash } = useLocation();
  const loaded = !!schedules;
  // "Ändern" of a schedule: its card, once it is there
  useEffect(() => {
    const el = loaded && hash ? document.getElementById(hash.slice(1)) : null;
    el?.scrollIntoView({ block: 'start' });
    el?.focus();
  }, [loaded, hash]);

  return (
    <div className="space-y-6">
      <section aria-labelledby="bk-ret-schedules" className="space-y-3">
        <h4 id="bk-ret-schedules" className="text-sm font-semibold text-fg">{t('bkp_set_schedules')}</h4>
        {!schedules ? (isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>)
          : schedules.length === 0 ? (
            <p className="text-sm text-fg-muted">
              {t('bsc_ret_none')}{' '}
              <button type="button" className="text-accent-fg underline hover:no-underline" onClick={() => navigate(settingsPath('schedules'))}>{t('bsc_ret_to_schedules')}</button>
            </p>
          ) : (
            <WriteGuard area="servers">
              <ul className="grid grid-cols-1 items-start gap-3 xl:grid-cols-2">
                {schedules.map((s) => <RetentionCard key={s.id} schedule={s} report={report} />)}
              </ul>
            </WriteGuard>
          )}
      </section>

      <ManualRetention canWrite={canWriteManual} report={report} />

      <section aria-labelledby="bk-ret-protect" className="space-y-2">
        <h4 id="bk-ret-protect" className="text-sm font-semibold text-fg">{t('bsc_man_protect')}</h4>
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <ProtectCard icon={Lock} title={t('bsc_man_pinned_title')} text={t('bsc_man_pinned_text')} />
          <ProtectCard icon={History} title={t('bsc_man_newest_title')} text={t('bsc_man_newest_text')} />
          <ProtectCard icon={Calendar} title={t('bsc_man_old_title')} text={t('bsc_man_old_text')} />
        </ul>
      </section>
    </div>
  );
}

function ProtectCard({ icon: Icon, title, text }: { icon: LucideIcon; title: string; text: string }) {
  return (
    <li className="space-y-1 rounded-lg border border-line p-3 text-sm">
      <Icon size={16} className="text-fg-muted" aria-hidden="true" />
      <p className="font-medium text-fg">{title}</p>
      <p className="text-fg-muted">{text}</p>
    </li>
  );
}

const previewOf = (id: string, rules: Partial<KeepRules>) => api.post<RetentionPreview>(`/admin/backups/schedules/${id}/retention-preview`, rules);

function RetentionCard({ schedule: s, report }: { schedule: BackupSchedule; report: Report }) {
  const t = useT();
  const kind = s.scope === 'full' ? t('arx_bk_scope_full') : s.scope === 'system' ? t('arx_bk_scope_system') : t('arx_bk_scope_single');
  return (
    <li id={scheduleCardId(s.id)} tabIndex={-1} className="card space-y-3 text-sm">
      <div>
        <h5 className="break-words text-sm font-medium text-fg">{s.name}</h5>
        <p className="text-fg-muted">{kind}</p>
      </div>
      {/* the monthly ZIP copy has no rules: only the newest one is kept */}
      {s.secondCopy ? <p className="text-fg-muted">{t('bkp_copy_keep')}</p> : <RulesForm key={JSON.stringify(keepForm(s))} schedule={s} report={report} />}
    </li>
  );
}

function RulesForm({ schedule: s, report }: { schedule: BackupSchedule; report: Report }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const [keep, setKeep] = useState<KeepForm>(() => keepForm(s));
  const [open, setOpen] = useState(() => KEEP_FIELDS.some((k) => s[k]));
  const dirty = JSON.stringify(keep) !== JSON.stringify(keepForm(s));
  useEffect(() => { report(s.id, dirty); return () => report(s.id, false); }, [report, s.id, dirty]);

  const result = parseKeepForm(keep);
  const rules = 'rules' in result ? result.rules : null;
  const invalid = 'invalid' in result ? result.invalid : [];

  // stored rules: only for the size of the last run and the growth
  const { data: stored } = useQuery<RetentionPreview>({
    queryKey: [BACKUPS_KEY, 'retention-preview', s.id], queryFn: () => previewOf(s.id, {}), staleTime: 5 * 60_000, meta: { silentError: true },
  });
  const preview = useMutation({ mutationFn: (r: KeepRules) => previewOf(s.id, r), meta: { silentError: true } });
  const rulesKey = JSON.stringify(rules);
  const resetPreview = preview.reset;
  useEffect(() => { resetPreview(); }, [rulesKey, resetPreview]);

  const save = useBackupWrite(async (r: KeepRules) => {
    // a rule that deletes backups is saved only after the numbers were confirmed
    const { expiring } = await previewOf(s.id, r);
    if (expiring.archives > 0 && !(await confirm({
      title: t('bkp_rules_confirm_title'), confirmLabel: t('bkp_rules_confirm_ok'),
      message: fill(t('bkp_rules_confirm'), { ...expiring, size: fmt.bytes(expiring.bytes) }),
    }))) return false;
    await api.put(`/admin/backups/schedules/${s.id}`, r);
    return true;
  }, (saved) => (saved ? t('bsc_ret_saved') : undefined));

  const interval = cronIntervalDays(s.cron);
  const kept = rules && interval ? estimateKeptRuns(rules, interval) : null;
  const growth = stored?.growth;
  const estimate = (n: number): string => {
    if (s.format === 'snapshot') {
      return growth?.storeBytes && growth.dailyBytes !== null
        ? fill(t('bkp_estimate_growth'), { n, size: fmt.bytes(growth.storeBytes), growth: fmt.bytes(growth.dailyBytes) }) : fill(t('bkp_estimate_shared'), { n });
    }
    const lastSize = stored?.lastRunBytes;
    return lastSize ? fill(t('bkp_estimate'), { n, size: fmt.bytes(lastSize), total: fmt.bytes(n * lastSize) }) : fill(t('bkp_estimate_count'), { n });
  };
  const field = (k: keyof KeepForm, label: string, unit?: string) => {
    const bad = invalid.includes(k);
    const id = `bk-${s.id}-${k}`;
    return (
      <div key={k}>
        <label htmlFor={id} className="field-label">{label}</label>
        <div className="flex items-center gap-2">
          <input id={id} {...(unit ? {} : { placeholder: t('bsc_ret_count') })} inputMode="numeric" autoComplete="off" className={`input tabular-nums ${unit ? 'w-24' : 'w-full min-w-0'}`} value={keep[k]}
            onChange={(e) => setKeep({ ...keep, [k]: e.target.value })} aria-invalid={bad} {...(bad ? { 'aria-describedby': `${id}-err` } : {})} />
          {unit && <span className="text-fg-muted">{unit}</span>}
        </div>
        {bad && <p id={`${id}-err`} className="mt-1 text-xs text-danger-fg">{t('bkp_rule_invalid')}</p>}
      </div>
    );
  };

  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (rules && dirty) save.mutate(rules); }}>
      {field('retentionDays', t('bsc_ret_for'), t(keep.retentionDays.trim() === '1' ? 'bsc_man_unit_one' : 'bsc_man_unit'))}
      <button type="button" className="inline-flex items-center gap-1 text-accent-fg" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronDown size={14} className={open ? 'rotate-180' : ''} aria-hidden="true" />{t('bsc_ret_more')}
      </button>
      {open && <div className="grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-3">{KEEP_FIELDS.map((k) => field(k, t(RULE_LABELS[k])))}</div>}
      {rules && <p className="text-fg-muted">{retentionSentence(rules, t)}</p>}
      {kept !== null && <p className="text-xs text-fg-muted">{estimate(kept)}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" disabled={!rules || preview.isPending} onClick={() => preview.mutate(rules!)} aria-label={`${t('bkp_preview')}: ${s.name}`}>{t('bkp_preview')}</button>
        <span className="flex-1" />
        {dirty && <button type="button" className="btn-secondary" onClick={() => setKeep(keepForm(s))}>{t('action_cancel')}</button>}
        <button type="submit" className="btn-primary" disabled={!dirty || !rules || save.isPending} aria-label={`${t('action_save')}: ${s.name}`}>{t('action_save')}</button>
      </div>
      <div aria-live="polite">
        {preview.isError && <p className="text-danger-fg">{t('bkp_preview_failed')} {errorMessage(preview.error)}</p>}
        {preview.data && <PreviewList preview={preview.data} />}
      </div>
    </form>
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
