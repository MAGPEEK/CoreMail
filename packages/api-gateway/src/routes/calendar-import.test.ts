/**
 * POST /api/v1/calendar/import: .ics body or mail attachment → events of the target calendar.
 * Express app on an ephemeral loopback port, Prisma faked, object store on a temp directory.
 * Run: node --import tsx --test --test-force-exit src/routes/calendar-import.test.ts  (in packages/api-gateway)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';
import { noProtocolPolicies } from '@coremail/storage/auth/testing';

setTestEnv();
const storeDir = mkdtempSync(join(tmpdir(), 'cm-ics-'));
process.env['OBJECT_STORAGE'] = 'filesystem';
process.env['STORAGE_PATH'] = storeDir;

type Row = Record<string, unknown>;
const events: Row[] = [];
let mailHtml = '';
const policies = noProtocolPolicies() as unknown as Record<string, Record<string, (...a: unknown[]) => unknown>>;
installFakePrisma({
  ...policies,
  calendar: {
    findFirst: () => ({ id: 'cal1' }),
    findUnique: (a) => ({
      cal1: { id: 'cal1', userId: 'alice' },
      calBobRead: { id: 'calBobRead', userId: 'bob' },
      calCarol: { id: 'calCarol', userId: 'carol' },
    } as Record<string, Row>)[String((a as { where: Row }).where['id'])] ?? null,
  },
  // bob shared calBobRead with alice read-only; carol shared nothing
  calendarShare: {
    findUnique: (a) => ((a as { where: { calendarId_granteeId: { calendarId: string } } }).where.calendarId_granteeId.calendarId === 'calBobRead'
      ? { permission: 'READ' } : null),
  },
  calendarEvent: {
    findUnique: (a) => {
      const k = (a as { where: { calendarId_uid: { calendarId: string; uid: string } } }).where.calendarId_uid;
      return events.find((e) => e['calendarId'] === k.calendarId && e['uid'] === k.uid) ?? null;
    },
    create: (a) => {
      const row = { id: `ev${events.length + 1}`, ...(a as { data: Row }).data };
      events.push(row);
      return row;
    },
  },
  // alice's own attachment att1; att2 lives in a mailbox she cannot read (readableMailboxWhere filter)
  attachment: {
    findUnique: () => ({ message: { bodyHtml: mailHtml } }),
    findFirst: (a) => {
      const where = (a as { where: { id: string; message: { folder?: unknown } } }).where;
      if (where.id !== 'att1' || !where.message.folder) return null;
      return { id: 'att1', filename: 'termine.ics', mimeType: 'text/calendar', size: 300, storagePath: 'att/termine.ics' };
    },
  },
});

const express = (await import('express')).default;
const { signAccessToken } = await import('@coremail/core');
const { uploadBuffer } = await import('@coremail/storage');
const { calendarRouter } = await import('./calendar.js');
const { parseCalendarObject } = await import('@coremail/core/calendar');

const token = signAccessToken({ sub: 'alice', email: 'alice@example.com', role: 'USER', domainId: 'd1', sessionId: 's1', mfaVerified: false });

let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/calendar', calendarRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/calendar/import`;
});
after(() => { server.close(); rmSync(storeDir, { recursive: true, force: true }); });

async function post(body: string, type: string, query = ''): Promise<{ status: number; json: any }> {
  const res = await fetch(base + query, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': type },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  return { status: res.status, json: text.startsWith('{') ? JSON.parse(text) : null };
}

const ics = (...vevents: string[]) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:PUBLISH',
  'BEGIN:VTIMEZONE', 'TZID:Europe/Berlin', 'END:VTIMEZONE',
  ...vevents, 'END:VCALENDAR', '',
].join('\r\n');

const SIMPLE = 'BEGIN:VEVENT\r\nUID:simple-1\r\nDTSTART:20270105T090000Z\r\nDTEND:20270105T100000Z\r\nSUMMARY:Einfach\r\nEND:VEVENT';
const SERIES = 'BEGIN:VEVENT\r\nUID:series-1\r\nDTSTART;TZID=Europe/Berlin:20270104T080000\r\nDTEND;TZID=Europe/Berlin:20270104T081500\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nSUMMARY:Jour fixe\r\nEND:VEVENT';
const OVERRIDE = 'BEGIN:VEVENT\r\nUID:series-1\r\nRECURRENCE-ID;TZID=Europe/Berlin:20270111T080000\r\nDTSTART;TZID=Europe/Berlin:20270111T090000\r\nDTEND;TZID=Europe/Berlin:20270111T091500\r\nSUMMARY:Jour fixe (verschoben)\r\nEND:VEVENT';

test('.ics body: simple event + series with its override become two events; a second import skips them', async () => {
  const r = await post(ics(SIMPLE, SERIES, OVERRIDE), 'text/calendar');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { imported: 2, skipped: 0, errors: [] });
  const series = events.find((e) => e['uid'] === 'series-1')!;
  assert.equal(series['rrule'], 'FREQ=WEEKLY;COUNT=4');
  assert.equal(series['recurring'], true);
  assert.equal(series['calendarId'], 'cal1');
  const obj = parseCalendarObject(String(series['icalData']))!;
  assert.equal(obj.main.tzid, 'Europe/Berlin');
  assert.equal(obj.overrides.length, 1, 'override stored with its master');
  assert.doesNotMatch(String(series['icalData']), /METHOD:/, 'stored like a CalDAV object');
  assert.doesNotMatch(String(series['icalData']), /simple-1/);

  const again = await post(ics(SIMPLE), 'text/calendar');
  assert.deepEqual(again.json, { imported: 0, skipped: 1, errors: [] });
  assert.equal(events.length, 2);
});

test('an event without DTSTART is reported, the rest imported', async () => {
  const bad = 'BEGIN:VEVENT\r\nUID:bad-1\r\nSUMMARY:Kaputt\r\nEND:VEVENT';
  const ok = 'BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20270201\r\nSUMMARY:Ohne UID\r\nEND:VEVENT';
  const r = await post(ics(bad, ok), 'text/calendar');
  assert.equal(r.json.imported, 1);
  assert.equal(r.json.errors.length, 1);
  assert.match(r.json.errors[0], /bad-1/);
});

test('attachment: own attachment is imported, a foreign one is 404', async () => {
  await uploadBuffer('att/termine.ics', Buffer.from(ics('BEGIN:VEVENT\r\nUID:mail-1\r\nDTSTART:20270301T090000Z\r\nSUMMARY:Aus Mail\r\nEND:VEVENT')), 'text/calendar');
  const own = await post(JSON.stringify({ attachmentId: 'att1' }), 'application/json');
  assert.equal(own.status, 200);
  assert.equal(own.json.imported, 1);
  const foreign = await post(JSON.stringify({ attachmentId: 'att2' }), 'application/json');
  assert.equal(foreign.status, 404);
});

test('oversized body is 413, not a calendar file is 400', async () => {
  const big = await post(ics(SIMPLE) + 'X'.repeat(2 * 1024 * 1024), 'text/calendar');
  assert.equal(big.status, 413);
  const junk = await post('hello', 'text/calendar');
  assert.equal(junk.status, 400);
});

test('target calendar: a READ share and someone else\'s calendar are refused (403), nothing stored', async () => {
  const before = events.length;
  assert.equal((await post(ics(SIMPLE.replace('simple-1', 'ro-1')), 'text/calendar', '?calendarId=calBobRead')).status, 403);
  assert.equal((await post(ics(SIMPLE.replace('simple-1', 'fo-1')), 'text/calendar', '?calendarId=calCarol')).status, 403);
  assert.equal((await post(JSON.stringify({ attachmentId: 'att1', calendarId: 'calCarol' }), 'application/json')).status, 403);
  assert.equal(events.length, before);
});

test('VTIMEZONE padding referenced by 500 events is refused with 413, nothing stored', async () => {
  const before = events.length;
  const evs = Array.from({ length: 500 }, (_, i) => `BEGIN:VEVENT\r\nUID:pad-${i}\r\nDTSTART;TZID=Europe/Berlin:20270101T090000\r\nEND:VEVENT`);
  const text = ics(...evs).replace('TZID:Europe/Berlin\r\n', `TZID:Europe/Berlin\r\nX-PAD:${'x'.repeat(1_900_000)}\r\n`);
  const r = await post(text, 'text/calendar');
  assert.equal(r.status, 413);
  assert.equal(events.length, before);
});

test('formatted text: X-ALT-DESC of the file; of an invitation taken from its mail, the HTML of the mail', async () => {
  const { eventDescriptionHtml } = await import('@coremail/core/calendar-exceptions');
  const htmlOf = (uid: string) => eventDescriptionHtml(String(events.find((e) => e['uid'] === uid)!['icalData']));
  const file = (uid: string) => ics(`BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:20270401T090000Z\r\nSUMMARY:S\r\nDESCRIPTION:Text\r\nX-ALT-DESC;FMTTYPE=text/html:<b>Text</b>\r\nEND:VEVENT`);
  mailHtml = '<table><tr><td>Einladung</td></tr></table>';
  await post(file('f-1'), 'text/calendar');
  assert.equal(htmlOf('f-1'), '<b>Text</b>');
  const attached = async (text: string) => {
    await uploadBuffer('att/termine.ics', Buffer.from(text), 'text/calendar');
    assert.equal((await post(JSON.stringify({ attachmentId: 'att1' }), 'application/json')).json.imported, 1);
  };
  await attached(file('f-2')); // METHOD:PUBLISH: a file, not the invitation of this mail
  assert.equal(htmlOf('f-2'), '<b>Text</b>');
  await attached(file('f-3').replace('METHOD:PUBLISH', 'METHOD:REQUEST'));
  assert.equal(htmlOf('f-3'), mailHtml);
  mailHtml = '';
  await attached(file('f-4').replace('METHOD:PUBLISH', 'METHOD:REQUEST'));
  assert.equal(htmlOf('f-4'), '<b>Text</b>');
});
