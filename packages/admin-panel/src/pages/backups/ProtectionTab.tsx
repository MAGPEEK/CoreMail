/**
 * Content of the settings tab "Schutz" (title: bpr_title, subtitle: bpr_subtitle): the state of the
 * backup encryption and the Object Lock form. Everything shown comes from the backup-service.
 *
 * A page frame with its own save buttons uses `useLockForm` + `ProtectionContent`
 * (dirty, canSave, saving, save, reset); `ProtectionTab` brings its own SaveBar.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, AlertTriangle, CheckCircle2, ChevronRight, Copy, KeyRound, MinusCircle, ShieldCheck, XCircle } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { useReportDirty } from '../../components/EditPanel.js';
import { NumberInput } from '../../components/NumberInput.js';
import { SaveBar } from '../../components/SaveBar.js';
import { Toggle } from '../../components/Toggle.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { copiesAtOnce } from '../../lib/backupImport.js';
import { fill, type Tone } from '../../lib/backupOverview.js';
import {
  encryptedPercent, encryptionView, lockDaysValid, lockRisks, lockView, LOCK_MAX_DAYS,
  type EncryptionState, type LockMode, type ObjectLockSettings, type ObjectLockState,
} from '../../lib/backupProtection.js';
import { copyToClipboard } from '../../utils/clipboard.js';
import { BACKUPS_KEY, LoadError, Notice, useErrorText, useFmt, useStorageRoom } from './shared.js';

const LOCK_QUERY = [BACKUPS_KEY, 'object-lock'];
const PILL: Partial<Record<Tone, { className: string; icon: typeof CheckCircle2 }>> = {
  ok: { className: 'badge-green', icon: CheckCircle2 },
  warn: { className: 'badge-yellow', icon: AlertCircle },
  error: { className: 'badge-red', icon: XCircle },
  muted: { className: 'badge-gray', icon: MinusCircle },
};
const HELP_KEYS: TranslationKey[] = ['bpr_lock_help_1', 'bpr_lock_help_2', 'bpr_lock_help_3', 'bpr_lock_help_4', 'bpr_lock_help_5'];

/** State word with an icon: never told by colour alone. */
function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  const { className, icon: Icon } = PILL[tone] ?? PILL.muted!;
  return <span className={`gap-1 whitespace-nowrap rounded-full ${className}`}><Icon size={14} aria-hidden="true" />{children}</span>;
}

function IconBox({ children }: { children: ReactNode }) {
  return <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-line bg-surface-2 text-fg-muted">{children}</span>;
}

// "1 Tag", "90 Tage"
const daysText = (t: ReturnType<typeof useT>, n: number) => fill(t(n === 1 ? 'bpr_days_one' : 'bpr_days_many'), { n });

// ─── Encryption ─────────────────────────────────────────────────────────────

function KeyIdChip({ id }: { id: string }) {
  const t = useT();
  const [said, setSaid] = useState('');
  const copy = () => copyToClipboard(id).then(() => setSaid(t('bpr_enc_key_id_copied')), () => setSaid(t('bpr_enc_key_id_copy_failed')));
  return (
    <li className="badge-gray gap-1.5">
      <span>{t('bpr_enc_key_id')}:</span>
      {/* short form as a label; the copy button gives the whole id */}
      <code className="font-mono text-fg">{id.slice(0, 8)}</code>
      <button type="button" className="btn-icon p-0.5" onClick={() => void copy()} title={t('bpr_enc_key_id_copy')} aria-label={t('bpr_enc_key_id_copy')}>
        <Copy size={14} aria-hidden="true" />
      </button>
      {/* announced on every copy, also the second one */}
      <span role="status" className={said ? 'text-fg' : 'sr-only'}>{said}</span>
    </li>
  );
}

