/** Dialogs of the tab "Aufbewahrung": the keep rules of one schedule, and of the backups started by hand. */
import { useEffect, useId, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { api } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { Modal } from '../../components/Modal.js';
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { errorMessage } from '../../lib/errors.js';
import {
  cronIntervalDays, estimateKeptRuns, fill, keepForm, needsRetentionConfirm, parseKeepForm, KEEP_REASON_KEYS,
  type KeepField, type KeepForm, type KeepRules, type RetentionPreview,
} from '../../lib/backupOverview.js';
import { previewOf, useBackupWrite, useFmt, useRetentionPreview, type BackupSchedule } from './shared.js';

/** Order of the fields: from days to years, then the count. */
const TIERS: ReadonlyArray<[KeepField, TranslationKey, TranslationKey]> = [
  ['keepDaily', 'bsc_ret_daily', 'bsc_man_unit'], ['keepWeekly', 'bsc_ret_weekly', 'bsc_unit_weeks'],
  ['keepMonthly', 'bsc_ret_monthly', 'bsc_unit_months'], ['keepYearly', 'bsc_ret_yearly', 'bsc_unit_years'],
];

function Dialog({ title, onClose, onSubmit, canSave, busy, children }: {
  title: string; onClose: () => void; onSubmit: () => void; canSave: boolean; busy: boolean; children: ReactNode;
}) {
  const t = useT();
  const titleId = useId();
  return (
    <Modal onClose={onClose} labelledBy={titleId} closeOnBackdrop={false} className="flex max-h-[92vh] w-full max-w-lg flex-col rounded-lg bg-surface shadow-xl">
      <form className="flex min-h-0 flex-col" onSubmit={(e) => { e.preventDefault(); if (canSave && !busy) onSubmit(); }}>
        <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
          <h2 id={titleId} className="min-w-0 break-words text-base font-semibold text-fg">{title}</h2>
          <button type="button" onClick={onClose} aria-label={t('action_close')} className="btn-icon"><X size={16} aria-hidden="true" /></button>
        </div>
        <div className="space-y-5 overflow-y-auto px-5 py-4 text-sm">{children}</div>
        <div className="flex justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
          <button type="button" className="btn-secondary" onClick={onClose}>{t('action_cancel')}</button>
          <button type="submit" className="btn-primary" disabled={!canSave || busy}>{busy ? t('action_saving') : t('action_save')}</button>
        </div>
      </form>
    </Modal>
  );
}

export function RetentionDialog({ schedule: s, onClose }: { schedule: BackupSchedule; onClose: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const [stored] = useState(() => keepForm(s));
  const [keep, setKeep] = useState<KeepForm>(stored);
  const dirty = JSON.stringify(keep) !== JSON.stringify(stored);
  useUnsavedChanges(dirty);
  const result = parseKeepForm(keep);
  const rules = 'rules' in result ? result.rules : null;
  const invalid = 'invalid' in result ? result.invalid : [];

  // what the rules would delete, asked once typing has paused
  const [asked, setAsked] = useState<KeepRules | null>(rules);
  const rulesKey = JSON.stringify(rules);
  useEffect(() => {
    const timer = setTimeout(() => setAsked(JSON.parse(rulesKey) as KeepRules | null), 400);
    return () => clearTimeout(timer);
  }, [rulesKey]);
  const preview = useRetentionPreview(s.id, asked);
  const current = JSON.stringify(asked) === rulesKey ? preview.data : undefined;

  const save = useBackupWrite(async (r: KeepRules) => {
    // a rule that deletes backups is saved only after the numbers were confirmed
    const { expiring } = await previewOf(s.id, r);
    if (expiring.archives > 0 && !(await confirm({
      title: t('bkp_rules_confirm_title'), confirmLabel: t('bkp_rules_confirm_ok'),
      message: fill(t('bkp_rules_confirm'), { runs: expiring.runs, size: fmt.bytes(expiring.bytes) }),
    }))) return false;
    await api.put(`/admin/backups/schedules/${s.id}`, r);
    return true;
  }, (saved) => { if (!saved) return undefined; onClose(); return t('bsc_ret_saved'); });

  const interval = cronIntervalDays(s.cron);
  const kept = rules && interval ? estimateKeptRuns(rules, interval) : null;
  const lastSize = preview.data?.lastRunBytes;

  const field = (k: keyof KeepForm, label: TranslationKey, unit: TranslationKey) => {
    const bad = invalid.includes(k);
    const id = `bk-keep-${k}`;
    return (
      <div key={k} className="flex flex-wrap items-center gap-x-3">
        <label htmlFor={id} className="min-w-0 flex-1 text-fg">{t(label)}</label>
        <input id={id} inputMode="numeric" autoComplete="off" className="input w-20 text-right tabular-nums" value={keep[k]} {...(k === 'retentionDays' ? {} : { placeholder: t('bsc_ret_off') })}
          onChange={(e) => setKeep({ ...keep, [k]: e.target.value })} aria-invalid={bad} aria-describedby={`${id}-unit${bad ? ` ${id}-err` : ''}`} />
        <span id={`${id}-unit`} className="w-20 text-fg-muted">{t(k === 'retentionDays' && keep[k].trim() === '1' ? 'bsc_man_unit_one' : unit)}</span>
        {bad && <p id={`${id}-err`} className="mt-1 w-full text-right text-xs text-danger-fg">{t('bkp_rule_invalid')}</p>}
      </div>
    );
  };

  return (
    <Dialog title={fill(t('bsc_ret_title_for'), { name: s.name })} onClose={onClose} onSubmit={() => save.mutate(rules!)} canSave={dirty && !!rules} busy={save.isPending}>
      {field('retentionDays', 'bsc_ret_for', 'bsc_man_unit')}
      <fieldset className="space-y-2">
        <legend className="mb-2 text-fg-muted">{t('bsc_ret_more')}</legend>
        {TIERS.map(([k, label, unit]) => field(k, label, unit))}
      </fieldset>
      {field('keepLast', 'bsc_ret_last', 'bsc_unit_backups')}
      <div className="space-y-1 border-t border-line pt-4" aria-live="polite">
        {kept !== null && (
          <p className="text-fg">{lastSize ? fill(t('bkp_estimate'), { n: kept, size: fmt.bytes(kept * lastSize) }) : fill(t('bkp_estimate_count'), { n: kept })}</p>
        )}
        {preview.isError ? <p className="text-danger-fg">{t('bkp_preview_failed')} {errorMessage(preview.error)}</p>
          : current && <Effect preview={current} />}
        <p className="text-fg-muted">{t('bsc_ret_always')}</p>
      </div>
    </Dialog>
  );
}

/** What the rules do to the backups that exist. */
function Effect({ preview: { expiring, runs } }: { preview: RetentionPreview }) {
  const t = useT();
  const fmt = useFmt();
  if (runs.length === 0) return <p className="text-fg-muted">{t('bkp_preview_empty')}</p>;
  return (
    <>
      <p className={expiring.archives ? 'text-warning-fg' : 'text-fg-muted'}>
        {expiring.archives ? fill(t('bkp_preview_expiring'), { runs: expiring.runs, total: runs.length, size: fmt.bytes(expiring.bytes) }) : t('bkp_preview_none')}
      </p>
      <details>
        <summary className="cursor-pointer text-accent-fg">{t('bsc_ret_list')}</summary>
        <ul tabIndex={0} aria-label={t('bsc_ret_list')} className="mt-2 max-h-48 divide-y divide-line overflow-y-auto rounded border border-line">
          {runs.map((r) => (
            <li key={r.id} className="flex flex-wrap justify-between gap-x-3 px-3 py-1.5">
              <span className="tabular-nums text-fg">{fmt.date(r.createdAt)}</span>
              {r.expiringArchives > 0 ? (
                <span className="text-warning-fg">{r.expiringArchives === r.archives ? t('bkp_preview_goes') : fill(t('bkp_preview_part'), { n: r.expiringArchives, total: r.archives })}</span>
              ) : r.keepReasons.length > 0 && (
                <span className="text-fg-muted">{fill(t('bkp_preview_kept'), { reasons: r.keepReasons.map((k) => t(KEEP_REASON_KEYS[k])).join(', ') })}</span>
              )}
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

export function ManualRetentionDialog({ stored, onClose }: { stored: number | null; onClose: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  const [on, setOn] = useState(stored !== null);
  const [days, setDays] = useState(String(stored ?? 90));
  const parsed = parseKeepForm(keepForm({ retentionDays: /^\d+$/.test(days.trim()) ? Number(days) : 0 }));
  const valid = !on || 'rules' in parsed;
  const value = on && 'rules' in parsed ? parsed.rules.retentionDays : null;
  const dirty = on ? value !== stored : stored !== null;
  useUnsavedChanges(dirty);
  const save = useBackupWrite((v: number | null) => api.put('/admin/backups/settings/retention', { manualRetentionDays: v }), () => { onClose(); return t('bkp_manual_saved'); });
  const onSave = async () => {
    // switching it on spares every backup that exists; only a shorter period deletes some of them
    if (stored !== null && needsRetentionConfirm(stored, value)
      && !(await confirm({ title: t('bkp_manual_confirm_title'), message: t('bkp_manual_warn'), confirmLabel: t('bkp_manual_confirm_ok') }))) return;
    save.mutate(value);
  };
  const option = (checked: boolean, label: TranslationKey, id: string, children?: ReactNode) => (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <label className="flex cursor-pointer items-center gap-3 text-fg">
        <input id={id} type="radio" name="bk-manual" className="accent-accent" checked={checked} onChange={() => setOn(!on)} />{t(label)}
      </label>
      {children}
    </div>
  );
  return (
    <Dialog title={fill(t('bsc_ret_title_for'), { name: t('bkp_set_manual') })} onClose={onClose} onSubmit={() => void onSave()} canSave={dirty && valid} busy={save.isPending}>
      <fieldset className="space-y-3">
        <legend className="sr-only">{t('bkp_manual_title')}</legend>
        {option(!on, 'bsc_man_keep_title', 'bk-manual-keep')}
        {option(on, 'bkp_manual_expire', 'bk-manual-expire', <>
          <input inputMode="numeric" autoComplete="off" className="input w-20 text-right tabular-nums" aria-label={t('bsc_man_duration')} value={days} aria-invalid={!valid}
            onFocus={() => setOn(true)} onChange={(e) => setDays(e.target.value)} {...(valid ? {} : { 'aria-describedby': 'bk-manual-err' })} />
          <span className="text-fg-muted">{t(days.trim() === '1' ? 'bsc_man_unit_one' : 'bsc_unit_after')}</span>
        </>)}
      </fieldset>
      {!valid && <p id="bk-manual-err" className="text-xs text-danger-fg">{t('bkp_rule_invalid')}</p>}
      {on && <p className="text-fg-muted">{stored === null && `${t('bsc_man_new')} `}{t('bsc_ret_always')}</p>}
    </Dialog>
  );
}
