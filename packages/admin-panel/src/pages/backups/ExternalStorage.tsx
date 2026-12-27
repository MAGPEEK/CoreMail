import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { useT } from '../../i18n/useT.js';
import { ApiError } from '../../lib/errors.js';
import { fill } from '../../lib/backupOverview.js';
import type { StorageRoom } from '../../lib/backupImport.js';
import {
  C2_REGIONS, c2Code, c2Fields, FIELD_HINTS, FIELD_KEYS, FORM_KINDS, formKind, formOf, KIND_KEYS, TARGET_FIELDS, targetBody, targetPlace,
  type CopyTargetView, type FormKind, type StoredTarget, type TargetField, type TargetForm,
} from '../../lib/backupStorage.js';
import { restoreErrorKey } from '../../lib/backupItems.js';
import type { Label } from '../../lib/backupOverview.js';
import { BACKUPS_KEY, LoadError, Notice, StateText, ToneIcon, TONE_TEXT, useBackupWrite, useCopyTarget, useErrorText, useFmt } from './shared.js';

const SECRET_KEYS = { s3: 'bkxt_secret_s3', c2: 'bkxt_secret_s3', azure: 'bkxt_secret_azure', sftp: 'bkxt_secret_sftp' } as const;

/** "Externer Speicher": a second place for backups, with what the last check of it found. */
export function ExternalStorage({ room, canWrite }: { room: StorageRoom; canWrite: boolean }) {
  const t = useT();
  const id = useId();
  const [editing, setEditing] = useState(false);
  const { data, isError, refetch } = useCopyTarget();
  const state: Label | null = !data?.target || editing ? null
    : !data.check ? { tone: 'muted', key: 'bkxt_st_none' } : data.check.ok ? { tone: 'ok', key: 'bkxt_st_ok' } : { tone: 'error', key: 'bkxt_st_failed' };
  return (
    <section aria-labelledby={`${id}-title`} className="card space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 id={`${id}-title`} className="text-base font-semibold text-fg">{t('bkxt_title')}</h3>
        {state && <p role="status" className="text-sm font-medium"><StateText label={state} /></p>}
      </div>
      {!!data?.elsewhere && <Notice tone="warn">{fill(t('bkxt_elsewhere'), { n: data.elsewhere })}</Notice>}
      {!data ? (isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>)
        : editing ? <TargetEditor view={data} onDone={() => setEditing(false)} />
          : data.target ? <TargetSummary target={data.target} view={data} room={room} canWrite={canWrite} onEdit={() => setEditing(true)} />
            : (
              <div className="space-y-3">
                <p className="text-sm text-fg-muted">{t('bkxt_intro')}</p>
                {canWrite && <button type="button" className="btn-secondary" onClick={() => setEditing(true)}>{t('bkxt_add')}</button>}
              </div>
            )}
    </section>
  );
}

function Figure({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div>
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-lg font-semibold tabular-nums text-fg">{value}</dd>
      {note && <dd className="text-xs text-fg-muted">{note}</dd>}
    </div>
  );
}

const STEPS = [['write', 'bkxt_step_write'], ['read', 'bkxt_step_read'], ['delete', 'bkxt_step_delete']] as const;

/** One step of the check: its name with an icon, and the result in words for those who do not see the icon. */
function CheckStep({ name, result }: { name: string; result: boolean | null }) {
  const t = useT();
  const tone = result === null ? 'muted' : result ? 'ok' : 'error';
  return (
    <li className={`inline-flex items-center gap-1 ${TONE_TEXT[tone]}`}>
      <ToneIcon tone={tone} />
      <span>{name}<span className="sr-only">: {t(result === null ? 'bkxt_step_skipped' : result ? 'bkxt_step_ok' : 'bkxt_step_failed')}</span></span>
    </li>
  );
}

const MODES = [['overflow', 'bkxt_mode_overflow'], ['always', 'bkxt_mode_always']] as const;

