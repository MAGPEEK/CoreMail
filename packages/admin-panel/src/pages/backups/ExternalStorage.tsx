import { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { useT } from '../../i18n/useT.js';
import { ApiError } from '../../lib/errors.js';
import { fill } from '../../lib/backupOverview.js';
import type { StorageRoom } from '../../lib/backupImport.js';
import {
  FIELD_HINTS, FIELD_KEYS, formOf, KIND_KEYS, TARGET_FIELDS, TARGET_KINDS, targetBody, targetPlace,
  type CopyTargetView, type StoredTarget, type TargetField, type TargetForm, type TargetKind,
} from '../../lib/backupStorage.js';
import { BACKUPS_KEY, LoadError, Notice, useBackupWrite, useErrorText, useFmt } from './shared.js';

const SECRET_KEYS = { s3: 'bkxt_secret_s3', azure: 'bkxt_secret_azure', sftp: 'bkxt_secret_sftp' } as const;

/** "Externer Speicher": a second place for the monthly ZIP copy, for when the main storage is not enough. */
export function ExternalStorage({ room, canWrite }: { room: StorageRoom; canWrite: boolean }) {
  const t = useT();
  const id = useId();
  const [editing, setEditing] = useState(false);
  const { data, isError, refetch } = useQuery<CopyTargetView>({ queryKey: [BACKUPS_KEY, 'copy-target'], queryFn: () => api.get('/admin/backups/settings/copy-target') });
  return (
    <section aria-labelledby={`${id}-title`} className="card space-y-4">
      <div>
        <h4 id={`${id}-title`} className="text-base font-semibold text-fg">{t('bkxt_title')}</h4>
        <p className="mt-1 text-sm text-fg-muted">{t('bkxt_intro')}</p>
      </div>
      {!!data?.elsewhere && <Notice tone="warn">{fill(t('bkxt_elsewhere'), { n: data.elsewhere })}</Notice>}
      {!data ? (isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>)
        : editing ? <TargetEditor view={data} onDone={() => setEditing(false)} />
          : data.target ? <TargetSummary target={data.target} view={data} room={room} canWrite={canWrite} onEdit={() => setEditing(true)} />
            : (
              <div className="space-y-3">
                <p className="text-sm text-fg">{t('bkxt_none')}</p>
                {canWrite && <button type="button" className="btn-secondary" onClick={() => setEditing(true)}>{t('bkxt_add')}</button>}
              </div>
            )}
    </section>
  );
}

function TargetSummary({ target, view, room, canWrite, onEdit }: { target: StoredTarget; view: CopyTargetView; room: StorageRoom; canWrite: boolean; onEdit: () => void }) {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  const remove = useBackupWrite((_: void) => api.delete('/admin/backups/settings/copy-target'), () => t('bkxt_removed'));
  const onRemove = async () => {
    if (await confirm({ title: t('bkxt_remove_title'), message: t('bkxt_remove_text'), confirmLabel: t('bkxt_remove'), tone: 'danger' })) remove.mutate();
  };
  const rows: Array<[string, string]> = [
    [t('bkxt_sum_kind'), t(KIND_KEYS[target.kind])],
    [t('bkxt_sum_place'), targetPlace(target, view.folderPath)],
    [t('bkxt_sum_mode'), t(target.mode === 'always' ? 'bkxt_mode_always' : 'bkxt_mode_overflow')],
    ...(room.external ? [[t('bkxt_sum_stored'), fmt.bytes(room.external.storedBytes)] as [string, string]] : []),
    ...(room.external && room.external.freeBytes !== null ? [[t('bkxt_sum_free'), fmt.bytes(room.external.freeBytes)] as [string, string]] : []),
  ];
  return (
    <div className="space-y-3">
      <dl className="grid gap-x-4 gap-y-1 text-sm [grid-template-columns:max-content_1fr]">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-fg-muted">{label}</dt>
            <dd className="min-w-0 break-words text-fg">{value}</dd>
          </div>
        ))}
      </dl>
      {room.external && <p className="text-sm text-fg">{t(room.external.next ? 'bkxt_next_ext' : room.budgetBytes === null ? 'bkxt_next_unknown' : 'bkxt_next_main')}</p>}
      <p className="text-sm text-fg-muted">{t('bkxt_no_lock')}</p>
      {canWrite && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-secondary" onClick={onEdit}>{t('bkxt_change')}</button>
          <button type="button" className="btn-secondary" disabled={remove.isPending} onClick={() => void onRemove()}>{t('bkxt_remove')}</button>
        </div>
      )}
    </div>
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
  const keepsSecret = view.target?.kind === form.kind && view.target.hasSecret;
  const folderMissing = form.kind === 'folder' && !view.folderPath;
  const fmt = useFmt();
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div>
        <label htmlFor={`${id}-kind`} className="field-label">{t('bkxt_kind')}</label>
        <select id={`${id}-kind`} className="input" value={form.kind} onChange={(e) => { setKey(''); change({ kind: e.target.value as TargetKind, fields: {}, secret: '' }); }}>
          {TARGET_KINDS.map((k) => <option key={k} value={k}>{t(KIND_KEYS[k])}</option>)}
        </select>
      </div>
      {TARGET_FIELDS[form.kind].map((f: TargetField) => (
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
