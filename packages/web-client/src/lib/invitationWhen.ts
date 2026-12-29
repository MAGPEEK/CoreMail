import { formatDate, formatTime, type RegionalSettings } from './regionalFormat.ts';

/** Date and time of an invitation: one day once; all-day ends are exclusive, dates without a time zone. */
export function invitationWhen(inv: { start: string | null; end: string | null; allDay: boolean }, regional: RegionalSettings): string {
  if (!inv.start || !inv.end) return '';
  const start = new Date(inv.start);
  const end = new Date(inv.end);
  if (inv.allDay) {
    const utc = { ...regional, timeZone: 'UTC' };
    const first = formatDate(start, utc);
    const last = formatDate(new Date(Math.max(start.getTime(), end.getTime() - 86_400_000)), utc);
    return first === last ? first : `${first} – ${last}`;
  }
  const [d1, d2] = [formatDate(start, regional), formatDate(end, regional)];
  return `${d1}, ${formatTime(start, regional)} – ${d1 === d2 ? '' : `${d2}, `}${formatTime(end, regional)}`;
}
