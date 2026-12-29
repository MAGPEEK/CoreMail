/**
 * REST calendar write/list paths: all-day + RRULE persistence, iCal patching on
 * PUT (CalDAV data survives), overlap + recurrence expansion on GET /events.
 * Express app on an ephemeral loopback port, Prisma faked via globalThis.__prisma.
 * Run: node --import tsx --test src/routes/calendar.test.ts  (in packages/api-gateway)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { setTestEnv } from '../test-support/fake-prisma.js';
import { noProtocolPolicies } from '@coremail/storage/auth/testing';

setTestEnv();

type Row = Record<string, unknown>;

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    const v = row[k];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      if ('in' in c) return (c['in'] as unknown[]).includes(v);
      if ('lt' in c) return (v as Date).getTime() < (c['lt'] as Date).getTime();
      if ('gt' in c) return (v as Date).getTime() > (c['gt'] as Date).getTime();
      if ('not' in c) return c['not'] === null ? v !== null && v !== undefined : v !== c['not'];
      return false;
    }
    return v === cond;
  });
}

const events: Row[] = [];
// 9.5 review: iMIP sends (organizer lookup of notifyAttendees) are recorded
const notified: Row[] = [];
let seq = 0;
let beforeWrite: (() => void) | null = null;
// 9.4: alice's stored preferences (default reminder)
let alicePrefs: Row = {};
// 10.5 review: alice's per-mailbox send rate (MailFlowPolicy); null = the global defaults
let ratePolicy: Row | null = null;
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  mailFlowPolicy: { findUnique: async () => ratePolicy },
  $transaction: async (fn: (tx: unknown) => unknown) => fn((globalThis as Record<string, unknown>)['__prisma']),
  ...noProtocolPolicies(),
  calendar: {
    findUnique: async (a: { where: Row }) => (a.where['id'] === 'cal1' ? { id: 'cal1', userId: 'alice' }
      : a.where['id'] === 'calBob' ? { id: 'calBob', userId: 'bob' } : null),
    findMany: async (a: { where: Row }) => (a.where['userId'] === 'alice'
      ? [{ id: 'cal1', name: 'Work', color: '#000', icon: null, sortOrder: 0, isDefault: true, userId: 'alice' }]
      : a.where['userId'] === 'bob' ? [{ id: 'calBob', shares: [{ id: 'sh-bob' }] }] // bob shared calBob with alice
        : a.where['userId'] === 'carl' ? [{ id: 'calCarl', shares: [] }] : []), // 10.12: carl (same domain) shared nothing
  },
  // alice holds a WRITE share on bob's calendar "calBob"
  calendarShare: {
    findUnique: async (a: { where: { calendarId_granteeId?: { calendarId: string; granteeId: string } } }) =>
      (a.where.calendarId_granteeId?.calendarId === 'calBob' && a.where.calendarId_granteeId.granteeId === 'alice' ? { permission: 'WRITE' } : null),
    findMany: async () => [],
  },
  user: {
    findUnique: async (a: { where: Row }) => (a.where['id'] === 'bob' ? { email: 'bob@example.com', displayName: 'Bob' } : { email: 'alice@example.com', displayName: 'Alice' }),
    findFirst: async (a: { where: Row }) => { notified.push(a.where); return null; },
  },
  emailAlias: { findFirst: async () => null, findMany: async () => [{ address: 'alice.alias@example.com' }] },
  sharedMailbox: { findMany: async () => [] },
  serverSettings: { findUnique: async () => ({ publicHostname: 'mail.example.com' }) },
  userSettings: { findUnique: async () => ({ preferences: alicePrefs }) },
  // 10.10.7: DAV tombstones of deletes (storage dav-tombstones.ts)
  davTombstone: { createMany: async () => ({ count: 1 }), deleteMany: async () => ({ count: 0 }) },
  calendarEvent: {
    create: async (a: { data: Row }) => {
      const row = { id: `ev${++seq}`, description: '', location: '', allDay: false, recurring: false, rrule: null,
        classification: 'PUBLIC', status: 'CONFIRMED', sequence: 0, attendees: [], organizer: null,
        createdAt: new Date(), updatedAt: new Date(), ...a.data };
      events.push(row);
      return row;
    },
    findUnique: async (a: { where: Row }) => events.find((e) => matches(e, a.where)) ?? null,
    findMany: async (a: { where: Row }) => events.filter((e) => matches(e, a.where))
      .sort((x, y) => (x['dtStart'] as Date).getTime() - (y['dtStart'] as Date).getTime()),
    update: async (a: { where: Row; data: Row }) => {
      const row = events.find((e) => matches(e, a.where))!;
      Object.assign(row, a.data, { updatedAt: new Date() });
      return row;
    },
    findFirst: async (a: { where: Row }) => events.find((e) => matches(e, a.where)) ?? null,
    // the optimistic write of saveCalendarEvent (ifUpdatedAt); beforeWrite = another writer that gets in between
    updateMany: async (a: { where: Row; data: Row }) => {
      const hook = beforeWrite;
      beforeWrite = null;
      hook?.();
      const row = events.find((e) => matches(e, a.where));
      if (!row) return { count: 0 };
      Object.assign(row, a.data, { updatedAt: new Date() });
      return { count: 1 };
    },
    deleteMany: async (a: { where: Row }) => {
      const hook = beforeWrite;
      beforeWrite = null;
      hook?.();
      const i = events.findIndex((e) => matches(e, a.where));
      if (i >= 0) events.splice(i, 1);
      return { count: i >= 0 ? 1 : 0 };
    },
    delete: async (a: { where: Row }) => events.splice(events.findIndex((e) => matches(e, a.where)), 1)[0],
  },
};

const queued: Array<{ from: string; to: string[]; senderUserId?: string; rawMessage: string }> = [];
let queueDown = false;
(globalThis as Record<string, unknown>)['__outboundQueue'] = { add: async (_n: string, data: (typeof queued)[number]) => { if (queueDown) throw new Error('down'); queued.push(data); } };

const express = (await import('express')).default;
const { signAccessToken } = await import('@coremail/core');
const { calendarRouter } = await import('./calendar.js');
const { parseCalendarObject, parseIcal, findMainVEvent, getProperty, buildVCalendar } = await import('@coremail/core/calendar');

const token = signAccessToken({
  sub: 'alice', email: 'alice@example.com', role: 'USER',
  domainId: 'd1', sessionId: 's1', mfaVerified: false,
});

let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json({ limit: '10mb' })); // the gateway's signed-in JSON limit (lib/json-body.ts)
  app.use('/api/v1/calendar', calendarRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/calendar`;
});
after(() => { server.close(); });

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000), // a handler that never answers fails the test instead of hanging it
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

test('POST all-day: date-only values, exclusive end, allDay persisted, valid iCal (UID/DTSTAMP/VALUE=DATE)', async () => {
  const r = await call('POST', '/events', {
    calendarId: 'cal1', summary: 'Holiday\r\nATTENDEE:mailto:evil@x.com', dtStart: '2026-05-01', dtEnd: '2026-05-01', allDay: true,
  });
  assert.equal(r.status, 201);
  const row = events.find((e) => e['id'] === r.json.id)!;
  assert.equal(row['allDay'], true);
  assert.equal((row['dtStart'] as Date).toISOString(), '2026-05-01T00:00:00.000Z');
  assert.equal((row['dtEnd'] as Date).toISOString(), '2026-05-02T00:00:00.000Z');
  const parsed = parseCalendarObject(String(row['icalData']))!.main;
  assert.equal(parsed.allDay, true);
  assert.equal(parsed.uid, row['uid']);
  assert.equal(parsed.attendees.length, 0, 'no CRLF injection');
  assert.match(String(row['icalData']), /DTSTAMP:\d{8}T\d{6}Z/);
  assert.match(String(row['icalData']), /DTEND;VALUE=DATE:20260502/);
});

test('POST refuses oversized summary, location and description (400)', async () => {
  const ev = { calendarId: 'cal1', summary: 'S', dtStart: '2026-05-04T08:00:00Z', dtEnd: '2026-05-04T09:00:00Z' };
  for (const extra of [{ summary: 'x'.repeat(1001) }, { location: 'x'.repeat(1001) }, { description: 'x'.repeat(200_001) }]) {
    assert.equal((await call('POST', '/events', { ...ev, ...extra })).status, 400, Object.keys(extra)[0]);
  }
});

test('POST with rrule persists rrule + recurring; invalid RRULE is rejected', async () => {
  const ok = await call('POST', '/events', {
    calendarId: 'cal1', summary: 'Standup', dtStart: '2026-05-04T08:00:00.000Z', dtEnd: '2026-05-04T08:15:00.000Z',
    rrule: 'FREQ=DAILY;COUNT=3',
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.rrule, 'FREQ=DAILY;COUNT=3');
  assert.equal(ok.json.recurring, true);
  const bad = await call('POST', '/events', {
    calendarId: 'cal1', summary: 'x', dtStart: '2026-05-04T08:00:00Z', dtEnd: '2026-05-04T09:00:00Z',
    rrule: 'FREQ=DAILY\r\nX-EVIL:1',
  });
  assert.equal(bad.status, 400);
});

test('audit F1: POST/PUT refuse SECONDLY from 1900 and rules too expensive to expand (400, nothing stored)', async () => {
  const before = events.length;
  const secondly = await call('POST', '/events', {
    calendarId: 'cal1', summary: 'DoS', dtStart: '1900-01-01T00:00:00Z', dtEnd: '1900-01-01T00:00:01Z', rrule: 'FREQ=SECONDLY',
  });
  assert.equal(secondly.status, 400);
  assert.match(String(secondly.json.error), /SECONDLY/);
  const never = await call('POST', '/events', {
    calendarId: 'cal1', summary: 'Never', dtStart: '2026-05-04T08:00:00Z', dtEnd: '2026-05-04T09:00:00Z', rrule: 'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30',
  });
  assert.equal(never.status, 400);
  assert.equal(events.length, before);

  const ok = await call('POST', '/events', {
    calendarId: 'cal1', summary: 'Weekly', dtStart: '2026-05-04T08:00:00Z', dtEnd: '2026-05-04T09:00:00Z', rrule: 'FREQ=WEEKLY;BYDAY=MO',
  });
  assert.equal(ok.status, 201);
  const put = await call('PUT', `/events/${ok.json.id}`, { rrule: 'RRULE:FREQ=MINUTELY' });
  assert.equal(put.status, 400);
  assert.equal(events.find((e) => e['id'] === ok.json.id)!['rrule'], 'FREQ=WEEKLY;BYDAY=MO');
});

let seriesId = '';

test('PUT patches the stored iCal: RRULE, VALARM, VTIMEZONE and TZID written by CalDAV clients survive', async () => {
  const caldavIcs = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VTIMEZONE', 'TZID:Europe/Berlin', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD', 'END:VTIMEZONE',
    'BEGIN:VEVENT', 'UID:caldav-1@client', 'DTSTAMP:20260101T000000Z',
    'DTSTART;TZID=Europe/Berlin:20260105T100000', 'DTEND;TZID=Europe/Berlin:20260105T110000',
    'SUMMARY:Weekly', 'RRULE:FREQ=WEEKLY;BYDAY=MO', 'EXDATE;TZID=Europe/Berlin:20260112T100000',
    'X-CLIENT-PROP:keep-me',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT10M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
  const row = await (globalThis as any).__prisma.calendarEvent.create({ data: {
    calendarId: 'cal1', uid: 'caldav-1@client', summary: 'Weekly', icalData: caldavIcs,
    dtStart: new Date('2026-01-05T09:00:00Z'), dtEnd: new Date('2026-01-05T10:00:00Z'),
    recurring: true, rrule: null,
  } });

  const r = await call('PUT', `/events/${row.id}`, { summary: 'Weekly sync', location: 'Room 1' });
  assert.equal(r.status, 200);
  const ev = findMainVEvent(parseIcal(String(row['icalData']))!)!;
  assert.equal(getProperty(ev, 'SUMMARY')?.value, 'Weekly sync');
  assert.equal(getProperty(ev, 'RRULE')?.value, 'FREQ=WEEKLY;BYDAY=MO');
  assert.ok(getProperty(ev, 'EXDATE'));
  assert.equal(getProperty(ev, 'X-CLIENT-PROP')?.value, 'keep-me');
  assert.ok(ev.components.some((c) => c.name === 'VALARM'));
  assert.equal(getProperty(ev, 'DTSTART')?.params['TZID'], 'Europe/Berlin', 'dates untouched');
  assert.equal(row['recurring'], true);

  assert.equal(row['sequence'], 1, 'summary change bumps SEQUENCE');
  seriesId = String(row.id);
});

test('GET /events: overlap semantics + server-side recurrence expansion (EXDATE honoured)', async () => {
  // Window: 2026-01-01 .. 2026-01-27 → series instances on Jan 5, 19, 26 (Jan 12 excluded)
  const r = await call('GET', '/events?start=2026-01-01T00:00:00.000Z&end=2026-01-27T00:00:00.000Z');
  assert.equal(r.status, 200);
  const weekly = (r.json as any[]).filter((e) => e.summary === 'Weekly sync');
  assert.deepEqual(weekly.map((e) => e.dtStart), [
    '2026-01-05T09:00:00.000Z', '2026-01-19T09:00:00.000Z', '2026-01-26T09:00:00.000Z',
  ]);
  assert.ok(weekly.every((e) => typeof e.recurrenceId === 'string' && e.instanceId.startsWith(e.id + ':')));

  // An all-day event that started before the window and ends inside it is returned
  const spanning = await call('POST', '/events', { calendarId: 'cal1', summary: 'Trip', dtStart: '2026-02-27', dtEnd: '2026-03-03', allDay: true });
  assert.equal(spanning.status, 201);
  const march = await call('GET', '/events?start=2026-03-01T00:00:00.000Z&end=2026-03-31T00:00:00.000Z');
  const trip = (march.json as any[]).find((e) => e.summary === 'Trip');
  assert.ok(trip, 'overlapping event must not be dropped');
  assert.equal(trip.allDay, true);
  assert.equal(trip.dtEnd, '2026-03-03T00:00:00.000Z');

  assert.equal((await call('GET', '/events?start=2026-03-01&end=2020-01-01')).status, 400);
});

test('PUT moving a TZID series keeps its zone, RRULE and bumps SEQUENCE', async () => {
  const eventTable = (globalThis as any).__prisma.calendarEvent;
  const stored = (await eventTable.findUnique({ where: { id: seriesId } }))!;
  // Moving the series keeps the zone (11:00 Berlin = 10:00Z in January)
  const moved = await call('PUT', `/events/${seriesId}`, { dtStart: '2026-01-05T10:00:00.000Z', dtEnd: '2026-01-05T11:00:00.000Z' });
  assert.equal(moved.status, 200);
  const ev2 = findMainVEvent(parseIcal(String(stored['icalData']))!)!;
  assert.deepEqual(getProperty(ev2, 'DTSTART'), { name: 'DTSTART', params: { TZID: 'Europe/Berlin' }, value: '20260105T110000' });
  assert.equal(getProperty(ev2, 'RRULE')?.value, 'FREQ=WEEKLY;BYDAY=MO');
  assert.equal(stored['sequence'], 2, 'date change bumps SEQUENCE');
});

test('WRITE grantee cannot PUT/DELETE a PRIVATE or CONFIDENTIAL event of the owner (masked copy would overwrite it)', async () => {
  const ics = buildVCalendar({ uid: 'bob-priv', summary: 'Doctor', description: 'diagnosis', start: new Date('2026-07-01T10:00:00Z'), end: new Date('2026-07-01T11:00:00Z'), classification: 'PRIVATE' });
  const base = { calendarId: 'calBob', description: 'diagnosis', location: 'Clinic', dtStart: new Date('2026-07-01T10:00:00Z'), dtEnd: new Date('2026-07-01T11:00:00Z'),
    allDay: false, recurring: false, rrule: null, status: 'CONFIRMED', sequence: 0, attendees: [], organizer: null, updatedAt: new Date() };
  events.push({ ...base, id: 'bobPriv', uid: 'bob-priv', summary: 'Doctor', classification: 'PRIVATE', icalData: ics });
  events.push({ ...base, id: 'bobConf', uid: 'bob-conf', summary: 'Secret', classification: 'CONFIDENTIAL', icalData: ics.replace('PRIVATE', 'CONFIDENTIAL') });
  events.push({ ...base, id: 'bobPub', uid: 'bob-pub', summary: 'Standup', classification: 'PUBLIC', icalData: ics.replace('CLASS:PRIVATE\r\n', '') });

  for (const id of ['bobPriv', 'bobConf']) {
    const put = await call('PUT', `/events/${id}`, { summary: 'Beschäftigt', description: '', location: '' });
    assert.equal(put.status, 403, id);
    assert.equal((await call('DELETE', `/events/${id}`)).status, 403, id);
  }
  const row = events.find((e) => e['id'] === 'bobPriv')!;
  assert.equal(row['summary'], 'Doctor');
  assert.match(String(row['icalData']), /DESCRIPTION:diagnosis/);

  const pub = await call('PUT', '/events/bobPub', { summary: 'Standup moved' });
  assert.equal(pub.status, 200);
});

test('8.0.0: WRITE grantee cannot PUT/DELETE a PUBLIC series with a PRIVATE override (same rule as CalDAV)', async () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
    'BEGIN:VEVENT', 'UID:bob-series', 'DTSTAMP:20260601T000000Z', 'DTSTART:20260701T100000Z', 'DTEND:20260701T110000Z',
    'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly sync', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:bob-series', 'DTSTAMP:20260601T000000Z', 'RECURRENCE-ID:20260708T100000Z',
    'DTSTART:20260708T100000Z', 'DTEND:20260708T110000Z', 'SUMMARY:Salary talk', 'DESCRIPTION:raise', 'CLASS:PRIVATE', 'END:VEVENT',
    'END:VCALENDAR', '',
  ].join('\r\n');
  events.push({ id: 'bobSeries', uid: 'bob-series', calendarId: 'calBob', summary: 'Weekly sync', description: '', location: '',
    dtStart: new Date('2026-07-01T10:00:00Z'), dtEnd: new Date('2026-07-01T11:00:00Z'), allDay: false, recurring: true,
    rrule: 'FREQ=WEEKLY;COUNT=4', status: 'CONFIRMED', sequence: 0, attendees: [], organizer: null, classification: 'PUBLIC',
    icalData: ics, updatedAt: new Date() });

  assert.equal((await call('PUT', '/events/bobSeries', { summary: 'Weekly sync (moved)' })).status, 403);
  assert.equal((await call('DELETE', '/events/bobSeries')).status, 403);
  const row = events.find((e) => e['id'] === 'bobSeries')!;
  assert.match(String(row['icalData']), /DESCRIPTION:raise/, 'private override untouched');
});

test('9.4: POST without reminderMinutes adds the default reminder; null = none; explicit value wins', async () => {
  const body = { calendarId: 'cal1', summary: 'Sync', dtStart: '2026-06-01T08:00:00.000Z', dtEnd: '2026-06-01T08:30:00.000Z' };
  const def = await call('POST', '/events', body);
  assert.equal(def.status, 201);
  assert.match(String(events.find((e) => e['id'] === def.json.id)!['icalData']), /BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M/);
  alicePrefs = { calendar: { defaultReminderMinutes: 60 } };
  const own = await call('POST', '/events', body);
  assert.match(String(events.find((e) => e['id'] === own.json.id)!['icalData']), /TRIGGER:-PT60M/);
  const none = await call('POST', '/events', { ...body, reminderMinutes: null });
  assert.doesNotMatch(String(events.find((e) => e['id'] === none.json.id)!['icalData']), /VALARM/);
  const explicit = await call('POST', '/events', { ...body, reminderMinutes: 5 });
  assert.match(String(events.find((e) => e['id'] === explicit.json.id)!['icalData']), /TRIGGER:-PT5M/);
  alicePrefs = { calendar: { defaultReminderMinutes: null } };
  const off = await call('POST', '/events', body);
  assert.doesNotMatch(String(events.find((e) => e['id'] === off.json.id)!['icalData']), /VALARM/);
  alicePrefs = {};
});

// ─── 9.4: occurrences, show-as, reminders, free/busy ─────────────────────────

test('9.4: PUT/DELETE ?occurrence= change or remove one instance; the series stays', async () => {
  const created = await call('POST', '/events', {
    calendarId: 'cal1', summary: 'Daily', dtStart: '2026-08-03T07:00:00.000Z', dtEnd: '2026-08-03T07:15:00.000Z',
    rrule: 'FREQ=DAILY;COUNT=5', reminderMinutes: null,
  });
  assert.equal(created.status, 201);
  const id = created.json.id as string;

  const moved = await call('PUT', `/events/${id}?occurrence=2026-08-04T07:00:00.000Z`, {
    summary: 'Daily (später)', dtStart: '2026-08-04T09:00:00.000Z', dtEnd: '2026-08-04T09:15:00.000Z', showAs: 'TENTATIVE',
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.dtStart, '2026-08-04T09:00:00.000Z');
  assert.equal((await call('DELETE', `/events/${id}?occurrence=2026-08-06T07:00:00.000Z`)).status, 200);
  assert.equal((await call('DELETE', `/events/${id}?occurrence=2026-08-06T08:00:00.000Z`)).status, 404, 'not an occurrence');
  assert.equal((await call('PUT', `/events/${id}?occurrence=nonsense`, { summary: 'x' })).status, 400);

  const list = await call('GET', '/events?start=2026-08-01T00:00:00.000Z&end=2026-08-10T00:00:00.000Z');
  const daily = (list.json as any[]).filter((e) => e.id === id);
  assert.deepEqual(daily.map((e) => [e.dtStart, e.summary]), [
    ['2026-08-03T07:00:00.000Z', 'Daily'],
    ['2026-08-04T09:00:00.000Z', 'Daily (später)'],
    ['2026-08-05T07:00:00.000Z', 'Daily'],
    ['2026-08-07T07:00:00.000Z', 'Daily'],
  ]);
  // The list carries showAs per occurrence (webmail renders it), overrides included
  assert.deepEqual(daily.map((e) => e.showAs), ['BUSY', 'TENTATIVE', 'BUSY', 'BUSY']);
  const one = await call('GET', `/events/${id}?occurrence=2026-08-04T07:00:00.000Z`);
  assert.equal(one.status, 200);
  assert.equal(one.json.summary, 'Daily (später)');
  assert.equal(one.json.recurrenceId, '2026-08-04T07:00:00.000Z');
  assert.equal(one.json.showAs, 'TENTATIVE');
  const row = events.find((e) => e['id'] === id)!;
  assert.equal(row['summary'], 'Daily', 'master unchanged');
  assert.match(String(row['icalData']), /EXDATE:20260806T070000Z/);
  assert.match(String(row['icalData']), /RECURRENCE-ID:20260804T070000Z/);
});

test('9.4: show-as and reminder (incl. e-mail) are written to the iCal and returned to the owner', async () => {
  const created = await call('POST', '/events', {
    calendarId: 'cal1', summary: 'Urlaub', dtStart: '2026-09-01', dtEnd: '2026-09-05', allDay: true,
    showAs: 'OOF', reminderMinutes: 1440, reminderByMail: true,
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.showAs, 'OOF');
  const row = events.find((e) => e['id'] === created.json.id)!;
  assert.match(String(row['icalData']), /X-MICROSOFT-CDO-BUSYSTATUS:OOF/);
  assert.match(String(row['icalData']), /ACTION:EMAIL/);
  const detail = await call('GET', `/events/${created.json.id}`);
  assert.equal(detail.json.reminderMinutes, 1440);
  assert.equal(detail.json.reminderByMail, true);
  assert.equal(detail.json.icalData, undefined, 'raw iCal not in the detail view');

  const put = await call('PUT', `/events/${created.json.id}`, { showAs: 'FREE', reminderByMail: false });
  assert.equal(put.status, 200);
  assert.equal(row['showAs'], 'FREE');
  assert.match(String(row['icalData']), /TRANSP:TRANSPARENT/);
  assert.doesNotMatch(String(row['icalData']), /ACTION:EMAIL/);
  assert.match(String(row['icalData']), /TRIGGER:-PT1440M/, 'minutes kept when only the e-mail flag changes');
  const list = await call('GET', '/events?start=2026-08-31T00:00:00.000Z&end=2026-09-10T00:00:00.000Z');
  const ev = (list.json as any[]).find((e) => e.id === created.json.id);
  assert.deepEqual(ev.reminder, { minutes: 1440, byMail: false });
});

test('9.4: free/busy — FREE events do not block, tentative/out-of-office are typed', async () => {
  (globalThis as any).__prisma.user.findMany = async () => [{ id: 'alice', email: 'alice@example.com', displayName: 'Alice' }];
  await call('POST', '/events', { calendarId: 'cal1', summary: 'Busy', dtStart: '2026-10-07T08:00:00.000Z', dtEnd: '2026-10-07T09:00:00.000Z', reminderMinutes: null });
  await call('POST', '/events', { calendarId: 'cal1', summary: 'Focus', dtStart: '2026-10-07T09:00:00.000Z', dtEnd: '2026-10-07T10:00:00.000Z', showAs: 'FREE', reminderMinutes: null });
  await call('POST', '/events', { calendarId: 'cal1', summary: 'Maybe', dtStart: '2026-10-07T10:00:00.000Z', dtEnd: '2026-10-07T11:00:00.000Z', showAs: 'TENTATIVE', reminderMinutes: null });
  const r = await call('POST', '/freebusy', { userEmails: ['alice@example.com', 'nobody@example.com'], start: '2026-10-07T00:00:00.000Z', end: '2026-10-08T00:00:00.000Z' });
  assert.equal(r.status, 200);
  const alice = r.json.users[0];
  assert.equal(alice.visible, true);
  assert.deepEqual(alice.busy.map((b: any) => [b.start.slice(11, 16), b.type, b.subject]), [['08:00', 'busy', 'Busy'], ['10:00', 'tentative', 'Maybe']]);
  assert.deepEqual(r.json.users[1], { email: 'nobody@example.com', displayName: null, found: false, visible: false, busy: [] });
});

// ─── 9.4 review fixes ────────────────────────────────────────────────────────

test('9.4 review: free/busy looks addresses up only in the own address list or among sharers', async () => {
  let where: Row = {};
  (globalThis as any).__prisma.user.findMany = async (a: { where: Row }) => { where = a.where; return []; };
  await call('POST', '/freebusy', { userEmails: ['hidden@example.com'], start: '2026-10-07T00:00:00.000Z', end: '2026-10-08T00:00:00.000Z' });
  assert.deepEqual(where['OR'], [
    { id: 'alice' },
    { domainId: 'd1', NOT: { mailFlowPolicy: { is: { hiddenFromGal: true } } } },
    { calendars: { some: { shares: { some: { granteeId: 'alice' } } } } },
  ]);
});

test('9.4 review: a PRIVATE occurrence of a PUBLIC series is masked in the list and in free/busy', async () => {
  // bob's series (earlier test) has a CLASS:PRIVATE override on 2026-07-08
  const list = await call('GET', '/events?calendarId=calBob&start=2026-07-07T00:00:00.000Z&end=2026-07-09T00:00:00.000Z');
  assert.equal(list.status, 200);
  const [occ] = list.json as any[];
  assert.equal(occ.summary, 'Beschäftigt');
  assert.equal(occ.description, '');
  assert.equal(occ.classification, 'PRIVATE');

  (globalThis as any).__prisma.user.findMany = async () => [{ id: 'bob', email: 'bob@example.com', displayName: 'Bob' }];
  const fb = await call('POST', '/freebusy', { userEmails: ['bob@example.com'], start: '2026-07-01T00:00:00.000Z', end: '2026-07-09T00:00:00.000Z' });
  const slots = fb.json.users[0].busy as Array<{ start: string; subject?: string }>;
  assert.deepEqual(slots.filter((s) => s.start.startsWith('2026-07-08')).map((s) => s.subject), [undefined]);
  assert.ok(slots.some((s) => s.subject === 'Weekly sync'), 'the public occurrences keep their subject');
  assert.ok(!JSON.stringify(fb.json).includes('Salary talk'));
});

test('10.12: free/busy of a same-domain colleague without a share — busy blocks only, no subject; CONFIDENTIAL hidden; another domain not found', async () => {
  storedMeeting('carl-public', 'calCarl', 'carl@example.com', ['dora@example.com'], '2026-11-02T09:00:00Z');
  Object.assign(storedMeeting('carl-secret', 'calCarl', 'carl@example.com', [], '2026-11-02T11:00:00Z'), { classification: 'CONFIDENTIAL' });
  Object.assign(storedMeeting('carl-away', 'calCarl', 'carl@example.com', [], '2026-11-02T13:00:00Z'), { showAs: 'OOF', classification: 'PRIVATE' });
  (globalThis as any).__prisma.user.findMany = async () => [{ id: 'carl', email: 'carl@example.com', displayName: 'Carl', domainId: 'd1' }];
  const fb = await call('POST', '/freebusy', { userEmails: ['carl@example.com', 'eve@other.test'], start: '2026-11-02T00:00:00.000Z', end: '2026-11-03T00:00:00.000Z' });
  assert.equal(fb.status, 200);
  const [carl, eve] = fb.json.users;
  assert.equal(carl.visible, true);
  assert.deepEqual(carl.busy, [
    { start: '2026-11-02T09:00:00.000Z', end: '2026-11-02T10:00:00.000Z', type: 'busy' },
    { start: '2026-11-02T13:00:00.000Z', end: '2026-11-02T14:00:00.000Z', type: 'oof' },
  ]);
  assert.deepEqual(eve, { email: 'eve@other.test', displayName: null, found: false, visible: false, busy: [] });
});

test('10.12.1: free/busy answers an address requested twice once (case-insensitive) and at most 2000 busy blocks per user', async () => {
  const dayStart = Date.UTC(2026, 11, 1);
  const added = Array.from({ length: 2100 }, (_, i) => {
    const s = new Date(dayStart + i * 60_000);
    return { id: `dense${i}`, calendarId: 'calCarl', uid: `dense${i}`, summary: 'x', description: '', location: '', dtStart: s,
      dtEnd: new Date(s.getTime() + 30_000), allDay: false, recurring: false, rrule: null, classification: 'PUBLIC', showAs: 'BUSY',
      status: 'CONFIRMED', sequence: 0, organizer: null, attendees: [], icalData: '', createdAt: new Date(), updatedAt: new Date() };
  });
  events.push(...added);
  try {
    (globalThis as any).__prisma.user.findMany = async () => [{ id: 'carl', email: 'carl@example.com', displayName: 'Carl', domainId: 'd1' }];
    const fb = await call('POST', '/freebusy', {
      userEmails: ['Carl@example.com', 'carl@example.com', 'CARL@EXAMPLE.COM', 'nobody@example.com', 'NOBODY@example.com'],
      start: '2026-12-01T00:00:00.000Z', end: '2026-12-03T00:00:00.000Z',
    });
    assert.equal(fb.status, 200);
    assert.deepEqual(fb.json.users.map((u: any) => [u.email, u.found]), [['Carl@example.com', true], ['nobody@example.com', false]]);
    const busy = fb.json.users[0].busy as Array<{ start: string }>;
    assert.equal(busy.length, 2000);
    assert.equal(busy[0]!.start, '2026-12-01T00:00:00.000Z', 'earliest first');
    assert.equal(busy[1999]!.start, new Date(dayStart + 1999 * 60_000).toISOString());
  } finally {
    for (const a of added) events.splice(events.indexOf(a), 1);
  }
});

/** A stored meeting of someone else (as an invitation leaves it in the attendee's calendar). */
function storedMeeting(id: string, calendarId: string, organizer: string, people: string[], start: string) {
  const s = new Date(start);
  const e = new Date(s.getTime() + 3_600_000);
  const attendees = people.map((email) => ({ email, cn: email, partstat: 'NEEDS-ACTION', role: 'REQ-PARTICIPANT', rsvp: true }));
  const row = {
    id, calendarId, uid: `${id}@ext.test`, summary: id, description: '', location: '', dtStart: s, dtEnd: e, allDay: false,
    recurring: false, rrule: null, classification: 'PUBLIC', showAs: 'BUSY', status: 'CONFIRMED', sequence: 0, organizer, attendees,
    icalData: buildVCalendar({ uid: `${id}@ext.test`, summary: id, start: s, end: e, organizer: { email: organizer }, attendees }),
    createdAt: new Date(), updatedAt: new Date(),
  };
  events.push(row);
  return row;
}

