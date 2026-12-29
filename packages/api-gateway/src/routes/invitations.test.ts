/**
 * 12.7.0: GET/POST /mail/messages/:id/invitation (loopback Express app, faked Prisma) and the way
 * back: the queued REPLY updates the organizer's own event.
 * Run: node --import tsx --test --test-force-exit src/routes/invitations.test.ts
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();
type Row = Record<string, unknown>;

const ICS = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:m-1@ex.com', 'SEQUENCE:0', 'DTSTAMP:20260101T090000Z',
  'DTSTART:20270111T100000Z', 'DTEND:20270111T103000Z', 'SUMMARY:Jour fixe', 'LOCATION:Raum 1', 'ORGANIZER:mailto:olga@ex.com',
  'ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@ex.com', 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
const RAW = `From: olga@ex.com\r\nTo: bob@ex.com\r\nSubject: Einladung\r\nMIME-Version: 1.0\r\nContent-Type: text/calendar; method=REQUEST; charset=UTF-8\r\n\r\n${ICS}`;

const users: Record<string, Row> = {
  u1: { id: 'u1', email: 'bob@ex.com', displayName: 'Bob', role: 'USER', active: true, domainId: 'd1' },
  u2: { id: 'u2', email: 'olga@ex.com', displayName: 'Olga', role: 'USER', active: true, domainId: 'd1' },
};
let message: Row = {};
let events: Row[] = [];
let queued: Row[] = [];
let queueDown = false;
let trash: Row | null = { id: 'trash' };
let moveFails = false;
let raw = RAW;
const calendars: Record<string, string> = { c1: 'u1', c2: 'u2' };

installFakePrisma({
  user: { findUnique: (a) => users[String((a as { where: Row }).where['id'])] ?? null },
  message: {
    findFirst: (a) => ((a as { where: Row }).where['id'] === message['id'] ? { ...message, attachments: [], folder: { mailboxId: 'mb1', name: message['folderName'] } } : null),
    findMany: (a) => { const f = (a as { where: Row }).where['folderId']; return f && f !== message['folderId'] ? [] : [{ ...message, modSeq: 1n, folder: { mailboxId: 'mb1' } }]; },
    aggregate: () => ({ _max: { modSeq: null, uid: null } }),
    update: (a) => Object.assign(message, (a as { data: Row }).data),
    updateMany: (a) => { if (moveFails) throw new Error('move failed'); Object.assign(message, (a as { data: Row }).data); return { count: 1 }; },
  },
  folder: { findFirst: () => trash },
  mailbox: { findUnique: () => ({ id: 'mb1', highestModSeq: 1n, uidNext: 1 }), update: () => ({ id: 'mb1', uidNext: 1, highestModSeq: 2n }) },
  calendar: {
    findFirst: (a) => { const u = (a as { where: Row }).where['userId']; const id = Object.keys(calendars).find((c) => calendars[c] === u); return id ? { id } : null; },
  },
  calendarEvent: {
    findFirst: (a) => {
      const w = (a as { where: Row }).where;
      const user = (w['calendar'] as Row | undefined)?.['userId'];
      return events.find((e) => (w['id'] ? e['id'] === w['id'] : calendars[String(e['calendarId'])] === user)) ?? null;
    },
    create: (a) => { const e = { id: `e${events.length + 1}`, updatedAt: new Date(), ...(a as { data: Row }).data }; events.push(e); return e; },
    updateMany: (a) => {
      const q = a as { where: Row; data: Row };
      const e = events.find((x) => x['id'] === q.where['id'] && (x['updatedAt'] as Date).getTime() === (q.where['updatedAt'] as Date).getTime());
      if (!e) return { count: 0 };
      Object.assign(e, q.data, { updatedAt: new Date((e['updatedAt'] as Date).getTime() + 1) });
      return { count: 1 };
    },
    deleteMany: (a) => { const n = events.length; events = events.filter((e) => e['id'] !== (a as { where: Row }).where['id']); return { count: n - events.length }; },
  },
});
(globalThis as Record<string, unknown>)['__outboundQueue'] = { add: async (_n: string, data: Row) => { if (queueDown) throw new Error('down'); queued.push(data); return { id: 'j1' }; } };
(globalThis as Record<string, unknown>)['__objectStore'] = { get: async () => Buffer.from(raw) };
(globalThis as Record<string, unknown>)['__sendRateRedis'] = null;
const redis = new Map<string, string>();
(globalThis as Record<string, unknown>)['__authRedis'] = { get: async (k: string) => redis.get(k) ?? null, setex: async (k: string, _ttl: number, v: string) => { redis.set(k, v); } };

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { processITipInbound, insertCalendarEvent } = await import('@coremail/storage');
const { patchVEvent } = await import('@coremail/core/calendar');
const { eventDescriptionHtml } = await import('@coremail/core/calendar-exceptions');
const { splitIcsObjects } = await import('../lib/ics-import.js');
const { invitationRouter } = await import('./invitations.js');

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/mail', invitationRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/mail/messages`;
});
after(() => server?.close());
beforeEach(() => { message = { id: 'm1', folderId: 'f1', folderName: 'INBOX', flags: [], storagePath: 'raw/m1' }; events = []; queued = []; queueDown = false; raw = RAW; trash = { id: 'trash' }; moveFails = false; });

const token = core.signAccessToken({ sub: 'u1', email: 'bob@ex.com', role: 'USER', domainId: 'd1', sessionId: 's1', mfaVerified: true });
async function call(method: 'GET' | 'POST' | 'DELETE', answer?: string, id = 'm1'): Promise<{ status: number; json: Row }> {
  const r = await fetch(`${base}/${id}/invitation${method === 'DELETE' ? '/event' : ''}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(answer ? { body: JSON.stringify({ answer }) } : {}),
  });
  return { status: r.status, json: await r.json() as Row };
}
const shown = async () => (await call('GET')).json['invitation'] as Row | null;

test('accept, change to maybe, decline: calendar, shown answer and REPLY follow; only accepting moves the mail', async () => {
  assert.deepEqual(await shown(), {
    summary: 'Jour fixe', location: 'Raum 1', start: '2027-01-11T10:00:00.000Z', end: '2027-01-11T10:30:00.000Z', allDay: false, recurring: false,
    organizer: 'olga@ex.com', problem: null, answer: null,
  });
  assert.deepEqual((await call('POST', 'ACCEPTED')).json, { ok: true, answer: 'ACCEPTED', moved: true });
  assert.equal(message['folderId'], 'trash');
  message['folderId'] = 'f1';
  assert.equal(events.length, 1);
  assert.equal(events[0]!['status'], 'CONFIRMED');
  assert.equal((await shown())!['answer'], 'ACCEPTED');
  assert.equal((await call('POST', 'TENTATIVE')).status, 200);
  assert.equal(events[0]!['showAs'], 'TENTATIVE');
  assert.equal((await shown())!['answer'], 'TENTATIVE');
  assert.equal((await call('POST', 'DECLINED')).status, 200);
  assert.equal(events.length, 0);
  assert.equal((await shown())!['answer'], 'DECLINED');
  assert.equal(message['folderId'], 'f1');
  assert.deepEqual(queued.map((q) => [q['from'], q['to']]), Array(3).fill(['bob@ex.com', ['olga@ex.com']]));
  assert.equal((await call('POST', 'ACCEPTED')).status, 200);
  assert.deepEqual(message['flags'], []);
});

test('the REPLY updates the organizer\'s event', async () => {
  await call('POST', 'ACCEPTED');
  const reply = Buffer.from(String(queued[0]!['rawMessage']), 'base64');
  assert.match(reply.toString(), /^Subject: Zugesagt: Jour fixe$/m);
  events = [{
    id: 'org', calendarId: 'c2', uid: 'm-1@ex.com', sequence: 0, organizer: 'olga@ex.com', updatedAt: new Date(), icalData: ICS.replace('METHOD:REQUEST\r\n', ''),
    attendees: [{ email: 'bob@ex.com', partstat: 'NEEDS-ACTION' }],
  }];
  assert.equal(await processITipInbound(reply, { recipientUserId: 'u2', envelopeFrom: 'bob@ex.com', senderAuth: { authenticatedSender: 'bob@ex.com' } }), true);
  assert.equal((events[0]!['attendees'] as Row[])[0]!['partstat'], 'ACCEPTED');
});

test('no invitation: other mail, Junk, own meeting; unknown mail 404; bad answer 400', async () => {
  message['folderName'] = 'Junk';
  assert.equal(await shown(), null);
  assert.equal((await call('POST', 'ACCEPTED')).json['code'], 'NO_INVITATION');
  message['folderName'] = 'INBOX';
  raw = RAW.replace('ORGANIZER:mailto:olga@ex.com', 'ORGANIZER:mailto:bob@ex.com');
  assert.equal(await shown(), null);
  raw = 'From: a@ex.com\r\n\r\nhello';
  assert.equal(await shown(), null);
  assert.equal((await call('GET', undefined, 'zzz')).status, 404);
  assert.equal((await call('POST', 'YES')).status, 400);
  assert.equal(events.length + queued.length, 0);
});

test('an outdated or foreign invitation is shown with its problem and changes nothing', async () => {
  await call('POST', 'ACCEPTED');
  Object.assign(events[0]!, { icalData: String(events[0]!['icalData']).replace('SEQUENCE:0', 'SEQUENCE:1').replaceAll('20270111T10', '20270111T14') });
  const before = JSON.stringify(events);
  assert.equal((await shown())!['problem'], 'outdated');
  assert.equal((await call('POST', 'DECLINED')).json['reason'], 'outdated');
  Object.assign(events[0]!, { organizer: 'other@ex.com' });
  assert.equal((await call('POST', 'DECLINED')).json['reason'], 'other-organizer');
  assert.equal(JSON.stringify(events), before.replace(/"organizer":"[^"]*"/, '"organizer":"other@ex.com"'));
  assert.equal(queued.length, 1);
});

test('a date of a series that is not in the calendar can only be declined; an impossible SEQUENCE is refused', async () => {
  await call('POST', 'ACCEPTED');
  raw = RAW.replace('SUMMARY:', 'RECURRENCE-ID:20270118T100000Z\r\nSUMMARY:');
  assert.equal((await shown())!['problem'], 'single-occurrence');
  assert.equal((await call('POST', 'ACCEPTED')).status, 409);
  assert.equal((await call('POST', 'DECLINED')).status, 200);
  assert.equal((await shown())!['answer'], 'DECLINED');
  assert.equal(events.length, 1);
  assert.equal(queued.length, 2);
  raw = RAW.replace('SEQUENCE:0', 'SEQUENCE:99999999999');
  assert.equal((await call('POST', 'ACCEPTED')).json['reason'], 'invalid');
  assert.equal(events.length, 1);
});

test('a changed date of a series: an older mail with the same times changes only the answer', async () => {
  raw = RAW.replace('SUMMARY:', 'RRULE:FREQ=WEEKLY;COUNT=5\r\nSUMMARY:');
  await call('POST', 'ACCEPTED');
  const one = (room: string, stamp: string) => RAW.replace('SUMMARY:', 'RECURRENCE-ID:20270118T100000Z\r\nSUMMARY:').replaceAll('20270111T10', '20270118T12').replace('Raum 1', room).replace('T090000Z', stamp);
  raw = one('Raum 3', 'T110000Z');
  assert.equal((await call('POST', 'ACCEPTED')).status, 200);
  raw = one('Raum 2', 'T100000Z');
  assert.equal((await call('POST', 'TENTATIVE')).status, 200);
  assert.equal((await shown())!['answer'], 'TENTATIVE');
  assert.match(String(events[0]!['icalData']), /Raum 3/);
  assert.doesNotMatch(String(events[0]!['icalData']), /Raum 2/);
});

test('answering an older mail keeps the attendees of the newer version', async () => {
  await call('POST', 'ACCEPTED');
  Object.assign(events[0]!, { icalData: String(events[0]!['icalData']).replace('SEQUENCE:0', 'SEQUENCE:1').replace('END:VEVENT', 'ATTENDEE;PARTSTAT=ACCEPTED:mailto:carl@ex.com\r\nEND:VEVENT') });
  assert.equal((await call('POST', 'TENTATIVE')).status, 200);
  assert.deepEqual((events[0]!['attendees'] as Row[]).map((a) => [a['email'], a['partstat']]), [['bob@ex.com', 'TENTATIVE'], ['carl@ex.com', 'ACCEPTED']]);
});

test('an invitation imported into the calendar before (without an answer) can be answered', async () => {
  const [obj] = splitIcsObjects(ICS, () => 'x', 1e6) as Array<{ uid: string; icalData: string }>;
  for (const column of ['olga@ex.com', null]) {
    events = [];
    queued = [];
    assert.equal((await insertCalendarEvent({ calendarId: 'c1', uid: obj!.uid, icalData: obj!.icalData })).ok, true);
    assert.equal(events[0]!['organizer'], 'olga@ex.com');
    events[0]!['organizer'] = column;
    const inv = (await shown())!;
    assert.deepEqual([inv['problem'], inv['answer']], [null, null]);
    assert.equal((await call('POST', 'ACCEPTED')).status, 200);
    assert.deepEqual([events.length, queued.length], [1, 1]);
    assert.equal((await shown())!['answer'], 'ACCEPTED');
  }
  // nobody named anywhere: not the organizer's event
  Object.assign(events[0]!, { organizer: null, icalData: String(events[0]!['icalData']).replace(/ORGANIZER.*\r\n/, '') });
  assert.equal((await shown())!['problem'], 'other-organizer');
});

test('queue down: the calendar is written, the user hears that nobody was informed and may answer again', async () => {
  queueDown = true;
  const r = await call('POST', 'ACCEPTED');
  assert.equal(r.status, 503);
  assert.equal(r.json['code'], 'REPLY_NOT_SENT');
  assert.equal(events.length, 1);
  queueDown = false;
  assert.equal((await call('POST', 'ACCEPTED')).status, 200);
  assert.equal(events.length, 1);
  assert.equal(queued.length, 1);
});

test('accepting moves the mail only out of the inbox and only when the reply is queued; a failed move is no error', async () => {
  // from the deleted items: accepted before, the event deleted in the calendar, answered again
  for (const folder of ['Trash', 'Projekte']) {
    message['folderName'] = folder;
    events = [];
    assert.deepEqual((await call('POST', 'ACCEPTED')).json, { ok: true, answer: 'ACCEPTED', moved: false }, folder);
    assert.equal(events.length, 1, folder);
  }
  message['folderName'] = 'INBOX';
  queueDown = true;
  assert.equal((await call('POST', 'ACCEPTED')).status, 503);
  queueDown = false;
  moveFails = true;
  assert.deepEqual((await call('POST', 'ACCEPTED')).json, { ok: true, answer: 'ACCEPTED', moved: false });
  moveFails = false;
  trash = null;
  assert.deepEqual((await call('POST', 'ACCEPTED')).json, { ok: true, answer: 'ACCEPTED', moved: false });
  assert.equal(message['folderId'], 'f1');
  assert.equal(events.length, 1);
});

// three differently built invitations (dummy data): blocks with styles, a table layout, plain paragraphs
const BODIES: Record<string, string> = {
  blocks: '<div style="max-width:1024px"><div style="white-space:nowrap; overflow:hidden">________________</div><div style="font-size:20px; font-weight:700">Besprechung</div>'
    + '<a href="https://meet.example.test/j/1?p=2&amp;c=3" style="font-size:20px">Teilnehmen</a><div style="color:#616161; font-size:12px">Besprechungs-ID: <span style="color:#242424">000 000 000</span></div></div>',
  table: '<table width="100%"><tr><td bgcolor="#eeeeee"><b>Wann</b></td><td>Montag; 10:00, Raum\\1</td></tr></table>',
  paragraphs: '<p>Hallo,<br>bis Montag.</p>',
};
const WIN_ICS = [
  'BEGIN:VCALENDAR', 'METHOD:REQUEST', 'VERSION:2.0', 'BEGIN:VTIMEZONE', 'TZID:W. Europe Standard Time',
  'BEGIN:STANDARD', 'DTSTART:16010101T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=10', 'END:STANDARD',
  'BEGIN:DAYLIGHT', 'DTSTART:16010101T020000', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=3', 'END:DAYLIGHT', 'END:VTIMEZONE',
  'BEGIN:VEVENT', 'ORGANIZER;CN=Olga:mailto:olga@ex.com', 'ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Bob:mailto:bob@ex.com',
  'DESCRIPTION;LANGUAGE=de-DE:Besprechung\\nTeilnehmen', 'UID:040000008200E00074C5B7101A82E00800000000A0B1C2D3E4F5DA01000000000000000010000000AABBCCDDEEFF00112233445566778899',
  'SUMMARY;LANGUAGE=de-DE:Jour fixe', 'DTSTART;TZID=W. Europe Standard Time:20270111T100000', 'DTEND;TZID=W. Europe Standard Time:20270111T103000',
  'DTSTAMP:20260101T090000Z', 'STATUS:CONFIRMED', 'SEQUENCE:0', 'X-MICROSOFT-CDO-BUSYSTATUS:TENTATIVE', 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
const mimeMail = (html: string, ics = WIN_ICS) => [
  'From: olga@ex.com', 'To: bob@ex.com', 'Subject: x', 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary=b', '',
  '--b', 'Content-Type: text/plain; charset=utf-8', '', 'Besprechung', '--b', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(html).toString('base64'),
  '--b', 'Content-Type: text/calendar; charset=utf-8; method=REQUEST', 'Content-Transfer-Encoding: base64', '', Buffer.from(ics).toString('base64'), '--b--', '',
].join('\r\n');
const storedHtml = () => eventDescriptionHtml(String(events[0]!['icalData']));

test('an invitation of a groupware server: in the calendar at the right time with the formatted text of its mail, also after the event was deleted and answered again', async () => {
  for (const [name, html] of Object.entries(BODIES)) {
    events = [];
    raw = mimeMail(html);
    for (const answer of ['ACCEPTED', 'TENTATIVE', 'ACCEPTED']) {
      message['folderId'] = 'f1';
      assert.equal((await call('POST', answer)).status, 200, name);
      assert.equal((events[0]!['dtStart'] as Date).toISOString(), '2027-01-11T09:00:00.000Z');
      assert.equal(events[0]!['description'], 'Besprechung\nTeilnehmen');
      assert.equal(storedHtml()?.trim(), html, name);
      if (answer === 'ACCEPTED') events = [];
    }
  }
  raw = mimeMail(BODIES['blocks']!, WIN_ICS.replace('SEQUENCE:0', 'SEQUENCE:1'));
  assert.equal((await call('POST', 'ACCEPTED')).status, 200);
  assert.equal(events[0]!['sequence'], 1);
});

test('answering again adds the formatted text to an older event, never over an edited text; an update brings its own', async () => {
  raw = mimeMail(BODIES['blocks']!);
  await call('POST', 'ACCEPTED');
  const bare = patchVEvent(String(events[0]!['icalData']), { descriptionHtml: null })!;
  events[0]!['icalData'] = bare;
  await call('POST', 'TENTATIVE');
  assert.equal(storedHtml()?.trim(), BODIES['blocks']);
  events[0]!['icalData'] = patchVEvent(bare, { description: 'Meine Notiz' })!;
  await call('POST', 'ACCEPTED');
  assert.equal(storedHtml(), null);
  raw = mimeMail(BODIES['table']!, WIN_ICS.replace('SEQUENCE:0', 'SEQUENCE:1').replace('Besprechung\\n', 'Neu\\n'));
  await call('POST', 'ACCEPTED');
  assert.equal(storedHtml()?.trim(), BODIES['table']);
});

test('a changed date of a series gets the formatted text of its own mail; the series keeps its text', async () => {
  const series = WIN_ICS.replace('SUMMARY;', 'RRULE:FREQ=WEEKLY;COUNT=5\r\nSUMMARY;');
  raw = mimeMail(BODIES['blocks']!, series);
  await call('POST', 'ACCEPTED');
  raw = mimeMail(BODIES['table']!, WIN_ICS.replace('SUMMARY;', 'RECURRENCE-ID;TZID=W. Europe Standard Time:20270118T100000\r\nSUMMARY;').replaceAll('Time:20270111T1', 'Time:20270118T1').replace('Besprechung\\n', 'Raum\\n'));
  assert.equal((await call('POST', 'ACCEPTED')).status, 200);
  assert.equal(storedHtml()?.trim(), BODIES['blocks']);
  assert.equal(eventDescriptionHtml(String(events[0]!['icalData']), new Date('2027-01-18T09:00:00Z'))?.trim(), BODIES['table']);
});

test('no HTML in the mail: the one of the request; too long: pictures first, then plain text only', async () => {
  raw = RAW.replace('SUMMARY:', 'DESCRIPTION:fett\r\nX-ALT-DESC;FMTTYPE=text/html:<b>fett\\; ja</b>\r\nSUMMARY:');
  await call('POST', 'ACCEPTED');
  assert.equal(storedHtml(), '<b>fett; ja</b>');
  for (const [html, kept] of [[`<p>a</p><img src="data:image/png;base64,${'A'.repeat(300_000)}">`, '<p>a</p><img >'], [`<p>${'x'.repeat(300_000)}</p>`, null]] as const) {
    events = [];
    raw = mimeMail(html);
    assert.equal((await call('POST', 'ACCEPTED')).status, 200);
    assert.equal(storedHtml()?.trim() ?? null, kept);
  }
});

test('an invitation without a text of its own gets none from the mail: the user could not remove it', async () => {
  for (const ics of [WIN_ICS.replace('Besprechung\\nTeilnehmen', ''), WIN_ICS.replace('Besprechung\\nTeilnehmen', ' \\n'), WIN_ICS.replace(/DESCRIPTION[^\r]*/, 'X-ALT-DESC;FMTTYPE=text/html:<b>x</b>')]) {
    assert.notEqual(ics, WIN_ICS);
    events = [];
    raw = mimeMail(BODIES['blocks']!, ics);
    assert.equal((await call('POST', 'ACCEPTED')).status, 200);
    assert.equal(storedHtml(), null);
  }
});

