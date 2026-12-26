import { useId, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Modal } from '../../components/Modal.js';
import { useT } from '../../i18n/useT.js';

/** Side panel from the right for the lists of this page (same frame as EditPanel, without its tabs). */
export function Drawer({ title, subtitle, width = 'md:w-[72rem]', onClose, children }: {
  title: string; subtitle?: string; width?: string; onClose: () => void; children: ReactNode;
}) {
  const t = useT();
  const titleId = useId();
  return (
    <Modal onClose={onClose} labelledBy={titleId} layout="drawer"
      overlayClassName="fixed inset-0 z-50 flex justify-end bg-scrim/40"
      className={`bg-surface shadow-2xl w-full ${width} md:max-w-full h-full flex flex-col`}>
      <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <h2 id={titleId} className="text-base font-semibold text-fg">{title}</h2>
          {subtitle && <p className="text-sm text-fg-muted">{subtitle}</p>}
        </div>
        <button type="button" onClick={onClose} aria-label={t('action_close')} className="btn-icon shrink-0"><X size={16} aria-hidden="true" /></button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">{children}</div>
    </Modal>
  );
}
