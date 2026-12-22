/**
 * 10.15.1: concurrent iTIP REPLYs to the same event must not wipe each other's
 * PARTSTAT (optimistic concurrency on CalendarEvent.updatedAt).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

type Row = Record<string, unknown>;
const ICAL = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', 'UID:ev1', 'SEQUENCE:0',
  'DTSTAMP:20261201T100000Z', 'DTSTART:20270105T100000Z', 'DTEND:20270105T110000Z', 'SUMMARY:Meeting',
  'ORGANIZER:mailto:bob@example.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:carol@ext.example',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:dave@ext.example',
  'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');

let event: Row;
let clock = 0;
const tick = () => new Promise((r) => setImmediate(r));
(globalThis as unknown as { __prisma: unknown }).__prisma = {
  $on: () => undefined,
  $transaction: async (fn: (tx: unknown) => unknown) => fn((globalThis as unknown as { __prisma: unknown }).__prisma),
  user: { findUnique: async () => ({ email: 'bob@example.com' }) },
  emailAlias: { findMany: async () => [] },
  calendar: { findMany: async () => [] },
  calendarShare: { findMany: async () => [] },
  calendarEvent: {
    // yields before returning the snapshot: concurrent REPLYs read the same row
    findFirst: async () => { const snap = structuredClone(event); await tick(); return snap; },
    update: async ({ data }: { data: Row }) => { await tick(); Object.assign(event, data, { updatedAt: new Date(++clock) }); return event; },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      await tick();
      if (where['id'] !== event['id'] || (where['updatedAt'] as Date).getTime() !== (event['updatedAt'] as Date).getTime()) return { count: 0 };
      Object.assign(event, data, { updatedAt: new Date(++clock) });
      return { count: 1 };
    },
  },
};

const { processITipInbound } = await import('./itip-inbound.js');

function reply(attendee: string, partstat: string, sequence = 0): Buffer {
  return Buffer.from([
    `From: ${attendee}`, 'To: bob@example.com', 'Subject: Reply', 'MIME-Version: 1.0',
    'Content-Type: text/calendar; method=REPLY; charset=utf-8', '',
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REPLY', 'BEGIN:VEVENT', 'UID:ev1', `SEQUENCE:${sequence}`,
    'DTSTAMP:20261202T100000Z', 'ORGANIZER:mailto:bob@example.com',
    `ATTENDEE;PARTSTAT=${partstat}:mailto:${attendee}`, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'));
}
const ctx = (attendee: string) => ({ envelopeFrom: attendee, recipientUserId: 'u1', senderAuth: { verifiedDomains: ['ext.example'] } });

test('10.15.1: two attendee REPLYs processed concurrently both keep their PARTSTAT', async () => {
  clock = 0;
  event = {
    id: 'e1', calendarId: 'c1', sequence: 0, organizer: 'mailto:bob@example.com', icalData: ICAL, updatedAt: new Date(0),
    attendees: [{ email: 'carol@ext.example', partstat: 'NEEDS-ACTION' }, { email: 'dave@ext.example', partstat: 'NEEDS-ACTION' }],
  };
  const results = await Promise.all([
    processITipInbound(reply('carol@ext.example', 'ACCEPTED'), ctx('carol@ext.example')),
    processITipInbound(reply('dave@ext.example', 'DECLINED'), ctx('dave@ext.example')),
  ]);
  assert.deepEqual(results, [true, true]);
  const partstats = (event['attendees'] as Row[]).map((a) => a['partstat']);
  assert.deepEqual(partstats, ['ACCEPTED', 'DECLINED']);
  assert.match(event['icalData'] as string, /PARTSTAT=ACCEPTED:mailto:carol@ext\.example/);
  assert.match(event['icalData'] as string, /PARTSTAT=DECLINED:mailto:dave@ext\.example/);
});

test('10.25: a REPLY keeps the row SEQUENCE the webmail raised above the object, and the row show-as/status', async () => {
  clock = 0;
  event = {
    id: 'e1', calendarId: 'c1', sequence: 2, organizer: 'mailto:bob@example.com', icalData: ICAL, updatedAt: new Date(0),
    attendees: [{ email: 'carol@ext.example', partstat: 'NEEDS-ACTION' }, { email: 'dave@ext.example', partstat: 'NEEDS-ACTION' }],
    showAs: 'TENTATIVE', status: 'TENTATIVE', classification: 'PRIVATE', recurring: false, summary: 'Meeting',
  };
  assert.equal(await processITipInbound(reply('carol@ext.example', 'ACCEPTED', 2), ctx('carol@ext.example')), true);
  assert.equal(event['sequence'], 2);
  assert.equal(event['showAs'], 'TENTATIVE');
  assert.equal(event['status'], 'TENTATIVE');
  assert.equal(event['classification'], 'PRIVATE');
  assert.match(event['icalData'] as string, /PARTSTAT=ACCEPTED:mailto:carol@ext\.example/);
});

test('10.24.11: a REPLY changes only the attendees and the object of a row — also when the object lacks columns or a DTSTART', async () => {
  const bare = ICAL.replace(/ORGANIZER[^\r]*\r\n/, '');
  for (const icalData of [bare, bare.replace(/DTSTART[^\r]*\r\n/, '')]) {
    clock = 0;
    event = {
      id: 'e1', calendarId: 'c1', sequence: 0, organizer: 'bob@example.com', icalData, updatedAt: new Date(0),
      attendees: [{ email: 'carol@ext.example', partstat: 'NEEDS-ACTION' }, { email: 'dave@ext.example', partstat: 'NEEDS-ACTION' }],
      summary: 'Row title', description: 'Row text', location: 'Row room', dtStart: new Date(1), dtEnd: new Date(2), allDay: true,
      recurring: true, rrule: null, classification: 'PRIVATE', showAs: 'OOF', status: 'TENTATIVE',
    };
    const but = () => Object.fromEntries(Object.entries(event).filter(([k]) => !['icalData', 'attendees', 'updatedAt'].includes(k)));
    const kept = structuredClone(but());
    assert.equal(await processITipInbound(reply('carol@ext.example', 'ACCEPTED'), ctx('carol@ext.example')), true);
    assert.deepEqual(but(), kept);
    assert.equal((event['attendees'] as Row[])[0]!['partstat'], 'ACCEPTED');
  }
});