function TargetSummary({ target, view, room, canWrite, onEdit }: { target: StoredTarget; view: CopyTargetView; room: StorageRoom; canWrite: boolean; onEdit: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const id = useId();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const shown = (v: CopyTargetView): void => { qc.setQueryData([BACKUPS_KEY, 'copy-target'], v); };
  const remove = useBackupWrite((_: void) => api.delete('/admin/backups/settings/copy-target'), () => t('bkxt_removed'));
  // the check answers 200 also when it failed: the card shows what it found
  const check = useMutation({
    mutationFn: () => api.post<CopyTargetView>('/admin/backups/settings/copy-target/check', {}),
    onSuccess: (v) => { shown(v); void qc.invalidateQueries({ queryKey: [BACKUPS_KEY, 'storage'] }); },
    onError: (err: Error) => { toast.error(errorText(err)); },
  });
  // the same place and the stored secret, only used differently; the server checks the storage again before it saves
  const setMode = useMutation({
    mutationFn: (mode: StoredTarget['mode']) => api.put<CopyTargetView>('/admin/backups/settings/copy-target', targetBody({ ...formOf(target), mode }, target.hostKey || undefined)),
    onSuccess: (v) => { shown(v); toast.success(t('bkxt_saved')); void qc.invalidateQueries({ queryKey: [BACKUPS_KEY] }); },
    onError: (err: Error) => { toast.error(errorText(err)); },
  });
  const onRemove = async () => {
    if (await confirm({ title: t('bkxt_remove_title'), message: t('bkxt_remove_text'), confirmLabel: t('bkxt_remove'), tone: 'danger' })) remove.mutate();
  };
  const last = view.lastTransfer;
  const failedKey = view.check && !view.check.ok ? restoreErrorKey(view.check.code) ?? 'bkxt_err_failed' : null;
  const busy = check.isPending || setMode.isPending || remove.isPending;
  return (
    <div className="space-y-4">
      <p className="break-words text-sm text-fg-muted">{t(KIND_KEYS[formKind(target)])} · <span className="text-fg">{targetPlace(target, view.folderPath)}</span></p>
      <dl className="grid gap-x-4 gap-y-3 [grid-template-columns:repeat(auto-fit,minmax(8.5rem,1fr))]">
        {room.external?.freeBytes != null
          ? <Figure label={t('bkxt_fig_free')} value={fmt.bytes(room.external.freeBytes)} />
          : <Figure label={t('bkxt_fig_free')} value="—" note={t('bkxt_fig_free_none')} />}
        <Figure label={t('bkxt_fig_stored')} value={fmt.bytes(room.external?.storedBytes ?? 0)} />
        <Figure label={t('bkxt_fig_last')} value={last ? t(last.ok ? 'bkxt_last_ok' : 'bkxt_last_failed') : t('bkxt_last_none')} {...(last ? { note: fmt.date(last.at) } : {})} />
      </dl>
      {view.check && (
        <div className="space-y-2 text-sm">
          <ul aria-label={fill(t('bkxt_checked'), { date: fmt.date(view.check.at) })} className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <li aria-hidden="true" className="text-fg-muted">{fill(t('bkxt_checked'), { date: fmt.date(view.check.at) })}</li>
            {STEPS.map(([step, key]) => <CheckStep key={step} name={t(key)} result={view.check![step]} />)}
          </ul>
          {failedKey && <Notice tone="error">{t(failedKey)}</Notice>}
        </div>
      )}
      <fieldset disabled={!canWrite || busy} className="space-y-1.5">
        <legend className="field-label">{t('bkxt_mode')}</legend>
        {MODES.map(([mode, key]) => (
          <label key={mode} htmlFor={`${id}-${mode}`} className="flex items-start gap-2 text-sm text-fg">
            <input id={`${id}-${mode}`} type="radio" name={`${id}-mode`} className="mt-1" checked={target.mode === mode} onChange={() => setMode.mutate(mode)} />
            <span>{t(key)}</span>
          </label>
        ))}
      </fieldset>
      {canWrite && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => check.mutate()}>{t('bkxt_check_now')}</button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={onEdit}>{t('bkxt_access')}</button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => void onRemove()}>{t('bkxt_remove')}</button>
          {(check.isPending || setMode.isPending) && <span role="status" className="text-sm text-fg-muted">{t('bkxt_checking')}</span>}
        </div>
      )}
    </div>
  );
}

