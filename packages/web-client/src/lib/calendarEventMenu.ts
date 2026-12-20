/**
 * 10.17.0: the right-click menu of an event in the calendar view. Pure: which entries an
 * event gets; the page turns them into ContextMenu items.
 *
 * - a single event: open, delete
 * - an occurrence of a series: open this occurrence / the whole series, delete this
 *   occurrence / the whole series
 * - a read-only (shared READ) calendar: the delete entries stay visible but disabled
 * - tasks shown in the calendar get no menu (null)
 */
export type EventMenuAction =
  | { kind: 'open'; scope: 'event' | 'occurrence' | 'series' }
  | { kind: 'delete'; scope: 'event' | 'occurrence' | 'series' };

export interface EventMenuEntry {
  action: EventMenuAction;
  disabled: boolean;
  /** A divider above this entry (between the open and the delete group). */
  separatorBefore: boolean;
}

export interface EventMenuTarget {
  id: string;
  recurrenceId: string | null;
  readOnly: boolean;
}

export function eventMenuEntries(ev: EventMenuTarget): EventMenuEntry[] | null {
  if (ev.id.startsWith('task-')) return null;
  const scopes: Array<'event' | 'occurrence' | 'series'> = ev.recurrenceId ? ['occurrence', 'series'] : ['event'];
  return [
    ...scopes.map((scope) => ({ action: { kind: 'open' as const, scope }, disabled: false, separatorBefore: false })),
    ...scopes.map((scope, i) => ({ action: { kind: 'delete' as const, scope }, disabled: ev.readOnly, separatorBefore: i === 0 })),
  ];
}

/** The DELETE path for an action: an occurrence carries its original start. */
export function deletePath(eventId: string, scope: 'event' | 'occurrence' | 'series', recurrenceId: string | null): string {
  const base = `/calendar/events/${encodeURIComponent(eventId)}`;
  return scope === 'occurrence' && recurrenceId ? `${base}?occurrence=${encodeURIComponent(recurrenceId)}` : base;
}
