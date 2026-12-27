/** Section "Manuelle Sicherungen" of the tab "Aufbewahrung": how long backups started by hand are kept. */
import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, CalendarClock, Shield, type LucideIcon } from 'lucide-react';
import { api } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { NumberInput } from '../../components/NumberInput.js';
import { useT } from '../../i18n/useT.js';
import { useLanguageStore } from '../../store/language.js';
import { errorMessage } from '../../lib/errors.js';
import { fill, needsRetentionConfirm, retentionCutoffDate } from '../../lib/backupOverview.js';
import { daysText, BACKUPS_KEY, LoadError, useBackupWrite } from './shared.js';

interface RetentionSettings { manualRetentionDays: number | null }

const QUICK_DAYS = [14, 30, 45, 90];

type Report = (id: string, dirty: boolean) => void;

export function ManualRetention({ canWrite, report }: { canWrite: boolean; report: Report }) {
  const t = useT();
  const { data, isError, refetch } = useQuery<RetentionSettings>({
    queryKey: [BACKUPS_KEY, 'retention-settings'], queryFn: () => api.get<RetentionSettings>('/admin/backups/settings/retention'),
  });
  if (!data) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  return <ManualRetentionForm key={String(data.manualRetentionDays)} stored={data.manualRetentionDays} canWrite={canWrite} report={report} />;
}

