import { Fragment, useId, useState, type CSSProperties } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import { Can } from '../../components/Can.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { SaveBar } from '../../components/SaveBar.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { fmtNum } from '../../lib/format.js';
import { fill, healthReasonKey, utcToday, type HealthReason } from '../../lib/backupOverview.js';
import { budgetText, type StorageRoom } from '../../lib/backupImport.js';
import { barSegments, forecast, limitInput, SEGMENT_KEYS, type BarSegment, type SegmentId } from '../../lib/backupStorage.js';
import { ExternalStorage } from './ExternalStorage.js';
import { useOverview } from './OverviewTab.js';
import { BACKUPS_KEY, LoadError, Notice, ToneIcon, TONE_TEXT, useBackupWrite, useCopyTarget, useErrorText, useFmt, useStorageRoom } from './shared.js';

const STACK = 'flex flex-col gap-4';
const CARD_TITLE = 'text-base font-semibold text-fg';

/** "Speicher": how full the storage is, whether the next monthly copy fits, and the external storage. */
export function StorageBudget({ canWrite }: { canWrite: boolean }) {
  const t = useT();
  const { data, isError, refetch } = useStorageRoom();
  if (!data) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  return <StorageView key={String(data.storageBudgetBytes)} room={data} canWrite={canWrite} />;
}

interface LimitForm { on: boolean; text: string; bad: boolean; belowUsed: boolean; open: boolean; setOn: (on: boolean) => void; setText: (text: string) => void; setOpen: (open: boolean) => void }

