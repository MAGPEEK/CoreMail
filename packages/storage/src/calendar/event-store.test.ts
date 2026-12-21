/**
 * 10.11: the MAPI calendar writer — columns derived like the other writers, owner-only
 * writes, the property bag versioned by the event's updatedAt (stale after another
 * writer's change), tombstones on delete / move, announcements, calendar create / rename /
 * delete with the default calendar protected; MAPI change numbers from the mailbox modSeq counter.
 * 10.25: the writer every other client uses too (insert / save / remove): columns from the object
 * with the caller's overrides, the uid clash, the version guard, tombstones and announcements.
 * Run: node --import tsx --import ./src/test-support/realtime-off.ts --test src/calendar/event-store.test.ts
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

type Row = Record<string, unknown>;
const db: Record<'calendars' | 'events' | 'props' | 'shares' | 'tombstones' | 'changes' | 'views' | 'mailboxes', Row[]> = {
  calendars: [], events: [], props: [], shares: [], tombstones: [], changes: [], views: [], mailboxes: [],
};
const announced: string[][] = [];
let seq = 0;
let clock = Date.UTC(2026, 2, 1);
const tick = () => new Date(clock += 1000);

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'calendar' && v && typeof v === 'object') {
      const cal = db.calendars.find((c) => c['id'] === row['calendarId']);
      return !!cal && matches(cal, v as Row);
    }
    if (v && typeof v === 'object' && 'in' in (v as Row)) return ((v as Row)['in'] as unknown[]).includes(row[k]);
    if (v && typeof v === 'object' && 'not' in (v as Row)) return row[k] !== (v as Row)['not'];
    if (k.includes('_') && v && typeof v === 'object') return matches(row, v as Row); // a compound unique key
    if (v && typeof v === 'object' && 'lt' in (v as Row)) return false; // nothing expires in a test
    if (v instanceof Date) return row[k] instanceof Date && (row[k] as Date).getTime() === v.getTime();
    return row[k] === v;
  });
}
const pick = (row: Row, select?: Row): Row => {
  if (!select) return { ...row };
  const out: Row = {};
  for (const k of Object.keys(select)) {
    if (k === 'shares') out[k] = db.shares.filter((s) => s['calendarId'] === row['id']).map((s) => ({ granteeId: s['granteeId'] }));
    else out[k] = row[k];
  }
  return out;
};
function model(rows: () => Row[], key = 'id', stamp = false) {
  return {
    findFirst: async (a: { where?: Row; select?: Row }) => { const r = rows().find((x) => matches(x, a.where)); return r ? pick(r, a.select) : null; },
    findUnique: async (a: { where: Row; select?: Row }) => { const r = rows().find((x) => matches(x, a.where)); return r ? pick(r, a.select) : null; },
    findMany: async (a: { where?: Row; select?: Row } = {}) => {
      if (rows() === db.calendars && a.where?.['id']) announced.push([...((a.where['id'] as Row)['in'] as string[])]);
      return rows().filter((x) => matches(x, a.where)).map((r) => pick(r, a.select));
    },
    create: async (a: { data: Row; select?: Row }) => {
      const r: Row = { [key]: `${key}${++seq}`, ...a.data, ...(stamp ? { updatedAt: tick() } : {}) };
      rows().push(r);
      return pick(r, a.select);
    },
    createMany: async (a: { data: Row[] }) => { rows().push(...a.data); return { count: a.data.length }; },
    update: async (a: { where: Row; data: Row; select?: Row }) => {
      const r = rows().find((x) => matches(x, a.where));
      if (!r) throw new Error('not found');
      Object.assign(r, a.data, stamp ? { updatedAt: tick() } : {});
      return pick(r, a.select);
    },
    upsert: async (a: { where: Row; create: Row; update: Row }) => {
      const r = rows().find((x) => matches(x, a.where));
      if (r) Object.assign(r, a.update); else rows().push({ ...a.create });
      return {};
    },
    delete: async (a: { where: Row }) => {
      const r = rows().find((x) => matches(x, a.where));
      if (!r) throw new Error('not found');
      rows().splice(rows().indexOf(r), 1);
      if (rows() === db.events) db.props = db.props.filter((p) => p['calendarEventId'] !== r['id']);
      if (rows() === db.calendars) db.events = db.events.filter((e) => e['calendarId'] !== r['id']);
      return r;
    },
    updateMany: async (a: { where: Row; data: Row }) => {
      const hit = rows().filter((x) => matches(x, a.where));
      for (const r of hit) Object.assign(r, a.data, stamp ? { updatedAt: tick() } : {});
      return { count: hit.length };
    },
    deleteMany: async (a: { where: Row }) => {
      const keep = rows().filter((x) => !matches(x, a.where));
      const n = rows().length - keep.length;
      rows().splice(0, rows().length, ...keep);
      return { count: n };
    },
    aggregate: async (a: { where: Row }) => ({ _max: { sortOrder: Math.max(0, ...rows().filter((x) => matches(x, a.where)).map((x) => Number(x['sortOrder'] ?? 0))) } }),
  };
}
const fake: Row = {
  $on: () => undefined,
  calendar: model(() => db.calendars),
  calendarEvent: model(() => db.events, 'id', true),
  mapiCalendarProps: model(() => db.props, 'calendarEventId'),
  calendarShare: model(() => db.shares),
  davTombstone: model(() => db.tombstones),
  mapiEventChange: model(() => db.changes, 'calendarEventId'),
  mapiEventView: model(() => db.views, 'calendarEventId'),
  // allocateModSeqs (message-store): the counter of the mailbox row, no messages
  mailbox: {
    update: async (a: { where: Row; data: { highestModSeq?: { increment: number }; highestChangeNumber?: bigint } }) => {
      const m = db.mailboxes.find((x) => x['id'] === a.where['id'])!;
      if (a.data.highestModSeq) m['highestModSeq'] = (m['highestModSeq'] as bigint) + BigInt(a.data.highestModSeq.increment);
      if (a.data.highestChangeNumber !== undefined) m['highestChangeNumber'] = a.data.highestChangeNumber;
      return { highestModSeq: m['highestModSeq'], highestChangeNumber: m['highestChangeNumber'] };
    },
    updateMany: async () => ({ count: 0 }),
  },
  message: { aggregate: async () => ({ _max: { modSeq: null, uid: null } }) },
};
fake['$transaction'] = async (fn: (tx: unknown) => Promise<unknown>) => fn(fake);
(globalThis as { __prisma?: unknown }).__prisma = fake;

const store = await import('./event-store.js');

const ICAL = (uid: string, summary: string) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20260101T000000Z',
  'DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', `SUMMARY:${summary}`, 'X-CUSTOM:kept', 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');

beforeEach(() => {
  for (const k of Object.keys(db) as Array<keyof typeof db>) db[k] = [];
  announced.length = 0;
  db.calendars.push({ id: 'cal-a', userId: 'u1', name: 'Kalender', isDefault: true, sortOrder: 0 });
  db.calendars.push({ id: 'cal-b', userId: 'u1', name: 'Work', isDefault: false, sortOrder: 10 });
  db.calendars.push({ id: 'cal-x', userId: 'u2', name: 'Other', isDefault: true, sortOrder: 0 });
  db.shares.push({ calendarId: 'cal-a', granteeId: 'u3' });
  db.mailboxes.push({ id: 'mb1', highestModSeq: 5n });
  db.mailboxes.push({ id: 'mb3', highestModSeq: 100n });
});

test('MAPI change numbers: a MAPI write takes the next mailbox modSeq (with its PCL); another writer\'s version gets a new one when MAPI next reads; deleted events get none', async () => {
  const r = await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: ICAL('cn-1', 'A'), props: null, mapi: { mailboxId: 'mb1', pcl: Buffer.from('pcl') } });
  assert.ok(r.ok);
  const version = () => { const e = db.events[0]!; return { id: e['id'] as string, calendarId: 'cal-a', updatedAt: e['updatedAt'] as Date }; };
  assert.deepEqual(await store.eventChangeNumbers('mb1', [version()]), new Map([[r.id, { changeNumber: 6n, pcl: Buffer.from('pcl') }]]));
  assert.equal(db.mailboxes[0]!['highestChangeNumber'], 6n, 'a known version allocates nothing');
  assert.ok((await store.updateCalendarEvent({ ownerId: 'u1', eventId: r.id, icalData: ICAL('cn-1', 'B') })).ok, 'another writer (no MAPI info)');
  const gone = { id: 'deleted', calendarId: 'cal-a', updatedAt: new Date() };
  const seen = await store.eventChangeNumbers('mb1', [version(), gone]);
  assert.deepEqual(seen, new Map([[r.id, { changeNumber: 7n, pcl: null }]]), 'a newer change number, no client PCL; nothing for a deleted event');
  assert.ok((await store.updateCalendarEvent({ ownerId: 'u1', eventId: r.id, icalData: ICAL('cn-1', 'C'), mapi: { mailboxId: 'mb1', pcl: null } })).ok);
  assert.equal((await store.eventChangeNumbers('mb1', [version()])).get(r.id)!.changeNumber > 7n, true, 'strictly increasing');
  assert.equal(db.mailboxes[0]!['highestModSeq'], 5n, '10.11.1: MAPI writes and reads never move the mail-visible highestModSeq (IMAP / JMAP / EAS)');
});

test('10.12 shared calendars: a viewer mailbox gets CNs from its own counter; a MAPI write in one mailbox makes the CNs of the others stale', async () => {
  const r = await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: ICAL('v-1', 'A'), props: null, mapi: { mailboxId: 'mb1', pcl: null } });
  assert.ok(r.ok);
  const version = () => { const e = db.events[0]!; return { id: e['id'] as string, calendarId: 'cal-a', updatedAt: e['updatedAt'] as Date }; };
  assert.equal((await store.eventChangeNumbers('mb3', [version()], true)).get(r.id)!.changeNumber, 101n, 'the grantee mailbox counter');
  assert.equal((await store.eventChangeNumbers('mb1', [version()])).get(r.id)!.changeNumber, 6n, 'the owner keeps its own');
  assert.equal((await store.eventChangeNumbers('mb3', [version()], true)).get(r.id)!.changeNumber, 101n, 'a known version allocates nothing');
  // a bag-only save by the grantee keeps the version key: the owner's CN must still go stale
  assert.ok((await store.updateCalendarEvent({ ownerId: 'u1', eventId: r.id, icalData: null, props: Buffer.from('bag'), mapi: { mailboxId: 'mb3', pcl: Buffer.from('p3'), viewer: true } })).ok);
  assert.deepEqual((await store.eventChangeNumbers('mb3', [version()], true)).get(r.id), { changeNumber: 102n, pcl: Buffer.from('p3') });
  assert.equal((await store.eventChangeNumbers('mb1', [version()])).get(r.id)!.changeNumber, 7n, 'the owner gets a new CN');
  // and the owner's bag-only save makes the grantee's stale
  assert.ok((await store.updateCalendarEvent({ ownerId: 'u1', eventId: r.id, icalData: null, props: Buffer.from('bag2'), mapi: { mailboxId: 'mb1', pcl: null } })).ok);
  assert.equal((await store.eventChangeNumbers('mb3', [version()], true)).get(r.id)!.changeNumber, 103n);
});

test('10.12 eventForViewer: the owner sees everything; others: CONFIDENTIAL hidden, PRIVATE masked without the bag', () => {
  const bag = Buffer.from('bag');
  const event = { id: 'e', icalData: ICAL('m-1', 'Secret'), mapiProps: bag };
  assert.deepEqual(store.eventForViewer(event, 'PRIVATE', true), { ...event, masked: false });
  assert.equal(store.eventForViewer(event, 'CONFIDENTIAL', false), null);
  const masked = store.eventForViewer(event, 'PRIVATE', false)!;
  assert.equal(masked.masked, true);
  assert.equal(masked.mapiProps, null);
  assert.ok(!masked.icalData.includes('Secret') && !masked.icalData.includes('X-CUSTOM'));
  assert.deepEqual(store.eventForViewer(event, 'PUBLIC', false), { ...event, masked: false }, 'a public event keeps its bag');
});

test('create derives the columns, stores the bag at the event version and announces', async () => {
  const r = await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: ICAL('uid-1', 'Planning'), props: Buffer.from('bag') });
  assert.ok(r.ok);
  const ev = db.events[0]!;
  assert.equal(ev['summary'], 'Planning');
  assert.equal(ev['uid'], 'uid-1');
  assert.equal((ev['dtStart'] as Date).toISOString(), '2026-03-10T09:00:00.000Z');
  assert.equal(ev['recurring'], false);
  assert.equal(db.props.length, 1);
  assert.deepEqual(store.freshMapiProps(ev as { updatedAt: Date }, db.props[0] as never), Buffer.from('bag'));
  assert.deepEqual(announced, [['cal-a']]);
});

test('create refuses a calendar of another user, a UID clash and an unreadable object', async () => {
  assert.deepEqual(await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-x', icalData: ICAL('u', 's'), props: null }), { ok: false, reason: 'not-found' });
  await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: ICAL('dup', 's'), props: null });
  assert.deepEqual(await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: ICAL('dup', 's'), props: null }), { ok: false, reason: 'uid-clash' });
  assert.deepEqual(await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: 'garbage', props: null }), { ok: false, reason: 'invalid' });
});

test('the bag goes stale when another writer changes the event; a bag-only save keeps the event version', async () => {
  const r = await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: ICAL('uid-2', 'A'), props: Buffer.from('v1') });
  assert.ok(r.ok);
  const ev = db.events[0]! as { updatedAt: Date; icalData: string };
  // a bag-only MAPI save: no event write, version unchanged, bag still fresh
  const before = ev.updatedAt;
  const b = await store.updateCalendarEvent({ ownerId: 'u1', eventId: r.id, icalData: null, props: Buffer.from('v2') });
  assert.ok(b.ok && b.updatedAt.getTime() === before.getTime());
  assert.deepEqual(store.freshMapiProps(ev, db.props[0] as never), Buffer.from('v2'));
  // another writer (webmail, CalDAV) changes the event: updatedAt moves on, the bag is ignored
  ev.updatedAt = tick();
  assert.equal(store.freshMapiProps(ev, db.props[0] as never), null);
  // the next MAPI save stores a fresh bag again
  const c = await store.updateCalendarEvent({ ownerId: 'u1', eventId: r.id, icalData: ICAL('uid-2', 'B'), props: Buffer.from('v3') });
  assert.ok(c.ok);
  assert.equal((db.events[0] as Row)['summary'], 'B');
  assert.deepEqual(store.freshMapiProps(db.events[0] as never, db.props[0] as never), Buffer.from('v3'));
});

test('update refuses a changed UID and an event of another user; an oversized bag is dropped, not the save', async () => {
  const r = await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: ICAL('uid-3', 'A'), props: Buffer.from('small') });
  assert.ok(r.ok);
  assert.deepEqual(await store.updateCalendarEvent({ ownerId: 'u1', eventId: r.id, icalData: ICAL('other', 'A') }), { ok: false, reason: 'invalid' });
  assert.deepEqual(await store.updateCalendarEvent({ ownerId: 'u2', eventId: r.id, icalData: ICAL('uid-3', 'A') }), { ok: false, reason: 'not-found' });
  const big = Buffer.alloc(store.MAX_MAPI_PROPS_BYTES + 1);
  const s = await store.updateCalendarEvent({ ownerId: 'u1', eventId: r.id, icalData: ICAL('uid-3', 'Big'), props: big });
  assert.ok(s.ok);
  assert.equal((db.events[0] as Row)['summary'], 'Big');
  assert.equal(db.props.length, 0);
});

test('delete leaves a DAV tombstone; move tombstones the source and announces both calendars', async () => {
  const a = await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: ICAL('m1', 'Move'), props: Buffer.from('bag') });
  const d = await store.createCalendarEvent({ ownerId: 'u1', calendarId: 'cal-a', icalData: ICAL('d1', 'Del'), props: null });
  assert.ok(a.ok && d.ok);
  announced.length = 0;
  assert.equal(await store.deleteCalendarEvents('u2', [d.id]), 0);
  assert.equal(await store.deleteCalendarEvents('u1', [d.id]), 1);
  assert.deepEqual(db.tombstones.map((t) => t['resourceId']), [d.id]);
  const m = await store.moveCalendarEvent({ ownerId: 'u1', eventId: a.id, toCalendarId: 'cal-b', copy: false });
  assert.ok(m.ok && m.calendarId === 'cal-b');
  const moved = db.events.find((e) => e['id'] === a.id) as { updatedAt: Date };
  assert.deepEqual(store.freshMapiProps(moved, db.props.find((p) => p['calendarEventId'] === a.id) as never), Buffer.from('bag'), 'a move keeps the bag valid');
  assert.deepEqual(db.tombstones.map((t) => [t['collection'], t['resourceId']]), [['cal:cal-a', d.id], ['cal:cal-a', a.id]]);
  assert.deepEqual(announced, [['cal-a'], ['cal-a', 'cal-b']]);
  // into another user's calendar: refused
  assert.deepEqual(await store.moveCalendarEvent({ ownerId: 'u1', eventId: a.id, toCalendarId: 'cal-x', copy: false }), { ok: false, reason: 'not-found' });
  // a copy is a new event with a new UID (the same calendar may hold both)
  const c = await store.moveCalendarEvent({ ownerId: 'u1', eventId: a.id, toCalendarId: 'cal-b', copy: true });
  assert.ok(c.ok && c.id !== a.id && c.uid !== 'm1');
  assert.match(String((db.events.find((e) => e['id'] === c.id) as Row)['icalData']), /X-CUSTOM:kept/);
});

test('calendars: create sorts after the others, rename validates, the default calendar cannot be deleted', async () => {
  const c = await store.createOwnCalendar('u1', '  Team  ');
  assert.ok(c.ok);
  const row = db.calendars.find((x) => x['id'] === c.id)!;
  assert.equal(row['name'], 'Team');
  assert.equal(row['sortOrder'], 20);
  assert.equal(row['isDefault'], undefined);
  assert.deepEqual(await store.createOwnCalendar('u1', ' '), { ok: false, reason: 'invalid' });
  assert.deepEqual(await store.renameOwnCalendar('u1', c.id, 'x'.repeat(81)), { ok: false, reason: 'invalid' });
  assert.ok((await store.renameOwnCalendar('u1', c.id, 'Team 2')).ok);
  assert.equal(row['name'], 'Team 2');
  assert.deepEqual(await store.renameOwnCalendar('u2', c.id, 'Mine'), { ok: false, reason: 'not-found' });
  assert.deepEqual(await store.deleteOwnCalendar('u1', 'cal-a'), { ok: false, reason: 'default-calendar' });
  assert.deepEqual(await store.deleteOwnCalendar('u2', c.id), { ok: false, reason: 'not-found' });
  assert.ok((await store.deleteOwnCalendar('u1', c.id)).ok);
  assert.equal(db.calendars.some((x) => x['id'] === c.id), false);
});

// ── 10.25: the single writer of every client ────────────────────────────────────

test('10.25 insertCalendarEvent: columns from the object, overrides win, one announcement; a UID clash (unique violation) is reported, not thrown', async () => {
  const r = await store.insertCalendarEvent({ calendarId: 'cal-a', icalData: ICAL('i-1', 'Planning'), overrides: { recurring: true, sequence: 4 } });
  assert.ok(r.ok);
  assert.equal(r.event.uid, 'i-1');
  assert.equal(r.event.summary, 'Planning');
  assert.equal(r.event.dtStart.toISOString(), '2026-03-10T09:00:00.000Z');
  assert.equal(r.event.status, 'CONFIRMED');
  assert.equal(r.event.recurring, true, 'override');
  assert.equal(r.event.sequence, 4, 'override');
  assert.deepEqual(announced, [['cal-a']]);
  const explicit = await store.insertCalendarEvent({ id: 'res-name', calendarId: 'cal-b', uid: 'other-uid', icalData: ICAL('i-2', 'B'), announce: false });
  assert.ok(explicit.ok);
  assert.equal(explicit.event.id, 'res-name');
  assert.equal(explicit.event.uid, 'other-uid');
  assert.deepEqual(announced, [['cal-a']], 'announce: false leaves it to the caller');
  assert.deepEqual(await store.insertCalendarEvent({ calendarId: 'cal-a', icalData: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR' }), { ok: false, reason: 'invalid' });
  const events = fake['calendarEvent'] as { create: (a: unknown) => Promise<unknown> };
  const create = events.create;
  events.create = async () => { throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }); };
  try {
    assert.deepEqual(await store.insertCalendarEvent({ calendarId: 'cal-a', icalData: ICAL('i-1', 'Again') }), { ok: false, reason: 'uid-clash' });
  } finally {
    events.create = create;
  }
  assert.deepEqual(announced, [['cal-a']]);
});

test('10.25 saveCalendarEvent: columns re-derived; ifUpdatedAt writes only the checked version (else conflict, nothing written or announced); null icalData writes only the overrides', async () => {
  const r = await store.insertCalendarEvent({ calendarId: 'cal-a', icalData: ICAL('s-1', 'Old') });
  assert.ok(r.ok);
  const checked = r.event.updatedAt;
  const saved = await store.saveCalendarEvent({ event: r.event, icalData: ICAL('s-1', 'New'), ifUpdatedAt: checked });
  assert.ok(saved.ok);
  assert.equal(saved.event.summary, 'New');
  assert.ok(saved.event.updatedAt.getTime() > checked.getTime(), 'the written version, read back');
  announced.length = 0;
  assert.deepEqual(await store.saveCalendarEvent({ event: r.event, icalData: ICAL('s-1', 'Lost'), ifUpdatedAt: checked }), { ok: false, reason: 'conflict' });
  assert.equal(db.events[0]!['summary'], 'New', 'a stale write changes nothing');
  assert.deepEqual(announced, []);
  const moved = { ...r.event, calendarId: 'cal-b' };
  assert.deepEqual(await store.saveCalendarEvent({ event: moved, icalData: ICAL('s-1', 'Lost'), ifUpdatedAt: saved.event.updatedAt }), { ok: false, reason: 'conflict' }, 'the guard covers the calendar too');
  const stamps = [{ email: 'a@example.com', partstat: 'ACCEPTED', replyStamps: { master: '2026-03-01T00:00:00.000Z' } }];
  const only = await store.saveCalendarEvent({ event: r.event, icalData: null, overrides: { attendees: stamps } });
  assert.ok(only.ok);
  assert.deepEqual(only.event.attendees, stamps);
  assert.equal(only.event.icalData, ICAL('s-1', 'New'), 'the object stays');
  const uid = await store.saveCalendarEvent({ event: r.event, icalData: ICAL('s-2', 'Renamed'), uid: 's-2' });
  assert.ok(uid.ok);
  assert.equal(uid.event.uid, 's-2');
  assert.deepEqual(announced, [['cal-a'], ['cal-a']]);
  assert.deepEqual(await store.saveCalendarEvent({ event: r.event, icalData: 'garbage' }), { ok: false, reason: 'invalid' });
});

test('10.25 removeCalendarEvent: the row goes with its tombstone (hidden for CONFIDENTIAL) and one announcement; a stale ifUpdatedAt deletes nothing and leaves no tombstone', async () => {
  const r = await store.insertCalendarEvent({ calendarId: 'cal-a', icalData: ICAL('d-1', 'Gone') });
  const secret = await store.insertCalendarEvent({ calendarId: 'cal-a', icalData: ICAL('d-2', 'Secret').replace('X-CUSTOM:kept', 'CLASS:CONFIDENTIAL') });
  assert.ok(r.ok && secret.ok);
  announced.length = 0;
  assert.equal(await store.removeCalendarEvent(r.event, { ifUpdatedAt: new Date(0) }), false);
  assert.equal(db.events.length, 2);
  assert.deepEqual(db.tombstones, []);
  assert.deepEqual(announced, []);
  assert.equal(await store.removeCalendarEvent(r.event, { ifUpdatedAt: r.event.updatedAt }), true);
  assert.equal(await store.removeCalendarEvent(secret.event), true);
  assert.deepEqual(db.events, []);
  assert.deepEqual(db.tombstones.map((t) => [t['collection'], t['resourceId'], t['hidden']]), [['cal:cal-a', r.event.id, false], ['cal:cal-a', secret.event.id, true]]);
  assert.deepEqual(announced, [['cal-a'], ['cal-a']]);
});