/** Region of Synology C2: it gives endpoint and region. A stored pair stays as it is until another region is chosen. */
function C2Region({ endpoint, onChange }: { endpoint: string | undefined; onChange: (fields: { endpoint: string; region: string }) => void }) {
  const t = useT();
  const id = useId();
  const code = c2Code(endpoint) ?? '';
  const [other, setOther] = useState(code !== '' && !C2_REGIONS.some(([, codes]) => codes.includes(code)));
  const [text, setText] = useState(code);
  const choose = (v: string) => { setOther(v === 'other'); setText(''); onChange(c2Fields(v === 'other' ? '' : v)); };
  const type = (v: string) => { setText(v); onChange(c2Fields(v.trim())); };
  return (
    <>
      <div>
        <label htmlFor={`${id}-region`} className="field-label">{t('bkxt_f_region')}</label>
        <select id={`${id}-region`} className="input" required value={other ? 'other' : code} onChange={(e) => choose(e.target.value)}>
          <option value="" disabled>{t('bkxt_c2_choose')}</option>
          {C2_REGIONS.map(([label, codes]) => (
            <optgroup key={label} label={t(label)}>{codes.map((c) => <option key={c} value={c}>{c}</option>)}</optgroup>
          ))}
          <option value="other">{t('bkxt_c2_other')}</option>
        </select>
      </div>
      {other && (
        <div>
          <label htmlFor={`${id}-code`} className="field-label">{t('bkxt_c2_code')}</label>
          <input id={`${id}-code`} className="input" autoComplete="off" spellCheck={false} autoCapitalize="off" required pattern="\s*[a-z0-9\-]+\s*"
            aria-describedby={`${id}-code-hint`} value={text} onChange={(e) => type(e.target.value)} />
          <p id={`${id}-code-hint`} className="mt-1 text-xs text-fg-muted">{t('bkxt_c2_code_hint')}</p>
        </div>
      )}
    </>
  );
}

