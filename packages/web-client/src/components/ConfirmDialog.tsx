import { useEffect, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import { Modal } from './Modal.js';
import { useT } from '../i18n/useT.js';
import {
  confirmDialog, currentConfirm, settleConfirm, cancelAllConfirms, subscribeConfirm,
} from '../lib/confirm.js';

/** Promise-based confirmation, e.g. `if (!(await ask({ title, message, confirmLabel }))) return;` */
export function useConfirm(): typeof confirmDialog {
  return confirmDialog;
}

/**
 * 10.12: the one confirmation dialog (lib/confirm.ts). Mounted once in App, above
 * every other dialog. "Abbrechen" comes first so Enter on the initial focus never
 * runs the destructive action; Escape and the backdrop cancel.
 */
export function ConfirmHost() {
  const t = useT();
  const req = useSyncExternalStore(subscribeConfirm, currentConfirm);
  useEffect(() => () => cancelAllConfirms(), []);
  if (!req) return null;
  const cancel = () => settleConfirm(false);
  return (
    <Modal
      onClose={cancel}
      labelledBy="confirm-dialog-title"
      overlayClassName="fixed inset-0 z-[300] flex items-center justify-center bg-scrim/40 p-4"
      className="bg-surface rounded-lg shadow-xl w-[420px] max-w-[90vw]"
    >
      <div className="flex items-start justify-between gap-3 px-5 pt-4">
        <h2 id="confirm-dialog-title" className="text-base font-semibold text-fg">{req.title}</h2>
        <button type="button" onClick={cancel} aria-label={t('close')} className="text-fg-subtle hover:text-fg-muted shrink-0">
          <X size={16} />
        </button>
      </div>
      {req.message && <p className="px-5 pt-2 text-sm text-fg-muted">{req.message}</p>}
      <div className="flex items-center justify-end gap-2 px-5 py-4">
        <button type="button" onClick={cancel} className="btn-secondary">{t('cancel')}</button>
        <button type="button" onClick={() => settleConfirm(true)} className={req.tone === 'primary' ? 'btn-primary' : 'btn-danger'}>
          {req.confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
