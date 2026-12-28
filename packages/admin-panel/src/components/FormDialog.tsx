import { useId, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useT } from '../i18n/useT.js';
import { Modal } from './Modal.js';

/** Dialog with one form: title, scrolling body, Cancel and a submit button. */
export function FormDialog({ title, onClose, onSubmit, canSave, busy, submitLabel, children }: {
  title: string; onClose: () => void; onSubmit: () => void; canSave: boolean; busy: boolean;
  /** Default: "Save". */
  submitLabel?: string;
  children: ReactNode;
}) {
  const t = useT();
  const titleId = useId();
  return (
    <Modal onClose={onClose} labelledBy={titleId} closeOnBackdrop={false} className="flex max-h-[92vh] w-full max-w-lg flex-col rounded-lg bg-surface shadow-xl">
      <form noValidate className="flex min-h-0 flex-col" onSubmit={(e) => { e.preventDefault(); if (canSave && !busy) onSubmit(); }}>
        <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
          <h2 id={titleId} className="min-w-0 break-words text-base font-semibold text-fg">{title}</h2>
          <button type="button" onClick={onClose} aria-label={t('action_close')} className="btn-icon"><X size={16} aria-hidden="true" /></button>
        </div>
        <div className="space-y-4 overflow-y-auto px-5 py-4 text-sm">{children}</div>
        <div className="flex justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
          <button type="button" className="btn-secondary" onClick={onClose}>{t('action_cancel')}</button>
          <button type="submit" className="btn-primary" disabled={!canSave || busy}>{busy ? t('action_saving') : submitLabel ?? t('action_save')}</button>
        </div>
      </form>
    </Modal>
  );
}