function TargetEditor({ view, onDone }: { view: CopyTargetView; onDone: () => void }) {
  const t = useT();
  const id = useId();
  const errorText = useErrorText();
  const [form, setForm] = useState<TargetForm>(() => formOf(view.target));
  const [key, setKey] = useState('');
  /** The fingerprint an SFTP server showed and nobody confirmed yet; `changed` = it replaces a confirmed one. */
  const [shown, setShown] = useState<{ fingerprint: string; changed: boolean } | null>(null);
  const fingerprint = shown?.fingerprint ?? null;
  const setFingerprint = (_: null) => setShown(null);
  const [error, setError] = useState<string | null>(null);
  const qc = useQueryClient();
  // not useBackupWrite: a failed check and an unconfirmed host key are shown in the form, not as a toast
  const save = useMutation({
    mutationFn: (hostKey: string | undefined) => api.put('/admin/backups/settings/copy-target', targetBody({ ...form, secret: (form.kind === 'sftp' && key.trim()) || form.secret }, hostKey)),
    onSuccess: () => { toast.success(t('bkxt_saved')); void qc.invalidateQueries({ queryKey: [BACKUPS_KEY] }); onDone(); },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.status === 409 && err.existingId) setShown({ fingerprint: err.existingId, changed: err.code === 'COPY_TARGET_HOST_CHANGED' });
      else setError(errorText(err));
    },
  });
  const submit = (hostKey?: string) => {
    setError(null);
    save.mutate(hostKey);
  };
  // a new password for the server that showed another key keeps its notice: it is what the confirmation needs
  const change = (patch: Partial<TargetForm>) => { if (!(shown?.changed && Object.keys(patch).join() === 'secret')) setFingerprint(null); setForm({ ...form, ...patch }); };
  const keepsSecret = !!view.target?.hasSecret && formKind(view.target) === form.kind && (form.kind !== 'c2' || view.target.endpoint === form.fields.endpoint);
  const fields: readonly TargetField[] = form.kind === 'c2' ? ['bucket', 'accessKey'] : TARGET_FIELDS[form.kind];
  const folderMissing = form.kind === 'folder' && !view.folderPath;
  const fmt = useFmt();
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div>
        <label htmlFor={`${id}-kind`} className="field-label">{t('bkxt_kind')}</label>
        <select id={`${id}-kind`} className="input" value={form.kind} onChange={(e) => { setKey(''); change({ kind: e.target.value as FormKind, fields: {}, secret: '' }); }}>
          {FORM_KINDS.map((k) => <option key={k} value={k}>{t(KIND_KEYS[k])}</option>)}
        </select>
      </div>
      {form.kind === 'c2' && (
        <>
          <p className="text-sm text-fg-muted">{t('bkxt_c2_hint')}</p>
          <C2Region endpoint={form.fields.endpoint} onChange={(place) => change({ fields: { ...form.fields, ...place } })} />
        </>
      )}
      {fields.map((f) => (
        <div key={f}>
          <label htmlFor={`${id}-${f}`} className="field-label">{t(FIELD_KEYS[f])}</label>
          <input id={`${id}-${f}`} className="input" autoComplete="off" spellCheck={false} autoCapitalize="off" inputMode={f === 'port' ? 'numeric' : 'text'}
            placeholder={FIELD_HINTS[f]} required={f !== 'port' && f !== 'region'} value={form.fields[f] ?? ''} onChange={(e) => change({ fields: { ...form.fields, [f]: e.target.value } })} />
        </div>
      ))}
      {form.kind === 'folder' ? (
        folderMissing ? <Notice tone="warn">{t('bkxt_folder_missing')}</Notice> : <>
          <p className="break-words text-sm text-fg">{fill(t('bkxt_folder_path'), { path: view.folderPath ?? '' })}</p>
          {view.folder && <p className="text-sm text-fg-muted">{fill(t('bkxt_folder_size'), { total: fmt.bytes(view.folder.totalBytes), free: fmt.bytes(view.folder.freeBytes) })}</p>}
        </>
      ) : (
        <div>
          <label htmlFor={`${id}-secret`} className="field-label">{t(SECRET_KEYS[form.kind])}</label>
          <input id={`${id}-secret`} type="password" className="input" autoComplete="new-password" value={form.secret} aria-describedby={keepsSecret ? `${id}-keep` : undefined}
            onChange={(e) => change({ secret: e.target.value })} />
          {keepsSecret && <p id={`${id}-keep`} className="mt-1 text-xs text-fg-muted">{t('bkxt_secret_keep')}</p>}
          {form.kind === 'azure' && <p className="mt-1 text-xs text-fg-muted">{t('bkxt_sas_hint')}</p>}
        </div>
      )}
      {form.kind === 'sftp' && (
        <div>
          <label htmlFor={`${id}-key`} className="field-label">{t('bkxt_key_sftp')}</label>
          <textarea id={`${id}-key`} className="input font-mono text-xs" rows={3} autoComplete="off" spellCheck={false} aria-describedby={`${id}-key-hint`} value={key} onChange={(e) => setKey(e.target.value)} />
          <p id={`${id}-key-hint`} className="mt-1 text-xs text-fg-muted">{t('bkxt_key_hint')}</p>
        </div>
      )}
      <div>
        <label htmlFor={`${id}-mode`} className="field-label">{t('bkxt_mode')}</label>
        <select id={`${id}-mode`} className="input" value={form.mode} onChange={(e) => change({ mode: e.target.value as TargetForm['mode'] })}>
          <option value="overflow">{t('bkxt_mode_overflow')}</option>
          <option value="always">{t('bkxt_mode_always')}</option>
        </select>
      </div>
      <p className="text-sm text-fg-muted">{t('bkxt_encrypted')} {t('bkxt_no_lock')}</p>
      {fingerprint && (
        <Notice tone="warn" action={<button type="button" className="btn-primary" disabled={save.isPending} onClick={() => submit(fingerprint)}>{t('bkxt_hostkey_ok')}</button>}>
          <p className="font-medium">{t(shown?.changed ? 'bkxt_hostkey_changed_title' : 'bkxt_hostkey_title')}</p>
          <p>{t(shown?.changed ? 'bkxt_hostkey_changed_text' : 'bkxt_hostkey_text')}</p>
          <p className="mt-1 break-all font-mono text-xs">{fingerprint}</p>
        </Notice>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className="btn-primary" disabled={save.isPending || folderMissing}>{t('bkxt_check_save')}</button>
        <button type="button" className="btn-secondary" disabled={save.isPending} onClick={onDone}>{t('bkxt_cancel')}</button>
        {save.isPending && <span role="status" className="text-sm text-fg-muted">{t('bkxt_checking')}</span>}
      </div>
    </form>
  );
}
