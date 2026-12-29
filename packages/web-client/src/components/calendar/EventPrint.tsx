/** 12.8.0: one event on paper: only this sheet is printed (index.css `coremail-printing-event`), then `onDone`. */
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import type { CalendarEvent } from '../../api/types.js';
import { useT } from '../../i18n/useT.js';
import { printWhenReady } from '../../lib/calendarPrint.js';
import { toastError } from '../../lib/errors.js';
import { invitationWhen } from '../../lib/invitationWhen.js';
import { useRegional } from '../../store/preferences.js';
import { EventNotes } from './EventNotes.js';

const CLASSES = ['coremail-printing', 'coremail-printing-event'];

export function EventPrint({ event, onDone }: { event: CalendarEvent; onDone: () => void }) {
  const t = useT();
  const regional = useRegional();
  useEffect(() => {
    const job = new AbortController();
    void printWhenReady({
      begin: () => document.documentElement.classList.add(...CLASSES),
      end: () => { if (!job.signal.aborted) onDone(); },
      nextFrame: () => new Promise<void>((r) => { requestAnimationFrame(() => r()); }),
      fontsReady: () => document.fonts?.ready ?? Promise.resolve(),
      pending: () => false,
      print: () => window.print(),
      onAfterPrint: (cb) => {
        window.addEventListener('afterprint', cb);
        return () => window.removeEventListener('afterprint', cb);
      },
      setTimer: (cb, ms) => { window.setTimeout(cb, ms); },
      now: () => Date.now(),
    }, job.signal).catch(toastError);
    return () => { job.abort(); document.documentElement.classList.remove(...CLASSES); };
    // one print per opened sheet
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const people = (event.attendees ?? []).map((a) => (a.cn && a.cn !== a.email ? `${a.cn} (${a.email})` : a.email));
  const rows: Array<[string, string]> = [
    [t('cal_print_when'), invitationWhen({ start: event.dtStart, end: event.dtEnd, allDay: event.allDay === true }, regional)],
    [t('dlg_ev_location'), event.location ?? ''],
    [t('cal_print_organizer'), event.organizer ?? ''],
    [t('cal_print_attendees'), people.join(', ')],
  ];
  return createPortal(
    <div className="coremail-print-sheet text-sm text-fg">
      <h1 className="text-xl font-semibold mb-3 [overflow-wrap:anywhere]">{event.summary}</h1>
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 mb-4">
        {rows.filter(([, value]) => value).map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-fg-muted">{label}</dt>
            <dd className="m-0 [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
      {(event.descriptionHtml || event.description?.trim()) && <EventNotes text={event.description ?? ''} html={event.descriptionHtml} label={t('dlg_ev_notes')} />}
    </div>,
    document.body,
  );
}