test('9.5 review: an attendee\'s copy changes only itself — no iMIP in the organizer\'s name', async () => {
  notified.length = 0;
  // olga's meeting, as alice's calendar holds it after the invitation
  const copy = storedMeeting('copy-1', 'cal1', 'olga@ext.test', ['alice@example.com', 'carl@ext.test'], '2026-12-21T09:00:00Z');
  const moved = await call('PUT', `/events/${copy.id}`, { dtStart: '2026-12-21T13:00:00.000Z', dtEnd: '2026-12-21T14:00:00.000Z' });
  assert.equal(moved.status, 200);
  assert.equal((copy.dtStart as Date).toISOString(), '2026-12-21T13:00:00.000Z', 'the copy itself moved');
  const deleted = await call('DELETE', `/events/${copy.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(events.some((e) => e['id'] === copy.id), false, 'the copy is gone');
  await new Promise((r) => setTimeout(r, 20)); // notifyAttendees runs fire-and-forget
  assert.deepEqual(notified, [], 'no REQUEST / CANCEL sent from the attendee\'s copy');
});

/** notifyAttendees runs fire-and-forget: wait until no new organizer lookup arrives for 30 ms. */
async function notifiedSettled(): Promise<void> {
  let seen = -1;
  for (let i = 0; i < 50 && seen !== notified.length; i++) {
    seen = notified.length;
    await new Promise((r) => setTimeout(r, 30));
  }
}

test('9.5 review (10.0 kept): a delegate with WRITE on the organizer\'s calendar still sends the update and the cancellation', async () => {
  notified.length = 0;
  // bob's own meeting in bob's calendar, shared WRITE with alice
  const own = storedMeeting('bob-1', 'calBob', 'bob@example.com', ['carl@ext.test'], '2026-12-22T09:00:00Z');
  const moved = await call('PUT', `/events/${own.id}`, { dtStart: '2026-12-22T13:00:00.000Z', dtEnd: '2026-12-22T14:00:00.000Z' });
  assert.equal(moved.status, 200);
  await notifiedSettled();
  const afterUpdate = notified.length;
  assert.ok(afterUpdate > 0, 'REQUEST update sent');
  assert.ok(notified.every((w) => w['email'] === 'bob@example.com'), 'in bob\'s name');
  assert.equal((await call('DELETE', `/events/${own.id}`)).status, 200);
  await notifiedSettled();
  assert.ok(notified.length > afterUpdate, 'CANCEL sent');
  assert.ok(notified.every((w) => w['email'] === 'bob@example.com'), 'in bob\'s name');
});

test('10.0: a CUTYPE=ROOM attendee of another client is an ordinary attendee — kept, invited, no crash', async () => {
  notified.length = 0;
  const s = new Date('2026-12-23T09:00:00Z');
  const attendees = [
    { email: 'carl@ext.test', cn: 'Carl', partstat: 'NEEDS-ACTION', role: 'REQ-PARTICIPANT', rsvp: true },
    { email: 'room-7@ext.test', cn: 'Room 7', partstat: 'ACCEPTED', role: 'NON-PARTICIPANT', rsvp: false, cutype: 'ROOM' },
  ];
  const row = {
    id: 'own-room', calendarId: 'cal1', uid: 'own-room@example.com', summary: 'Review', description: '', location: '',
    dtStart: s, dtEnd: new Date(s.getTime() + 3_600_000), allDay: false, recurring: false, rrule: null, classification: 'PUBLIC',
    showAs: 'BUSY', status: 'CONFIRMED', sequence: 0, organizer: 'alice@example.com', attendees,
    icalData: buildVCalendar({ uid: 'own-room@example.com', summary: 'Review', start: s, end: new Date(s.getTime() + 3_600_000),
      organizer: { email: 'alice@example.com' }, attendees }),
    createdAt: new Date(), updatedAt: new Date(),
  };
  events.push(row);
  const moved = await call('PUT', `/events/${row.id}`, { dtStart: '2026-12-23T13:00:00.000Z', dtEnd: '2026-12-23T14:00:00.000Z' });
  assert.equal(moved.status, 200);
  assert.equal(row.sequence, 1);
  assert.deepEqual((row.attendees as Array<{ email: string }>).map((a) => a.email), ['carl@ext.test', 'room-7@ext.test'], 'attendee list unchanged');
  const main = parseCalendarObject(String(row.icalData))!.main;
  assert.deepEqual(main.attendees.map((a) => [a.email, a.cutype]), [['carl@ext.test', 'INDIVIDUAL'], ['room-7@ext.test', 'ROOM']]);
  await notifiedSettled();
  assert.ok(notified.length > 0 && notified.every((w) => w['email'] === 'alice@example.com'), 'the update goes out (room attendee included)');
  // the webmail form sends the attendee list without CUTYPE — the calendar object keeps it
  const edited = await call('PUT', `/events/${row.id}`, {
    attendees: [{ email: 'carl@ext.test', cn: 'Carl' }, { email: 'room-7@ext.test', cn: 'Room 7', partstat: 'ACCEPTED' }],
  });
  assert.equal(edited.status, 200);
  const kept = parseCalendarObject(String(row.icalData))!.main.attendees.find((a) => a.email === 'room-7@ext.test');
  assert.equal(kept?.cutype, 'ROOM');
});

test('10.0: rooms are gone — a `rooms` field is ignored and the room routes answer 404', async () => {
  const created = await call('POST', '/events', {
    calendarId: 'cal1', summary: 'Jour fixe', dtStart: '2026-12-07T09:00:00.000Z', dtEnd: '2026-12-07T10:00:00.000Z',
    rooms: ['raum@example.com'], reminderMinutes: null,
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.json.attendees, [], 'no room attendee is added');
  assert.doesNotMatch(String(created.json.icalData), /raum@example\.com|CUTYPE=ROOM/);
  const rooms = await fetch(`${base}/rooms?start=2026-12-07T00:00:00.000Z&end=2026-12-08T00:00:00.000Z`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(rooms.status, 404);
});

test('10.5 review: invitations, updates and cancellations count every attendee against the send rate — over it 429, nothing changes', async () => {
  const storage = await import('@coremail/storage');
  storage.resetSendRateState();
  storage.setSendRateHooks({ onLimitHit: async () => undefined });
  ratePolicy = { maxMessagesPerHour: null, maxRecipientsPerHour: 150 };
  const people = (n: number, p: string) => Array.from({ length: n }, (_, i) => ({ email: `${p}${i}@ext.test` }));
  const slot = { dtStart: '2026-12-09T09:00:00.000Z', dtEnd: '2026-12-09T10:00:00.000Z' };
  try {
    const first = await call('POST', '/events', { calendarId: 'cal1', summary: 'All hands', ...slot, attendees: people(100, 'a'), reminderMinutes: null });
    assert.equal(first.status, 201);
    const stored = events.length;
    // 100 more recipients within the hour: over 150 → refused before anything is stored
    const second = await call('POST', '/events', { calendarId: 'cal1', summary: 'Spam', ...slot, attendees: people(100, 'b'), reminderMinutes: null });
    assert.equal(second.status, 429);
    assert.equal(second.json.code, 'SEND_RATE_LIMITED');
    assert.equal(second.json.reason, 'recipients');
    assert.equal(second.json.limit, 150);
    assert.ok(second.json.retryAfter >= 1);
    assert.equal(events.length, stored, 'no event stored');
    // an update that would mail the 100 attendees again is refused; the event keeps its time
    const moved = await call('PUT', `/events/${String(first.json.id)}`, { dtStart: '2026-12-09T11:00:00.000Z', dtEnd: '2026-12-09T12:00:00.000Z' });
    assert.equal(moved.status, 429);
    const row = events.find((e) => e['id'] === first.json.id)!;
    assert.equal((row['dtStart'] as Date).toISOString(), slot.dtStart);
    // … so is deleting it (100 cancellations)
    assert.equal((await call('DELETE', `/events/${String(first.json.id)}`)).status, 429);
    assert.ok(events.some((e) => e['id'] === first.json.id), 'still there');
    // a meeting without attendees mails nobody and is never refused
    assert.equal((await call('POST', '/events', { calendarId: 'cal1', summary: 'Focus', ...slot, reminderMinutes: null })).status, 201);
  } finally {
    ratePolicy = null;
    storage.setSendRateHooks(null);
    storage.resetSendRateState();
  }
});

test('10.9.6: sharing a calendar only with users of the own address list (domain, not hidden) — others 404', async () => {
  const p = (globalThis as any).__prisma;
  const orig = { findFirst: p.user.findFirst, findFirstCal: p.calendar.findFirst, upsert: p.calendarShare.upsert };
  const users: Row[] = [
    { id: 'carol', email: 'carol@other.org', displayName: 'Carol', active: true, domainId: 'd2', hidden: false },
    { id: 'dave', email: 'dave@example.com', displayName: 'Dave', active: true, domainId: 'd1', hidden: true },
  ];
  let upserts = 0;
  p.calendar.findFirst = async () => ({ id: 'cal1', userId: 'alice', name: 'Work' });
  p.user.findFirst = async (a: { where: Row }) => users.find((u) => u['id'] === a.where['id'] && u['active'] === a.where['active']
    && (a.where['domainId'] === undefined || u['domainId'] === a.where['domainId'])
    && !(u['hidden'] && JSON.stringify(a.where['NOT']) === JSON.stringify({ mailFlowPolicy: { is: { hiddenFromGal: true } } }))) ?? null;
  p.calendarShare.upsert = async () => { upserts++; return {}; };
  try {
    for (const granteeId of ['carol', 'dave']) {
      const r = await call('POST', '/cal1/shares', { granteeId, permission: 'READ' });
      assert.equal(r.status, 404, granteeId);
      assert.equal(JSON.stringify(r.json).includes('@'), false, 'no address in the answer');
    }
    assert.equal(upserts, 0);
  } finally {
    p.user.findFirst = orig.findFirst; p.calendar.findFirst = orig.findFirstCal; p.calendarShare.upsert = orig.upsert;
  }
});

test('audit: a timed series is stored in the user\'s zone (TZID, keeps 09:00 across DST); a title edit keeps attendee roles', async () => {
  alicePrefs = { regional: { timeZone: 'Europe/Berlin' } };
  try {
    const r = await call('POST', '/events', {
      calendarId: 'cal1', summary: 'Jour fixe', dtStart: '2026-03-02T08:00:00.000Z', dtEnd: '2026-03-02T09:00:00.000Z',
      rrule: 'FREQ=WEEKLY;BYDAY=MO',
      attendees: [{ email: 'opt@ext.test' }],
    });
    assert.equal(r.status, 201);
    const row = events.find((e) => e['id'] === r.json.id)!;
    assert.match(String(row['icalData']), /DTSTART;TZID=Europe\/Berlin:20260302T090000/);
    // the guest was made optional (e.g. by a CalDAV client)
    row['icalData'] = String(row['icalData']).replace(/ROLE=REQ-PARTICIPANT/, 'ROLE=OPT-PARTICIPANT').replace(/RSVP=TRUE/, 'RSVP=FALSE');
    row['attendees'] = [{ email: 'opt@ext.test', cn: 'opt@ext.test', partstat: 'ACCEPTED', role: 'OPT-PARTICIPANT', rsvp: false }];
    const put = await call('PUT', `/events/${r.json.id}`, { summary: 'Jour fixe neu', attendees: [{ email: 'opt@ext.test' }, { email: 'new@ext.test' }] });
    assert.equal(put.status, 200);
    const ical = String(row['icalData']).replace(/\r\n /g, '');
    assert.match(ical, /ATTENDEE;[^\r\n]*ROLE=OPT-PARTICIPANT[^\r\n]*:mailto:opt@ext\.test/);
    assert.match(ical, /ATTENDEE;[^\r\n]*RSVP=FALSE[^\r\n]*:mailto:opt@ext\.test/);
    assert.match(ical, /ATTENDEE;[^\r\n]*ROLE=REQ-PARTICIPANT[^\r\n]*:mailto:new@ext\.test/);
    assert.deepEqual((row['attendees'] as Row[]).map((a) => [a['email'], a['role'], a['partstat']]), [
      ['opt@ext.test', 'OPT-PARTICIPANT', 'ACCEPTED'], ['new@ext.test', 'REQ-PARTICIPANT', 'NEEDS-ACTION'],
    ]);
  } finally {
    alicePrefs = {};
  }
});

test('review: a UTC series moves to the owner\'s zone only when its time changes (SEQUENCE raised); floating times never', async () => {
  const series = (id: string, floating: boolean) => {
    const s = new Date('2026-03-02T08:00:00Z'), e = new Date('2026-03-02T09:00:00Z');
    let icalData = buildVCalendar({ uid: `${id}@test`, summary: id, start: s, end: e, rrule: 'FREQ=WEEKLY' });
    if (floating) icalData = icalData.replace('DTSTART:20260302T080000Z', 'DTSTART:20260302T080000').replace('DTEND:20260302T090000Z', 'DTEND:20260302T090000');
    const row: Row = { id, calendarId: 'cal1', uid: `${id}@test`, summary: id, description: '', location: '', dtStart: s, dtEnd: e, allDay: false,
      recurring: true, rrule: 'FREQ=WEEKLY', classification: 'PUBLIC', showAs: 'BUSY', status: 'CONFIRMED', sequence: 0, organizer: null, attendees: [],
      icalData, createdAt: new Date(), updatedAt: new Date() };
    events.push(row);
    return row;
  };
  alicePrefs = { regional: { timeZone: 'Europe/Berlin' } };
  try {
    const utc = series('utc-series', false);
    assert.equal((await call('PUT', `/events/${utc['id']}`, { summary: 'nur Titel' })).status, 200);
    assert.match(String(utc['icalData']), /DTSTART:20260302T080000Z/, 'a title edit leaves the stored DTSTART alone');
    assert.equal(utc['sequence'], 1, 'title change only');
    const before = utc['sequence'] as number;
    assert.equal((await call('PUT', `/events/${utc['id']}`, { dtStart: '2026-03-02T09:00:00.000Z', dtEnd: '2026-03-02T10:00:00.000Z' })).status, 200);
    assert.match(String(utc['icalData']), /DTSTART;TZID=Europe\/Berlin:20260302T100000/);
    assert.equal(utc['sequence'], before + 1);

    const floating = series('floating-series', true);
    assert.equal((await call('PUT', `/events/${floating['id']}`, { dtStart: '2026-03-02T09:00:00.000Z', dtEnd: '2026-03-02T10:00:00.000Z' })).status, 200);
    assert.doesNotMatch(String(floating['icalData']), /TZID=/, 'floating series is not converted');
  } finally {
    alicePrefs = {};
  }
});

test('GET /events: window capped at one year (400 RANGE_TOO_LARGE); a grantee sees what granteeView shows, never the raw iCal', async () => {
  const tooLong = await call('GET', '/events?start=2026-01-01T00:00:00.000Z&end=2027-01-04T00:00:00.000Z');
  assert.deepEqual([tooLong.status, tooLong.json.code], [400, 'RANGE_TOO_LARGE']);
  assert.equal((await call('GET', '/events?start=2026-01-01T00:00:00.000Z&end=2027-01-01T00:00:00.000Z')).status, 200, 'one year passes');

  const table = (globalThis as any).__prisma.calendarEvent;
  const realFindMany = table.findMany;
  let icalQueries = 0;
  table.findMany = async (a: { where: Row; select?: Row }) => {
    if (a.select?.['icalData']) icalQueries++;
    return realFindMany(a);
  };
  // the iCal CLASS wins over the column for a grantee (granteeView): column PUBLIC, object PRIVATE / CONFIDENTIAL
  const icalOnly = (id: string, cls: string) => ({
    ...events.find((e) => e['id'] === 'bobPub')!, id, uid: id, summary: `Hidden ${cls}`,
    icalData: buildVCalendar({ uid: id, summary: `Hidden ${cls}`, description: 'secret', start: new Date('2026-07-01T10:00:00Z'), end: new Date('2026-07-01T11:00:00Z'), classification: cls }),
  });
  events.push(icalOnly('bobIcalPriv', 'PRIVATE'), icalOnly('bobIcalConf', 'CONFIDENTIAL'));
  try {
    // grantee view of bob's calendar: one query (the iCal for granteeView), never returned
    const shared = await call('GET', '/events?calendarId=calBob&start=2026-07-01T00:00:00.000Z&end=2026-07-02T00:00:00.000Z');
    assert.equal(shared.status, 200);
    assert.equal(icalQueries, 1);
    const byId = new Map((shared.json as any[]).map((e) => [e.id, e]));
    for (const id of ['bobPriv', 'bobIcalPriv']) {
      assert.deepEqual([byId.get(id)?.summary, byId.get(id)?.icalData, byId.get(id)?.description], ['Beschäftigt', undefined, ''], id);
    }
    assert.equal(byId.has('bobConf') || byId.has('bobIcalConf'), false, 'CONFIDENTIAL hidden by column and by object');
    assert.equal(byId.get('bobPub')?.summary, 'Standup moved', 'PUBLIC in column and object: in clear');
    assert.equal(byId.get('bobSeries')?.summary, 'Weekly sync', 'a PUBLIC occurrence of a series with a PRIVATE override stays readable');
    assert.ok((shared.json as any[]).every((e) => e.icalData === undefined));

    // owner view: iCal still part of the response
    const own = await call('GET', '/events?start=2026-01-01T00:00:00.000Z&end=2026-01-27T00:00:00.000Z');
    assert.equal(own.status, 200);
    assert.ok((own.json as any[]).length > 0);
    for (const ev of own.json as any[]) assert.match(String(ev.icalData), /BEGIN:VCALENDAR/);
    assert.equal(icalQueries, 2);
  } finally {
    table.findMany = realFindMany;
    events.splice(events.findIndex((e) => e['id'] === 'bobIcalPriv'), 2);
  }
});

test('calendar access: the REST answer is the storage decision for owner / WRITE / READ / no share', async () => {
  const { canAccessCalendar } = await import('@coremail/storage');
  const shares = (globalThis as any).__prisma.calendarShare;
  const realFindUnique = shares.findUnique;
  const range = 'start=2026-07-01T00:00:00.000Z&end=2026-07-02T00:00:00.000Z';
  const restAnswer = async (calendarId: string) => {
    if ((await call('GET', `/events?calendarId=${calendarId}&${range}`)).status === 403) return null;
    const created = await call('POST', '/events', { calendarId, summary: 'Probe', dtStart: '2026-07-01T08:00:00.000Z', dtEnd: '2026-07-01T08:30:00.000Z' });
    if (created.status === 201) events.splice(events.findIndex((e) => e['id'] === created.json.id), 1);
    return created.status === 403 ? 'READ' : calendarId === 'cal1' ? 'OWNER' : 'WRITE';
  };
  try {
    for (const [calendarId, expected, share] of [['cal1', 'OWNER', null], ['calBob', 'WRITE', 'WRITE'], ['calBob', 'READ', 'READ'], ['calBob', null, null]] as const) {
      shares.findUnique = async () => (share ? { permission: share } : null);
      assert.equal(await restAnswer(calendarId), expected, `${calendarId} ${share}`);
      assert.equal((await canAccessCalendar('alice', calendarId, 'READ'))?.permission ?? null, expected, `${calendarId} ${share}: storage`);
    }
  } finally {
    shares.findUnique = realFindUnique;
  }
});

test('10.25: an update without showAs and an occurrence delete keep the row show-as, status and title the object does not carry', async () => {
  const s = new Date('2026-03-02T08:00:00Z'), e = new Date('2026-03-02T09:00:00Z');
  const icalData = buildVCalendar({ uid: 'kept-cols@test', summary: 'Object title', start: s, end: e, rrule: 'FREQ=WEEKLY' });
  const row: Row = { id: 'kept-cols', calendarId: 'cal1', uid: 'kept-cols@test', summary: 'Row title', description: '', location: '',
    dtStart: s, dtEnd: e, allDay: false, recurring: true, rrule: 'FREQ=WEEKLY', classification: 'PUBLIC', showAs: 'TENTATIVE',
    status: 'TENTATIVE', sequence: 0, organizer: null, attendees: [], icalData, createdAt: new Date(), updatedAt: new Date() };
  events.push(row);
  assert.equal((await call('PUT', '/events/kept-cols', { description: 'nur Text' })).status, 200);
  assert.equal(row['showAs'], 'TENTATIVE');
  assert.equal(row['status'], 'TENTATIVE');
  assert.equal(row['summary'], 'Row title', 'no title sent: the row title stays');
  assert.equal(row['description'], 'nur Text');

  assert.equal((await call('DELETE', '/events/kept-cols?occurrence=2026-03-09T08:00:00.000Z')).status, 200);
  assert.match(String(row['icalData']), /EXDATE/);
  assert.equal(row['showAs'], 'TENTATIVE');
  assert.equal(row['status'], 'TENTATIVE');
  assert.equal(row['summary'], 'Row title');
  assert.equal(row['sequence'], 1, 'the occurrence delete raises the row sequence');

  assert.equal((await call('PUT', '/events/kept-cols', { summary: 'Neu' })).status, 200);
  assert.equal(row['summary'], 'Neu', 'a sent title wins');
});

/** A row of an older release: its object carries no ORGANIZER, texts, attendees and other times than the columns. */
function legacyRow(id: string, extra: Row = {}): Row {
  const row: Row = {
    id, calendarId: 'cal1', uid: `${id}@test`, summary: 'Row title', description: 'Row text', location: 'Row room',
    dtStart: new Date('2026-03-02T08:30:00Z'), dtEnd: new Date('2026-03-02T09:30:00Z'), allDay: false, recurring: true, rrule: 'FREQ=WEEKLY',
    classification: 'PRIVATE', showAs: 'TENTATIVE', status: 'TENTATIVE', sequence: 3, organizer: 'alice@example.com',
    attendees: [{ email: 'guest@ext.test', partstat: 'ACCEPTED', replyStamps: { master: '2026-02-01T00:00:00.000Z' } }],
    icalData: buildVCalendar({ uid: `${id}@test`, summary: 'Object title', start: new Date('2026-03-02T08:00:00Z'), end: new Date('2026-03-02T09:00:00Z'), rrule: 'FREQ=WEEKLY' }),
    createdAt: new Date(), updatedAt: new Date(0), ...extra,
  };
  events.push(row);
  return row;
}
const columnsBut = (row: Row, ...changed: string[]): Row =>
  structuredClone(Object.fromEntries(Object.entries(row).filter(([k]) => !['icalData', 'updatedAt', ...changed].includes(k))));

test('10.24.11: a save, an occurrence change and an occurrence delete write only their own columns of a legacy row', async () => {
  const row = legacyRow('legacy-1');
  let kept = columnsBut(row, 'description');
  assert.equal((await call('PUT', '/events/legacy-1', { description: 'neu' })).status, 200);
  assert.deepEqual(columnsBut(row, 'description'), kept);
  assert.equal(row['description'], 'neu');

  kept = columnsBut(row, 'sequence');
  assert.equal((await call('PUT', '/events/legacy-1?occurrence=2026-03-09T08:00:00.000Z', { summary: 'Einmal' })).status, 200);
  assert.deepEqual(columnsBut(row, 'sequence'), kept);
  assert.equal((await call('DELETE', '/events/legacy-1?occurrence=2026-03-16T08:00:00.000Z')).status, 200);
  assert.deepEqual(columnsBut(row, 'sequence'), kept);
  assert.equal(row['sequence'], 5);
  assert.match(String(row['icalData']), /EXDATE/);
});

test('10.24.11: a guest reply stored between read and write is not overwritten — 409, a second try keeps it', async () => {
  for (const [method, query, body] of [['PUT', '', { summary: 'Neu' }], ['PUT', '?occurrence=2026-03-09T08:00:00.000Z', { summary: 'Neu' }], ['DELETE', '?occurrence=2026-03-09T08:00:00.000Z', undefined]] as const) {
    const id = `race-${method}-${query ? 'occ' : 'all'}`;
    const row = legacyRow(id);
    const reply = [{ email: 'guest@ext.test', partstat: 'DECLINED', replyStamps: { master: '2026-02-02T00:00:00.000Z' } }];
    const before = row['icalData'];
    beforeWrite = () => { Object.assign(row, { attendees: reply, updatedAt: new Date(1) }); };
    const refused = await call(method, `/events/${id}${query}`, body);
    assert.equal(refused.status, 409, id);
    assert.equal(refused.json.code, 'EVENT_CHANGED');
    assert.deepEqual(row['attendees'], reply);
    assert.equal(row['icalData'], before, 'nothing written');
    assert.equal((await call(method, `/events/${id}${query}`, body)).status, 200);
    assert.deepEqual(row['attendees'], reply, 'the reply survives the second try');
  }
});

test('10.24.11: an old CalDAV series (rrule only in the object) is shown with its rule and keeps it on every save', async () => {
  const row = legacyRow('old-series', { rrule: null, classification: 'PUBLIC' });
  row['icalData'] = String(row['icalData']).replace('FREQ=WEEKLY', 'FREQ=weekly');
  const detail = await call('GET', '/events/old-series');
  assert.equal(detail.json.rrule, 'FREQ=WEEKLY', 'the edit dialog sends back what it got');
  assert.equal((await call('PUT', '/events/old-series', { description: 'x' })).status, 200);
  assert.equal(row['sequence'], 3, 'the unchanged rule is no change for the guests');
  assert.equal(row['rrule'], 'FREQ=WEEKLY', 'the column is repaired');
  assert.equal((await call('PUT', '/events/old-series', { rrule: detail.json.rrule })).status, 200);
  assert.equal(row['sequence'], 3);
  assert.match(String(row['icalData']), /RRULE:FREQ=WEEKLY/);
  assert.equal(row['recurring'], true);
  assert.equal((await call('PUT', '/events/old-series', { rrule: null })).status, 200);
  assert.doesNotMatch(String(row['icalData']), /RRULE/, 'the user can still end the series');
  assert.equal(row['recurring'], false);
  assert.equal((await call('GET', '/events/old-series')).json.rrule, null);
});

test('10.24.11: an event whose object has no DTSTART can still be edited', async () => {
  const row = legacyRow('no-start', { rrule: null, recurring: false, icalData: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:no-start@test\r\nSUMMARY:Alt\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n' });
  assert.equal((await call('PUT', '/events/no-start', { summary: 'Neu' })).status, 200);
  assert.equal(row['summary'], 'Neu');
  assert.equal((row['dtStart'] as Date).toISOString(), '2026-03-02T08:30:00.000Z');
});

const FUTURE = Date.now() + 30 * 86_400_000;
/** The iTIP object of the last queued reply. */
const lastReply = () => {
  const mime = Buffer.from(queued.at(-1)!.rawMessage, 'base64').toString();
  const part = /text\/calendar[\s\S]*?\r?\n\r?\n([\s\S]*?)\r?\n--/.exec(mime)![1]!;
  return (part.includes('BEGIN:') ? part : Buffer.from(part, 'base64').toString()).replace(/\r?\n[ \t]/g, '');
};

test('12.7.1: deleting someone else\'s meeting declines it to the organizer', async () => {
  const meeting = (id: string, people = ['alice@example.com', 'carl@ext.test'], start = FUTURE, calendarId = 'cal1') =>
    storedMeeting(id, calendarId, 'olga@ext.test', people, new Date(start).toISOString());
  const declines = async (id: string, query = '') => (await call('GET', `/events/${id}${query}`)).json.deleteInforms;
  queued.length = 0;
  meeting('d-1');
  assert.equal(await declines('d-1'), 'organizer');
  assert.equal((await call('DELETE', '/events/d-1')).status, 200);
  assert.deepEqual(queued.map((q) => [q.from, q.to, q.senderUserId]), [['alice@example.com', ['olga@ext.test'], 'alice']]);
  assert.match(lastReply(), /METHOD:REPLY[\s\S]*UID:d-1@ext\.test[\s\S]*PARTSTAT=DECLINED[^\r\n]*alice@example\.com/);
  // invited under an alias: the answer comes from it
  meeting('d-2', ['alice.alias@example.com']);
  await call('DELETE', '/events/d-2');
  assert.equal(queued.at(-1)!.from, 'alice.alias@example.com');

  // nobody is told: over, cancelled, already declined, not invited, someone else's calendar, own meeting
  queued.length = 0;
  meeting('past', undefined, Date.now() - 7_200_000);
  meeting('cancelled')['status'] = 'CANCELLED';
  const declined = meeting('declined');
  declined['icalData'] = String(declined['icalData']).replace('PARTSTAT=NEEDS-ACTION', 'PARTSTAT=DECLINED');
  meeting('not-invited', ['carl@ext.test']);
  meeting('shared', ['bob@example.com', 'alice@example.com'], FUTURE, 'calBob');
  storedMeeting('own', 'cal1', 'alice@example.com', [], new Date(FUTURE).toISOString());
  storedMeeting('own-guests', 'cal1', 'alice@example.com', ['carl@ext.test'], new Date(FUTURE).toISOString());
  assert.equal(await declines('own-guests'), 'attendees');
  events.pop();
  for (const id of ['past', 'cancelled', 'declined', 'not-invited', 'shared', 'own']) {
    assert.equal(await declines(id), null, id);
    assert.equal((await call('DELETE', `/events/${id}`)).status, 200, id);
    assert.equal(events.some((e) => e['id'] === id), false, id);
  }
  assert.deepEqual(queued, []);
});

test('12.7.1: a delegate who organizes a meeting: deleting the copy of an invitee cancels nothing, the only copy does', async () => {
  const when = new Date(FUTURE).toISOString();
  storedMeeting('inv-bob', 'calBob', 'alice@example.com', ['bob@example.com', 'carl@ext.test'], when);
  storedMeeting('for-bob', 'calBob', 'alice@example.com', ['carl@ext.test'], when);
  notified.length = 0;
  queued.length = 0;
  assert.equal((await call('GET', '/events/inv-bob')).json.deleteInforms, null);
  assert.equal((await call('DELETE', '/events/inv-bob')).status, 200);
  await notifiedSettled();
  assert.deepEqual([notified.length, queued.length], [0, 0]);
  assert.equal((await call('GET', '/events/for-bob')).json.deleteInforms, 'attendees');
  assert.equal((await call('DELETE', '/events/for-bob')).status, 200);
  await notifiedSettled();
  assert.ok(notified.length > 0);
});

test('12.7.1: a series or one of its dates is declined while there is something to come', async () => {
  queued.length = 0;
  const series = (id: string, start: number, rrule: string) => {
    const row = storedMeeting(id, 'cal1', 'olga@ext.test', ['alice@example.com'], new Date(start).toISOString()) as Row;
    const s = row['dtStart'] as Date, e = row['dtEnd'] as Date;
    Object.assign(row, { recurring: true, rrule, icalData: buildVCalendar({ uid: `${id}@ext.test`, summary: id, start: s, end: e, rrule, organizer: { email: 'olga@ext.test' }, attendees: [{ email: 'alice@example.com', partstat: 'ACCEPTED' }] }) });
    return s;
  };
  const day = 86_400_000;
  const start = series('s-1', Math.floor((Date.now() - 10 * day) / 1000) * 1000, 'FREQ=WEEKLY;COUNT=5');
  const at = (n: number) => `?occurrence=${encodeURIComponent(new Date(start.getTime() + n * 7 * day).toISOString())}`;
  assert.equal((await call('GET', `/events/s-1${at(0)}`)).json.deleteInforms, null, 'this date is over');
  assert.equal((await call('GET', `/events/s-1${at(2)}`)).json.deleteInforms, 'organizer');
  assert.equal((await call('DELETE', `/events/s-1${at(0)}`)).status, 200);
  assert.equal(queued.length, 0);
  assert.equal((await call('DELETE', `/events/s-1${at(2)}`)).status, 200);
  assert.equal(queued.length, 1);
  assert.match(lastReply(), /RECURRENCE-ID/);
  assert.doesNotMatch(lastReply(), /RRULE/);
  assert.equal((await call('DELETE', '/events/s-1')).status, 200);
  assert.equal(queued.length, 2);
  assert.doesNotMatch(lastReply(), /RECURRENCE-ID/);
  series('s-old', Date.now() - 60 * day, 'FREQ=WEEKLY;COUNT=3');
  await call('DELETE', '/events/s-old');
  assert.equal(queued.length, 2, 'the series is over');
});

test('12.7.1: over the send limit nothing is deleted; a change in between is not declined; the queue may fail', async () => {
  const storage = await import('@coremail/storage');
  const when = new Date(FUTURE).toISOString();
  queued.length = 0;
  storage.resetSendRateState();
  storage.setSendRateHooks({ onLimitHit: async () => undefined });
  ratePolicy = { maxMessagesPerHour: 1, maxRecipientsPerHour: null };
  try {
    storedMeeting('r-1', 'cal1', 'olga@ext.test', ['alice@example.com'], when);
    storedMeeting('r-2', 'cal1', 'olga@ext.test', ['alice@example.com'], when);
    assert.deepEqual((await call('DELETE', '/events/r-1')).json, { ok: true });
    const refused = await call('DELETE', '/events/r-2');
    assert.deepEqual([refused.status, refused.json.code], [429, 'SEND_RATE_LIMITED']);
    assert.ok(events.some((e) => e['id'] === 'r-2'));
    assert.equal(queued.length, 1);
  } finally {
    ratePolicy = null;
    storage.setSendRateHooks(null);
    storage.resetSendRateState();
  }
  beforeWrite = () => { events.find((e) => e['id'] === 'r-2')!['updatedAt'] = new Date(1); };
  assert.equal((await call('DELETE', '/events/r-2')).status, 409);
  assert.equal(queued.length, 1);
  queueDown = true;
  const uninformed = await call('DELETE', '/events/r-2');
  assert.deepEqual([uninformed.status, uninformed.json], [200, { ok: true, organizerInformed: false }]);
  queueDown = false;
  assert.ok(!events.some((e) => e['id'] === 'r-2'));
});

test('12.7.1: only the owner gets the formatted text (it may hold personal links); a grantee keeps it when changing something else', async () => {
  const { patchVEvent } = await import('@coremail/core/calendar');
  const html = '<p onclick="x()">Hallo</p>';
  const row = storedMeeting('html-1', 'cal1', 'olga@ext.test', ['alice@example.com'], '2027-02-01T09:00:00Z');
  row.icalData = patchVEvent(row.icalData, { descriptionHtml: html, description: 'Hallo' })!;
  row.description = 'Hallo';
  assert.equal((await call('GET', '/events/html-1')).json.descriptionHtml, html);
  assert.equal((await call('PUT', '/events/html-1', { description: 'Hallo', location: 'Raum 2' })).status, 200);
  assert.equal((await call('GET', '/events/html-1')).json.descriptionHtml, html, 'an unchanged text keeps it');
  // bob's calendar, shared with alice (WRITE)
  row.calendarId = 'calBob';
  const seen = await call('GET', '/events/html-1');
  assert.deepEqual([seen.json.description, seen.json.descriptionHtml], ['Hallo', null]);
  const list = await call('GET', '/events?start=2027-02-01T00:00:00Z&end=2027-02-02T00:00:00Z');
  const changed = await call('PUT', '/events/html-1', { description: 'Hallo', location: 'Raum 3' });
  assert.equal(changed.status, 200);
  assert.doesNotMatch(JSON.stringify([seen.json, list.json, changed.json]).replaceAll('\\r\\n ', ''), /onclick|X-ALT-DESC/);
  row.classification = 'PRIVATE';
  assert.doesNotMatch(JSON.stringify((await call('GET', '/events/html-1')).json), /onclick|descriptionHtml/);
  row.classification = 'PUBLIC';
  row.calendarId = 'cal1';
  assert.equal((await call('GET', '/events/html-1')).json.descriptionHtml, html, 'the owner still has it');
  assert.equal((await call('PUT', '/events/html-1', { description: 'Anders' })).status, 200);
  assert.equal((await call('GET', '/events/html-1')).json.descriptionHtml, null);
  events.splice(events.indexOf(row), 1);
});

/** alice's copy of a meeting of olga (outside): a weekly series with an accepted answer, or a single event. */
function invited(id: string, over: Row = {}, rrule?: string): Row {
  const row = storedMeeting(id, 'cal1', 'olga@ext.test', ['alice@example.com', 'carl@ext.test'], new Date(Math.floor(FUTURE / 1000) * 1000).toISOString()) as Row;
  const [start, end] = [row['dtStart'] as Date, row['dtEnd'] as Date];
  return Object.assign(row, {
    sequence: 2, ...(rrule ? { recurring: true, rrule } : {}),
    icalData: buildVCalendar({
      uid: `${id}@ext.test`, summary: id, start, end, sequence: 2, ...(rrule ? { rrule } : {}), organizer: { email: 'olga@ext.test' },
      attendees: [{ email: 'alice@example.com', ...(rrule ? { partstat: 'ACCEPTED' } : {}) }, { email: 'carl@ext.test' }],
    }), ...over,
  });
}
const listed = async (id: string): Promise<any[]> => (await call('GET', `/events?start=${new Date(FUTURE - 86_400_000).toISOString()}&end=${new Date(FUTURE + 40 * 86_400_000).toISOString()}`)).json.filter((e: Row) => e['id'] === id);
const answer = (id: string, a: string, query = '') => call('POST', `/events/${id}/response${query}`, { answer: a });

test('12.8.0: a meeting is answered in the calendar: own copy, REPLY to the organizer, a decline removes it', async () => {
  queued.length = 0;
  const row = invited('c-1');
  assert.deepEqual([(await listed('c-1'))[0].answer, (await listed('c-1'))[0].replyTo], [null, { organizer: 'olga@ext.test', all: ['olga@ext.test', 'carl@ext.test'] }]);
  assert.deepEqual((await answer('c-1', 'TENTATIVE')).json, { ok: true, answer: 'TENTATIVE' });
  assert.deepEqual([row['showAs'], row['sequence'], (await listed('c-1'))[0].answer], ['TENTATIVE', 2, 'TENTATIVE']);
  assert.deepEqual([queued[0]!.from, queued[0]!.to, queued[0]!.senderUserId], ['alice@example.com', ['olga@ext.test'], 'alice']);
  assert.match(lastReply(), /METHOD:REPLY[\s\S]*SEQUENCE:2[\s\S]*PARTSTAT=TENTATIVE[^\r\n]*alice@example\.com/);
  assert.equal((await answer('c-1', 'ACCEPTED')).status, 200);
  assert.deepEqual([row['showAs'], row['status']], ['BUSY', 'CONFIRMED']);
  // a change of the organizer or another client in between: nothing is sent
  beforeWrite = () => { row['updatedAt'] = new Date(1); };
  assert.deepEqual([(await answer('c-1', 'DECLINED')).status, queued.length], [409, 2]);
  queueDown = true;
  assert.deepEqual((await answer('c-1', 'DECLINED')).json, { ok: true, answer: 'DECLINED', organizerInformed: false });
  queueDown = false;
  assert.equal(events.some((e) => e['id'] === 'c-1'), false);
  assert.equal((await answer('c-1', 'ACCEPTED')).status, 404);
});

test('12.8.0: one date of a series is answered alone; declining it leaves the series', async () => {
  queued.length = 0;
  const row = invited('c-2', {}, 'FREQ=WEEKLY;COUNT=4');
  const start = row['dtStart'] as Date;
  const at = (n: number) => `?occurrence=${encodeURIComponent(new Date(start.getTime() + n * 7 * 86_400_000).toISOString())}`;
  assert.equal((await answer('c-2', 'TENTATIVE', at(1))).status, 200);
  assert.match(lastReply(), /RECURRENCE-ID[\s\S]*PARTSTAT=TENTATIVE/);
  assert.deepEqual((await listed('c-2')).map((e) => [e.answer, e.seriesAnswer, e.showAs, e.sequence]), [
    ['ACCEPTED', 'ACCEPTED', 'BUSY', 2], ['TENTATIVE', 'ACCEPTED', 'TENTATIVE', 2], ['ACCEPTED', 'ACCEPTED', 'BUSY', 2], ['ACCEPTED', 'ACCEPTED', 'BUSY', 2]]);
  assert.equal((await answer('c-2', 'ACCEPTED', at(1))).status, 200);
  assert.deepEqual((await listed('c-2')).map((e) => [e.answer, e.showAs])[1], ['ACCEPTED', 'BUSY']);
  assert.equal((await answer('c-2', 'DECLINED', at(2))).status, 200);
  assert.equal((await listed('c-2')).length, 3);
  assert.equal((await answer('c-2', 'DECLINED', at(2))).status, 404, 'the date is gone');
  assert.equal(queued.length, 3);
  assert.equal((await answer('c-2', 'DECLINED')).status, 200);
  assert.equal((await listed('c-2')).length, 0);
});

test('12.8.0: nothing to answer: own meeting, cancelled, not invited, someone else\'s calendar; an alias counts as oneself', async () => {
  const storage = await import('@coremail/storage');
  queued.length = 0;
  storedMeeting('n-own', 'cal1', 'alice.alias@example.com', ['carl@ext.test'], new Date(FUTURE).toISOString());
  invited('n-cancelled', { status: 'CANCELLED' });
  invited('n-stranger')['icalData'] = buildVCalendar({ uid: 'n-stranger@ext.test', summary: 'x', start: new Date(FUTURE), end: new Date(FUTURE + 1), organizer: { email: 'olga@ext.test' }, attendees: [{ email: 'carl@ext.test' }] });
  for (const id of ['n-own', 'n-cancelled', 'n-stranger']) {
    assert.equal('answer' in (await listed(id))[0], false, id);
    const r = await answer(id, 'ACCEPTED');
    assert.deepEqual([r.status, r.json.code], [409, 'NO_INVITATION'], id);
  }
  assert.deepEqual((await listed('n-own'))[0].replyTo, { organizer: null, all: ['carl@ext.test'] }, 'no reply to oneself');
  // bob's copy in bob's calendar, alice may write there and is invited too
  invited('n-bob', { calendarId: 'calBob' });
  assert.equal((await answer('n-bob', 'ACCEPTED')).status, 404);
  invited('n-alias', { icalData: buildVCalendar({ uid: 'n-alias@ext.test', summary: 'x', start: new Date(FUTURE), end: new Date(FUTURE + 1), organizer: { email: 'olga@ext.test' }, attendees: [{ email: 'alice.alias@example.com' }] }) });
  assert.equal((await answer('n-alias', 'ACCEPTED')).status, 200);
  assert.equal(queued.at(-1)!.from, 'alice.alias@example.com');
  assert.equal((await call('POST', '/events/n-alias/response', { answer: 'x' })).status, 400);
  // over the hourly limit: refused before anything changes
  queued.length = 0;
  storage.resetSendRateState();
  storage.setSendRateHooks({ onLimitHit: async () => undefined });
  ratePolicy = { maxMessagesPerHour: 0, maxRecipientsPerHour: 1 };
  try {
    await answer('n-alias', 'ACCEPTED');
    const refused = await answer('n-alias', 'DECLINED');
    assert.deepEqual([refused.status, refused.json.code, queued.length], [429, 'SEND_RATE_LIMITED', 1]);
    assert.ok(events.some((e) => e['id'] === 'n-alias'));
  } finally {
    ratePolicy = null;
    storage.setSendRateHooks(null);
    storage.resetSendRateState();
  }
});

test('12.8.0: show-as, private and categories are the owner\'s own: no mail, no SEQUENCE, not counted', async () => {
  const storage = await import('@coremail/storage');
  const row = invited('p-1', {}, 'FREQ=WEEKLY;COUNT=4');
  Object.assign(row, { organizer: 'alice@example.com', icalData: String(row['icalData']).replace('ORGANIZER:mailto:olga@ext.test', 'ORGANIZER:mailto:alice@example.com') });
  const at = `?occurrence=${encodeURIComponent((row['dtStart'] as Date).toISOString())}`;
  const rate = storage.setSendRateHooks;
  notified.length = 0;
  ratePolicy = { maxMessagesPerHour: 0, maxRecipientsPerHour: 1 }; // two guests: any mail would be refused
  storage.resetSendRateState();
  rate({ onLimitHit: async () => undefined });
  try {
    for (const [path, body] of [['', { showAs: 'OOF' }], ['', { classification: 'PRIVATE' }], ['', { categories: ['Kunde', ' kunde', 'Reise, privat'] }],
      ['', { classification: 'PUBLIC' }], [at, { showAs: 'FREE' }], [at, { classification: 'PRIVATE' }]] as const) {
      assert.equal((await call('PUT', `/events/p-1${path}`, body)).status, 200, JSON.stringify(body));
    }
    await notifiedSettled();
    assert.deepEqual([notified.length, row['sequence']], [0, 2]);
    assert.equal((await call('PUT', `/events/p-1${at}`, { summary: 'Neu' })).status, 429, 'a real change is mailed');
  } finally {
    ratePolicy = null;
    rate(null);
    storage.resetSendRateState();
  }
  const [first, second] = await listed('p-1');
  assert.deepEqual([first.showAs, first.classification, first.series], ['FREE', 'PRIVATE', { showAs: 'OOF', classification: 'PUBLIC' }]);
  assert.deepEqual([second.showAs, second.classification, second.series], ['OOF', 'PUBLIC', undefined]);
  assert.deepEqual([first.categories, row['categories']], [['Kunde', 'Reise, privat'], ['Kunde', 'Reise, privat']]);
  assert.equal(String(row['icalData']).match(/CATEGORIES:Kunde,Reise\\, privat/g)!.length, 2, 'also on the changed date');
});

test('12.8.0: a grantee sees no categories and sets none, and takes no copy of a private event', async () => {
  const row = invited('g-1', { calendarId: 'calBob' }, 'FREQ=WEEKLY;COUNT=2');
  const { setCategories } = await import('@coremail/storage/calendar');
  row['icalData'] = setCategories(String(row['icalData']), ['Geheim']);
  const lists = await (globalThis as any).fetch(`${base}/events?calendarId=calBob&start=${new Date(FUTURE - 1).toISOString()}&end=${new Date(FUTURE + 9 * 86_400_000).toISOString()}`, { headers: { Authorization: `Bearer ${token}` } }).then((r: Response) => r.json());
  assert.equal(lists.length >= 2, true);
  assert.equal(lists.some((e: Row) => 'answer' in e), false);
  const detail = await call('GET', '/events/g-1');
  row['categories'] = ['Geheim']; // only the PUT reads the whole row (the fake ignores `select`)
  const put = await call('PUT', '/events/g-1', { location: 'Raum 1' });
  assert.equal(put.status, 200);
  assert.equal((await call('PUT', '/events/g-1', { categories: [] })).status, 403);
  const ics = () => fetch(`${base}/events/g-1/ics`, { headers: { Authorization: `Bearer ${token}` } });
  const copy = await ics();
  assert.deepEqual([copy.status, copy.headers.get('content-type')], [200, 'text/calendar; charset=utf-8']);
  assert.match(copy.headers.get('content-disposition')!, /^attachment; filename="g-1\.ics"/);
  const text = await copy.text();
  assert.match(text, /METHOD:PUBLISH[\s\S]*SUMMARY:g-1/);
  assert.doesNotMatch(JSON.stringify([lists, detail.json, put.json]) + text, /Geheim|ATTENDEE|\bX-/);
  assert.match(String(row['icalData']), /CATEGORIES:Geheim/);
  row['classification'] = 'PRIVATE';
  assert.equal((await ics()).status, 403);
  row['classification'] = 'CONFIDENTIAL';
  assert.equal((await ics()).status, 404);
  row['calendarId'] = 'calCarl';
  row['classification'] = 'PUBLIC';
  assert.equal((await ics()).status, 404);
  assert.equal((await call('GET', '/events/nope/ics')).status, 404);
});
