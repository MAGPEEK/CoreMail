import { useId, useState, type CSSProperties } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, RefreshCw } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import { Can } from '../../components/Can.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { SaveBar } from '../../components/SaveBar.js';
import { Toggle } from '../../components/Toggle.js';
import { useT } from '../../i18n/useT.js';
import { fill, healthReasonKey, utcToday, type HealthReason } from '../../lib/backupOverview.js';
import { budgetText, type StorageRoom } from '../../lib/backupImport.js';
import { barSegments, limitInput, SEGMENT_KEYS, SOURCE_KEYS, type BarSegment, type SegmentId } from '../../lib/backupStorage.js';
import { ExternalStorage } from './ExternalStorage.js';
import { useOverview } from './OverviewTab.js';
import { BACKUPS_KEY, LoadError, Notice, useBackupWrite, useErrorText, useFmt, useStorageRoom } from './shared.js';

/** Columns as wide as the place allows: two on a page, one in a narrow panel. */
const COLUMNS = 'grid items-start gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,24rem),1fr))]';
const CARD_TITLE = 'text-base font-semibold text-fg';

/** "Speicher": what the server read from the storage, the limit an admin may set, and what the backups need. */
export function StorageBudget({ canWrite }: { canWrite: boolean }) {
  const t = useT();
  const { data, isError, refetch } = useStorageRoom();
  if (!data) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  return <StorageView key={String(data.storageBudgetBytes)} room={data} canWrite={canWrite} />;
}

interface LimitForm { on: boolean; text: string; bad: boolean; belowUsed: boolean; setOn: (on: boolean) => void; setText: (text: string) => void }

function StorageView({ room, canWrite }: { room: StorageRoom; canWrite: boolean }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const errorText = useErrorText();
  const stored = budgetText(room.storageBudgetBytes);
  const [on, setOn] = useState(room.storageBudgetBytes !== null);
  const [text, setText] = useState(stored);
  const dirty = on !== (room.storageBudgetBytes !== null) || (on && text.trim() !== stored);
  const limit = limitInput(on, text, room.usedBytes);
  const bad = limit.bytes === undefined;
  const save = useBackupWrite((v: number | null) => api.put('/admin/backups/settings/storage', { storageBudgetBytes: v }), () => t('bks_saved'));
  const resetMoved = useBackupWrite(() => api.delete('/admin/backups/settings/storage/moved'), () => t('bkxt_moved_reset_done'));
  const onResetMoved = async () => {
    if (await confirm({ title: t('bkxt_moved_reset_title'), message: t('bkxt_moved_reset_msg'), confirmLabel: t('bkxt_moved_reset') })) resetMoved.mutate(undefined);
  };
  const onSave = async () => {
    if (limit.bytes === undefined) return;
    if (limit.belowUsed && !(await confirm({
      title: t('bkst_limit_confirm_title'), message: fill(t('bkst_limit_below_used'), { used: fmt.bytes(room.usedBytes) }), confirmLabel: t('bkst_limit_confirm_ok'), tone: 'primary',
    }))) return;
    save.mutate(limit.bytes);
  };
  return (
    <>
      <StorageWarnings />
      {room.placeKnown === false && <Notice tone="warn">{t('bkxt_place_unknown')}</Notice>}
      {room.moved && (
        <Notice tone="warn">
          {fill(t('bkxt_moved'), { date: fmt.date(room.moved.at), n: room.moved.runs })}
          {canWrite && <button type="button" className="ml-2 underline" onClick={() => void onResetMoved()}>{t('bkxt_moved_reset')}</button>}
        </Notice>
      )}
      <div className={COLUMNS}>
        <div className="space-y-4">
          <AvailableCard room={room} canWrite={canWrite} form={{ on, text, bad, belowUsed: limit.belowUsed, setOn, setText }} />
          <ExternalStorage room={room} canWrite={canWrite} />
        </div>
        <div className="space-y-4">
          <UsageCard room={room} />
          <RunStepsCard room={room} />
        </div>
      </div>
      {dirty && (
        <SaveBar count={1} saving={save.isPending} canWrite={canWrite && !bad} error={save.error ? errorText(save.error) : null}
          onSave={() => void onSave()} onDiscard={() => { save.reset(); setOn(room.storageBudgetBytes !== null); setText(stored); }} />
      )}
    </>
  );
}

/** What the overview says about the storage, in the same words. */
function StorageWarnings() {
  const t = useT();
  const fmt = useFmt();
  const { data } = useOverview(utcToday().slice(0, 7));
  const reasons = (data?.health.reasons ?? []).filter((r) => r.code.startsWith('store-') || r.code.startsWith('copy-'));
  if (!reasons.length) return null;
  const text = (r: HealthReason): string => fill(t(healthReasonKey(r)), { missing: fmt.bytes(r.missingBytes ?? null), copyDate: fmt.date(r.lastCopyAt ?? null) });
  return (
    <ul aria-label={t('bkst_warnings')} className="space-y-2">
      {reasons.map((r) => <li key={r.code}><Notice tone={r.level === 'error' ? 'error' : 'warn'}>{text(r)}</Notice></li>)}
    </ul>
  );
}

