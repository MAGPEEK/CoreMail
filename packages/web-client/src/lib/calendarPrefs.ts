/**
 * 9.4: calendar settings (work days/hours, week start, time grid, default
 * duration) as FullCalendar options. No imports — unit-tested with `node --test`.
 */
export interface CalendarSettings {
  workDays: number[];
  workStart: string;
  workEnd: string;
  weekStart: number;
  slotMinutes: number;
  defaultEventMinutes: number;
}

/** "Arbeitswoche" view: the days that are not work days (all shown when none is set). */
export function hiddenDaysForWorkWeek(workDays: readonly number[]): number[] {
  if (workDays.length === 0) return [];
  return [0, 1, 2, 3, 4, 5, 6].filter((d) => !workDays.includes(d));
}

/** FullCalendar duration "HH:MM:00" for the time-grid scale. */
export function slotDuration(minutes: number): string {
  const m = Math.min(Math.max(Math.round(minutes), 5), 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
}

/** Highlighted work hours (FullCalendar businessHours); start after end → none. */
export function businessHours(s: Pick<CalendarSettings, 'workDays' | 'workStart' | 'workEnd'>): { daysOfWeek: number[]; startTime: string; endTime: string } | false {
  if (s.workDays.length === 0 || s.workStart >= s.workEnd) return false;
  return { daysOfWeek: [...s.workDays], startTime: s.workStart, endTime: s.workEnd };
}

/**
 * Calendar of a new event: the own default, else the first own calendar; never a
 * shared or read-only one ('' = none writable). Used by the calendar and by
 * "Neue E-Mail → Ereignis" in the mail view (10.1).
 */
export function defaultWritableCalendarId(calendars: readonly { id: string; isDefault?: boolean; shared?: boolean; permission?: string }[]): string {
  const writable = calendars.filter((c) => c.permission !== 'READ' && !c.shared);
  return writable.find((c) => c.isDefault)?.id ?? writable[0]?.id ?? '';
}

/**
 * PUT body after a drag / resize in the grid. All-day: plain dates (exclusive end). Timed: the
 * offset strings FullCalendar gives; an all-day event dropped into the time grid has no end and
 * gets the default length.
 */
export function droppedEventBody(
  ev: { allDay: boolean; startStr: string; endStr: string },
  defaultEventMinutes: number,
): { allDay: boolean; dtStart: string; dtEnd: string } {
  if (ev.allDay) return { allDay: true, dtStart: ev.startStr.slice(0, 10), dtEnd: (ev.endStr || ev.startStr).slice(0, 10) };
  const dtEnd = ev.endStr || new Date(new Date(ev.startStr).getTime() + defaultEventMinutes * 60_000).toISOString();
  return { allDay: false, dtStart: ev.startStr, dtEnd };
}
