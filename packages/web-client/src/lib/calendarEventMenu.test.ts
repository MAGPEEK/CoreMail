import { test } from 'node:test';
import assert from 'node:assert/strict';
import { duplicateDefaults, eventMenuEntries, eventPath, type EventMenuEntry, type EventMenuRights, type EventMenuTarget } from './calendarEventMenu.ts';

const OWN: EventMenuRights = { readOnly: false, own: true, mayCreate: true, categories: true };
const SHARED: EventMenuRights = { readOnly: true, own: false, mayCreate: true, categories: true };
const AT = '2026-12-21T09:00:00.000Z';
/** "label" / "label:scope", "|" for a divider, "*" checked, "-" disabled, children in brackets. */
const show = (list: readonly EventMenuEntry[] | null | undefined): string => (list ?? []).map((e) =>
  `${e.separatorBefore ? '| ' : ''}${e.checked ? '*' : ''}${e.disabled ? '-' : ''}${e.label === 'scope' ? e.scope : e.label}${e.label !== 'scope' && e.scope && e.scope !== 'event' ? `:${e.scope}` : ''}${e.children ? `[${show(e.children)}]` : ''}`).join(' ');
const menu = (ev: Partial<EventMenuTarget>, may = OWN) => eventMenuEntries({ id: 'ev1', recurrenceId: null, ...ev }, may)!;

test('an own event without people: no answers, no reply', () => {
  assert.equal(show(menu({ showAs: 'OOF' })),
    'open print | forward | showAs[FREE TENTATIVE BUSY *OOF] categorize private | duplicate ics | delete');
});

test('own meeting: reply to all, never to oneself; an invitation: the current answer is checked', () => {
  const own = menu({ replyTo: { organizer: null, all: ['carl@ext.test'] } });
  assert.match(show(own), /print \| replyAll forward \|/);
  const copy = show(menu({ answer: 'TENTATIVE', showAs: 'TENTATIVE', replyTo: { organizer: 'olga@ext.test', all: ['olga@ext.test'] } }));
  assert.match(copy, /^open print \| ACCEPTED DECLINED \*TENTATIVE \| reply replyAll forward \| showAs\[FREE \*TENTATIVE BUSY OOF\]/);
  assert.match(show(menu({ answer: null })), /\| ACCEPTED DECLINED TENTATIVE \|/, 'not answered yet');
});

test('a series: every entry says which it means, with the state of that one', () => {
  const s = show(menu({ recurrenceId: AT, answer: 'TENTATIVE', seriesAnswer: 'ACCEPTED', showAs: 'TENTATIVE', classification: 'PRIVATE', series: { showAs: 'BUSY', classification: 'PUBLIC' } }));
  assert.equal(s, 'open:occurrence open:series print'
    + ' | ACCEPTED[occurrence *series] DECLINED[occurrence series] *TENTATIVE[*occurrence series]'
    + ' | forward[occurrence series]'
    + ' | showAs[occurrence[FREE *TENTATIVE BUSY OOF] series[FREE TENTATIVE *BUSY OOF]] categorize:series *private[*occurrence series]'
    + ' | duplicate[occurrence series] ics[occurrence series] | delete:occurrence delete:series');
  const past = show(menu({ recurrenceId: AT, seriesAnswer: null }));
  assert.match(past, /ACCEPTED\[series\]/, 'this date is over, the series is not');
  assert.match(show(menu({ recurrenceId: AT, classification: 'CONFIDENTIAL' })), /\*private\[\*-occurrence \*series\]/, 'a date is never less private than its series');
});

test('shared calendars: read only offers no change; a protected event is not handed on', () => {
  const replyTo = { organizer: 'olga@ext.test', all: ['olga@ext.test'] };
  assert.equal(show(menu({ replyTo }, SHARED)), 'open print | reply replyAll forward | duplicate ics | -delete');
  assert.equal(show(menu({}, { ...SHARED, mayCreate: false })), 'open print | forward | ics | -delete');
  assert.equal(show(menu({}, { ...SHARED, readOnly: false })), 'open print | forward | showAs[FREE TENTATIVE *BUSY OOF] private | duplicate ics | delete');
  assert.equal(show(menu({ protected: true }, { ...SHARED, readOnly: false })), 'open print | -delete');
  assert.doesNotMatch(show(menu({}, { ...OWN, categories: false })), /categorize/);
});

test('private: the click does the opposite of the check mark; confidential counts as private', () => {
  const action = (c: 'PUBLIC' | 'PRIVATE' | 'CONFIDENTIAL') => menu({ classification: c }).find((e) => e.label === 'private')!;
  assert.deepEqual(action('PUBLIC').action, { kind: 'private', scope: 'event', on: true });
  assert.deepEqual([action('CONFIDENTIAL').checked, action('CONFIDENTIAL').action], [true, { kind: 'private', scope: 'event', on: false }]);
});

test('tasks in the calendar get no menu', () => {
  assert.equal(eventMenuEntries({ id: 'task-1', recurrenceId: null }, OWN), null);
});

test('path: an occurrence carries its original start, the series and a single event do not', () => {
  assert.equal(eventPath('ev1', 'occurrence', AT), `/calendar/events/ev1?occurrence=${encodeURIComponent(AT)}`);
  assert.equal(eventPath('ev1', 'occurrence', AT, '/ics'), `/calendar/events/ev1/ics?occurrence=${encodeURIComponent(AT)}`);
  assert.equal(eventPath('ev1', 'series', AT), '/calendar/events/ev1');
  assert.equal(eventPath('ev1', 'event', null), '/calendar/events/ev1');
});

test('duplicate: the content without people; one date of a series becomes a single event', () => {
  const ev = {
    id: 'ev1', calendarId: 'c1', uid: 'u', summary: 'S', dtStart: AT, dtEnd: AT, recurring: true, rrule: 'FREQ=DAILY', organizer: 'olga@ext.test',
    attendees: [{ email: 'a@ext.test' }], categories: ['Kunde'],
  };
  const copy = duplicateDefaults(ev, 'series', 'c2');
  assert.deepEqual(copy, {
    calendarId: 'c2', summary: 'S', description: '', location: '', dtStart: AT, dtEnd: AT, allDay: false, showAs: 'BUSY', classification: 'PUBLIC', rrule: 'FREQ=DAILY',
    reminderMinutes: null, reminderByMail: false,
  });
  assert.equal(duplicateDefaults(ev, 'occurrence', 'c2').rrule, null);
});
