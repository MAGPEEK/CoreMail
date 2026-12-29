/** 12.7.1: a cancellation of the organizer on the invitee's side. Run: npm test (storage) */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

type Row = Record<string, unknown>;
let event: Row | null = null;
let beforeWrite: (() => void) | null = null;
const current = (where: Row) => {
  const hook = beforeWrite; beforeWrite = null; hook?.();
  return !!event && where['id'] === event['id'] && (where['updatedAt'] as Date).getTime() === (event['updatedAt'] as Date).getTime();
};
const db: Row = {
  $on: () => undefined,
  $transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  user: { findUnique: async () => ({ email: 'Me@example.test', displayName: 'Me' }) },
  emailAlias: { findMany: async () => [{ address: 'alias@example.test' }] },
  calendar: { findMany: async () => [] },
  calendarShare: { findMany: async () => [] },
  davTombstone: { createMany: async () => ({ count: 1 }), deleteMany: async () => ({ count: 0 }) },
  calendarEvent: {
    findFirst: async ({ where }: { where: Row }) => (event && (where['id'] === event['id'] || where['uid'] === event['uid']) ? structuredClone(event) : null),
    deleteMany: async ({ where }: { where: Row }) => { if (!current(where)) return { count: 0 }; event = null; return { count: 1 }; },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => { if (!current(where)) return { count: 0 }; Object.assign(event!, data, { updatedAt: new Date(99) }); return { count: 1 }; },
  },
};
(globalThis as Row)['__prisma'] = db;
const redis = new Map<string, string>();
let redisDown = false;
const reachable = () => { if (redisDown) throw new Error('down'); };
(globalThis as Row)['__authRedis'] = {
  get: async (k: string) => { reachable(); return redis.get(k) ?? null; },
  setex: async (k: string, ttl: number, v: string) => { reachable(); assert.equal(ttl, 90 * 86_400); redis.set(k, v); },
};

const { processITipInbound } = await import('../itip-inbound.js');
const { calendarObjectForInvitee, findITipRequest } = await import('../itip-reply.js');
const { loadInvitation } = await import('./invitation-response.js');
const { eventOverlapsRange } = await import('@coremail/core/recurrence');

