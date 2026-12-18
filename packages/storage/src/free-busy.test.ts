/**
 * 10.12: free/busy shared by REST and the desktop-client availability endpoint
 * (free-busy.ts): who may be looked up (own domain's address list incl. Shared
 * Mailboxes, sharers), busy time of every same-domain colleague without details,
 * details only from own and shared calendars (PRIVATE masked), CONFIDENTIAL always
 * left out for others, other domains only through a share, the per-instance flags.
 * Run: node --import tsx --test src/free-busy.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';

type Row = Record<string, unknown>;
const calendars = [
  { id: 'calBob', userId: 'bob', sharedWith: ['alice'] },
  { id: 'calBob2', userId: 'bob', sharedWith: [] as string[] },
  { id: 'calCarl', userId: 'carl', sharedWith: [] as string[] },
  { id: 'calDave', userId: 'dave', sharedWith: [] as string[] },
  { id: 'calErin', userId: 'erin', sharedWith: ['alice'] },
  { id: 'calFay', userId: 'fay', sharedWith: ['alice'] },
];
const day = (h: number, m = 0): Date => new Date(Date.UTC(2026, 11, 21, h, m));
const ev = (over: Row): Row => ({
  calendarId: 'calBob', dtStart: day(9), dtEnd: day(10), allDay: false, recurring: false, rrule: null, icalData: '',
  summary: 'Planning', location: 'Room 1', classification: 'PUBLIC', status: 'CONFIRMED', showAs: 'BUSY', organizer: null, attendees: [],
  ...over,
});
const events: Row[] = [
  ev({}),
  ev({ dtStart: day(11), dtEnd: day(12), summary: 'Doctor', location: 'Clinic', classification: 'PRIVATE' }),
  ev({ dtStart: day(13), dtEnd: day(14), summary: 'Salary talk', location: 'HR', classification: 'CONFIDENTIAL' }),
  ev({ dtStart: day(15), dtEnd: day(16), summary: 'Focus', showAs: 'FREE' }),
  ev({ dtStart: day(16), dtEnd: day(17), summary: 'Offsite', showAs: 'OOF', organizer: 'bob@example.com', attendees: [{ email: 'x@example.com' }] }),
  ev({ calendarId: 'calBob2', dtStart: day(18), dtEnd: day(19), summary: 'Bob side calendar', showAs: 'TENTATIVE', organizer: 'bob@example.com' }),
  ev({ calendarId: 'calCarl', summary: 'Carl only', location: 'Carl room' }),
  ev({ calendarId: 'calCarl', dtStart: day(13), dtEnd: day(14), summary: 'Carl secret', classification: 'CONFIDENTIAL' }),
  ev({ calendarId: 'calCarl', dtStart: day(15), dtEnd: day(16), summary: 'Carl private', classification: 'PRIVATE', showAs: 'OOF' }),
  ev({ calendarId: 'calDave', summary: 'Dave other domain' }),
  ev({ calendarId: 'calErin', summary: 'Erin shared' }),
  // 10.12.1: saved before 10.12.0 — unknown CLASS value, column still PUBLIC
  ev({ calendarId: 'calFay', summary: 'Fay legacy x-class', icalData: vevent('fay1', 'CLASS;X-P=1:X-SECRET\r\n') }),
  ev({ calendarId: 'calFay', dtStart: day(11), dtEnd: day(12), summary: 'Fay public', icalData: vevent('fay2', 'CLASS:PUBLIC\r\n') }),
  ev({ calendarId: 'calFay', dtStart: day(13), dtEnd: day(14), summary: 'Fay no class', icalData: vevent('fay3', '') }),
  // an unknown CLASS only on an override: the series stays PUBLIC
  ev({ calendarId: 'calFay', dtStart: day(15), dtEnd: day(16), summary: 'Fay override only', icalData:
    'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:fay4\r\nDTSTART:20261221T150000Z\r\nDTEND:20261221T160000Z\r\nSUMMARY:Fay override only\r\nEND:VEVENT\r\n'
    + 'BEGIN:VEVENT\r\nUID:fay4\r\nRECURRENCE-ID:20261228T150000Z\r\nDTSTART:20261228T150000Z\r\nDTEND:20261228T160000Z\r\nCLASS:X-SECRET\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n' }),
];
function vevent(uid: string, extra: string): string {
  return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:20261221T090000Z\r\nDTEND:20261221T100000Z\r\nSUMMARY:x\r\n${extra}END:VEVENT\r\nEND:VCALENDAR\r\n`;
}
const queries: { user?: Row; shared?: Row | undefined } = {};

(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  user: { findMany: async (a: { where: Row }) => { queries.user = a.where; return [{ id: 'bob', email: 'bob@example.com', displayName: 'Bob', domainId: 'd1' }]; } },
  sharedMailbox: { findMany: async (a: { where: Row }) => { queries.shared = a.where; return [{ id: 'sm1', email: 'team@example.com', displayName: 'Team', domainId: 'd1' }]; } },
  calendar: {
    findMany: async (a: { where: { userId: string; shares?: { some: { granteeId: string } } }; select: { shares: { where: { granteeId: string } } } }) => calendars
      .filter((c) => c.userId === a.where.userId && (!a.where.shares || c.sharedWith.includes(a.where.shares.some.granteeId)))
      .map((c) => ({ id: c.id, shares: c.sharedWith.includes(a.select.shares.where.granteeId) ? [{ id: `s-${c.id}` }] : [] })),
  },
  calendarEvent: {
    findMany: async (a: { where: { calendarId: { in: string[] } } }) => events.filter((e) => a.where.calendarId.in.includes(e['calendarId'] as string)),
  },
};

const { busyForUser, freeBusyDirectory, seriesClass } = await import('./free-busy.js');
const ALICE = { userId: 'alice', domainId: 'd1' };
const window = [day(0), day(23)] as const;

test('lookup: the caller, the own domain\'s address list (users and Shared Mailboxes) and users who shared a calendar', async () => {
  const found = await freeBusyDirectory(ALICE, ['Bob@Example.com', 'team@example.com']);
  assert.deepEqual(found.map((f) => [f.id, f.domainId]), [['bob', 'd1'], ['sm1', 'd1']]);
  const hidden = { NOT: { mailFlowPolicy: { is: { hiddenFromGal: true } } } };
  assert.deepEqual(queries.user, {
    email: { in: ['bob@example.com', 'team@example.com'] },
    active: true,
    OR: [{ id: 'alice' }, { domainId: 'd1', ...hidden }, { calendars: { some: { shares: { some: { granteeId: 'alice' } } } } }],
  });
  assert.deepEqual(queries.shared, { email: { in: ['bob@example.com', 'team@example.com'] }, active: true, domainId: 'd1', ...hidden });
  queries.shared = undefined;
  await freeBusyDirectory({ userId: 'alice' }, ['team@example.com']);
  assert.equal(queries.shared, undefined, 'no domain, no Shared Mailbox lookup');
  assert.deepEqual(await freeBusyDirectory(ALICE, []), []);
});

test('same domain without a share: busy blocks only — no subject, location or flags; CONFIDENTIAL and FREE left out', async () => {
  const r = await busyForUser(ALICE, { id: 'carl', domainId: 'd1' }, ...window);
  assert.deepEqual([r.visible, r.detailed], [true, false]);
  assert.deepEqual(r.slots.map((s) => Object.keys(s).sort().join()), ['end,kind,start', 'end,kind,start']);
  assert.deepEqual(r.slots.map((s) => [s.start.getUTCHours(), s.kind]), [[9, 'busy'], [15, 'oof']]);
  assert.ok(!JSON.stringify(r).includes('Carl'));
});

test('a shared calendar: PUBLIC with details, PRIVATE masked, CONFIDENTIAL and FREE left out; the unshared one busy time only', async () => {
  const r = await busyForUser(ALICE, { id: 'bob', domainId: 'd1' }, ...window);
  assert.deepEqual([r.visible, r.detailed], [true, true]);
  assert.deepEqual(r.slots.map((s) => [s.start.getUTCHours(), s.kind, s.subject, s.location, s.private, s.meeting, s.recurring, s.exception]), [
    [9, 'busy', 'Planning', 'Room 1', false, false, false, false],
    [11, 'busy', undefined, undefined, true, false, false, false],
    [16, 'oof', 'Offsite', 'Room 1', false, true, false, false],
    [18, 'tentative', undefined, undefined, undefined, undefined, undefined, undefined],
  ]);
  for (const secret of ['Salary', 'Clinic', 'Doctor', 'side calendar']) assert.ok(!JSON.stringify(r).includes(secret), secret);
});

test('another domain: nothing without a share (unknown, not free), only the shared calendar with one', async () => {
  assert.deepEqual(await busyForUser(ALICE, { id: 'dave', domainId: 'd2' }, ...window), { visible: false, detailed: false, slots: [] });
  const erin = await busyForUser(ALICE, { id: 'erin', domainId: 'd2' }, ...window);
  assert.deepEqual([erin.visible, erin.detailed, erin.slots.map((s) => s.subject)], [true, true, ['Erin shared']]);
  // a caller without a domain gets no same-domain view
  assert.equal((await busyForUser({ userId: 'alice' }, { id: 'carl', domainId: 'd1' }, ...window)).visible, false);
});

test('the owner sees everything; a Shared Mailbox (no calendars) of the own domain is free, of another domain unknown', async () => {
  const own = await busyForUser({ userId: 'bob', domainId: 'd1' }, { id: 'bob', domainId: 'd1' }, ...window);
  assert.deepEqual(own.slots.map((s) => [s.subject, s.private]),
    [['Planning', false], ['Doctor', false], ['Salary talk', false], ['Offsite', false], ['Bob side calendar', false]]);
  assert.deepEqual(await busyForUser(ALICE, { id: 'sm1', domainId: 'd1' }, ...window), { visible: true, detailed: false, slots: [] });
  assert.deepEqual(await busyForUser(ALICE, { id: 'sm2', domainId: 'd2' }, ...window), { visible: false, detailed: false, slots: [] });
});

test('10.12.1: an event saved before 10.12.0 with an unknown CLASS value is private, although its column says PUBLIC', async () => {
  const r = await busyForUser(ALICE, { id: 'fay', domainId: 'd2' }, ...window);
  assert.equal(r.detailed, true);
  assert.deepEqual(r.slots.map((s) => [s.subject ?? null, s.private]), [
    [null, true], // CLASS;X-P=1:X-SECRET → PRIVATE: masked
    ['Fay public', false],
    ['Fay no class', false],
    ['Fay override only', false], // the unknown class of an override does not touch the series
  ]);
  assert.equal(seriesClass({ classification: 'PUBLIC', icalData: 'CLASS:Public\r\n' }), 'PUBLIC');
  assert.equal(seriesClass({ classification: 'PUBLIC', icalData: 'not a calendar\r\nCLASS:X-Y' }), 'PRIVATE', '10.12.1 review: unparsable with an unknown CLASS → PRIVATE');
  assert.equal(seriesClass({ classification: 'CONFIDENTIAL', icalData: '' }), 'CONFIDENTIAL');
});
