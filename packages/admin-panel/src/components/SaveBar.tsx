import { Loader2, Save } from 'lucide-react';
import { useT } from '../i18n/useT.js';
import { unsavedText } from '../lib/unsaved.js';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges.js';

interface SaveBarProps {
  /** Number of unsaved changes; the bar is shown only when > 0 (or while an error is shown). */
  count: number;
  saving?: boolean;
  onSave: () => void;
  onDiscard: () => void;
  /** Error of the last save attempt (shown above the buttons). */
  error?: string | null;
  /** false: the role may not write here (buttons disabled). */
  canWrite?: boolean;
}

/**
 * 10.12: the one save pattern of the BCP. Sticky at the bottom of the page,
 * visible only with unsaved changes: "N ungespeicherte Änderungen" · Verwerfen ·
 * Speichern. Also guards leaving the page (useUnsavedChanges).
 */
export function SaveBar({ count, saving = false, onSave, onDiscard, error, canWrite = true }: SaveBarProps) {
  const t = useT();
  useUnsavedChanges(count > 0);
  if (count === 0 && !error) return null;
  return (
    <div className="sticky bottom-0 z-20 mt-6 rounded-lg border border-line bg-surface px-4 py-3 shadow-lg" data-save-bar="">
      {error && <p role="alert" className="mb-2 text-sm text-danger-fg">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <p role="status" className="text-sm font-medium text-fg">
          {unsavedText(count, t('savebar_one'), t('savebar_many'))}
        </p>
        <span className="flex-1" />
        <button type="button" className="btn-secondary" onClick={onDiscard} disabled={saving || count === 0}>
          {t('savebar_discard')}
        </button>
        <button type="button" className="btn-primary" onClick={onSave} disabled={!canWrite || saving || count === 0}>
          {saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
          {t('action_save')}
        </button>
      </div>
    </div>
  );
}
