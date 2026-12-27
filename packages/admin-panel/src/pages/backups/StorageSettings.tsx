import { useState } from 'react';
import { api } from '../../api/client.js';
import { useReportDirty } from '../../components/EditPanel.js';
import { SaveBar } from '../../components/SaveBar.js';
import { useT } from '../../i18n/useT.js';
import { fill } from '../../lib/backupOverview.js';
import { budgetText, parseBudget, type StorageRoom } from '../../lib/backupImport.js';
import { LoadError, Notice, useBackupWrite, useErrorText, useFmt, useStorageRoom } from './shared.js';

/** "Speicher": the storage available for backups. The store does not tell it, so an admin enters it. */
export function StorageBudget({ canWrite }: { canWrite: boolean }) {
  const t = useT();
  const { data, isError, refetch } = useStorageRoom();
  if (!data) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  return <StorageBudgetForm key={String(data.storageBudgetBytes)} room={data} canWrite={canWrite} />;
}

function StorageBudgetForm({ room, canWrite }: { room: StorageRoom; canWrite: boolean }) {
  const t = useT();
  const fmt = useFmt();
  const errorText = useErrorText();
  const stored = budgetText(room.storageBudgetBytes);
  const [text, setText] = useState(stored);
  const dirty = text.trim() !== stored;
  useReportDirty(dirty);
  const bytes = parseBudget(text);
  const bad = bytes === undefined;
  const save = useBackupWrite((v: number | null) => api.put('/admin/backups/settings/storage', { storageBudgetBytes: v }), () => t('bks_saved'));
  const { copy } = room;
  return (
    <>
      {!canWrite && <p className="text-sm text-fg-muted">{t('bkp_manual_readonly')}</p>}
      <div className="max-w-md">
        <label htmlFor="bk-budget" className="field-label">{t('bks_budget')}</label>
        <input id="bk-budget" className="input tabular-nums" inputMode="decimal" autoComplete="off" disabled={!canWrite} value={text}
          onChange={(e) => setText(e.target.value)} aria-invalid={bad} aria-describedby={bad ? 'bk-budget-err' : 'bk-budget-hint'} />
        {bad && <p id="bk-budget-err" className="mt-1 text-xs text-danger-fg">{t('bks_budget_invalid')}</p>}
        <p id="bk-budget-hint" className="mt-1 text-xs text-fg-muted">{t('bks_budget_hint')}</p>
      </div>
      <dl className="grid max-w-md grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
        <dt className="text-fg-muted">{t('bks_used')}</dt><dd className="tabular-nums text-fg">{fmt.bytes(room.usedBytes)}</dd>
        {room.storageBudgetBytes !== null && <><dt className="text-fg-muted">{t('bks_reserve')}</dt><dd className="tabular-nums text-fg">{fmt.bytes(room.reserveBytes)}</dd></>}
        <dt className="text-fg-muted">{t('bks_copy')}</dt><dd className="tabular-nums text-fg">{fmt.bytes(copy.expectedBytes)}</dd>
      </dl>
      <p className="text-sm text-fg-muted">{t('bks_copy_two')}</p>
      {room.storageBudgetBytes === null ? <Notice tone="info">{t('bks_no_budget')}</Notice>
        : !copy.fits && <Notice tone="warn">{fill(t('bks_copy_missing'), { size: fmt.bytes(copy.missingBytes) })}</Notice>}
      {dirty && (
        <SaveBar count={1} saving={save.isPending} canWrite={canWrite && !bad} error={save.error ? errorText(save.error) : null}
          onSave={() => { if (bytes !== undefined) save.mutate(bytes); }} onDiscard={() => { save.reset(); setText(stored); }} />
      )}
    </>
  );
}
