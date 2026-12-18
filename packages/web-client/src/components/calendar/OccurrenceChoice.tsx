import { Calendar, Repeat, X } from 'lucide-react';
import { Modal } from '../Modal.js';
import { fmt, useT } from '../../i18n/useT.js';

/**
 * 9.4: opening an occurrence of a recurring event — edit only this occurrence
 * (override) or the whole series.
 */
interface Props {
  summary: string;
  onChoose: (scope: 'occurrence' | 'series') => void;
  onClose: () => void;
}

export function OccurrenceChoice({ summary, onChoose, onClose }: Props) {
  const t = useT();
  return (
    <Modal onClose={onClose} labelledBy="occurrence-choice-title" className="bg-surface rounded-lg shadow-xl w-full max-w-sm p-5">
      <div className="flex items-start justify-between gap-2 mb-1">
        <h2 id="occurrence-choice-title" className="text-base font-semibold text-fg">{fmt(t('dlg_occ_is_series'), { name: summary })}</h2>
        <button type="button" onClick={onClose} aria-label={t('close')} className="p-1 text-fg-subtle hover:text-fg-muted shrink-0"><X size={16} /></button>
      </div>
      <p className="text-xs text-fg-subtle mb-4">{t('dlg_occ_question')}</p>
      <div className="space-y-2">
        <button type="button" autoFocus onClick={() => onChoose('occurrence')}
          className="w-full flex items-center gap-2 px-3 py-2 rounded border border-line-strong text-sm text-fg hover:bg-surface-2">
          <Calendar size={15} aria-hidden="true" />{t('dlg_occ_only')}
        </button>
        <button type="button" onClick={() => onChoose('series')}
          className="w-full flex items-center gap-2 px-3 py-2 rounded border border-line-strong text-sm text-fg hover:bg-surface-2">
          <Repeat size={15} aria-hidden="true" />{t('dlg_occ_series')}
        </button>
      </div>
      <div className="mt-4 text-right">
        <button type="button" onClick={onClose} className="btn-secondary">{t('cancel')}</button>
      </div>
    </Modal>
  );
}
