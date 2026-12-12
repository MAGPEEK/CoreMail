/**
 * 9.5: a simple DAILY / WEEKLY rule jumps to the window instead of iterating from its
 * start — same occurrences as the full iteration (compared with an equivalent rule that
 * takes the full path: a no-op BYMONTH / BYDAY part), COUNT shrinks with the skipped
 * occurrences, an old series costs no more than a new one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expandOccurrences, recurrenceRuleProblem, MAX_OCCURRENCES, type ExpandableEvent } from './recurrence.js';

const d = (iso: string): Date => new Date(iso);
const ALL_MONTHS = 'BYMONTH=1,2,3,4,5,6,7,8,9,10,11,12';
const iso = (list: Array<{ start: Date; end: Date; recurrenceId: Date }>): string[][] =>
  list.map((o) => [o.start.toISOString(), o.end.toISOString(), o.recurrenceId.toISOString()]);

function same(ev: ExpandableEvent, fullPathRule: string, ws: Date, we: Date): number {
  const fast = expandOccurrences(ev, ws, we);
  const full = expandOccurrences({ ...ev, rrule: fullPathRule }, ws, we);
  assert.deepEqual(iso(fast), iso(full), `${ev.rrule} ${ev.tzid ?? 'UTC'}`);
  return fast.length;
}

test('simple rules skip to the window: identical occurrences (UTC, TZID across DST, all-day, INTERVAL, COUNT, UNTIL, EXDATE)', () => {
  const ws = d('2026-03-20T00:00:00Z');
  const we = d('2026-04-10T00:00:00Z');
  const utc: ExpandableEvent = { start: d('1990-01-03T09:00:00Z'), end: d('1990-01-03T10:00:00Z'), allDay: false, tzid: null, rrule: 'FREQ=DAILY;INTERVAL=3' };
  assert.ok(same(utc, `FREQ=DAILY;INTERVAL=3;${ALL_MONTHS}`, ws, we) > 0);

  // 10:00 Berlin every second week since 2001 (Wednesday): DST change on 2026-03-29 inside the window
  const berlin: ExpandableEvent = { start: d('2001-01-03T09:00:00Z'), end: d('2001-01-03T10:00:00Z'), allDay: false, tzid: 'Europe/Berlin', rrule: 'FREQ=WEEKLY;INTERVAL=2' };
  assert.ok(same(berlin, 'FREQ=WEEKLY;INTERVAL=2;BYDAY=WE', ws, we) > 0);
  const local = expandOccurrences(berlin, ws, we).map((o) => o.start.toISOString());
  assert.ok(local.every((s) => s.endsWith('T09:00:00.000Z') || s.endsWith('T08:00:00.000Z')), local.join());
  assert.ok(local.some((s) => s.endsWith('T08:00:00.000Z')), 'summer time: 10:00 local = 08:00Z');

  const allDay: ExpandableEvent = { start: d('2000-02-29T00:00:00Z'), end: d('2000-03-01T00:00:00Z'), allDay: true, tzid: null, rrule: 'FREQ=WEEKLY' };
  assert.ok(same(allDay, 'FREQ=WEEKLY;BYDAY=TU', ws, we) > 0);

  // COUNT reaching into the window, and used up before it
  const counted: ExpandableEvent = { ...utc, rrule: 'FREQ=DAILY;COUNT=13430' };
  assert.ok(same(counted, `FREQ=DAILY;COUNT=13430;${ALL_MONTHS}`, ws, we) > 0);
  assert.deepEqual(expandOccurrences({ ...utc, rrule: 'FREQ=DAILY;COUNT=100' }, ws, we), []);
  assert.equal(same({ ...utc, rrule: 'FREQ=DAILY;COUNT=100' }, `FREQ=DAILY;COUNT=100;${ALL_MONTHS}`, ws, we), 0);

  const until: ExpandableEvent = { ...utc, rrule: 'FREQ=DAILY;UNTIL=20260401T090000Z' };
  assert.ok(same(until, `FREQ=DAILY;UNTIL=20260401T090000Z;${ALL_MONTHS}`, ws, we) > 0);

  const exdated: ExpandableEvent = { ...utc, rrule: 'FREQ=DAILY', exdates: [{ date: d('2026-03-25T09:00:00Z'), dateOnly: false, tzid: null }] };
  const out = expandOccurrences(exdated, ws, we).map((o) => o.start.toISOString());
  assert.ok(!out.includes('2026-03-25T09:00:00.000Z') && out.includes('2026-03-24T09:00:00.000Z'));
});

test('an old daily series is as cheap as a new one (no iteration from 1900)', () => {
  const old: ExpandableEvent = { start: d('1900-01-01T09:00:00Z'), end: d('1900-01-01T10:00:00Z'), allDay: false, tzid: null, rrule: 'FREQ=DAILY' };
  const started = Date.now();
  for (let i = 0; i < 20; i++) assert.equal(expandOccurrences(old, d('2026-11-18T00:00:00Z'), d('2026-11-25T00:00:00Z')).length, 7);
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
});

// ─── Audit F1: iteration budget and write-time check ────────────────────────

// Unbounded these took seconds (~6 s for the never-matching rule); the budget
// stops them in milliseconds. 500 ms leaves room for a loaded CI machine.
const LIMIT_MS = 500;
const elapsed = (fn: () => unknown): number => {
  const started = performance.now();
  fn();
  return performance.now() - started;
};
const WINDOW = [d('2026-12-01T00:00:00Z'), d('2027-01-01T00:00:00Z')] as const;
const from1900 = (rrule: string): ExpandableEvent =>
  ({ start: d('1900-01-01T00:00:00Z'), end: d('1900-01-01T00:00:01Z'), allDay: false, tzid: null, rrule });

test('F1: FREQ=SECONDLY / MINUTELY from 1900 expand in < 500 ms (simple rule jumps to the window, output capped)', () => {
  for (const rrule of ['FREQ=SECONDLY', 'FREQ=MINUTELY']) {
    let out: ReturnType<typeof expandOccurrences> = [];
    const ms = elapsed(() => { out = expandOccurrences(from1900(rrule), ...WINDOW); });
    assert.ok(ms < LIMIT_MS, `${rrule}: ${ms} ms`);
    assert.ok(out.length <= MAX_OCCURRENCES, rrule);
  }
  // MINUTELY: the padded day before the window is within the per-window cap, so instances show
  const minutely = expandOccurrences(from1900('FREQ=MINUTELY'), ...WINDOW);
  assert.equal(minutely[0]!.start.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(minutely[1]!.start.getTime() - minutely[0]!.start.getTime(), 60_000);
});

test('F1: SECONDLY / MINUTELY / HOURLY with BYxxx from 1900 stop at the iteration budget in < 500 ms', () => {
  for (const rrule of ['FREQ=SECONDLY;BYHOUR=3', 'FREQ=MINUTELY;BYDAY=MO', 'FREQ=HOURLY;BYMINUTE=5', 'FREQ=DAILY;BYDAY=MO']) {
    const ms = elapsed(() => expandOccurrences(from1900(rrule), ...WINDOW));
    assert.ok(ms < LIMIT_MS, `${rrule}: ${ms} ms`);
  }
});

test('F1: a rule that never matches costs < 500 ms instead of stepping to the year 9999', () => {
  const never: ExpandableEvent = { ...from1900('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30'), start: d('2026-01-01T00:00:00Z'), end: d('2026-01-01T01:00:00Z') };
  let out: ReturnType<typeof expandOccurrences> = [];
  const ms = elapsed(() => { out = expandOccurrences(never, ...WINDOW); });
  assert.ok(ms < LIMIT_MS, `${ms} ms`);
  assert.deepEqual(out, []);
});

test('F1: ordinary rules with BYxxx parts started long ago still expand (budget not reached)', () => {
  const weekdays: ExpandableEvent = { start: d('1990-01-01T08:00:00Z'), end: d('1990-01-01T09:00:00Z'), allDay: false, tzid: null, rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' };
  assert.equal(expandOccurrences(weekdays, d('2026-12-07T00:00:00Z'), d('2026-12-14T00:00:00Z')).length, 5);
  const birthday: ExpandableEvent = { start: d('1900-03-15T00:00:00Z'), end: d('1900-03-16T00:00:00Z'), allDay: true, tzid: null, rrule: 'FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15' };
  assert.equal(expandOccurrences(birthday, d('2027-01-01T00:00:00Z'), d('2028-01-01T00:00:00Z')).length, 1);
  const monthly: ExpandableEvent = { ...weekdays, rrule: 'FREQ=MONTHLY;BYDAY=1MO' };
  assert.equal(expandOccurrences(monthly, ...WINDOW).length, 1);
  const hourly: ExpandableEvent = { ...weekdays, start: d('2026-11-01T08:00:00Z'), end: d('2026-11-01T08:30:00Z'), rrule: 'FREQ=HOURLY;BYHOUR=8,12,16' };
  assert.equal(expandOccurrences(hourly, d('2026-12-01T00:00:00Z'), d('2026-12-02T00:00:00Z')).length, 3);
});

test('F1: recurrenceRuleProblem refuses SECONDLY / MINUTELY and rules too expensive to expand, accepts ordinary ones', () => {
  const now = d('2026-12-12T00:00:00Z');
  assert.match(recurrenceRuleProblem('FREQ=SECONDLY', d('2026-12-12T00:00:00Z'), now) ?? '', /SECONDLY/);
  assert.match(recurrenceRuleProblem('RRULE:FREQ=MINUTELY;INTERVAL=15', now, now) ?? '', /MINUTELY/);
  assert.match(recurrenceRuleProblem('FREQ=HOURLY;BYMINUTE=5', d('1900-01-01T00:00:00Z'), now) ?? '', /too expensive/);
  assert.match(recurrenceRuleProblem('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30', now, now) ?? '', /too expensive/);
  let problem: string | null = 'unset';
  const ms = elapsed(() => { problem = recurrenceRuleProblem('FREQ=DAILY;BYDAY=MO', d('1900-01-01T00:00:00Z'), now); });
  assert.match(problem ?? '', /too expensive/);
  assert.ok(ms < LIMIT_MS, `${ms} ms`);

  for (const ok of ['FREQ=DAILY', 'FREQ=HOURLY;INTERVAL=4', 'FREQ=WEEKLY;BYDAY=MO,WE,FR', 'FREQ=MONTHLY;BYDAY=-1FR', 'FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15', 'FREQ=DAILY;COUNT=10']) {
    assert.equal(recurrenceRuleProblem(ok, d('1990-01-01T09:00:00Z'), now), null, ok);
  }
  // A rule that ends before today is cheap whatever it looked like
  assert.equal(recurrenceRuleProblem('FREQ=HOURLY;BYMINUTE=5;UNTIL=19000102T000000Z', d('1900-01-01T00:00:00Z'), now), null);
  // Unparseable rules are left to the caller's own validation
  assert.equal(recurrenceRuleProblem('NOT A RULE', now, now), null);
});
