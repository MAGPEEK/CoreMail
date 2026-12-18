import { useEffect, useId, useSyncExternalStore } from 'react';
import { Modal } from './Modal.js';
import { useT } from '../i18n/useT.js';
import {
  cancelAllConfirms, confirmDialog, currentConfirm, settleConfirm, subscribeConfirm,
} from '../lib/confirm.js';

/**
 * 10.12: the one confirmation dialog of the BCP (replaces window.confirm).
 * The question is the title, one sentence says the consequence, then Abbrechen
 * and the action button (danger by default). Mounted once in main.tsx.
 */
export function ConfirmHost() {
  const t = useT();
  const titleId = useId();
  const req = useSyncExternalStore(subscribeConfirm, currentConfirm, currentConfirm);
  useEffect(() => () => cancelAllConfirms(), []);
  if (!req) return null;
  const danger = (req.tone ?? 'danger') === 'danger';
  return (
    <Modal
      onClose={() => settleConfirm(false)}
      labelledBy={titleId}
      overlayClassName="fixed inset-0 z-[60] flex items-center justify-center bg-scrim/40 p-4"
      className="bg-surface rounded-lg shadow-xl w-full max-w-sm p-6"
    >
      <h2 id={titleId} className="text-base font-semibold text-fg mb-2">{req.title}</h2>
      {req.message && <p className="text-sm text-fg-muted mb-4">{req.message}</p>}
      <div className="flex justify-end gap-2 mt-4">
        <button type="button" autoFocus className="btn-secondary" onClick={() => settleConfirm(false)}>{t('action_cancel')}</button>
        <button type="button" className={danger ? 'btn-danger' : 'btn-primary'} onClick={() => settleConfirm(true)}>
          {req.confirmLabel}
        </button>
      </div>
    </Modal>
  );
}

/** Promise-based confirmation: `if (!(await confirm({ title, message, confirmLabel }))) return;` */
export function useConfirm(): typeof confirmDialog {
  return confirmDialog;
}