function ManualRetentionForm({ stored, canWrite, report }: { stored: number | null; canWrite: boolean; report: Report }) {
  const t = useT();
  const locale = useLanguageStore((s) => s.lang) === 'de' ? 'de-DE' : 'en-GB';
  const confirm = useConfirm();
  /** "nach 1 Tag" / "nach 5 Tagen" */
  const after = (n: number): string => fill(t(n === 1 ? 'bsc_man_after_one' : 'bsc_man_after'), { n });
  const [on, setOn] = useState(stored !== null);
  const [days, setDays] = useState(stored ?? 90);
  const value = on ? days : null;
  const dirty = value !== stored;
  useEffect(() => { report('manual', dirty); return () => report('manual', false); }, [report, dirty]);
  const valid = !on || (Number.isInteger(days) && days >= 1 && days <= 3650);
  const save = useBackupWrite((v: number | null) => api.put('/admin/backups/settings/retention', { manualRetentionDays: v }), () => t('bkp_manual_saved'));
  const onSave = async () => {
    if (value !== null && needsRetentionConfirm(stored, value)
      && !(await confirm({ title: t('bkp_manual_confirm_title'), message: fill(t('bkp_manual_warn'), { after: after(value) }), confirmLabel: t('bkp_manual_confirm_ok') }))) return;
    save.mutate(value);
  };

  return (
    <section id="bk-ret-manual" aria-labelledby="bk-ret-manual-title" className="space-y-4">
      <div>
        <h4 id="bk-ret-manual-title" className="text-sm font-semibold text-fg">{t('bkp_set_manual')}</h4>
        <p className="mt-0.5 text-sm text-fg-muted">{t('bsc_man_desc')}</p>
        {!canWrite && <p className="mt-2 text-sm text-fg-muted">{t('bkp_manual_readonly')}</p>}
      </div>

      {/* shortcut: no count or size of the manual backups — the API cannot list them without paging through every run */}
      <div className="card space-y-1">
        <p className="text-sm text-fg-muted">{t('bsc_man_current')}</p>
        <p>
          <span className={`gap-1.5 rounded-full ${stored === null ? 'badge-gray' : 'badge-green'}`}>
            {stored === null ? <Shield size={14} aria-hidden="true" /> : <CalendarClock size={14} aria-hidden="true" />}
            {stored === null ? t('bsc_man_keep_title') : fill(t('bsc_man_current_days'), { after: after(stored) })}
          </span>
        </p>
      </div>

      <fieldset disabled={!canWrite} className="disabled:opacity-60">
        <legend className="mb-2 text-sm font-semibold text-fg">{t('bkp_manual_title')}</legend>
        <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
          <RuleCard icon={Shield} checked={!on} onSelect={() => setOn(false)} title={t('bsc_man_keep_title')} text={t('bsc_man_keep_text')}>
            <span className="badge-gray rounded-full">{t('bsc_man_keep_pill')}</span>
          </RuleCard>
          <RuleCard icon={CalendarClock} checked={on} onSelect={() => setOn(true)} title={t('bkp_manual_expire')} text={t('bsc_man_expire_text')} />
        </div>
        {on && (
          <div className="mt-3 space-y-3 rounded-lg border border-line bg-surface-2 p-4 text-sm">
            <div className="flex flex-wrap items-end gap-3">
              <div>
                <label htmlFor="bk-manual-days" className="field-label">{t('bsc_man_duration')}</label>
                <div className="flex items-center gap-2">
                  <NumberInput id="bk-manual-days" className="input w-28" min={1} max={3650} value={days} onValueChange={setDays} />
                  <span className="text-fg-muted">{t(days === 1 ? 'bsc_man_unit_one' : 'bsc_man_unit')}</span>
                </div>
              </div>
              <div role="group" aria-label={t('bsc_man_quick')} className="flex flex-wrap gap-2">
                {QUICK_DAYS.map((n) => (
                  <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)}
                    className={`btn-secondary rounded-full ${days === n ? 'border-accent-fg font-semibold text-accent-fg' : ''}`}>
                    {fill(t('bkp_rules_short'), { days: n })}
                  </button>
                ))}
              </div>
            </div>
            {valid && <>
              <p className="text-fg-muted">
                {fill(t('bsc_man_cutoff'), { date: retentionCutoffDate(days).toLocaleDateString(locale, { dateStyle: 'long' }) })}
              </p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-fg">
                <span>{t('bsc_man_day_first')}</span>
                <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-line-strong" />
                <span className="text-fg-muted">{fill(t('bsc_man_span'), { days: daysText(t, days) })}</span>
                <span aria-hidden="true" className="flex min-w-4 flex-1 items-center text-fg-muted"><span className="h-px flex-1 bg-line-strong" /><ArrowRight size={14} /></span>
                <span>{fill(t('bsc_man_day_last'), { day: days + 1 })}</span>
              </div>
            </>}
          </div>
        )}
      </fieldset>

      {on && (
        <p className="flex items-start gap-2 rounded border border-warning-line bg-warning-bg px-3 py-2 text-sm text-warning-fg">
          <AlertTriangle size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span><strong className="font-semibold">{t('bsc_man_warn_title')}</strong> {t('bsc_man_warn_text')}</span>
        </p>
      )}
      {save.error && <p role="alert" className="text-sm text-danger-fg">{errorMessage(save.error)}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {dirty && (
          <button type="button" className="btn-secondary" onClick={() => { save.reset(); setOn(stored !== null); setDays(stored ?? 90); }}>{t('action_cancel')}</button>
        )}
        <button type="button" className="btn-primary" disabled={!canWrite || !dirty || !valid || save.isPending} onClick={() => void onSave()}>{t('action_save')}</button>
      </div>
    </section>
  );
}

/** A radio button drawn as a card; the native radio brings the arrow keys. */
function RuleCard({ icon: Icon, checked, onSelect, title, text, children }: {
  icon: LucideIcon; checked: boolean; onSelect: () => void; title: string; text: string; children?: ReactNode;
}) {
  return (
    <label className={`flex h-full cursor-pointer items-start gap-3 rounded-lg border p-4 ${checked ? 'border-accent-fg bg-surface-2' : 'border-line'}`}>
      <input type="radio" name="bk-manual" className="mt-1 accent-accent" checked={checked} onChange={onSelect} />
      <span className="min-w-0 space-y-2">
        <span className="flex items-center gap-2 text-sm font-medium text-fg"><Icon size={16} className="shrink-0" aria-hidden="true" />{title}</span>
        <span className="block text-sm text-fg-muted">{text}</span>
        {children}
      </span>
    </label>
  );
}