function EncryptionCard() {
  const t = useT();
  const fmt = useFmt();
  // the state of the key, never the key itself
  const { data, isError, refetch } = useQuery<EncryptionState>({
    queryKey: [BACKUPS_KEY, 'encryption'], queryFn: () => api.get<EncryptionState>('/admin/backups/encryption'), staleTime: 5 * 60_000, meta: { silentError: true },
  });
  if (!data) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  const view = encryptionView(data);
  const pct = encryptedPercent(data.stored);
  return (
    <section aria-labelledby="bpr-enc" className="card space-y-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="bpr-enc" className="text-base font-medium text-fg">{t('bkp_enc_title')}</h3>
        <Pill tone={view.tone}>{t(view.pill)}</Pill>
      </div>
      <div className="flex items-start gap-3">
        <IconBox><KeyRound size={18} aria-hidden="true" /></IconBox>
        <div className="min-w-0">
          <p className="font-medium text-fg">{t('bpr_enc_heading')}</p>
          <p className="text-fg-muted">{t(view.text)}</p>
        </div>
      </div>
      {view.state === 'off' ? (
        <Notice tone="error">{t('bpr_enc_error')} <span className="break-words">{data.error}</span></Notice>
      ) : (
        <>
          <ul className="flex flex-wrap items-center gap-2">
            {data.cipher && <li className="badge-green" title={t('bpr_enc_cipher')}><span className="sr-only">{t('bpr_enc_cipher')}: </span>{data.cipher}</li>}
            {view.source && <li className="badge-gray" title={t('bpr_enc_source')}><span className="sr-only">{t('bpr_enc_source')}: </span>{t(view.source)}</li>}
            {data.keyId && <KeyIdChip id={data.keyId} />}
          </ul>
          {data.keyId && <p className="text-fg-muted">{t('bpr_enc_key_id_hint')}</p>}
          {view.advice && (
            <div role="note" className={`flex items-start gap-2 rounded border px-3 py-2 ${view.state === 'own' ? 'border-line bg-surface-2 text-fg' : 'border-warning-line bg-warning-bg text-warning-fg'}`}>
              <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warning-fg" aria-hidden="true" />
              <p><strong className="font-semibold">{t('bpr_enc_advice_label')}</strong> {t(view.advice)}</p>
            </div>
          )}
        </>
      )}
      {pct !== null && data.stored && (
        <p className="text-fg-muted">
          <strong className="font-semibold text-fg">{t('bpr_enc_share_label')}</strong>{' '}
          {data.stored.unencrypted === 0 ? fill(t('bpr_enc_share_all'), { total: data.stored.total })
            : fill(t('bpr_enc_share_some'), { pct, n: data.stored.unencrypted, total: data.stored.total, date: fmt.date(data.stored.newestUnencryptedAt) })}
        </p>
      )}
    </section>
  );
}

// ─── Object Lock ────────────────────────────────────────────────────────────

/** The Object Lock form: what a frame needs to offer save and cancel itself. */
export interface LockForm {
  data: ObjectLockState | undefined;
  isError: boolean;
  refetch: () => void;
  form: ObjectLockSettings | null;
  setForm: (next: ObjectLockSettings) => void;
  canWrite: boolean;
  dirty: boolean;
  /** dirty, valid and allowed. */
  canSave: boolean;
  saving: boolean;
  error: string | null;
  /** Asks first when the change makes the lock stricter. */
  save: () => Promise<void>;
  reset: () => void;
}

export function useLockForm(canWrite: boolean): LockForm {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const errorText = useErrorText();
  const fmt = useFmt();
  const { data: room } = useStorageRoom();
  const { data, isError, refetch } = useQuery<ObjectLockState>({
    queryKey: LOCK_QUERY, queryFn: () => api.get<ObjectLockState>('/admin/backups/object-lock'), staleTime: 60_000, meta: { silentError: true },
  });
  const [form, setForm] = useState<ObjectLockSettings | null>(null);
  useEffect(() => { if (data) setForm(data.settings); }, [data]);
  const mutation = useMutation({
    mutationFn: (s: ObjectLockSettings) => api.put<ObjectLockState>('/admin/backups/object-lock', s),
    onSuccess: () => { toast.success(t('rte_lock_saved')); void qc.invalidateQueries({ queryKey: LOCK_QUERY }); },
  });
  const dirty = !!data && !!form && (form.enabled !== data.settings.enabled || form.mode !== data.settings.mode || form.days !== data.settings.days);
  useReportDirty(dirty);
  const canSave = dirty && canWrite && !!form && lockDaysValid(form.days);

  const save = async () => {
    if (!data || !form || !canSave) return;
    const risks = lockRisks(data.settings, form);
    if (risks.length) {
      const message = [
        ...(risks.includes('enable') ? [fill(t('bpr_confirm_enable'), { days: daysText(t, form.days) })] : []),
        ...(risks.includes('longer') ? [fill(t('bpr_confirm_longer'), { days: daysText(t, form.days), old: daysText(t, data.settings.days) })] : []),
        ...(risks.includes('compliance') ? [t('bpr_confirm_compliance')] : []),
        ...(room ? [fill(t('bks_lock_copies'), { n: copiesAtOnce(form.days), one: fmt.bytes(room.copy.expectedBytes), size: fmt.bytes(copiesAtOnce(form.days) * room.copy.expectedBytes) })] : []),
      ].join(' ');
      if (!(await confirm({ title: t('bpr_confirm_title'), message, confirmLabel: t('bpr_confirm_ok') }))) return;
    }
    mutation.mutate(form);
  };

  return {
    data, isError, refetch: () => void refetch(), form, setForm, canWrite, dirty, canSave, saving: mutation.isPending,
    error: mutation.error ? errorText(mutation.error) : null,
    save, reset: () => { mutation.reset(); if (data) setForm(data.settings); },
  };
}