test('after an authenticated cancellation the old invitation is refused, a new one is not', async () => {
  const cancel = Buffer.from(RAW.replaceAll('method=REQUEST', 'method=CANCEL').replace('METHOD:REQUEST', 'METHOD:CANCEL').replace('SEQUENCE:0', 'SEQUENCE:1'));
  await call('POST', 'ACCEPTED');
  assert.equal(await processITipInbound(cancel, { recipientUserId: 'u1', envelopeFrom: 'olga@ex.com', senderAuth: { authenticatedSender: 'olga@ex.com' } }), true);
  assert.equal(events.length, 0);
  message['folderId'] = 'f1';
  assert.equal((await shown())!['problem'], 'outdated');
  assert.equal((await call('POST', 'ACCEPTED')).json['reason'], 'outdated');
  assert.equal(events.length, 0);
  raw = RAW.replace('SEQUENCE:0', 'SEQUENCE:2');
  assert.equal((await call('POST', 'ACCEPTED')).status, 200);
  assert.equal(events.length, 1);
  redis.clear();
});

test('a cancellation mail: shown as cancelled, no answer; its button removes the event without a reply', async () => {
  const cancel = (seq: number) => RAW.replaceAll('method=REQUEST', 'method=CANCEL').replace('METHOD:REQUEST', 'METHOD:CANCEL').replace('SEQUENCE:0', `SEQUENCE:${seq}`).replace('T090000Z', 'T100000Z').replace('SUMMARY:', 'STATUS:CANCELLED\r\nSUMMARY:');
  await call('POST', 'ACCEPTED');
  raw = cancel(1);
  const inv = (await shown())!;
  assert.deepEqual([inv['summary'], inv['cancelled'], inv['inCalendar'], inv['problem'], inv['answer']], ['Jour fixe', true, true, null, null]);
  assert.equal((await call('POST', 'ACCEPTED')).json['code'], 'NO_INVITATION');
  assert.equal((await call('DELETE')).status, 200);
  assert.equal(events.length, 0);
  assert.equal((await shown())!['inCalendar'], false);
  assert.equal(queued.length, 1);
  // the calendar holds a newer version, or a meeting of someone else with this UID
  raw = RAW.replace('SEQUENCE:0', 'SEQUENCE:2');
  await call('POST', 'ACCEPTED');
  raw = cancel(1);
  assert.equal((await shown())!['problem'], 'outdated');
  assert.equal((await call('DELETE')).json['reason'], 'outdated');
  events[0]!['organizer'] = 'other@ex.com';
  assert.equal((await shown())!['inCalendar'], false);
  assert.equal((await call('DELETE')).status, 200);
  assert.equal(events.length, 1);
  raw = RAW;
  assert.equal((await call('DELETE')).json['code'], 'NO_CANCELLATION');
  raw = cancel(3).replace('ORGANIZER:mailto:olga@ex.com', 'ORGANIZER:mailto:bob@ex.com');
  assert.equal(await shown(), null);
});