function AvailableCard({ room, canWrite, form }: { room: StorageRoom; canWrite: boolean; form: LimitForm }) {
  const t = useT();
  const fmt = useFmt();
  const qc = useQueryClient();
  const id = useId();
  const { detection } = room;
  const detected = detection.freeBytes !== null;
  const { on, text } = form;
  const bad = form.bad && text.trim() !== ''; // an empty field is not an error yet; saving stays blocked
  const detect = useBackupWrite(
    (_: void) => api.post<StorageRoom>('/admin/backups/settings/storage/detect', {}),
    (r) => { qc.setQueryData([BACKUPS_KEY, 'storage'], r); if (r.detection.freeBytes === null) { toast(t('bkst_detect_none')); return; } return t('bkst_detect_done'); },
  );
  return (
    <div className="space-y-4">
      <section aria-labelledby={`${id}-title`} className="card space-y-4">
        <h3 id={`${id}-title`} className={CARD_TITLE}>{t('bkst_avail_title')}</h3>
        <div>
          {detected && (
            <p className="text-2xl font-semibold tabular-nums text-fg">
              {fill(t('bkst_free_of'), { free: fmt.bytes(detection.freeBytes), total: fmt.bytes(detection.totalBytes) })}
            </p>
          )}
          <p className={detected ? 'text-sm text-fg-muted' : 'text-base font-medium text-fg'}>{t(SOURCE_KEYS[detection.source])}</p>
          {detected && <p className="mt-1 text-sm text-fg-muted">{t('bkst_whole_storage')}</p>}
          {room.budgetBytes !== null && <p className="mt-2 text-sm text-fg">{fill(t('bkst_budget'), { size: fmt.bytes(room.budgetBytes) })}</p>}
          <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
            <span>{fill(t('bkst_checked'), { date: fmt.date(detection.detectedAt) })}</span>
            <Can area="servers" access="write">
              <button type="button" className="btn-secondary inline-flex items-center gap-1.5 text-xs" disabled={detect.isPending} onClick={() => detect.mutate()}>
                <RefreshCw size={14} aria-hidden="true" className={detect.isPending ? 'animate-spin motion-reduce:animate-none' : ''} />{t('bkst_detect')}
              </button>
            </Can>
          </p>
        </div>
        <div className="space-y-3 border-t border-line pt-4">
          {!canWrite && <p className="text-sm text-fg-muted">{t('bkp_manual_readonly')}</p>}
          <div className="flex items-center gap-3">
            <Toggle active={on} onToggle={() => form.setOn(!on)} disabled={!canWrite} label={t('bkst_limit_switch')} />
            <span className="text-sm text-fg" aria-hidden="true">{t('bkst_limit_switch')}</span>
          </div>
          {on && (
            <div className="max-w-xs">
              <label htmlFor={`${id}-limit`} className="field-label">{t('bkst_limit_label')}</label>
              <input id={`${id}-limit`} className="input tabular-nums" inputMode="decimal" autoComplete="off" disabled={!canWrite} value={text}
                onChange={(e) => form.setText(e.target.value)} aria-invalid={bad} aria-describedby={`${id}-limit-hint`} />
              <p id={`${id}-limit-hint`} className={`mt-1 text-xs ${bad ? 'text-danger-fg' : 'text-fg-muted'}`}>
                {bad ? t('bkst_limit_invalid') : t(detected ? 'bkst_limit_hint_detected' : 'bkst_limit_hint_unknown')}
              </p>
            </div>
          )}
          {form.belowUsed && <Notice tone="warn">{fill(t('bkst_limit_below_used'), { used: fmt.bytes(room.usedBytes) })}</Notice>}
        </div>
      </section>
      {!detected && <Notice tone="info">{t('bkst_unknown_info')}</Notice>}
    </div>
  );
}

/** Lines in the colour of the text, so every part differs by more than its colour. */
const hatch = (deg: number): CSSProperties => ({ backgroundImage: `repeating-linear-gradient(${deg}deg, currentColor 0 2px, transparent 2px 7px)` });
const SEGMENT_LOOK: Record<SegmentId, { className: string; style?: CSSProperties }> = {
  used: { className: 'bg-accent' },
  copy: { className: 'bg-accent/25 text-accent-fg', style: hatch(45) },
  reserve: { className: 'bg-surface-3 text-fg-subtle', style: hatch(135) },
  free: { className: 'bg-surface' },
};

