/** 12.7.0: right-click on free calendar space — which day or time slot is under the pointer. */
export interface CalendarSlot { start: string; end: string; allDay: boolean }

/** Pure: slot of a grid cell; `date` = data-date, `time` = data-time (absent: the whole day). End is exclusive. */
export function slotOf(date: string, time: string | null, slotMinutes: number): CalendarSlot {
  const start = new Date(`${date}T${time ?? '00:00:00'}Z`); // wall-clock arithmetic only, never shown as an instant
  const end = new Date(start.getTime() + (time ? slotMinutes * 60_000 : 86_400_000)).toISOString();
  return time ? { start: `${date}T${time}`, end: end.slice(0, 19), allDay: false } : { start: date, end: end.slice(0, 10), allDay: true };
}

/** The slot at a point of the page; null outside the grid (headers, time axis). */
export function slotAtPoint(x: number, y: number, slotMinutes: number): CalendarSlot | null {
  const under = document.elementsFromPoint(x, y);
  const attr = (selector: string, name: string) => under.find((el) => el.matches(selector))?.getAttribute(name) ?? null;
  const day = attr('.fc-daygrid-day', 'data-date');
  if (day) return slotOf(day, null, slotMinutes);
  const column = attr('.fc-timegrid-col', 'data-date');
  const time = attr('.fc-timegrid-slot-lane', 'data-time');
  return column && time ? slotOf(column, time, slotMinutes) : null;
}

/** Free grid space: not an entry, a day number or another link, "+n more", its popover or a header. */
export function onFreeSpace(target: Pick<Element, 'closest'>): boolean {
  return !target.closest('a, button, .fc-event, .fc-more-link, .fc-popover, .fc-col-header');
}

/** Whether a slot lies inside the marked range (same kind; wall-clock texts of the calendar's zone compare as text). */
export function rangeHolds(range: { startStr: string; endStr: string; allDay: boolean }, slot: CalendarSlot): boolean {
  const n = slot.allDay ? 10 : 19;
  return range.allDay === slot.allDay && range.startStr.slice(0, n) <= slot.start && slot.start < range.endStr.slice(0, n);
}