test('12.8.0: an update of the organizer keeps what the invitee marked: private, categories, a private date', async () => {
  const { setCategories, storeInvitationAnswer, loadInvitation } = { ...await import('@coremail/storage'), ...await import('@coremail/storage/calendar') };
  const { upsertOccurrence } = await import('@coremail/core/calendar-exceptions');
  const { parseCalendarObject } = await import('@coremail/core/calendar');
  await call('POST', 'ACCEPTED');
  const mark = (e: Row) => Object.assign(e, { classification: 'PRIVATE', icalData: setCategories(patchVEvent(String(e['icalData']), { classification: 'PRIVATE' })!, ['Kunde']) });
  mark(events[0]!);
  raw = RAW.replace('SEQUENCE:0', 'SEQUENCE:1').replace('T100000Z', 'T110000Z').replace('T103000Z', 'T113000Z').replace('SUMMARY:', 'CATEGORIES:Olga\r\nSUMMARY:');
  assert.equal((await call('POST', 'ACCEPTED')).status, 200);
  assert.deepEqual([events[0]!['classification'], events[0]!['categories'], (events[0]!['dtStart'] as Date).toISOString()], ['PRIVATE', ['Kunde'], '2027-01-11T11:00:00.000Z']);
  // one date of a series, marked private; the organizer moves it
  events = [];
  raw = RAW.replace('SUMMARY:', 'RRULE:FREQ=WEEKLY;COUNT=3\r\nSUMMARY:');
  await call('POST', 'ACCEPTED');
  const at = new Date('2027-01-18T10:00:00Z');
  events[0]!['icalData'] = upsertOccurrence(String(events[0]!['icalData']), at, { classification: 'PRIVATE' });
  raw = RAW.replace('SEQUENCE:0', 'SEQUENCE:1').replace('DTSTART:20270111T100000Z', 'RECURRENCE-ID:20270118T100000Z\r\nDTSTART:20270118T110000Z').replace('DTEND:20270111T103000Z', 'DTEND:20270118T113000Z');
  assert.equal((await storeInvitationAnswer((await loadInvitation('u1', Buffer.from(raw)))!, 'ACCEPTED')).ok, true);
  const [moved] = parseCalendarObject(String(events[0]!['icalData']))!.overrides;
  assert.deepEqual([moved!.start.toISOString(), moved!.classification], ['2027-01-18T11:00:00.000Z', 'PRIVATE']);
});

test('12.8.0: a forwarded copy of an event (.ics) offers no answer', async () => {
  const { eventCopyIcs } = await import('@coremail/core/calendar-exceptions');
  raw = RAW.replace(ICS, eventCopyIcs(ICS)!).replaceAll('; method=REQUEST', '');
  assert.match(raw, /METHOD:PUBLISH/);
  assert.equal(await shown(), null);
});