function Swatch({ id }: { id: SegmentId }) {
  const look = SEGMENT_LOOK[id];
  return <span aria-hidden="true" className={`mt-1 inline-block h-3 w-3 shrink-0 rounded-sm border border-line-strong ${look.className}`} style={look.style} />;
}

function UsageBar({ segments, label }: { segments: readonly BarSegment[]; label: string }) {
  const t = useT();
  const fmt = useFmt();
  return (
    <div role="img" aria-label={label} className="flex h-6 w-full gap-0.5 overflow-hidden rounded border border-line-strong bg-surface p-0.5">
      {segments.filter((s) => s.bytes > 0).map((s) => (
        <span key={s.id} title={`${t(SEGMENT_KEYS[s.id])}: ${fmt.bytes(s.bytes)}`} className={`h-full min-w-[3px] rounded-sm ${SEGMENT_LOOK[s.id].className}`}
          style={{ ...SEGMENT_LOOK[s.id].style, width: `${s.percent}%` }} />
      ))}
    </div>
  );
}

function Figure({ value, label }: { value: string; label: string }) {
  return (
    <div>
      <dd className="text-2xl font-semibold tabular-nums text-fg">{value}</dd>
      <dt className="text-xs text-fg-muted">{label}</dt>
    </div>
  );
}

function UsageCard({ room }: { room: StorageRoom }) {
  const t = useT();
  const fmt = useFmt();
  const id = useId();
  const { segments } = barSegments(room);
  const alt = `${t('bkst_bar_alt')}: ${segments.map((s) => `${t(SEGMENT_KEYS[s.id])} ${fmt.bytes(s.bytes)}`).join(', ')}`;
  return (
    <section aria-labelledby={`${id}-title`} className="card space-y-4">
      <h3 id={`${id}-title`} className={CARD_TITLE}>{t('bkst_usage_title')}</h3>
      {segments.length > 0 && <UsageBar segments={segments} label={alt} />}
      <ul className="grid gap-x-4 gap-y-1 text-sm [grid-template-columns:repeat(auto-fit,minmax(13rem,1fr))]">
        {segments.map((s) => (
          <li key={s.id} className="flex items-start gap-2">
            <Swatch id={s.id} />
            <span className="text-fg-muted">{t(SEGMENT_KEYS[s.id])}: <span className="tabular-nums text-fg">{fmt.bytes(s.bytes)}</span></span>
          </li>
        ))}
      </ul>
      {room.budgetBytes === null && <p className="text-sm text-fg-muted">{t('bkst_bar_unknown')}</p>}
      {room.budgetBytes !== null && !room.copy.fits && <Notice tone="warn">{fill(t('bks_copy_missing'), { size: fmt.bytes(room.copy.missingBytes) })}</Notice>}
      <dl className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(9rem,1fr))]">
        <Figure value={fmt.bytes(room.usedBytes)} label={t('bkst_fig_used')} />
        <Figure value={fmt.bytes(room.copy.expectedBytes)} label={t('bkst_fig_copy')} />
        <Figure value={fmt.bytes(room.peakBytes)} label={t('bkst_fig_peak')} />
      </dl>
    </section>
  );
}

function RunStep({ text, size, last = false }: { text: string; size: string | null; last?: boolean }) {
  return (
    <li className="flex items-start gap-2">
      <div className="min-w-0 flex-1 text-sm">
        <p className="text-fg">{text}</p>
        {size && <p className="tabular-nums text-fg-muted">{size}</p>}
      </div>
      {!last && <ArrowRight size={16} aria-hidden="true" className="mt-0.5 hidden shrink-0 text-fg-subtle [@container_(min-width:32rem)]:block" />}
    </li>
  );
}

function RunStepsCard({ room }: { room: StorageRoom }) {
  const t = useT();
  const fmt = useFmt();
  const id = useId();
  const { storedBytes, expectedBytes } = room.copy;
  // sizes only for a previous copy that exists: before the first one there are no two copies
  const size = (bytes: number, sign = ''): string | null => (storedBytes > 0 ? `${sign}${fmt.bytes(bytes)}` : null);
  return (
    <section aria-labelledby={`${id}-title`} className="card space-y-3 [container-type:inline-size]">
      <h3 id={`${id}-title`} className={CARD_TITLE}>{t('bkst_run_title')}</h3>
      <p className="text-sm text-fg-muted">{t('bkst_run_intro')}</p>
      {/* by the width of the card: four columns with arrows, or a list without them */}
      <ol className="grid gap-x-2 gap-y-3 [@container_(min-width:32rem)]:grid-cols-4">
        <RunStep text={t('bkst_step_1')} size={size(storedBytes)} />
        <RunStep text={t('bkst_step_2')} size={size(expectedBytes, '+ ')} />
        <RunStep text={t('bkst_step_3')} size={size(storedBytes + expectedBytes)} />
        <RunStep text={t('bkst_step_4')} size={size(expectedBytes)} last />
      </ol>
    </section>
  );
}