function StorageView({ room, canWrite }: { room: StorageRoom; canWrite: boolean }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const errorText = useErrorText();
  const stored = budgetText(room.storageBudgetBytes);
  const [on, setOn] = useState(room.storageBudgetBytes !== null);
  const [text, setText] = useState(stored);
  const [open, setOpen] = useState(false);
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
          {fill(t('bkxt_moved'), { date: fmt.date(room.moved.at) })}
          {canWrite && <button type="button" className="ml-2 underline" onClick={() => void onResetMoved()}>{t('bkxt_moved_reset')}</button>}
        </Notice>
      )}
      <div className={STACK}>
        <UsageCard room={room} canWrite={canWrite} form={{ on, text, bad, belowUsed: limit.belowUsed, open, setOn, setText, setOpen }} />
        <ExternalStorage room={room} canWrite={canWrite} />
      </div>
      {dirty && (
        <SaveBar count={1} saving={save.isPending} canWrite={canWrite && !bad} error={save.error ? errorText(save.error) : null}
          onSave={() => void onSave()} onDiscard={() => { save.reset(); setOn(room.storageBudgetBytes !== null); setText(stored); setOpen(false); }} />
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

/** Lines in the colour of the text, so every part differs by more than its colour. */
const hatch = (deg: number): CSSProperties => ({ backgroundImage: `repeating-linear-gradient(${deg}deg, currentColor 0 2px, transparent 2px 7px)` });
const SEGMENT_LOOK: Record<SegmentId, { className: string; style?: CSSProperties }> = {
  backups: { className: 'bg-accent' },
  other: { className: 'bg-surface-3 text-fg-subtle', style: hatch(135) },
  copy: { className: 'bg-accent/25 text-accent-fg', style: hatch(45) },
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
      {segments.map((s) => (
        <span key={s.id} title={`${t(SEGMENT_KEYS[s.id])}: ${fmt.bytes(s.bytes)}`} className={`h-full min-w-[3px] rounded-sm ${SEGMENT_LOOK[s.id].className}`}
          style={{ ...SEGMENT_LOOK[s.id].style, width: `${s.percent}%` }} />
      ))}
    </div>
  );
}

const FORECAST = {
  fits: { key: 'bkst_fc_fits', tone: 'ok' }, missing: { key: 'bkst_fc_missing', tone: 'warn' },
  external: { key: 'bkst_fc_external', tone: 'ok' }, 'external-failed': { key: 'bkst_fc_external_failed', tone: 'warn' }, unknown: { key: 'bkst_fc_unknown', tone: 'muted' },
} as const;

/** The limit an admin may set: one row; the field appears only on demand. */
function LimitRow({ room, canWrite, form }: { room: StorageRoom; canWrite: boolean; form: LimitForm }) {
  const t = useT();
  const fmt = useFmt();
  const id = useId();
  const detected = room.detection.freeBytes !== null;
  const bad = form.bad && form.text.trim() !== ''; // an empty field is not an error yet; saving stays blocked
  if (!form.on || !form.open) {
    return (
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="text-fg">{form.on && !form.bad ? fill(t('bkst_limit_is'), { size: `${form.text.trim()} GB` }) : t('bkst_limit_none')}</span>
        {canWrite && <button type="button" className="underline hover:no-underline" onClick={() => { form.setOn(true); form.setOpen(true); }}>{t(form.on ? 'bkst_limit_edit' : 'bkst_limit_set')}</button>}
        {canWrite && form.on && <button type="button" className="underline hover:no-underline" onClick={() => form.setOn(false)}>{t('bkst_limit_clear')}</button>}
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <div className="max-w-xs">
        <label htmlFor={`${id}-limit`} className="field-label">{t('bkst_limit_label')}</label>
        <input id={`${id}-limit`} className="input tabular-nums" inputMode="decimal" autoComplete="off" autoFocus disabled={!canWrite} value={form.text}
          onChange={(e) => form.setText(e.target.value)} aria-invalid={bad} aria-describedby={`${id}-limit-hint`} />
        <p id={`${id}-limit-hint`} className={`mt-1 text-xs ${bad ? 'text-danger-fg' : 'text-fg-muted'}`}>
          {bad ? t('bkst_limit_invalid') : t(detected ? 'bkst_limit_hint_detected' : 'bkst_limit_hint_unknown')}
        </p>
      </div>
      {form.belowUsed && <Notice tone="warn">{fill(t('bkst_limit_below_used'), { used: fmt.bytes(room.usedBytes) })}</Notice>}
    </div>
  );
}

function UsageCard({ room, canWrite, form }: { room: StorageRoom; canWrite: boolean; form: LimitForm }) {
  const t = useT();
  const fmt = useFmt();
  const qc = useQueryClient();
  const id = useId();
  const { detection } = room;
  const detected = detection.freeBytes !== null;
  const segments = barSegments(room);
  const { data: copyTarget } = useCopyTarget();
  const next = forecast(room, copyTarget?.check);
  const alt = `${t('bkst_bar_alt')}: ${segments.map((s) => `${t(SEGMENT_KEYS[s.id])} ${fmt.bytes(s.bytes)}`).join(', ')}`;
  const detect = useBackupWrite(
    (_: void) => api.post<StorageRoom>('/admin/backups/settings/storage/detect', {}),
    (r) => { qc.setQueryData([BACKUPS_KEY, 'storage'], r); if (r.detection.freeBytes === null) { toast(t('bkst_detect_none')); return; } return t('bkst_detect_done'); },
  );
  return (
    <section aria-labelledby={`${id}-title`} className="card space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <h3 id={`${id}-title`} className={CARD_TITLE}>{t('bkst_usage_title')}</h3>
        <Can area="servers" access="write">
          <button type="button" className="btn-secondary inline-flex shrink-0 items-center gap-1.5 text-xs" disabled={detect.isPending}
            title={fill(t('bkst_checked'), { date: fmt.date(detection.detectedAt) })} onClick={() => detect.mutate()}>
            <RefreshCw size={14} aria-hidden="true" className={detect.isPending ? 'animate-spin motion-reduce:animate-none' : ''} />{t('bkst_detect')}
          </button>
        </Can>
      </div>
      <div>
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-3xl font-semibold tabular-nums text-fg">
            {detected ? fill(t('bkst_free'), { free: fmt.bytes(detection.freeBytes) }) : fill(t('bkst_used_only'), { used: fmt.bytes(room.usedBytes) })}
          </span>
          <span className="text-sm text-fg-muted">{detected ? fill(t('bkst_of_total'), { total: fmt.bytes(detection.totalBytes) }) : t('bkst_size_unknown')}</span>
        </p>
        <p className={`mt-1 inline-flex items-start gap-1.5 text-sm ${TONE_TEXT[FORECAST[next.state].tone]}`}>
          <span className="mt-0.5"><ToneIcon tone={FORECAST[next.state].tone} /></span>
          {fill(t(FORECAST[next.state].key), { size: fmt.bytes(next.bytes) })}
        </p>
        {!detected && room.budgetBytes === null && <p className="mt-1 text-sm text-fg-muted">{t('bkst_unknown_short')}</p>}
        {detection.nodes && detection.nodes.answered < detection.nodes.asked && (
          <p className={`mt-1 inline-flex items-start gap-1.5 text-sm ${TONE_TEXT.warn}`}>
            <span className="mt-0.5"><ToneIcon tone="warn" /></span>{fill(t('bkst_nodes_silent'), { n: detection.nodes.answered, m: detection.nodes.asked })}
          </p>
        )}
      </div>
      {segments.length > 0 && <UsageBar segments={segments} label={alt} />}
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {segments.map((s) => (
          <li key={s.id} className="flex items-start gap-2">
            <Swatch id={s.id} />
            <span className="text-fg-muted">{t(SEGMENT_KEYS[s.id])} <span className="tabular-nums text-fg">{fmt.bytes(s.bytes)}</span></span>
          </li>
        ))}
      </ul>
      <div className="border-t border-line pt-3">
        <LimitRow room={room} canWrite={canWrite} form={form} />
      </div>
      <UsageDetails />
    </section>
  );
}

/** Technical figures of the stored backups, closed by default. */
function UsageDetails() {
  const t = useT();
  const fmt = useFmt();
  const { data } = useOverview(utcToday().slice(0, 7));
  if (!data) return null;
  const { runs, copyBytes, store } = data.storage;
  const facts: Array<[TranslationKey, string]> = [['bkp_detail_runs', fmtNum(runs)]];
  if (copyBytes > 0) facts.push(['bkp_detail_copy', fmt.bytes(copyBytes)]);
  if (store && store.bytes !== null) facts.push(['bkp_detail_store', store.dedupFactor === null ? fmt.bytes(store.bytes) : fill(t('bkp_detail_store_value'), { size: fmt.bytes(store.bytes), factor: fmtNum(store.dedupFactor) })]);
  if (store?.lastCheckAt) facts.push(['bkp_detail_check', fill(t(store.checkFailed ? 'bkp_detail_check_failed' : 'bkp_detail_check_ok'), { date: fmt.date(store.lastCheckAt) })]);
  if (store?.lastGc) {
    facts.push(['bkp_detail_gc', fill(t(store.lastGc.status === 'COMPLETED' ? 'bkp_detail_gc_ok' : 'bkp_detail_gc_failed'), { date: fmt.date(store.lastGc.at), size: fmt.bytes(store.lastGc.deletedBytes) })]);
  }
  return (
    <details className="border-t border-line pt-3 text-sm">
      <summary className="cursor-pointer text-fg-muted">{t('bkp_detail')}</summary>
      <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[max-content_minmax(0,1fr)]">
        {facts.map(([key, value]) => (
          <Fragment key={key}>
            <dt className="text-fg-muted">{t(key)}</dt>
            <dd className="tabular-nums text-fg">{value}</dd>
          </Fragment>
        ))}
      </dl>
    </details>
  );
}