const UID = '040000008200E00074C5B7101A82E00800000000A0B1C2D3E4F5DA01000000000000000010000000AABBCCDDEEFF00112233445566778899';
const ORG = 'olga@ext.test';
interface Opts { method?: string; seq?: number; stamp?: string; rid?: string; ridParams?: string; rrule?: string; organizer?: string; from?: string; uid?: string; attendee?: string | null; fromLine?: string; more?: string[]; start?: boolean }
function mail(o: Opts = {}): Buffer {
  const method = o.method ?? 'CANCEL';
  const vevent = [
    'BEGIN:VEVENT', `UID:${o.uid ?? UID}`, `DTSTAMP:${o.stamp ?? '20270102T090000Z'}`, `SEQUENCE:${o.seq ?? 1}`,
    ...(o.start === false ? [] : ['DTSTART;TZID=W. Europe Standard Time:20270111T100000', 'DTEND;TZID=W. Europe Standard Time:20270111T103000']),
    ...(o.rrule ? [`RRULE:${o.rrule}`] : []), ...(o.rid ? [`RECURRENCE-ID${o.ridParams ?? ';TZID=W. Europe Standard Time'}:${o.rid}`] : []),
    'SUMMARY:Abgesagt: Jour fixe', `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    `ORGANIZER;CN=Olga:mailto:${o.organizer ?? ORG}`, ...(o.attendee === null ? [] : [`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${o.attendee ?? 'me@example.test'}`]), 'END:VEVENT',
  ];
  return Buffer.from([`From: ${o.fromLine ?? `"Olga" <${o.from ?? ORG}>`}`, 'To: me@example.test', 'Subject: x', 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary=b', '',
    '--b', 'Content-Type: text/html; charset=utf-8', '', '<p>x</p>',
    '--b', `Content-Type: text/calendar; charset=utf-8; method=${method}`, 'Content-Transfer-Encoding: base64', '',
    Buffer.from(['BEGIN:VCALENDAR', 'VERSION:2.0', `METHOD:${method}`, ...vevent, ...(o.more ?? []), 'END:VCALENDAR', ''].join('\r\n')).toString('base64'), '--b--', ''].join('\r\n'));
}
const OK = { envelopeFrom: 'bounce@mailer.test', recipientUserId: 'u1', senderAuth: { verifiedDomains: ['ext.test'] } };

function put(o: Opts = {}): void {
  const req = findITipRequest(mail({ method: 'REQUEST', seq: 0, stamp: '20270101T090000Z', ...o }))!;
  event = { id: 'e1', calendarId: 'c1', uid: UID, organizer: ORG, sequence: req.event.sequence ?? 0, classification: 'PUBLIC', status: 'CONFIRMED',
    icalData: calendarObjectForInvitee(req, 'me@example.test', 'ACCEPTED'), updatedAt: new Date(1) };
}
const held = (day: string) => {
  const at = new Date(`${day}T09:00:00Z`);
  return eventOverlapsRange({ dtStart: new Date('2027-01-11T09:00:00Z'), dtEnd: new Date('2027-01-11T09:30:00Z'), allDay: false, recurring: true, rrule: 'x', icalData: String(event!['icalData']) }, at, new Date(at.getTime() + 60_000));
};
beforeEach(() => { beforeWrite = null; redisDown = false; redis.clear(); put(); });

test('the organizer cancels: the event goes, whatever the envelope sender; the same SEQUENCE is enough', async () => {
  for (const o of [{}, { seq: 0 }, { start: false }, { attendee: 'ALIAS@example.test' }] as Opts[]) {
    put();
    assert.equal(await processITipInbound(mail(o), OK), true, JSON.stringify(o));
    assert.equal(event, null);
  }
  put();
  assert.equal(await processITipInbound(mail(), { ...OK, envelopeFrom: ORG, senderAuth: { authenticatedSender: ORG } }), true, 'a local organizer');
});

test('nothing changes for a forged, foreign, old, unclear or junk cancellation', async () => {
  const cases: Array<[string, Opts, object?]> = [
    ['not authenticated', {}, { senderAuth: null }],
    ['authenticated for another domain', {}, { senderAuth: { verifiedDomains: ['evil.test'] } }],
    ['From is not the organizer', { from: 'assistant@ext.test' }],
    ['another organizer', { organizer: 'eve@ext.test', from: 'eve@ext.test' }],
    ['older SEQUENCE', { seq: 0, stamp: '20261231T090000Z' }],
    ['another UID', { uid: UID.toLowerCase() }],
    ['the recipient is not named', { attendee: 'someone@else.test' }],
    ['nobody is named', { attendee: null }],
    ...[
      `"Olga <${ORG}>" <eve@ext.test>`, `(<${ORG}>) eve@ext.test`, `<${ORG}>, <eve@ext.test>`, `<eve@ext.test> <${ORG}>`, `<${ORG}> eve@ext.test`,
      `${ORG}\rFrom: eve@ext.test`, `eve@ext.test, ${ORG}`, `${ORG}\r\nFrom: eve@ext.test`, `eve@ext.test\r\nfrom : ${ORG}`, `Team: ${ORG};`, '',
    ].map((fromLine): [string, Opts] => [`From: ${fromLine}`, { fromLine }]),
    ['Junk', {}, { junk: true }],
    ['shared mailbox', {}, { recipientUserId: null }],
    ['two meetings in one mail', { more: ['BEGIN:VEVENT', 'UID:other', `ORGANIZER:mailto:${ORG}`, 'END:VEVENT'] }],
    ['two organizers', { more: ['BEGIN:VEVENT', `UID:${UID}`, 'ORGANIZER:mailto:eve@ext.test', 'END:VEVENT'] }],
    ['a date of something that is no series', { rid: '20270111T100000' }],
  ];
  for (const [name, o, ctx] of cases) {
    put();
    assert.equal(await processITipInbound(mail(o), { ...OK, ...ctx }), false, name);
    assert.ok(event, name);
  }
  put({ seq: 3 });
  assert.equal(await processITipInbound(mail({ seq: 2 }), OK), false, 'the calendar holds a newer version');
  assert.ok(event);
});

test('the usual ways to write one sender are understood', async () => {
  for (const fromLine of [ORG, `<${ORG}>`, `Olga <OLGA@ext.test>`, `"Muster, Olga \\"O\\" <x>" <${ORG}>`, `"${ORG}"\r\n <${ORG}>`, `${ORG} <${ORG}>`, `=?utf-8?Q?Olga?= <${ORG}> (Büro)`, `${ORG} (Olga, Büro)`]) {
    put();
    assert.equal(await processITipInbound(mail({ fromLine }), OK), true, fromLine);
  }
});

test('an old invitation cannot bring a cancelled meeting back; a newer one can', async () => {
  const problem = async (o: Opts, user = 'u1') => (await loadInvitation(user, mail({ method: 'REQUEST', stamp: '20270101T090000Z', seq: 0, ...o })))!.problem;
  event = null; // the invitation was never answered
  assert.equal(await problem({}), null);
  assert.equal(await processITipInbound(mail({ seq: 1 }), OK), false);
  assert.equal(await problem({}), 'outdated');
  assert.equal(await problem({ seq: 1 }), 'outdated', 'the same SEQUENCE, but older');
  assert.equal(await problem({ seq: 1, stamp: '20270102T090001Z' }), null);
  assert.equal(await problem({ seq: 2 }), null);
  assert.equal(await problem({}, 'u2'), null, 'another user');
  assert.equal(await problem({ uid: 'other' }), null);
  // an older cancellation arriving late does not lower it, one of somebody else who knows the UID does not count
  await processITipInbound(mail({ seq: 0, stamp: '20270101T080000Z' }), OK);
  assert.equal(await problem({}), 'outdated');
  assert.equal(await problem({ organizer: 'eve@ext.test' }), null);

  redisDown = true;
  assert.equal(await problem({}), null, 'not readable: as before');
  put();
  assert.equal(await processITipInbound(mail(), OK), true, 'the calendar is still updated');
});

test('nothing is remembered of an unauthenticated or junk cancellation, or of single dates', async () => {
  event = null;
  await processITipInbound(mail(), { ...OK, senderAuth: null });
  await processITipInbound(mail(), { ...OK, junk: true });
  await processITipInbound(mail({ attendee: null }), OK);
  await processITipInbound(mail({ rid: '20270118T100000' }), OK);
  assert.equal(redis.size, 0);
});

test('never the own meeting, also when it was organized through an alias', async () => {
  for (const own of ['me@example.test', 'alias@example.test']) {
    put(); event!['organizer'] = own;
    assert.equal(await processITipInbound(mail({ organizer: own, from: own }), { ...OK, senderAuth: { authenticatedSender: own } }), false);
    assert.ok(event);
  }
});

test('one date of a series: only that one; all the named dates or none; a rest of the series is refused', async () => {
  const rrule = 'FREQ=WEEKLY;COUNT=5';
  put({ rrule });
  assert.equal(await processITipInbound(mail({ rid: '20270118T100000' }), OK), true);
  assert.deepEqual(['2027-01-11', '2027-01-18', '2027-01-25'].map(held), [true, false, true]);
  assert.equal(await processITipInbound(mail({ rid: '20270118T100000' }), OK), false, 'already gone');
  assert.equal(await processITipInbound(mail({ rid: '20270119T100000' }), OK), false, 'no date of the series');
  assert.equal(await processITipInbound(mail({ rid: '20270125T100000', ridParams: ';RANGE=THISANDFUTURE;TZID=W. Europe Standard Time' }), OK), false);
  assert.equal(held('2027-01-25'), true);
  const second = ['BEGIN:VEVENT', `UID:${UID}`, 'DTSTAMP:20270102T090000Z', 'SEQUENCE:1', 'RECURRENCE-ID:20270201T090000Z', `ORGANIZER:mailto:${ORG}`, 'END:VEVENT'];
  assert.equal(await processITipInbound(mail({ rid: '20270125T100000', more: second }), OK), true);
  assert.deepEqual(['2027-01-25', '2027-02-01', '2027-02-08'].map(held), [false, false, true]);
  assert.equal(await processITipInbound(mail({ rrule }), OK), true, 'the series');
  assert.equal(event, null);
});

test('only one date is in the calendar: its cancellation and the one of the series remove it, another date does not', async () => {
  const one: Opts = { rid: '20270118T100000' };
  put(one);
  assert.equal(await processITipInbound(mail({ rid: '20270125T100000' }), OK), false);
  assert.equal(await processITipInbound(mail(one), OK), true);
  put(one);
  assert.equal(await processITipInbound(mail({ rrule: 'FREQ=WEEKLY;COUNT=5' }), OK), true);
});

test('a change in between is read again: a newer version then stays', async () => {
  beforeWrite = () => { event!['updatedAt'] = new Date(2); };
  assert.equal(await processITipInbound(mail(), OK), true);
  put();
  beforeWrite = () => { event!['updatedAt'] = new Date(3); event!['sequence'] = 7; };
  assert.equal(await processITipInbound(mail(), OK), false);
  assert.ok(event);
});

test('a crafted cancellation costs no time', async () => {
  const dates = Array.from({ length: 30_000 }, (_, i) => `20270101T${String(i % 240000).padStart(6, '0')}`).join(',');
  const t0 = performance.now();
  await processITipInbound(mail({ more: ['BEGIN:VEVENT', `UID:${UID}`, `EXDATE;TZID=W. Europe Standard Time:${dates}`, 'END:VEVENT'] }), OK);
  await processITipInbound(mail({ rid: '20270118T100000', more: Array.from({ length: 300 }, () => ['BEGIN:VEVENT', `UID:${UID}`, 'RECURRENCE-ID:20270125T090000Z', `ORGANIZER:mailto:${ORG}`, 'END:VEVENT']).flat() }), OK);
  assert.ok(performance.now() - t0 < 2000);
  assert.ok(event);
});

test('a crafted From: or many calendar parts cost no time', async () => {
  const fold = (s: string) => s.replace(/(.{900})/gs, '$1\r\n ');
  const t0 = performance.now();
  for (const unit of ['<', '"', '(', '"\\', 'a@', ' ', '<a@b>', '()', 'a"b"']) {
    assert.equal(await processITipInbound(mail({ fromLine: fold(unit.repeat(200_000 / unit.length)) }), { ...OK, senderAuth: null }), false);
    assert.equal(await processITipInbound(mail({ fromLine: fold(unit.repeat(200_000 / unit.length)) }), OK), false);
  }
  assert.ok(performance.now() - t0 < 2000, `${performance.now() - t0} ms`);
  const part = `--b\r\nContent-Type: text/calendar\r\n\r\nBEGIN:VCALENDAR\r\nMETHOD:CANCEL\r\n${'X:1\r\n'.repeat(80_000)}END:VCALENDAR\r\n`;
  const { extractCalendarParts } = await import('../itip-inbound.js');
  const many = `Content-Type: multipart/mixed; boundary=b\r\n\r\n${part.repeat(60)}--b--`;
  assert.equal(extractCalendarParts(many).length, 2, 'at most 1 MB in all');
  assert.equal(extractCalendarParts(`Content-Type: multipart/mixed; boundary=b\r\n\r\n${'--b\r\nContent-Type: text/calendar\r\n\r\nx\r\n'.repeat(60)}--b--`).length, 10);
});

test('a Redis that never answers does not hold up the delivery', async () => {
  const held = (globalThis as Row)['__authRedis'];
  (globalThis as Row)['__authRedis'] = { get: () => new Promise(() => undefined), setex: () => new Promise(() => undefined) };
  try {
    const started = Date.now();
    assert.equal(await processITipInbound(mail(), OK), true);
    assert.ok(Date.now() - started < 8_000);
  } finally {
    (globalThis as Row)['__authRedis'] = held;
  }
});
