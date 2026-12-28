/** onClick for a link that leaves the page: asks first when an editor holds unsaved changes. */
import type { MouseEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useConfirm } from '../components/ConfirmDialog.js';
import { useT } from '../i18n/useT.js';
import { clearUnsaved, hasUnsaved } from '../lib/unsaved.js';

export function useLeaveGuard(): (to: string) => (e: MouseEvent<HTMLAnchorElement>) => void {
  const t = useT();
  const navigate = useNavigate();
  const confirm = useConfirm();
  return (to) => (e) => {
    if (!hasUnsaved() || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    void confirm({ title: t('unsaved_leave_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_leave_confirm') })
      .then((ok) => { if (ok) { clearUnsaved(); navigate(to); } });
  };
}
