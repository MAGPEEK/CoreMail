/**
 * 10.1: "Neue E-Mail → Ereignis" in the mail view — the calendar's own event
 * dialog (EventEditDialog, a modal) in create mode, without leaving the mail.
 */
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client.js';
import type { Calendar } from '../api/types.js';
import { defaultWritableCalendarId } from '../lib/calendarPrefs.js';
import { EventEditDialog } from './EventEditDialog.js';
import { Modal } from './Modal.js';
import { QueryState } from './QueryState.js';
import { useT } from '../i18n/useT.js';

export function NewEventDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { data: calendars, isError, refetch } = useQuery({
    queryKey: ['calendars'],
    queryFn: () => api.get<Calendar[]>('/calendar'),
  });
  if (!calendars) {
    // 10.12: loading / error state while the calendars arrive (not an empty screen)
    return (
      <Modal onClose={onClose} label={t('dlg_ev_title_new')}
        overlayClassName="fixed inset-0 bg-scrim/40 flex items-center justify-center z-50 p-4"
        className="bg-surface rounded-lg shadow-xl w-80 max-w-[90vw] flex">
        <QueryState view={isError ? 'error' : 'loading'} onRetry={() => { void refetch(); }} emptyText="" rows={3} />
      </Modal>
    );
  }
  const calendarId = defaultWritableCalendarId(calendars);
  return (
    <EventEditDialog
      eventId={null}
      defaults={{ calendarId }}
      calendars={calendars}
      defaultWritableCalendarId={calendarId}
      onClose={onClose}
    />
  );
}
