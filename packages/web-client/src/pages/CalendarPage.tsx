import { canWrite } from '../lib/sharing.js';
import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { PanelLeft, Pencil, Plus, Repeat, Trash2, X } from 'lucide-react';
import { ContextMenu, type ContextMenuItem } from '../components/ContextMenu.js';
import { confirmDialog } from '../lib/confirm.js';
import { deleteAlreadyDone, deleteConfirmKeys, type DeletedEvent } from '../lib/calendarDelete.js';
import { deletePath, eventMenuEntries, type EventMenuAction } from '../lib/calendarEventMenu.js';
import { onFreeSpace, rangeHolds, slotAtPoint } from '../lib/calendarSlot.js';
import { Modal } from '../components/Modal.js';
import { useShortcutHandlers } from '../hooks/useShortcuts.js';
import { useLayoutMode } from '../hooks/useLayoutMode.js';
import { useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import FullCalendar from '@fullcalendar/react';
import dayGridPlugin from '@fullcalendar/daygrid';
import timeGridPlugin from '@fullcalendar/timegrid';
import interactionPlugin, { type EventResizeDoneArg } from '@fullcalendar/interaction';
import luxonPlugin from '@fullcalendar/luxon3';
import deLocale from '@fullcalendar/core/locales/de';
import enLocale from '@fullcalendar/core/locales/en-gb';
import esLocale from '@fullcalendar/core/locales/es';
import itLocale from '@fullcalendar/core/locales/it';
import type { DateSelectArg, DatesSetArg, EventClickArg, EventDropArg } from '@fullcalendar/core';
import { api } from '../api/client.js';
import type { Calendar, CalendarEvent, Task, TaskList } from '../api/types.js';
import { useUiPrefs } from '../store/ui.js';
import { useLanguageStore } from '../store/language.js';
import { fmt, useT } from '../i18n/useT.js';
import { CalendarSidebar } from '../components/CalendarSidebar.js';
import { CalendarNavBar } from '../components/calendar/CalendarNavBar.js';
import { PaneCard } from '../components/PaneCard.js';
import { FOLDER_PANE_CLASS } from '../lib/paneLayout.js';
import { parseAction, type CalendarAction } from '../lib/calendarToolbar.js';
import { printWhenReady } from '../lib/calendarPrint.js';
import {
  CalendarToolbar,
  FILTER_DEFAULT,
  type CalendarView,
  type FilterKey,
} from '../components/CalendarToolbar.js';
import { ShareCalendarDialog } from '../components/ShareCalendarDialog.js';
import { EventEditDialog } from '../components/EventEditDialog.js';
import toast from 'react-hot-toast';
import { isIcsFile, sumIcsImports } from '../lib/icsImport.js';
import { importIcsFile, showIcsImport } from '../api/calendarImport.js';
import { toastError } from '../lib/errors.js';
import { readableTextOn } from '../lib/readableText.js';

import { applyShowAsVars, showAsLook } from '../lib/calendarShowAs.js';
import { PageShell } from '../components/PageShell.js';
import { usePreferences, useRegional } from '../store/preferences.js';
import { calendarTimeZone, eventFetchRange, localDay } from '../lib/zonedTime.js';
import { businessHours, defaultWritableCalendarId, droppedEventBody, hiddenDaysForWorkWeek, slotDuration } from '../lib/calendarPrefs.js';
import { calendarEventPath, calendarOccurrencePath, itemIdFromPath, occurrenceFromSearch } from '../lib/mailLinks.js';
import { DayAgenda } from '../components/calendar/DayAgenda.js';
import { OccurrenceChoice } from '../components/calendar/OccurrenceChoice.js';
import { SAFETY_REFETCH_MS } from '../lib/realtimeEvents.js';

/** A task opened from the calendar: the tasks view selects it (TasksPage reads ?task=). */
const taskPath = (id: string): string => `/tasks?task=${encodeURIComponent(id)}`;

const LOCALE_MAP = { de: deLocale, en: enLocale, es: esLocale, it: itLocale };

/**
 * v3.18.27: EventEditDialog replaces the old inline new-event modal.
 * Double-click on event → edit mode with existingId; date select → create mode.
 */
type EventDialogState =
  | null
  | { mode: 'create'; defaults: { calendarId?: string; dtStart?: string; dtEnd?: string; allDay?: boolean } }
  | { mode: 'edit'; eventId: string; occurrence: string | null };

export function CalendarPage() {
  const t = useT();
  const lang = useLanguageStore((s) => s.lang);
  const { hiddenCalendarIds } = useUiPrefs();
  const [eventDialog, setEventDialog] = useState<EventDialogState>(null);
  // 9.4: Settings → Kalender (work week, week start, time grid)
  const calPrefs = usePreferences((s) => s.prefs.calendar);
  const updatePrefs = usePreferences((s) => s.update);
  // 9.4: the grid shows wall-clock times of the chosen zone (Settings → Region)
  const regionalTimeZone = useRegional().timeZone;
  const fcTimeZone = calendarTimeZone(regionalTimeZone);
  // 9.4: /calendar/event/<id> opens the event (shareable, back/forward)
  const location = useLocation();
  const navigate = useNavigate();
  const linkedEventId = itemIdFromPath(location.pathname, '/calendar/event/');
  // 9.4: ?occurrence= opens one occurrence of a series
  const linkedOccurrence = occurrenceFromSearch(location.search);
  useEffect(() => {
    if (linkedEventId) setEventDialog({ mode: 'edit', eventId: linkedEventId, occurrence: linkedOccurrence });
    else setEventDialog((d) => (d?.mode === 'edit' ? null : d));
  }, [linkedEventId, linkedOccurrence]);
  // 9.4: a click on an occurrence asks "only this one / the whole series"
  const [occurrenceChoice, setOccurrenceChoice] = useState<{ eventId: string; occurrence: string; summary: string } | null>(null);
  const [agendaOpen, setAgendaOpen] = useState(false);
  const [eventMenu, setEventMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  // 9.5: a phone starts in the day view (the month grid does not fit 320 px)
  const compactScreen = useLayoutMode() === 'single';
  const [calendarListOpen, setCalendarListOpen] = useState(false);
  // the sheet belongs to the phone layout: it does not reopen when the screen shrinks again
  useEffect(() => { if (!compactScreen) setCalendarListOpen(false); }, [compactScreen]);
  const [initialView] = useState<CalendarView>(() => (compactScreen ? 'timeGridDay' : 'dayGridMonth'));
  const [view, setView] = useState<CalendarView>(initialView);
  const [selectedDate, setSelectedDate] = useState<Date>(new Date());
  // v3.18.21: Filter state lifted to the page so fcEvents are actually filtered
  const [filters, setFilters] = useState<Record<FilterKey, boolean>>(() => ({ ...FILTER_DEFAULT }));
  const calendarRef = useRef<FullCalendar | null>(null);
  // Visible FullCalendar range — the server expands recurring events only inside it
  const [visibleRange, setVisibleRange] = useState<{ start: string; end: string } | null>(null);
  // Title of the visible range for the navigation row ("November 2026")
  const [gridTitle, setGridTitle] = useState('');
  const handleDatesSet = (arg: DatesSetArg) => {
    setGridTitle(arg.view.title);
    // widened: with a named zone FullCalendar hands out UTC-coerced dates
    const next = eventFetchRange(arg.start, arg.end);
    setVisibleRange((prev) => (prev && prev.start === next.start && prev.end === next.end ? prev : next));
  };

  const changeView = (v: CalendarView) => {
    setView(v);
    const fcApi = calendarRef.current?.getApi();
    if (!fcApi) return;
    if (v === 'workWeek') fcApi.changeView('timeGridWeek');
    else fcApi.changeView(v);
  };

  const handleSelectDate = (d: Date) => {
    setSelectedDate(d);
    calendarRef.current?.getApi()?.gotoDate(localDay(d));
  };

  // Keyboard shortcuts (both sets): c new event, t today, d / w / m views
  useShortcutHandlers({
    'calendar.new': () => {
      if (eventDialog) return false;
      setEventDialog({ mode: 'create', defaults: { calendarId: defaultWritableCalId } });
      return true;
    },
    'calendar.today': () => handleSelectDate(new Date()),
    'calendar.day': () => changeView('timeGridDay'),
    'calendar.week': () => changeView('timeGridWeek'),
    'calendar.month': () => changeView('dayGridMonth'),
  });

  // Memoize hiddenDays/locale so FullCalendar does not get new props on every re-render
  const hiddenDays = useMemo(() => (view === 'workWeek' ? hiddenDaysForWorkWeek(calPrefs.workDays) : []), [view, calPrefs.workDays]);
  const fcBusinessHours = useMemo(() => businessHours(calPrefs), [calPrefs]);
  const fcLocale = useMemo(() => LOCALE_MAP[lang] ?? deLocale, [lang]);

  const calendarsQuery = useQuery({
    queryKey: ['calendars'],
    queryFn: () => api.get<Calendar[]>('/calendar'),
    // 9.4: calendar events (hooks/useRealtime.ts) invalidate the cache live —
    // a long safety refetch covers a dead connection
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    refetchInterval: SAFETY_REFETCH_MS,
  });
  const calendars = calendarsQuery.data;

  const { data: events } = useQuery({
    queryKey: ['calendar-events', visibleRange?.start, visibleRange?.end],
    queryFn: () => api.get<CalendarEvent[]>(
      `/calendar/events?start=${encodeURIComponent(visibleRange!.start)}&end=${encodeURIComponent(visibleRange!.end)}`,
    ),
    enabled: visibleRange !== null,
    placeholderData: keepPreviousData,
  });

  // only the tasks due in the visible range
  const { data: tasks } = useQuery({
    queryKey: ['tasks', 'due', visibleRange?.start, visibleRange?.end],
    queryFn: () => api.get<Task[]>(
      `/tasks?dueFrom=${encodeURIComponent(visibleRange!.start)}&dueTo=${encodeURIComponent(visibleRange!.end)}`,
    ),
    enabled: visibleRange !== null,
    placeholderData: keepPreviousData,
  });
  const queryClient = useQueryClient();

  // Default calendar for new events: prefer own default, then the first own calendar.
  // Never use shared READ-only calendars as default.
  const defaultWritableCalId = useMemo(() => defaultWritableCalendarId(calendars ?? []), [calendars]);

  const createFromRange = (info: DateSelectArg) => {
    setEventDialog({
      mode: 'create',
      defaults: {
        calendarId: defaultWritableCalId,
        dtStart: info.startStr,
        dtEnd: info.endStr,
        allDay: info.allDay,
      },
    });
  };
  // 12.7: a click or drag with the mouse only marks the range, the right-click menu creates the event;
  // touch has no right-click: there the selection opens the dialog directly
  const markedRange = useRef<DateSelectArg | null>(null);
  const handleDateSelect = (info: DateSelectArg) => {
    markedRange.current = info;
    if (info.jsEvent?.type.startsWith('touch')) createFromRange(info);
  };
  /** The marked range under the pointer, else the day or time slot there (marked now); null outside the grid. */
  const rangeAt = (e: MouseEvent): DateSelectArg | null => {
    const slot = slotAtPoint(e.clientX, e.clientY, calPrefs.slotMinutes);
    if (!slot) return null;
    if (!markedRange.current || !rangeHolds(markedRange.current, slot)) calendarRef.current?.getApi().select(slot.start, slot.end);
    return markedRange.current;
  };
  // 12.7.1: a double click creates the event right away; its first click has already marked this one slot or day
  const lastPointer = useRef('');
  const createAtDoubleClick = (e: MouseEvent) => {
    if (lastPointer.current === 'touch' || !onFreeSpace(e.target as Element)) return;
    const range = rangeAt(e);
    if (range) createFromRange(range);
  };
  const openSlotMenu = (e: MouseEvent) => {
    if (e.nativeEvent.defaultPrevented) return; // an entry opened its own menu
    // a long press selects and opens the dialog (handleDateSelect)
    if ((e.nativeEvent as PointerEvent).pointerType === 'touch') { e.preventDefault(); return; }
    const range = rangeAt(e); // kept here: the click on the menu clears the mark
    if (!range) return;
    e.preventDefault();
    setEventMenu({ x: e.clientX, y: e.clientY, items: [{ label: t('cal_new_event'), icon: <Plus size={16} aria-hidden="true" />, onClick: () => createFromRange(range) }] });
  };

  // the server event id of a calendar entry (its FullCalendar id is unique per occurrence)
  const eventIdOf = (e: { id: string; extendedProps: Record<string, unknown> }): string =>
    (e.extendedProps['eventId'] as string | undefined) ?? e.id;

  // v3.18.27: Click on existing event → edit dialog (NO LONGER delete confirm).
  // The permission check is done by EventEditDialog itself via the canWrite flag in the GET response.
  const handleEventClick = (info: EventClickArg) => {
    if (info.event.id.startsWith('task-')) {
      navigate(taskPath(info.event.id.slice(5)));
      return;
    }
    const recurrenceId = info.event.extendedProps['recurrenceId'] as string | null | undefined;
    openEvent(eventIdOf(info.event), recurrenceId ?? null, info.event.title);
  };

  // Drag / resize saves the new time (an instance of a series: only that occurrence); a failure snaps it back
  const moveEvent = (info: EventDropArg | EventResizeDoneArg) => {
    const ev = info.event;
    const recurrenceId = ev.extendedProps['recurrenceId'] as string | null | undefined;
    const body = droppedEventBody(ev, calPrefs.defaultEventMinutes);
    const query = recurrenceId ? `?occurrence=${encodeURIComponent(recurrenceId)}` : '';
    api.put(`/calendar/events/${eventIdOf(ev)}${query}`, body)
      .then(() => queryClient.invalidateQueries({ queryKey: ['calendar-events'] }))
      .catch((e: Error) => { info.revert(); toast.error(e.message || t('dlg_ev_move_failed')); });
  };

  // 10.17.0: right-click on an event: open or delete it (an occurrence: this one or the whole series)
  type MenuEvent = { id: string; title: string; recurrenceId: string | null; readOnly: boolean; hasAttendees: boolean };
  const runEventAction = async (ev: MenuEvent, action: EventMenuAction) => {
    if (action.kind === 'open') {
      if (action.scope === 'occurrence' && ev.recurrenceId) navigate(calendarOccurrencePath(ev.id, ev.recurrenceId));
      else navigate(calendarEventPath(ev.id));
      return;
    }
    const path = deletePath(ev.id, action.scope, ev.recurrenceId);
    // who gets mail depends on whose meeting it is: only the server knows; unreadable → the plain question
    const informs = ev.hasAttendees ? await api.get<CalendarEvent>(path).then((e) => e.deleteInforms, () => null) : null;
    const ok = await confirmDialog({
      title: action.scope === 'occurrence' ? t('confirm_occurrence_delete_title') : fmt(t('confirm_event_delete_title'), { name: ev.title }),
      message: deleteConfirmKeys(action.scope, informs).map((k) => t(k)).join(' '),
      confirmLabel: t('confirm_delete'),
    });
    if (!ok) return;
    try {
      const deleted = await api.delete<DeletedEvent>(path)
        .catch((e: unknown) => { if (!deleteAlreadyDone(e)) throw e; return null; });
      if (deleted?.organizerInformed === false) toast.error(t('dlg_ev_deleted_uninformed'), { duration: 8000 });
      else toast.success(t(action.scope === 'occurrence' ? 'dlg_ev_occ_deleted' : 'dlg_ev_deleted'));
      queryClient.removeQueries({ queryKey: ['event', ev.id] });
      void queryClient.invalidateQueries({ queryKey: ['calendar-events'] });
    } catch (e) {
      toastError(e);
    }
  };
  // 10.23: a task of a list shared read-only cannot be deleted from here
  const { data: taskLists } = useQuery({ queryKey: ['task-lists'], queryFn: () => api.get<TaskList[]>('/task-lists'), staleTime: 60_000 });
  const openTaskMenu = (taskId: string, title: string, x: number, y: number) => {
    const listId = tasks?.find((x2) => x2.id === taskId)?.listId;
    const mayDelete = canWrite(taskLists?.find((l) => l.id === listId));
    setEventMenu({
      x, y,
      items: [
        { label: t('cal_task_open'), icon: <Pencil size={16} aria-hidden="true" />, onClick: () => navigate(taskPath(taskId)) },
        ...(!mayDelete ? [] : [{
          label: t('cal_task_delete'), icon: <Trash2 size={16} aria-hidden="true" />, danger: true, separator: 'before' as const,
          onClick: () => { void (async () => {
            const ok = await confirmDialog({ title: fmt(t('cal_task_delete_title'), { name: title }), message: t('cal_task_delete_body'), confirmLabel: t('confirm_delete') });
            if (!ok) return;
            try {
              await api.delete(`/tasks/${taskId}`);
              toast.success(t('cal_task_deleted'));
              void queryClient.invalidateQueries({ queryKey: ['tasks'] });
            } catch (e) { toastError(e); }
          })(); },
        }]),
      ],
    });
  };
  const openTaskMenuRef = useRef(openTaskMenu);
  openTaskMenuRef.current = openTaskMenu;

  const openEventMenu = (ev: MenuEvent, x: number, y: number) => {
    const entries = eventMenuEntries(ev);
    if (!entries) return;
    const label = (a: EventMenuAction): string => a.kind === 'open'
      ? t(a.scope === 'occurrence' ? 'cal_menu_open_occ' : a.scope === 'series' ? 'cal_menu_open_series' : 'cal_menu_open')
      : t(a.scope === 'occurrence' ? 'dlg_ev_delete_occ' : a.scope === 'series' ? 'cal_menu_delete_series' : 'delete');
    setEventMenu({
      x, y,
      items: entries.map((e) => ({
        label: label(e.action),
        icon: e.action.kind === 'delete' ? <Trash2 size={16} aria-hidden="true" />
          : e.action.scope === 'series' ? <Repeat size={16} aria-hidden="true" /> : <Pencil size={16} aria-hidden="true" />,
        danger: e.action.kind === 'delete',
        disabled: e.disabled,
        ...(e.disabled ? { title: t('cal_menu_read_only') } : {}),
        ...(e.separatorBefore ? { separator: 'before' as const } : {}),
        onClick: () => { void runEventAction(ev, e.action); },
      })),
    });
  };

  // FullCalendar keeps an event's element across refreshes (eventDidMount runs once): the listener
  // reaches the current menu builder through this ref
  const openEventMenuRef = useRef(openEventMenu);
  openEventMenuRef.current = openEventMenu;

  const openEvent = (eventId: string, recurrenceId: string | null, summary: string) => {
    if (recurrenceId) setOccurrenceChoice({ eventId, occurrence: recurrenceId, summary });
    else navigate(calendarEventPath(eventId));
  };

  // v3.18.21: Tasks only when the "Aufgaben" (tasks) filter is active
  const taskEvents = !filters['Aufgaben'] ? [] : (tasks ?? [])
    // done tasks stay in the tasks view; the calendar shows what is still due
    .filter((t) => !!t.dueDate && t.status !== 'COMPLETED')
    .map((t) => ({
      id: `task-${t.id}`,
      title: t.subject,
      start: t.dueDate as string,
      allDay: true,
      backgroundColor: '#f59e0b',
      borderColor: 'transparent',
      textColor: readableTextOn('#f59e0b'),
    }));

  const fcEvents = [
    ...(events ?? [])
      .filter((ev) => !hiddenCalendarIds.includes(ev.calendarId))
      .filter((ev) => {
        // v3.18.21: Apply filters
        const cal = calendars?.find((c) => c.id === ev.calendarId);
        if (!filters['Geteilte Kalender'] && cal?.shared) return false;
        if (!filters['Wiederholende Termine'] && ev.recurring) return false;
        if (!filters['Private Termine'] && ev.classification === 'PRIVATE') return false;
        if (!filters['Vertrauliche Termine'] && ev.classification === 'CONFIDENTIAL') return false;
        return true;
      })
      .map((ev) => {
        const cal = calendars?.find((c) => c.id === ev.calendarId);
        const isReadOnly = cal?.permission === 'READ';
        // All-day values are dates with an exclusive end — pass YYYY-MM-DD, never a
        // UTC instant, otherwise FullCalendar shifts them by the browser offset.
        const allDay = ev.allDay === true;
        const look = showAsLook(ev.showAs, cal?.color);
        return {
          // one id per occurrence: FullCalendar matches events by id when the list refreshes, and
          // shared ids made it drop occurrences of a series; the event id itself is in extendedProps
          id: ev.instanceId ?? ev.id,
          // no shared groupId for series instances: FullCalendar would drag the whole group along,
          // while a drop saves only this occurrence (the click handler uses recurrenceId)
          title: ev.summary,
          start: allDay ? ev.dtStart.slice(0, 10) : ev.dtStart,
          end: allDay ? ev.dtEnd.slice(0, 10) : ev.dtEnd,
          allDay,
          // "Anzeigen als": BUSY solid (black/white text, >= 4.5:1), TENTATIVE striped,
          // FREE outlined, OOF purple — lib/calendarShowAs.ts + .cm-show-* in index.css
          backgroundColor: look.backgroundColor,
          textColor: look.textColor,
          borderColor: look.borderColor,
          classNames: look.classNames,
          // READ shares: per-event editable=false (prevents drag/resize)
          editable: !isReadOnly,
          startEditable: !isReadOnly,
          durationEditable: !isReadOnly,
          extendedProps: { calendarId: ev.calendarId, isReadOnly, recurrenceId: ev.recurrenceId ?? null, showAsVars: look.cssVars, eventId: ev.id, hasAttendees: (ev.attendees?.length ?? 0) > 0 },
        };
      }),
    ...taskEvents,
  ];

  const ownedCalendars = (calendars ?? []).filter((c) => !c.shared);

  const shareCalendar = () => {
    if (ownedCalendars.length === 0) {
      toast.error(t('dlg_cal_no_own'));
      return;
    }
    setShareDialogOpen(true);
  };

  // Print only the calendar: the class on <html> hides the app chrome (index.css @media print);
  // FullCalendar's own print layout prints the whole day/week/month, not the scrolled window.
  // _beforeprint/_afterprint are FullCalendar-internal (pinned 6.1.20): re-check on upgrade.
  const beginPrintLayout = () => {
    document.documentElement.classList.add('coremail-printing');
    const fc = calendarRef.current?.getApi();
    fc?.trigger('_beforeprint');
    fc?.updateSize();
  };
  const endPrintLayout = () => {
    const fc = calendarRef.current?.getApi();
    fc?.trigger('_afterprint');
    document.documentElement.classList.remove('coremail-printing');
    fc?.updateSize();
  };
  // The Print button's job in preparation; unmounting aborts it (no print, layout restored).
  const printJob = useRef<AbortController | null>(null);
  // Ctrl+P / browser menu: no time to wait, the browser lays out right after beforeprint
  useEffect(() => {
    let ownJob = false;
    const before = () => {
      if (document.documentElement.classList.contains('coremail-printing')) return; // the Print button prepared it
      ownJob = true;
      beginPrintLayout();
    };
    const after = () => {
      if (!ownJob) return;
      ownJob = false;
      endPrintLayout();
    };
    window.addEventListener('beforeprint', before);
    window.addEventListener('afterprint', after);
    return () => {
      window.removeEventListener('beforeprint', before);
      window.removeEventListener('afterprint', after);
      printJob.current?.abort();
    };
    // the helpers only read the calendar ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const printCalendar = () => {
    if (document.documentElement.classList.contains('coremail-printing')) return; // a print job is already being prepared
    const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
    printJob.current = new AbortController();
    void printWhenReady({
      begin: beginPrintLayout,
      end: endPrintLayout,
      nextFrame: frame,
      fontsReady: () => document.fonts?.ready ?? Promise.resolve(),
      pending: () => queryClient.isFetching({ queryKey: ['calendar-events'] }) + queryClient.isFetching({ queryKey: ['tasks', 'due'] }) > 0,
      print: () => window.print(),
      onAfterPrint: (cb) => {
        window.addEventListener('afterprint', cb);
        return () => window.removeEventListener('afterprint', cb);
      },
      setTimer: (cb, ms) => { window.setTimeout(cb, ms); },
      now: () => Date.now(),
    }, printJob.current.signal).catch(toastError);
  };

  const newEvent = () => setEventDialog({ mode: 'create', defaults: { calendarId: defaultWritableCalId } });

  /** One dispatcher for every toolbar command (lib/calendarToolbar.ts); the filter popover lives in the toolbar. */
  const runToolbarAction = (action: CalendarAction) => {
    const parsed = parseAction(action);
    if (parsed.kind === 'view') { changeView(parsed.view); return; }
    if (parsed.kind === 'slot') { updatePrefs({ calendar: { slotMinutes: parsed.minutes } }); return; }
    switch (parsed.action) {
      case 'new-event': newEvent(); break;
      case 'today': handleSelectDate(new Date()); break;
      case 'share': shareCalendar(); break;
      case 'print': printCalendar(); break;
      case 'agenda': setAgendaOpen((o) => !o); break;
      case 'settings': navigate('/settings#calendar'); break;
      case 'filter': break;
    }
  };

  const fcApi = () => calendarRef.current?.getApi();

  // .ics files dropped on the grid: imported into the default writable calendar
  const dropIcs = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault(); // never let the browser open the dropped file
    const files = [...e.dataTransfer.files].filter(isIcsFile);
    if (files.length === 0) { toast.error(t('dlg_ics_only')); return; }
    Promise.all(files.map((f) => importIcsFile(f, defaultWritableCalId || undefined)))
      .then((rs) => showIcsImport(sumIcsImports(rs)))
      .catch(toastError);
  };

  return (
    // 10.7: no ribbon — card 1: "Neuer Termin", mini calendar, calendar list; the grid card has its own toolbar row
    <PageShell title="Kalender" header={false} bodyCard={false} bodyClassName="md:gap-2">
      {!compactScreen && (
        <div className={`shrink-0 flex ${FOLDER_PANE_CLASS}`}>
          <CalendarSidebar
            calendars={calendars ?? []}
            selectedDate={selectedDate}
            onSelectDate={handleSelectDate}
            onNewEvent={newEvent}
            query={calendarsQuery}
          />
        </div>
      )}

      {/* Main area: toolbar row + FullCalendar in a card on the canvas */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-auto">
      <PaneCard label="Kalenderraster" className="flex-1 min-h-[26rem]">
        <CalendarNavBar
          title={gridTitle}
          selectedDate={selectedDate}
          onToday={() => handleSelectDate(new Date())}
          onPrev={() => fcApi()?.prev()}
          onNext={() => fcApi()?.next()}
          onJump={handleSelectDate}
          start={compactScreen ? (
            <button
              type="button"
              id="calendar-list-toggle"
              onClick={() => setCalendarListOpen(true)}
              aria-haspopup="dialog"
              aria-label={t('dlg_calendar')}
              title={t('dlg_calendar')}
              className="inline-flex items-center justify-center w-8 h-8 rounded text-accent-fg hover:bg-surface-2 shrink-0"
            >
              <PanelLeft size={16} aria-hidden="true" />
            </button>
          ) : undefined}
          end={(
            <CalendarToolbar
              view={view}
              filters={filters}
              onFiltersChange={setFilters}
              hasOwnCalendar={ownedCalendars.length > 0}
              slotMinutes={calPrefs.slotMinutes}
              agendaOpen={agendaOpen}
              compact={compactScreen}
              onAction={runToolbarAction}
            />
          )}
        />
        <div
          className="flex-1 min-h-0 p-2"
          onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
          onDrop={dropIcs}
          onContextMenu={openSlotMenu}
          onPointerDownCapture={(e) => { lastPointer.current = e.pointerType; }}
          onDoubleClick={createAtDoubleClick}
        >
        <FullCalendar
          ref={calendarRef}
          plugins={[dayGridPlugin, timeGridPlugin, interactionPlugin, luxonPlugin]}
          timeZone={fcTimeZone}
          initialView={initialView === 'workWeek' ? 'timeGridWeek' : initialView}
          locale={fcLocale}
          firstDay={calPrefs.weekStart}
          businessHours={fcBusinessHours}
          slotDuration={slotDuration(calPrefs.slotMinutes)}
          defaultTimedEventDuration={{ minutes: calPrefs.defaultEventMinutes }}
          scrollTime={`${calPrefs.workStart}:00`}
          hiddenDays={hiddenDays}
          headerToolbar={false}
          // timed events as coloured bars in the month view too (a dot entry showed no calendar colour)
          eventDisplay="block"
          events={fcEvents}
          selectable
          select={handleDateSelect}
          unselect={() => { markedRange.current = null; }}
          datesSet={handleDatesSet}
          eventClick={handleEventClick}
          eventDrop={moveEvent}
          eventResize={moveEvent}
          eventDidMount={(info) => {
            applyShowAsVars(info.el, info.event.extendedProps['showAsVars']);
            info.el.addEventListener('contextmenu', (e) => {
              e.preventDefault();
              if (info.event.id.startsWith('task-')) { openTaskMenuRef.current(info.event.id.slice(5), info.event.title, e.clientX, e.clientY); return; }
              // the current data of this entry, not the one from when its element was first rendered
              const cur = calendarRef.current?.getApi().getEventById(info.event.id) ?? info.event;
              const p = cur.extendedProps;
              openEventMenuRef.current({
                id: eventIdOf(cur), title: cur.title,
                recurrenceId: (p['recurrenceId'] as string | null | undefined) ?? null,
                readOnly: p['isReadOnly'] === true, hasAttendees: p['hasAttendees'] === true,
              }, e.clientX, e.clientY);
            });
          }}
          height="100%"
        />
        </div>
      </PaneCard>
      </div>

      {/* Phones: the calendar list is a sheet (Modal: focus trap, Escape, focus returns to the button) */}
      {compactScreen && calendarListOpen && (
        <Modal
          label={t('dlg_calendar')}
          onClose={() => setCalendarListOpen(false)}
          className="relative h-full w-72 max-w-[90%] bg-surface-2 shadow-xl overflow-y-auto"
          overlayClassName="fixed inset-0 z-50 flex justify-start bg-scrim/40"
        >
          <button
            type="button"
            onClick={() => setCalendarListOpen(false)}
            aria-label={t('close')}
            className="btn-icon absolute right-2 top-2 z-10"
          >
            <X size={16} aria-hidden="true" />
          </button>
          <CalendarSidebar
            calendars={calendars ?? []}
            selectedDate={selectedDate}
            onSelectDate={(d) => { handleSelectDate(d); setCalendarListOpen(false); }}
            onNewEvent={() => { setCalendarListOpen(false); newEvent(); }}
            query={calendarsQuery}
          />
        </Modal>
      )}

      {/* 9.4: day agenda of the selected day */}
      {agendaOpen && (
        <DayAgenda
          date={selectedDate}
          events={(events ?? []).filter((ev) => !hiddenCalendarIds.includes(ev.calendarId))}
          calendars={calendars ?? []}
          timeZone={regionalTimeZone}
          onOpen={(ev) => openEvent(ev.id, ev.recurrenceId ?? null, ev.summary)}
          onClose={() => setAgendaOpen(false)}
        />
      )}

      {eventMenu && <ContextMenu x={eventMenu.x} y={eventMenu.y} items={eventMenu.items} onClose={() => setEventMenu(null)} />}

      {occurrenceChoice && (
        <OccurrenceChoice
          summary={occurrenceChoice.summary}
          onClose={() => setOccurrenceChoice(null)}
          onChoose={(scope) => {
            const { eventId, occurrence } = occurrenceChoice;
            setOccurrenceChoice(null);
            navigate(scope === 'occurrence' ? calendarOccurrencePath(eventId, occurrence) : calendarEventPath(eventId));
          }}
        />
      )}

      {/* New event dialog */}
      {/* v3.18.27: event dialog for create & edit */}
      {eventDialog && (
        <EventEditDialog
          key={eventDialog.mode === 'edit' ? `${eventDialog.eventId}:${eventDialog.occurrence ?? ''}` : 'new'}
          eventId={eventDialog.mode === 'edit' ? eventDialog.eventId : null}
          occurrence={eventDialog.mode === 'edit' ? eventDialog.occurrence : null}
          defaults={eventDialog.mode === 'create' ? eventDialog.defaults : undefined}
          calendars={calendars ?? []}
          defaultWritableCalendarId={defaultWritableCalId}
          onClose={() => (eventDialog.mode === 'edit' && linkedEventId ? navigate('/calendar') : setEventDialog(null))}
        />
      )}

      {/* v3.18.18: Share dialog via toolbar button ("Share calendar") */}
      {shareDialogOpen && (() => {
        const owned = (calendars ?? []).filter((c) => !c.shared);
        const initial = owned.find((c) => c.isDefault) ?? owned[0];
        if (!initial) return null;
        return (
          <ShareCalendarDialog
            calendar={initial}
            ownedCalendars={owned}
            onClose={() => setShareDialogOpen(false)}
          />
        );
      })()}

    </PageShell>
  );
}
