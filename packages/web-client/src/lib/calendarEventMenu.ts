/**
 * 10.17.0: the right-click menu of an event in the calendar view. Pure: which entries an event gets, in
 * which order; hooks/useEventMenu.tsx turns them into ContextMenu items and runs them.
 *
 * - an occurrence of a series: open and delete have an entry of their own for this occurrence and the whole
 *   series, the others a submenu with the two (12.8.0)
 * - a read-only (shared READ) calendar: the delete entries stay visible but disabled; what would change the
 *   event is left out
 * - a grantee gets nothing that hands on a protected event (`protected`): the server refuses it as well
 * - tasks shown in the calendar get no menu (null)
 */
import type { CalendarEvent, EventAnswer, ShowAs } from '../api/types.ts';

export type EventScope = 'event' | 'occurrence' | 'series';
export type EventMenuAction =
  | { kind: 'open' | 'delete' | 'forward' | 'duplicate' | 'ics'; scope: EventScope }
  | { kind: 'print' | 'reply' | 'replyAll' }
  | { kind: 'answer'; scope: EventScope; answer: EventAnswer }
  | { kind: 'showAs'; scope: EventScope; showAs: ShowAs }
  | { kind: 'private'; scope: EventScope; on: boolean };

export interface EventMenuEntry {
  /** What the entry says (the page has the text); `scope`: "only this date" / "the whole series". */
  label: Exclude<EventMenuAction['kind'], 'answer'> | 'categorize' | 'scope' | ShowAs | EventAnswer;
  scope?: EventScope;
  /** Absent: the entry opens `children` (categorize: the page adds the user's categories). */
  action?: EventMenuAction;
  children?: EventMenuEntry[];
  checked?: boolean;
  disabled?: boolean;
  /** A divider above this entry (between the groups). */
  separatorBefore?: boolean;
}

export type EventMenuTarget = Pick<CalendarEvent, 'id' | 'recurrenceId' | 'showAs' | 'classification' | 'series' | 'answer' | 'seriesAnswer' | 'replyTo' | 'protected'>;
export interface EventMenuRights {
  readOnly: boolean;
  /** The user's own calendar (not one shared with them). */
  own: boolean;
  /** There is a calendar a copy can be stored in. */
  mayCreate: boolean;
  /** The category module is on. */
  categories: boolean;
}

const ANSWERS: readonly EventAnswer[] = ['ACCEPTED', 'DECLINED', 'TENTATIVE'];
const SHOW_AS: readonly ShowAs[] = ['FREE', 'TENTATIVE', 'BUSY', 'OOF'];
const isPrivate = (c: CalendarEvent['classification']): boolean => (c ?? 'PUBLIC') !== 'PUBLIC';

export function eventMenuEntries(ev: EventMenuTarget, may: EventMenuRights): EventMenuEntry[] | null {
  if (ev.id.startsWith('task-')) return null;
  const scopes: EventScope[] = ev.recurrenceId ? ['occurrence', 'series'] : ['event'];
  const readOnly = may.readOnly || ev.protected === true;
  const whole = ev.series ?? ev;
  /** One entry for a single event, else a submenu "this date" / "the whole series". */
  const scoped = (label: EventMenuEntry['label'], of: (scope: EventScope) => Partial<EventMenuEntry>, offered = scopes): EventMenuEntry =>
    ev.recurrenceId ? { label, children: offered.map((scope) => ({ label: 'scope', scope, ...of(scope) })) } : { label, ...of('event') };

  const answerable = scopes.filter((s) => (s === 'series' ? 'seriesAnswer' in ev : 'answer' in ev));
  const groups: EventMenuEntry[][] = [
    [...scopes.map((scope): EventMenuEntry => ({ label: 'open', scope, action: { kind: 'open', scope } })), { label: 'print', action: { kind: 'print' } }],
    answerable.length === 0 ? [] : ANSWERS.map((answer) => ({
      ...scoped(answer, (scope) => ({ action: { kind: 'answer', scope, answer }, checked: (scope === 'series' ? ev.seriesAnswer : ev.answer) === answer }), answerable),
      ...('answer' in ev ? { checked: ev.answer === answer } : {}),
    })),
    [
      ...(ev.replyTo?.organizer ? [{ label: 'reply', action: { kind: 'reply' } } as const] : []),
      ...(ev.replyTo ? [{ label: 'replyAll', action: { kind: 'replyAll' } } as const] : []),
      ...(ev.protected ? [] : [scoped('forward', (scope) => ({ action: { kind: 'forward', scope } }))]),
    ],
    [
      ...(readOnly ? [] : [ev.recurrenceId
        ? scoped('showAs', (scope) => ({ children: showAsEntries(scope, scope === 'series' ? whole.showAs : ev.showAs) }))
        : { label: 'showAs' as const, children: showAsEntries('event', ev.showAs) }]),
      ...(may.own && may.categories ? [{ label: 'categorize', scope: ev.recurrenceId ? 'series' : 'event' } as const] : []),
      ...(readOnly ? [] : [{
        ...scoped('private', (scope) => {
          const checked = isPrivate(scope === 'series' ? whole.classification : ev.classification);
          return {
            action: { kind: 'private', scope, on: !checked }, checked,
            // one date is never less private than its series
            ...(scope === 'occurrence' && isPrivate(whole.classification) ? { disabled: true } : {}),
          };
        }),
        checked: isPrivate(ev.classification),
      }]),
    ],
    ev.protected ? [] : [
      ...(may.mayCreate ? [scoped('duplicate', (scope) => ({ action: { kind: 'duplicate', scope } }))] : []),
      scoped('ics', (scope) => ({ action: { kind: 'ics', scope } })),
    ],
    scopes.map((scope) => ({ label: 'delete', scope, action: { kind: 'delete', scope }, disabled: readOnly })),
  ];
  return groups.filter((g) => g.length > 0).flatMap((g, n) => (n === 0 ? g : [{ ...g[0]!, separatorBefore: true }, ...g.slice(1)]));
}

function showAsEntries(scope: EventScope, current: ShowAs | undefined): EventMenuEntry[] {
  return SHOW_AS.map((showAs) => ({ label: showAs, action: { kind: 'showAs', scope, showAs }, checked: (current ?? 'BUSY') === showAs }));
}

/** The path of an event for an action (`sub`: '/ics', '/response'): an occurrence carries its original start. */
export function eventPath(eventId: string, scope: EventScope, recurrenceId: string | null | undefined, sub = ''): string {
  const base = `/calendar/events/${encodeURIComponent(eventId)}${sub}`;
  return scope === 'occurrence' && recurrenceId ? `${base}?occurrence=${encodeURIComponent(recurrenceId)}` : base;
}

/** What the "new event" dialog starts with for a copy: no people, no categories; one date of a series becomes a single event. */
export function duplicateDefaults(ev: CalendarEvent, scope: EventScope, calendarId: string) {
  return {
    calendarId, summary: ev.summary, description: ev.description ?? '', location: ev.location ?? '',
    dtStart: ev.dtStart, dtEnd: ev.dtEnd, allDay: ev.allDay === true,
    showAs: ev.showAs ?? 'BUSY', classification: ev.classification ?? 'PUBLIC',
    rrule: scope === 'occurrence' ? null : ev.rrule ?? null,
    reminderMinutes: ev.reminderMinutes ?? null, reminderByMail: ev.reminderByMail === true,
  };
}