function LockCard({ lock }: { lock: LockForm }) {
  const t = useT();
  const fmt = useFmt();
  const { data: room } = useStorageRoom();
  const { data, form, setForm } = lock;
  if (!data || !form) return lock.isError ? <LoadError onRetry={lock.refetch} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  const view = lockView(data, lock.canWrite);
  const daysValid = lockDaysValid(form.days);
  const detail = !data.bucket.available && view.state !== 'none' ? data.bucket.detail : undefined;
  return (
    <section aria-labelledby="bpr-lock" className="card space-y-4 text-sm">
      <div className="flex items-start gap-3">
        <IconBox><ShieldCheck size={18} aria-hidden="true" /></IconBox>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id="bpr-lock" className="text-base font-medium text-fg">{t('bpr_lock_title')}</h3>
            {/* the state the server has, not the unsaved switch below */}
            <Pill tone={view.pill.tone}>{t(view.pill.key)}</Pill>
          </div>
          <p className="text-fg-muted">{t('rte_lock_desc')}</p>
        </div>
      </div>

      {view.notice && (
        <Notice tone={view.notice.tone}>
          <p>{t(view.notice.key)}</p>
          {detail && <p className="mt-1 break-words">{t('bpr_lock_server_detail')} <code className="font-mono text-xs">{detail}</code></p>}
        </Notice>
      )}

      <details className="group rounded border border-line">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 font-medium text-fg [&::-webkit-details-marker]:hidden">
          <ChevronRight size={14} className="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden="true" />{t('bpr_lock_help')}
        </summary>
        <ul className="list-disc space-y-1 border-t border-line py-2 pl-8 pr-3 text-fg-muted">
          {HELP_KEYS.map((k) => <li key={k}>{t(k)}</li>)}
        </ul>
      </details>

      <fieldset disabled={view.disabled} {...(view.disabledReason ? { 'aria-describedby': 'bpr-lock-why' } : {})} className="min-w-0 space-y-3">
        <legend className="sr-only">{t('bpr_lock_title')}</legend>
        <div className="flex flex-wrap items-center gap-2">
          <Toggle active={form.enabled} onToggle={() => setForm({ ...form, enabled: !form.enabled })} disabled={view.disabled} label={t('rte_lock_enabled')} />
          <span className={view.disabled ? 'text-fg-muted' : 'text-fg'} aria-hidden="true">{t('rte_lock_enabled')}</span>
        </div>
        {view.disabledReason && <p id="bpr-lock-why" className="text-fg-muted">{t(view.disabledReason)}</p>}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor="bpr-lock-mode" className="field-label">{t('rte_lock_mode')}</label>
            <select id="bpr-lock-mode" className="input" aria-describedby="bpr-lock-mode-help" value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value as LockMode })}>
              <option value="GOVERNANCE">{t('rte_lock_mode_governance')}</option>
              <option value="COMPLIANCE">{t('rte_lock_mode_compliance')}</option>
            </select>
          </div>
          <div className="min-w-0">
            <label htmlFor="bpr-lock-days" className="field-label">{t('rte_lock_days')}</label>
            <NumberInput id="bpr-lock-days" className="input" min={1} max={LOCK_MAX_DAYS} value={form.days} onValueChange={(n) => setForm({ ...form, days: n })}
              aria-invalid={!daysValid} aria-describedby="bpr-lock-summary" />
          </div>
        </div>
        <p id="bpr-lock-mode-help" className={form.mode === 'COMPLIANCE' ? 'text-warning-fg' : 'text-fg-muted'}>
          {t(form.mode === 'COMPLIANCE' ? 'bpr_lock_mode_help_compliance' : 'bpr_lock_mode_help_governance')}
        </p>
        <p id="bpr-lock-summary" className={daysValid ? 'text-fg-muted' : 'text-danger-fg'}>
          {!daysValid ? t('bpr_lock_days_invalid') : fill(t(form.enabled ? 'bpr_lock_summary_on' : 'bpr_lock_summary_after'), { days: daysText(t, form.days) })}
        </p>
      </fieldset>

      {form.enabled && daysValid && (
        <div className="space-y-1 text-fg-muted">
          {room && (
            <p>
              {fill(t('bks_lock_copies'), { n: copiesAtOnce(form.days), one: fmt.bytes(room.copy.expectedBytes), size: fmt.bytes(copiesAtOnce(form.days) * room.copy.expectedBytes) })}
              {room.storageBudgetBytes !== null && ` ${fill(t('bks_lock_budget'), { size: fmt.bytes(room.storageBudgetBytes), used: fmt.bytes(room.usedBytes) })}`}
            </p>
          )}
          <p>{t('bpr_lock_incremental')}</p>
          <p>{t('bpr_lock_existing')}</p>
        </div>
      )}
    </section>
  );
}

/** Both cards, without save buttons: for a frame that calls `useLockForm` itself. */
export function ProtectionContent({ lock }: { lock: LockForm }) {
  return (
    <div className="space-y-4">
      <EncryptionCard />
      <LockCard lock={lock} />
    </div>
  );
}

/** The tab with its own save bar. */
export function ProtectionTab({ canWrite }: { canWrite: boolean }) {
  const lock = useLockForm(canWrite);
  return (
    <>
      <ProtectionContent lock={lock} />
      {(lock.dirty || lock.error) && (
        <SaveBar count={lock.dirty ? 1 : 0} saving={lock.saving} canWrite={lock.canSave} error={lock.error} onSave={() => void lock.save()} onDiscard={lock.reset} />
      )}
    </>
  );
}
