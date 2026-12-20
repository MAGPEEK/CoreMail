/**
 * 10.11 calendar (online mode): the owner's calendars as folders, events as
 * IPM.Appointment rows and messages (MS-OXOCAL), exceptions as hidden
 * embedded-message attachments (10.12: calendars of other users: shared-calendars.test.ts).
 * Write side: appointments saved into their events (patched, never rebuilt),
 * the property bag, recurrence BLOB and exception changes, delete / move /
 * copy, calendar folders, refusals.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { Ec, RopId } from '../codes.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import {
  rop, ropInput, ropOutput, decodeLogon, decodeQueryRows, decodeOpenMessage, decodeOpenEmbeddedMessage, decodeReadRecipients, readRow, responseHead, Writer, TAG, type Reader,
} from '../../testing/mapi-client.js';
import { parseCalendarObject } from '@coremail/core/calendar';
import { PropType, Tag, tag } from '../../props/tags.js';
import { toFileTime } from '../../props/values.js';
import { calendarFolderCounter, folderCounterForRow, makeId } from '../../ids.js';
import { cleanGlobalObjectId } from '../../calendar/goid.js';
import { decodeAppointmentRecur, encodeAppointmentRecur } from '../../calendar/recurrence-blob.js';
import { encodeTimeZoneDefinition, zoneRule } from '../../calendar/timezone.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const NOW = new Date('2026-03-01T00:00:00Z');
const CALENDAR = makeId(11n);
const PSETID_APPOINTMENT = Buffer.from('0220060000000000c000000000000046', 'hex');
const PSETID_MEETING = Buffer.from('90dad86e0b451b1098da00aa003f1305', 'hex');
const PSETID_COMMON = Buffer.from('0820060000000000c000000000000046', 'hex');
const PS_PUBLIC_STRINGS = Buffer.from('2903020000000000c000000000000046', 'hex');

const ical = (...events: string[][]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...events.flatMap((e) => ['BEGIN:VEVENT', 'DTSTAMP:20260101T000000Z', ...e, 'END:VEVENT']), 'END:VCALENDAR', ''].join('\r\n');

const REVIEW = ical([
  'UID:single-1@example.test',
  'DTSTART;TZID=Europe/Berlin:20260310T100000', 'DTEND;TZID=Europe/Berlin:20260310T113000',
  'SUMMARY:Review', 'DESCRIPTION:Agenda', 'LOCATION:Room 1', 'CLASS:PRIVATE', 'CATEGORIES:Work,Blue', 'SEQUENCE:2',
  'ORGANIZER;CN=User One:mailto:user@example.test',
  'ATTENDEE;CN=Bob;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@example.test',
  'ATTENDEE;CN=Carol;ROLE=OPT-PARTICIPANT:mailto:carol@example.test',
  'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM',
]);
const STANDUP = ical([
  'UID:weekly-1@example.test',
  'DTSTART;TZID=Europe/Berlin:20260302T090000', 'DTEND;TZID=Europe/Berlin:20260302T093000',
  'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=5', 'EXDATE;TZID=Europe/Berlin:20260316T090000', 'SUMMARY:Standup',
], [
  'UID:weekly-1@example.test', 'RECURRENCE-ID;TZID=Europe/Berlin:20260309T090000',
  'DTSTART;TZID=Europe/Berlin:20260309T110000', 'DTEND;TZID=Europe/Berlin:20260309T113000', 'SUMMARY:Standup moved',
]);
const HOLIDAY = ical(['UID:allday@example.test', 'DTSTART;VALUE=DATE:20260320', 'DTEND;VALUE=DATE:20260321', 'SUMMARY:Holiday', 'TRANSP:TRANSPARENT']);

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = [U, U, U, U, U, U, U, U];
  team = '';

  constructor() {
    this.store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
    const main = this.store.addCalendar('u1', 'Calendar', { isDefault: true });
    const team = this.store.addCalendar('u1', 'Team', { sortOrder: 1 });
    this.team = team.id;
    this.store.addEvent(main.id, REVIEW);
    this.store.addEvent(main.id, STANDUP);
    this.store.addEvent(team.id, HOLIDAY);
  }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY, now: () => NOW }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }

  /** Named property IDs (registered at logon for a mailbox with calendars). */
  async ids(...names: Array<[Buffer, number | string]>): Promise<number[]> {
    const w = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(names.length); // MNID create
    for (const [guid, n] of names) {
      if (typeof n === 'number') w.u8(0).bytes(guid).u32(n);
      else { const s = Buffer.from(n, 'utf16le'); w.u8(1).bytes(guid).u8(s.length + 2).bytes(s).u16(0); }
    }
    const r = await this.run(w.toBuffer());
    ok(r, RopId.GetPropertyIdsFromNames);
    return Array.from({ length: r.u16() }, () => r.u16());
  }
}

function ok(r: Reader, ropId: number, index?: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
  if (index !== undefined) assert.equal(head.index, index);
}

const ft = (iso: string): bigint => toFileTime(new Date(iso));

/** Opens a calendar folder (handle 1) and its contents table (handle 2); returns its rows for `columns`. */
async function rows(h: Harness, folder: bigint, columns: number[]): Promise<unknown[][]> {
  const r = await h.run(rop.openFolder(0, 1, folder), rop.getContentsTable(1, 2), rop.setColumns(2, columns), rop.queryRows(2, 50));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetContentsTable); r.u32();
  ok(r, RopId.SetColumns); r.u8();
  return decodeQueryRows(r, columns).rows;
}

test('10.11 calendar folders: the default calendar keeps counter 11 with its event count; another calendar is its subfolder', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.getPropertiesSpecific(1, [Tag.ContainerClass, Tag.ContentCount, Tag.Subfolders]), rop.getHierarchyTable(1, 2),
    rop.setColumns(2, [TAG.DisplayName, TAG.FolderId, Tag.ContainerClass, Tag.ContentCount]), rop.queryRows(2, 10));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.ContainerClass, Tag.ContentCount, Tag.Subfolders]), ['IPF.Appointment', 2, true]);
  ok(r, RopId.GetHierarchyTable); assert.equal(r.u32(), 1);
  ok(r, RopId.SetColumns); r.u8();
  assert.deepEqual(decodeQueryRows(r, [TAG.DisplayName, TAG.FolderId, Tag.ContainerClass, Tag.ContentCount]).rows,
    [['Team', makeId(calendarFolderCounter(h.team)), 'IPF.Appointment', 1]]);
});

test('10.11 contents table: appointment rows with named columns; Restrict on ClipStart/ClipEnd selects by date range', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const [startId, clipStartId, clipEndId] = await h.ids([PSETID_APPOINTMENT, 0x820d], [PSETID_APPOINTMENT, 0x8235], [PSETID_APPOINTMENT, 0x8236]);
  const START = tag(startId!, PropType.Time);
  const [CLIP_START, CLIP_END] = [tag(clipStartId!, PropType.Time), tag(clipEndId!, PropType.Time)];
  const cols = [TAG.Subject, TAG.MessageClass, START, CLIP_START, CLIP_END];
  const all = await rows(h, CALENDAR, cols);
  assert.deepEqual(all.map((x) => x.slice(0, 3)), [
    ['Review', 'IPM.Appointment', ft('2026-03-10T09:00:00Z')],
    ['Standup', 'IPM.Appointment', ft('2026-03-02T08:00:00Z')],
  ]);
  assert.deepEqual(all[1]!.slice(3), [ft('2026-03-01T23:00:00Z'), ft('2026-03-29T22:00:00Z')], 'series: midnight local of the first and the last instance');
  assert.deepEqual(all[0]!.slice(3), [ft('2026-03-10T09:00:00Z'), ft('2026-03-10T10:30:00Z')], 'single: start and end');

  const range = (from: string, to: string): Buffer => {
    const res = new Writer().u8(0x00).u16(2)
      .u8(0x04).u8(0x03).u32(CLIP_END).u32(CLIP_END).u64(ft(from))
      .u8(0x04).u8(0x01).u32(CLIP_START).u32(CLIP_START).u64(ft(to)).toBuffer();
    return new Writer().u8(RopId.Restrict).u8(0).u8(2).u8(0).u16(res.length).bytes(res).toBuffer();
  };
  let r = await h.run(range('2026-03-12T00:00:00Z', '2026-03-13T00:00:00Z'), rop.queryRows(2, 50));
  ok(r, RopId.Restrict); r.u8();
  assert.deepEqual(decodeQueryRows(r, cols).rows.map((x) => x[0]), ['Standup']);
  r = await h.run(range('2026-03-10T00:00:00Z', '2026-03-11T00:00:00Z'), rop.queryRows(2, 50));
  ok(r, RopId.Restrict); r.u8();
  assert.deepEqual(decodeQueryRows(r, cols).rows.map((x) => x[0]), ['Review', 'Standup']);
});

test('10.11 OpenMessage on a single meeting: MS-OXOCAL properties, organizer and attendees as recipients, reminder for the next start; opened read-only it refuses writes', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const ids = await h.ids(
    [PSETID_APPOINTMENT, 0x8208], [PSETID_APPOINTMENT, 0x820e], [PSETID_APPOINTMENT, 0x8205], [PSETID_APPOINTMENT, 0x8217],
    [PSETID_APPOINTMENT, 0x8218], [PSETID_APPOINTMENT, 0x8201], [PSETID_APPOINTMENT, 0x8223], [PSETID_APPOINTMENT, 0x8215],
    [PSETID_MEETING, 0x0023], [PSETID_COMMON, 0x8503], [PSETID_COMMON, 0x8501], [PSETID_COMMON, 0x8560], [PS_PUBLIC_STRINGS, 'Keywords'],
  );
  const types = [PropType.String, PropType.Time, PropType.Integer32, PropType.Integer32, PropType.Integer32, PropType.Integer32, PropType.Boolean, PropType.Boolean,
    PropType.Binary, PropType.Boolean, PropType.Integer32, PropType.Time];
  const named = types.map((t, i) => tag(ids[i]!, t));
  const mid = (await rows(h, CALENDAR, [TAG.Mid, TAG.Subject])).find((x) => x[1] === 'Review')![0] as bigint;

  const cols = [TAG.Subject, TAG.Body, TAG.MessageClass, Tag.Sensitivity, Tag.StartDate, Tag.IconIndex, ...named];
  let r = await h.run(rop.openMessage(1, 3, CALENDAR, mid), rop.getPropertiesSpecific(3, cols));
  const open = decodeOpenMessage(r);
  assert.equal(open.returnValue, 0);
  assert.equal(open.subject, 'Review');
  assert.deepEqual(open.recipients.map((x) => [x.type, x.email]), [[1, 'user@example.test'], [1, 'bob@example.test'], [2, 'carol@example.test']]);
  // MS-OXOCAL 2.2.4.10: the organizer row has recipOrganizer (recipSendable | recipOrganizer), attendees their response
  assert.deepEqual(open.columns, [Tag.RecipientFlags, Tag.RecipientTrackStatus]);
  assert.deepEqual(open.values, [[0x3, 0], [0x1, 3], [0x1, 0]]);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, cols), [
    'Review', 'Agenda', 'IPM.Appointment', 2, ft('2026-03-10T09:00:00Z'), 0x402,
    'Room 1', ft('2026-03-10T10:30:00Z'), 2, 0x1, 1, 2, false, false,
    cleanGlobalObjectId('single-1@example.test'), true, 15, ft('2026-03-10T08:45:00Z'),
  ]);
  r = await h.run(rop.getPropertiesSpecific(3, [tag(ids[12]!, PropType.MultipleString)]));
  ok(r, RopId.GetPropertiesSpecific);
  assert.equal(r.u8(), 0);
  assert.deepEqual(Array.from({ length: r.u32() }, () => r.utf16Z()), ['Work', 'Blue'], 'CATEGORIES → PidNameKeywords');
  r = await h.run(rop.openStream(3, 4, TAG.Body), rop.readStream(4, 1000));
  ok(r, RopId.OpenStream, 4);
  assert.equal(r.u32(), Buffer.byteLength('Agenda', 'utf16le'));
  ok(r, RopId.ReadStream);
  assert.equal(r.bytes(r.u16()).toString('utf16le'), 'Agenda', 'the body as a stream (long descriptions)');

  r = await h.run(rop.openMessage(1, 4, CALENDAR, mid, 0x00), rop.setProperties(4, [{ tag: TAG.Subject, value: 'x' }]));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'opened read-only: no writes');
});

test('10.11 a series: AppointmentRecur, a moved instance as a hidden exception attachment opened with OpenEmbeddedMessage', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const ids = await h.ids([PSETID_APPOINTMENT, 0x8216], [PSETID_APPOINTMENT, 0x8231], [PSETID_APPOINTMENT, 0x8223], [PSETID_APPOINTMENT, 0x820d], [PSETID_APPOINTMENT, 0x8228]);
  const [RECUR, RECUR_TYPE, RECURRING, START, REPLACE] = [tag(ids[0]!, PropType.Binary), tag(ids[1]!, PropType.Integer32), tag(ids[2]!, PropType.Boolean), tag(ids[3]!, PropType.Time), tag(ids[4]!, PropType.Time)];
  const mid = (await rows(h, CALENDAR, [TAG.Mid, TAG.Subject])).find((x) => x[1] === 'Standup')![0] as bigint;
  let r = await h.run(rop.openMessage(1, 3, CALENDAR, mid), rop.getPropertiesSpecific(3, [RECUR_TYPE, RECURRING, RECUR, Tag.HasAttachments]));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.GetPropertiesSpecific);
  const [type, recurring, blob, hasAttach] = readRow(r, [RECUR_TYPE, RECURRING, RECUR, Tag.HasAttachments]);
  assert.deepEqual([type, recurring, hasAttach], [2, true, true]);
  const recur = blob as Buffer;
  assert.deepEqual([recur.readUInt16LE(0), recur.readUInt16LE(2), recur.readUInt16LE(4)], [0x3004, 0x3004, 0x200b], 'ReaderVersion, WriterVersion, weekly');

  const attCols = [Tag.AttachNumber, Tag.AttachMethod, Tag.AttachmentHidden, Tag.AttachmentFlags, Tag.ExceptionReplaceTime, Tag.ExceptionStartTime];
  r = await h.run(new Writer().u8(RopId.GetAttachmentTable).u8(0).u8(3).u8(4).u8(0).toBuffer(), rop.setColumns(4, attCols), rop.queryRows(4, 10));
  ok(r, RopId.GetAttachmentTable); ok(r, RopId.SetColumns); r.u8();
  assert.deepEqual(decodeQueryRows(r, attCols).rows, [[0, 5, true, 0x2, ft('2026-03-09T08:00:00Z'), ft('2026-03-09T11:00:00Z')]], 'replace time UTC, start time local');

  const cols = [TAG.Subject, TAG.MessageClass, START, REPLACE];
  r = await h.run(
    new Writer().u8(RopId.OpenAttachment).u8(0).u8(3).u8(5).u8(0).u32(0).toBuffer(),
    new Writer().u8(RopId.OpenEmbeddedMessage).u8(0).u8(5).u8(6).u16(1252).u8(0).toBuffer(),
    rop.getPropertiesSpecific(6, cols),
  );
  ok(r, RopId.OpenAttachment, 5);
  ok(r, RopId.OpenEmbeddedMessage, 6);
  assert.equal(r.u8(), 0, 'Reserved');
  r.u64(); // MessageId
  assert.equal(r.u8(), 1, 'HasNamedProperties');
  r.u8(); // SubjectPrefix (empty)
  assert.equal(r.u8(), 0x04); assert.equal(r.utf16Z(), 'Standup moved');
  r.u16(); r.u16(); r.u8(); // recipients: none sent in the open (the series' attendees apply)
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, cols), ['Standup moved', 'IPM.OLE.CLASS.{00061055-0000-0000-C000-000000000046}', ft('2026-03-09T10:00:00Z'), ft('2026-03-09T08:00:00Z')]);
});

test('10.11 an all-day event in another calendar: floating midnight, free; 10.12: a delegated logon shows the delegator\'s calendar', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const [subTypeId, busyId] = await h.ids([PSETID_APPOINTMENT, 0x8215], [PSETID_APPOINTMENT, 0x8205]);
  const team = makeId(calendarFolderCounter(h.team));
  const cols = [TAG.Subject, Tag.StartDate, Tag.EndDate, tag(subTypeId!, PropType.Boolean), tag(busyId!, PropType.Integer32)];
  assert.deepEqual(await rows(h, team, cols), [['Holiday', ft('2026-03-20T00:00:00Z'), ft('2026-03-21T00:00:00Z'), true, 0]]);

  // 10.12: a delegate of a user with calendars sees the delegator's default calendar in the Calendar folder.
  const other = h.store.addCalendar('u2', 'Calendar', { isDefault: true });
  h.store.addEvent(other.id, HOLIDAY);
  h.store.addMailbox({ mailboxId: 'mb2', kind: 'delegated', email: 'boss@example.test', displayName: 'Boss', readOnly: false, directoryId: 'u2' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb2')!]);
  decodeLogon(await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=u2')));
  const r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.getPropertiesSpecific(1, [Tag.ContentCount]), rop.getContentsTable(1, 2));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.ContentCount]), [1]);
  ok(r, RopId.GetContentsTable);
  assert.equal(r.u32(), 1);
});

test('10.11 zones the parser maps (Windows name) or cannot map (custom VTIMEZONE) still give appointments', async () => {
  const h = new Harness();
  const cal = h.store.addCalendar('u1', 'Imported', { sortOrder: 2 });
  h.store.addEvent(cal.id, ical(['UID:win@example.test', 'DTSTART;TZID=W. Europe Standard Time:20260304T100000', 'DTEND;TZID=W. Europe Standard Time:20260304T110000', 'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:Windows zone']));
  const custom = ical(['UID:custom@example.test', 'DTSTART;TZID=Custom/Zone:20260305T100000', 'DTEND;TZID=Custom/Zone:20260305T110000', 'RRULE:FREQ=DAILY;COUNT=2', 'SUMMARY:Custom zone'])
    .replace('BEGIN:VEVENT', ['BEGIN:VTIMEZONE', 'TZID:Custom/Zone', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0300', 'TZOFFSETTO:+0300', 'END:STANDARD', 'END:VTIMEZONE', 'BEGIN:VEVENT'].join('\r\n'));
  h.store.addEvent(cal.id, custom);
  decodeLogon(await h.run(rop.logon(0)));
  const folder = makeId(calendarFolderCounter(cal.id));
  const list = await rows(h, folder, [TAG.Mid, TAG.Subject, Tag.StartDate]);
  assert.deepEqual(list.map((x) => [x[1], x[2]]), [['Windows zone', ft('2026-03-04T09:00:00Z')], ['Custom zone', ft('2026-03-05T07:00:00Z')]]);
  for (const [mid] of list) {
    const r = await h.run(rop.openMessage(1, 3, folder, mid as bigint));
    assert.equal(decodeOpenMessage(r).returnValue, 0);
  }
});

// ── 10.11 write side ─────────────────────────────────────────────────────────

/** A property only the client knows (kept in the event's property bag). */
const CUSTOM = tag(0x6905, PropType.Integer32);
const NOT_FOUND = { error: 0x8004010f };
const EPOCH_1601_MS = 11_644_473_600_000;
/** Local midnight (minutes since 1601) of a date, as recurrence BLOBs count. */
const localDay = (y: number, m: number, d: number): number => (Date.UTC(y, m - 1, d) + EPOCH_1601_MS) / 60_000;
const TRASH = (h: Harness): bigint => makeId(folderCounterForRow(h.store.folderByName('mb1', 'Trash').id));
const eventBy = (h: Harness, uid: string) => h.store.events.find((e) => parseCalendarObject(e.icalData)?.main.uid === uid);

async function writeTags(h: Harness) {
  const ids = await h.ids(
    [PSETID_APPOINTMENT, 0x820d], [PSETID_APPOINTMENT, 0x820e], [PSETID_APPOINTMENT, 0x8208], [PSETID_APPOINTMENT, 0x8205],
    [PSETID_APPOINTMENT, 0x8216], [PSETID_APPOINTMENT, 0x825e], [PSETID_APPOINTMENT, 0x8228],
    [PSETID_COMMON, 0x8501], [PSETID_COMMON, 0x8503], [PS_PUBLIC_STRINGS, 'Keywords'],
  );
  const [start, end, location, busy, recur, tzStart, replace, delta, set, keywords] = ids;
  return {
    START: tag(start!, PropType.Time), END: tag(end!, PropType.Time), LOCATION: tag(location!, PropType.String), BUSY: tag(busy!, PropType.Integer32),
    RECUR: tag(recur!, PropType.Binary), TZ_START: tag(tzStart!, PropType.Binary), REPLACE: tag(replace!, PropType.Time),
    DELTA: tag(delta!, PropType.Integer32), SET: tag(set!, PropType.Boolean), KEYWORDS: tag(keywords!, PropType.MultipleString),
  };
}

/** The MID of the event with `subject` in a calendar folder. */
async function midOf(h: Harness, folder: bigint, subject: string): Promise<bigint> {
  return (await rows(h, folder, [TAG.Mid, TAG.Subject])).find((x) => x[1] === subject)![0] as bigint;
}

test('10.11 write: an appointment created over MAPI becomes a calendar event (MS-OXCICAL mapping); read back, changed, read back', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const t = await writeTags(h);
  const tz = encodeTimeZoneDefinition('W. Europe Standard Time', [zoneRule('Europe/Berlin', 2026)], 0, false);
  let r = await h.run(
    rop.openFolder(0, 1, CALENDAR), rop.createMessage(1, 2, CALENDAR),
    rop.setProperties(2, [
      { tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Planning' }, { tag: TAG.Body, value: 'Notes' },
      { tag: t.START, value: ft('2026-04-14T08:00:00Z') }, { tag: t.END, value: ft('2026-04-14T09:00:00Z') }, { tag: t.TZ_START, value: tz },
      { tag: t.LOCATION, value: 'Room 7' }, { tag: t.BUSY, value: 3 }, { tag: t.SET, value: true }, { tag: t.DELTA, value: 10 },
      { tag: Tag.Sensitivity, value: 2 }, { tag: t.KEYWORDS, value: ['Red'] }, { tag: CUSTOM, value: 42 },
    ]),
    rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }, { rowId: 1, type: 2, email: 'carol@example.test', name: 'Carol' }]),
    rop.saveChangesMessage(2, 2),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage, 2); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.ModifyRecipients);
  ok(r, RopId.SaveChangesMessage); r.u8();
  const mid = r.u64();
  assert.equal(h.store.eventWrites.length, 1);
  const created = parseCalendarObject(h.store.eventWrites[0]!)!.main;
  assert.deepEqual(
    [created.summary, created.description, created.location, created.tzid, created.start.toISOString(), created.end.toISOString(), created.showAs, created.classification, created.alarm?.minutes],
    ['Planning', 'Notes', 'Room 7', 'Europe/Berlin', '2026-04-14T08:00:00.000Z', '2026-04-14T09:00:00.000Z', 'OOF', 'PRIVATE', 10],
  );
  assert.equal(created.organizer, 'user@example.test', 'the mailbox owner organizes');
  assert.deepEqual(created.attendees.map((a) => [a.email, a.role]), [['bob@example.test', 'REQ-PARTICIPANT'], ['carol@example.test', 'OPT-PARTICIPANT']]);
  assert.match(h.store.eventWrites[0]!, /\r\nCATEGORIES:Red\r\n/);

  const cols = [TAG.Subject, t.LOCATION, t.BUSY, Tag.Sensitivity, t.START, CUSTOM];
  r = await h.run(rop.openMessage(1, 3, CALENDAR, mid), rop.getPropertiesSpecific(3, cols));
  const open = decodeOpenMessage(r);
  assert.deepEqual(open.recipients.map((x) => [x.type, x.email]), [[1, 'user@example.test'], [1, 'bob@example.test'], [2, 'carol@example.test']]);
  assert.deepEqual(open.values.map((v) => v[0]), [0x3, 0x1, 0x1]);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, cols), ['Planning', 'Room 7', 3, 2, ft('2026-04-14T08:00:00Z'), 42], 'the client-only property comes from the bag');

  r = await h.run(rop.setProperties(3, [{ tag: TAG.Subject, value: 'Planning v2' }]), rop.saveChangesMessage(3, 3));
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), mid, 'the same message ID');
  assert.equal(h.store.eventWrites.length, 2);
  const changed = parseCalendarObject(h.store.eventWrites[1]!)!.main;
  assert.deepEqual([changed.summary, changed.location, changed.sequence, changed.attendees.length], ['Planning v2', 'Room 7', 1, 2]);

  r = await h.run(rop.release(3), rop.openMessage(1, 3, CALENDAR, mid), rop.getPropertiesSpecific(3, [TAG.Subject, CUSTOM]));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [TAG.Subject, CUSTOM]), ['Planning v2', 42]);
});

test('10.11 write: an all-day appointment is a date-only event; free is TRANSP:TRANSPARENT', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const t = await writeTags(h);
  const [subType] = await h.ids([PSETID_APPOINTMENT, 0x8215]);
  const tz = encodeTimeZoneDefinition('W. Europe Standard Time', [zoneRule('Europe/Berlin', 2026)], 0, false);
  const r = await h.run(
    rop.openFolder(0, 1, CALENDAR), rop.createMessage(1, 2, CALENDAR),
    rop.setProperties(2, [
      { tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Day off' }, { tag: tag(subType!, PropType.Boolean), value: true },
      { tag: t.START, value: ft('2026-04-13T22:00:00Z') }, { tag: t.END, value: ft('2026-04-14T22:00:00Z') }, { tag: t.TZ_START, value: tz }, { tag: t.BUSY, value: 0 },
    ]),
    rop.saveChangesMessage(2, 2),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage, 2); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  assert.equal(h.store.eventWrites.length, 1);
  const text = h.store.eventWrites[0]!;
  assert.match(text, /\r\nDTSTART;VALUE=DATE:20260414\r\n/);
  assert.match(text, /\r\nDTEND;VALUE=DATE:20260415\r\n/);
  assert.match(text, /\r\nTRANSP:TRANSPARENT\r\n/);
  assert.match(text, /\r\nX-MICROSOFT-CDO-BUSYSTATUS:FREE\r\n/);
});

const RICH = ical([
  'UID:rich@example.test',
  'DTSTART;TZID=Europe/Berlin:20260303T140000', 'DTEND;TZID=Europe/Berlin:20260303T150000',
  'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=6', 'EXDATE;TZID=Europe/Berlin:20260317T140000',
  'SUMMARY:Sync', 'SEQUENCE:4', 'X-CUSTOM-FLAG;X-PARAM=1:keep me',
  'ORGANIZER;CN=User One:mailto:user@example.test',
  'ATTENDEE;CN=Bob;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=TRUE;X-NUM-GUESTS=0:mailto:bob@example.test',
  'ATTENDEE;CN=Room;CUTYPE=ROOM;ROLE=NON-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:room@example.test',
  'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Sync', 'TRIGGER:-PT5M', 'X-WR-ALARMUID:a1', 'END:VALARM',
], [
  'UID:rich@example.test', 'RECURRENCE-ID;TZID=Europe/Berlin:20260310T140000',
  'DTSTART;TZID=Europe/Berlin:20260310T160000', 'DTEND;TZID=Europe/Berlin:20260310T170000', 'SUMMARY:Sync (late)', 'X-OVERRIDE:yes',
  'ATTENDEE;CN=Bob;PARTSTAT=DECLINED:mailto:bob@example.test',
]);

test('10.11 write: an event from another client saved unchanged, echoed, or with a new subject keeps everything else (patched, not rebuilt)', async () => {
  const h = new Harness();
  const e = h.store.addEvent(h.store.calendars[0]!.id, RICH);
  decodeLogon(await h.run(rop.logon(0)));
  const t = await writeTags(h);
  const mid = await midOf(h, CALENDAR, 'Sync');
  let r = await h.run(rop.openMessage(1, 3, CALENDAR, mid));
  const open = decodeOpenMessage(r);
  assert.deepEqual(open.recipients.map((x, i) => [x.type, x.email, ...open.values[i]!]), [
    [1, 'user@example.test', 0x3, 0], [1, 'bob@example.test', 0x1, 3], [3, 'room@example.test', 0x1, 2],
  ]);
  r = await h.run(rop.saveChangesMessage(3, 3));
  ok(r, RopId.SaveChangesMessage);
  assert.equal(h.store.eventWrites.length, 0, 'an unchanged save writes nothing');

  // The client sets back what it read (as a desktop client does on save).
  const echo = [TAG.Subject, t.START, t.END, t.LOCATION, t.BUSY, t.RECUR, t.SET, t.DELTA, Tag.Sensitivity];
  r = await h.run(rop.getPropertiesSpecific(3, echo));
  ok(r, RopId.GetPropertiesSpecific);
  const values = readRow(r, echo).map((value, i) => ({ tag: echo[i]!, value })).filter((v) => typeof v.value !== 'object' || Buffer.isBuffer(v.value));
  assert.ok(values.some((v) => v.tag === t.RECUR), 'the recurrence BLOB is echoed too');
  r = await h.run(rop.setProperties(3, values), rop.saveChangesMessage(3, 3));
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  assert.equal(h.store.eventWrites.length, 0, 'an echoed save writes nothing');
  assert.equal(h.store.bags.size, 0, 'and keeps no bag');
  assert.equal(e.icalData, RICH);

  // The client sets back its recipient table too: with the flag columns, and without them.
  const table = open.recipients.map((x, i) => ({ rowId: i, type: x.type, email: x.email, name: x.name, values: open.values[i]!.map((v) => v ?? 0) }));
  r = await h.run(rop.modifyRecipients(3, table, open.columns), rop.saveChangesMessage(3, 3));
  ok(r, RopId.ModifyRecipients);
  ok(r, RopId.SaveChangesMessage);
  r = await h.run(rop.modifyRecipients(3, table.map(({ values: _v, ...row }) => row)), rop.saveChangesMessage(3, 3));
  ok(r, RopId.ModifyRecipients);
  ok(r, RopId.SaveChangesMessage);
  assert.equal(h.store.eventWrites.length, 0, 'an echoed recipient table writes nothing');
  assert.equal(e.icalData, RICH);

  r = await h.run(rop.setProperties(3, [{ tag: TAG.Subject, value: 'Sync v2' }]), rop.saveChangesMessage(3, 3));
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  assert.equal(h.store.eventWrites.length, 1);
  const norm = (text: string): string => text.replace(/\r\n[ \t]/g, '').split('\r\n').filter((l) => !/^(DTSTAMP|LAST-MODIFIED|SEQUENCE)[:;]/.test(l)).join('\r\n');
  assert.equal(norm(e.icalData), norm(RICH).replace('SUMMARY:Sync\r\n', 'SUMMARY:Sync v2\r\n'), 'only the subject (and the stamps) changed');
  assert.match(e.icalData, /\r\nSEQUENCE:5\r\n/, 'a new subject is a scheduling change');
  const parsed = parseCalendarObject(e.icalData)!;
  assert.deepEqual([parsed.overrides.length, parsed.main.exdates.length, parsed.main.alarm?.minutes, parsed.main.attendees.map((a) => a.partstat)], [1, 1, 5, ['ACCEPTED', 'TENTATIVE']]);
});

test('10.11 write: recurrence BLOB changes become EXDATE / RECURRENCE-ID changes; exceptions through their embedded messages', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const t = await writeTags(h);
  const mid = await midOf(h, CALENDAR, 'Standup');
  let r = await h.run(rop.openMessage(1, 3, CALENDAR, mid), rop.getPropertiesSpecific(3, [t.RECUR]));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.GetPropertiesSpecific);
  const m = decodeAppointmentRecur(readRow(r, [t.RECUR])[0] as Buffer);
  // 03-09 (moved), 03-16 (deleted) → 03-16 back, 03-23 moved to 10:00, 03-30 deleted
  assert.deepEqual(m.deletedInstanceDates, [localDay(2026, 3, 9), localDay(2026, 3, 16)]);
  const moved = { startMin: localDay(2026, 3, 23) + 600, endMin: localDay(2026, 3, 23) + 630, originalStartMin: localDay(2026, 3, 23) + 540 };
  const blob = encodeAppointmentRecur({
    ...m,
    deletedInstanceDates: [localDay(2026, 3, 9), localDay(2026, 3, 23), localDay(2026, 3, 30)],
    modifiedInstanceDates: [localDay(2026, 3, 9), localDay(2026, 3, 23)],
    exceptions: [...m.exceptions, moved],
  });

  r = await h.run(
    rop.setProperties(3, [{ tag: t.RECUR, value: blob }]),
    // the existing exception (attachment 0): a new subject and location in its embedded message
    rop.openAttachment(3, 4, 0), rop.openEmbeddedMessage(4, 5, 0x01),
    rop.setProperties(5, [{ tag: TAG.Subject, value: 'Standup at 11' }, { tag: t.LOCATION, value: 'Room X' }]),
    rop.saveChangesMessage(5, 5), rop.saveChangesAttachment(4, 4),
  );
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.OpenAttachment, 4);
  const embedded = decodeOpenEmbeddedMessage(r);
  assert.equal(embedded.returnValue, 0);
  assert.ok(embedded.mid !== 0n && embedded.mid !== mid, 'an exception message has its own MID');
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8(); r.u64();
  ok(r, RopId.SaveChangesAttachment);

  // the new exception: an attachment with a created embedded message (MS-OXCMSG 3.2.5.16)
  r = await h.run(
    rop.createAttachment(3, 6),
    rop.setProperties(6, [{ tag: Tag.AttachMethod, value: 5 }, { tag: Tag.ExceptionReplaceTime, value: ft('2026-03-23T08:00:00Z') }]),
    rop.openEmbeddedMessage(6, 7, 0x02),
    rop.setProperties(7, [{ tag: TAG.Subject, value: 'Standup late' }, { tag: t.START, value: ft('2026-03-23T09:00:00Z') }, { tag: t.END, value: ft('2026-03-23T09:30:00Z') }]),
    rop.saveChangesMessage(7, 7), rop.saveChangesAttachment(6, 6),
    rop.saveChangesMessage(3, 3),
  );
  ok(r, RopId.CreateAttachment, 6); r.u32();
  ok(r, RopId.SetProperties); r.u16();
  const created = decodeOpenEmbeddedMessage(r);
  assert.equal(created.returnValue, 0);
  assert.ok(created.mid !== embedded.mid, 'distinct MIDs per embedded message');
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8(); r.u64();
  ok(r, RopId.SaveChangesAttachment);
  ok(r, RopId.SaveChangesMessage);

  assert.equal(h.store.eventWrites.length, 1, 'one save, one write');
  const parsed = parseCalendarObject(eventBy(h, 'weekly-1@example.test')!.icalData)!;
  assert.equal(parsed.main.rrule, 'FREQ=WEEKLY;BYDAY=MO;COUNT=5', 'the rule stays');
  assert.deepEqual(parsed.main.exdates.map((x) => x.date.toISOString()), ['2026-03-30T07:00:00.000Z'], '03-16 back, 03-30 deleted (summer time)');
  const overrides = parsed.overrides.map((o) => [o.recurrenceId!.date.toISOString(), o.start.toISOString(), o.summary, o.location]).sort();
  assert.deepEqual(overrides, [
    ['2026-03-09T08:00:00.000Z', '2026-03-09T10:00:00.000Z', 'Standup at 11', 'Room X'],
    ['2026-03-23T08:00:00.000Z', '2026-03-23T09:00:00.000Z', 'Standup late', ''],
  ]);
});

test('10.11 write: a change from another client after a MAPI save drops the stale property bag', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const mid = await midOf(h, CALENDAR, 'Review');
  let r = await h.run(rop.openMessage(1, 3, CALENDAR, mid), rop.setProperties(3, [{ tag: CUSTOM, value: 7 }]), rop.saveChangesMessage(3, 3));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  assert.equal(h.store.eventWrites.length, 0, 'a client-only property is no event change');
  const review = eventBy(h, 'single-1@example.test')!;
  assert.ok(h.store.bags.has(review.id));

  const read = async (): Promise<unknown[]> => {
    const rr = await h.run(rop.release(3), rop.openMessage(1, 3, CALENDAR, mid), rop.getPropertiesSpecific(3, [TAG.Subject, CUSTOM]));
    assert.equal(decodeOpenMessage(rr).returnValue, 0);
    ok(rr, RopId.GetPropertiesSpecific);
    return readRow(rr, [TAG.Subject, CUSTOM]);
  };
  assert.deepEqual(await read(), ['Review', 7]);
  h.store.touchEvent(review.id, review.icalData.replace('SUMMARY:Review', 'SUMMARY:Review (web)'));
  assert.deepEqual(await read(), ['Review (web)', NOT_FOUND], 'the webmail change wins; the bag is gone');
});

test('10.11 write: delete, move and copy between calendars; a move to Deleted Items deletes the event (10.12: kept there as a message)', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const team = makeId(calendarFolderCounter(h.team));
  const review = await midOf(h, CALENDAR, 'Review');
  const standup = await midOf(h, CALENDAR, 'Standup');
  const holiday = await midOf(h, team, 'Holiday');
  let r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.openFolder(0, 2, team), rop.openFolder(0, 3, TRASH(h)),
    rop.moveCopyMessages(1, 2, [review], false), rop.moveCopyMessages(1, 2, [standup], true));
  for (let i = 0; i < 3; i++) { ok(r, RopId.OpenFolder); r.u8(); r.u8(); }
  ok(r, RopId.MoveCopyMessages); assert.equal(r.u8(), 0, 'moved');
  ok(r, RopId.MoveCopyMessages); assert.equal(r.u8(), 0, 'copied');
  assert.equal(eventBy(h, 'single-1@example.test')!.calendarId, h.team);
  const standups = h.store.events.filter((e) => parseCalendarObject(e.icalData)?.main.summary === 'Standup');
  assert.deepEqual(standups.map((e) => e.calendarId === h.team).sort(), [false, true]);
  assert.equal(new Set(standups.map((e) => parseCalendarObject(e.icalData)!.main.uid)).size, 2, 'a copy is a new event (new UID)');

  r = await h.run(rop.deleteMessages(2, [holiday]), rop.moveCopyMessages(1, 3, [standup], false), rop.moveCopyMessages(2, 3, [review], true));
  ok(r, RopId.DeleteMessages); assert.equal(r.u8(), 0);
  ok(r, RopId.MoveCopyMessages); assert.equal(r.u8(), 0);
  assert.equal(responseHead(r).returnValue, Ec.NotSupported, 'a copy into a mail folder');
  assert.deepEqual(h.store.events.map((e) => [parseCalendarObject(e.icalData)!.main.summary, e.calendarId === h.team]), [['Review', true], ['Standup', true]]);
});

test('10.11 write: calendar folders — create, open existing, rename, delete; the Calendar folder and deeper levels are refused', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  let r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.createFolder(1, 2, 'Projects'), rop.createFolder(1, 3, 'projects', true), rop.createFolder(1, 4, 'Projects'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateFolder, 2);
  const fid = r.u64();
  assert.equal(r.u8(), 0, 'created');
  const cal = h.store.calendars.find((c) => c.name === 'Projects')!;
  assert.equal(fid, makeId(calendarFolderCounter(cal.id)));
  ok(r, RopId.CreateFolder, 3);
  assert.equal(r.u64(), fid);
  assert.equal(r.u8(), 1, 'opened existing');
  r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.CollidingNames);

  r = await h.run(rop.setProperties(2, [{ tag: TAG.DisplayName, value: 'Projects 2026' }]), rop.createFolder(2, 5, 'Sub'), rop.deleteFolder(1, CALENDAR),
    rop.deleteFolder(1, makeId(calendarFolderCounter(h.team)), 0x04));
  ok(r, RopId.SetProperties); r.u16();
  assert.equal(cal.name, 'Projects 2026');
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'no calendar inside a calendar');
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'the Calendar folder stays'); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.HasMessages, 'a calendar with events needs DEL_MESSAGES'); r.u8();

  r = await h.run(rop.deleteFolder(1, fid));
  ok(r, RopId.DeleteFolder);
  assert.ok(!h.store.calendars.includes(cal));
});

test('10.17.1 write: RopMoveFolder of a calendar into Deleted Items deletes it with its events; the Calendar folder itself is refused', async () => {
  const h = new Harness();
  const { folderIds } = decodeLogon(await h.run(rop.logon(0)));
  const trash = folderIds[7]!;
  const move = (src: number, dest: number, fid: bigint, name: string): Buffer =>
    new Writer().u8(RopId.MoveFolder).u8(0).u8(src).u8(dest).u8(0).u8(1).u64(fid).utf16Z(name).toBuffer();
  let r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.openFolder(0, 2, trash), move(1, 2, makeId(calendarFolderCounter(h.team)), 'Team'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.MoveFolder);
  assert.equal(r.u8(), 0, 'PartialCompletion');
  assert.equal(h.store.calendars.some((c) => c.id === h.team), false, 'calendar deleted');
  assert.equal(h.store.events.some((e) => e.calendarId === h.team), false, 'its events deleted');
  // 10.18.0: opened later as an empty deleted placeholder (rop/ops/folder.ts), not ecNotFound
  r = await h.run(rop.openFolder(0, 4, makeId(calendarFolderCounter(h.team))));
  ok(r, RopId.OpenFolder);

  r = await h.run(rop.openFolder(0, 3, folderIds[3]!), move(3, 2, CALENDAR, 'Calendar'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'the Calendar folder stays');
  assert.equal(h.store.calendars.length, 1);
});

test('10.11 write: refusals — delegated logons, a meeting request without PidLidGlobalObjectId and appointments are never sent', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const drafts = makeId(folderCounterForRow(h.store.folderByName('mb1', 'Drafts').id));
  const mid = await midOf(h, CALENDAR, 'Review');
  let r = await h.run(
    rop.openFolder(0, 1, drafts), rop.createMessage(1, 2, drafts),
    rop.setProperties(2, [{ tag: TAG.MessageClass, value: 'IPM.Schedule.Meeting.Request' }, { tag: TAG.Subject, value: 'Invite' }]),
    rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }]),
    rop.submitMessage(2),
    rop.openMessage(1, 3, CALENDAR, mid), rop.submitMessage(3),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.ModifyRecipients);
  assert.equal(responseHead(r).returnValue, Ec.NotSupported, 'a meeting request without a GOID is not sent (rop/ops/meetings.test.ts: the rest)');
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  assert.equal(responseHead(r).returnValue, Ec.NotSupported, 'an appointment is not sent');
  assert.equal(h.store.sent.length, 0);

  // 10.12: a read-only delegate of a user with calendars: no appointments, no calendar folders.
  h.store.addCalendar('u2', 'Calendar', { isDefault: true });
  h.store.addMailbox({ mailboxId: 'mb2', kind: 'delegated', email: 'boss@example.test', displayName: 'Boss', readOnly: true, directoryId: 'u2' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb2')!]);
  decodeLogon(await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=u2')));
  r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.createMessage(1, 2, CALENDAR), rop.createFolder(1, 3, 'Mine'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'no appointment in a delegated calendar');
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'no calendar in a delegated mailbox');
  assert.equal(h.store.eventWrites.length + h.store.calendars.filter((c) => c.name === 'Mine').length, 0);
});

test('10.11 PidTagAssociatedContentCount: the FAI messages of a folder', async () => {
  const h = new Harness();
  await h.store.saveAssociated(h.store.mailboxes.get('mb1')!, 11n, null, Buffer.from('[]'));
  decodeLogon(await h.run(rop.logon(0)));
  const r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.getPropertiesSpecific(1, [Tag.AssociatedContentCount]), rop.openFolder(0, 2, TRASH(h)), rop.getPropertiesSpecific(2, [Tag.AssociatedContentCount]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.AssociatedContentCount]), [1]);
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.AssociatedContentCount]), [0]);
});

test('10.11 write: a BLOB change saved with an equivalent time zone of another name keeps the exceptions (zones compared by rules)', async () => {
  const h = new Harness();
  h.store.addEvent(h.store.calendars[0]!.id, ical([
    'UID:utc-series@example.test', 'DTSTART:20260302T080000Z', 'DTEND:20260302T083000Z', 'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:UTC series',
  ], [
    'UID:utc-series@example.test', 'RECURRENCE-ID:20260309T080000Z', 'DTSTART:20260309T100000Z', 'DTEND:20260309T103000Z', 'SUMMARY:UTC series moved', 'X-OVERRIDE:keep',
  ]));
  decodeLogon(await h.run(rop.logon(0)));
  const t = await writeTags(h);
  const [recurZoneId] = await h.ids([PSETID_APPOINTMENT, 0x8260]);
  const mid = await midOf(h, CALENDAR, 'UTC series');
  let r = await h.run(rop.openMessage(1, 3, CALENDAR, mid), rop.getPropertiesSpecific(3, [t.RECUR]));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.GetPropertiesSpecific);
  const m = decodeAppointmentRecur(readRow(r, [t.RECUR])[0] as Buffer);
  // the last instance deleted; the zone as a client sends it: same rules as UTC, another name
  const blob = encodeAppointmentRecur({ ...m, deletedInstanceDates: [...m.deletedInstanceDates, localDay(2026, 3, 23)] });
  const zone = encodeTimeZoneDefinition('Atlantic/Reykjavik', [zoneRule('Atlantic/Reykjavik', 2026)], 0, true);
  r = await h.run(rop.setProperties(3, [{ tag: t.RECUR, value: blob }, { tag: t.TZ_START, value: zone }, { tag: tag(recurZoneId!, PropType.Binary), value: zone }]),
    rop.saveChangesMessage(3, 3));
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  const saved = eventBy(h, 'utc-series@example.test')!.icalData;
  const parsed = parseCalendarObject(saved)!;
  assert.deepEqual(parsed.main.exdates.map((x) => x.date.toISOString()), ['2026-03-23T08:00:00.000Z'], 'the deleted instance');
  assert.match(saved, /\r\nX-OVERRIDE:keep\r\n/, 'the exception was not rebuilt');
  assert.equal(parsed.main.rrule, 'FREQ=WEEKLY;COUNT=4', 'the rule stays');
});

test('10.11 write: an online save without PidTagBody (deleted by the client) leaves the description as it is', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const mid = await midOf(h, CALENDAR, 'Review');
  const deleteBody = new Writer().u8(RopId.DeleteProperties).u8(0).u8(3).u16(1).u32(TAG.Body).toBuffer();
  const r = await h.run(rop.openMessage(1, 3, CALENDAR, mid), deleteBody, rop.setProperties(3, [{ tag: TAG.Subject, value: 'Review v2' }]), rop.saveChangesMessage(3, 3));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.DeleteProperties); r.u16();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  const main = parseCalendarObject(eventBy(h, 'single-1@example.test')!.icalData)!.main;
  assert.deepEqual([main.summary, main.description], ['Review v2', 'Agenda']);
});

test('10.11 a meeting with 300 attendees: OpenMessage reports every recipient, RopReadRecipients returns the rest; set back unchanged, all 300 stay', async () => {
  const h = new Harness();
  const attendees = Array.from({ length: 300 }, (_, i) => `ATTENDEE;CN=Attendee ${i};ROLE=REQ-PARTICIPANT;PARTSTAT=${i % 2 ? 'ACCEPTED' : 'NEEDS-ACTION'}:mailto:attendee${i}@example.test`);
  const e = h.store.addEvent(h.store.calendars[0]!.id, ical([
    'UID:big@example.test', 'DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', 'SUMMARY:All hands', 'ORGANIZER;CN=User One:mailto:user@example.test', ...attendees,
  ]));
  const before = e.icalData;
  decodeLogon(await h.run(rop.logon(0)));
  const mid = await midOf(h, CALENDAR, 'All hands');
  let r = await h.run(rop.openMessage(1, 3, CALENDAR, mid));
  const open = decodeOpenMessage(r);
  assert.equal(open.returnValue, 0);
  assert.equal(open.recipientCount, 301, 'organizer and 300 attendees');
  assert.ok(open.recipients.length < 301, 'not all rows fit into the RopOpenMessage response');
  const all = open.recipients.map((x, i) => ({ rowId: i, ...x, values: open.values[i]! }));
  while (all.length < open.recipientCount!) {
    const read = decodeReadRecipients(await h.run(rop.readRecipients(3, all.length)), open.columns);
    assert.equal(read.returnValue, 0);
    assert.ok(read.rows.length > 0 && read.rows.length < 0xff);
    assert.equal(read.rows[0]!.rowId, all.length, 'from the RowId asked for');
    all.push(...read.rows);
  }
  assert.deepEqual(all.map((x) => x.email), ['user@example.test', ...Array.from({ length: 300 }, (_, i) => `attendee${i}@example.test`)]);
  assert.deepEqual(all.slice(1, 3).map((x) => x.values), [[0x1, 0], [0x1, 3]], 'the columns of RopOpenMessage');
  const fromZero = decodeReadRecipients(await h.run(rop.readRecipients(3, 0)), open.columns);
  assert.deepEqual(fromZero.rows.slice(0, 2).map((x) => [x.rowId, x.email]), [[0, 'user@example.test'], [1, 'attendee0@example.test']]);
  assert.equal(decodeReadRecipients(await h.run(rop.readRecipients(3, 301)), open.columns).returnValue, Ec.NotFound, 'no recipient from there on');

  // the client sets its whole recipient table back (in parts, as a request buffer holds), then saves
  const table = all.map((x) => ({ rowId: x.rowId, type: x.type, email: x.email, name: x.name, values: x.values.map((v) => v ?? 0) }));
  for (let i = 0; i < table.length; i += 100) {
    r = await h.run(rop.modifyRecipients(3, table.slice(i, i + 100), open.columns));
    ok(r, RopId.ModifyRecipients);
  }
  r = await h.run(rop.saveChangesMessage(3, 3));
  ok(r, RopId.SaveChangesMessage);
  assert.equal(h.store.eventWrites.length, 0, 'an unchanged recipient table writes nothing');
  assert.equal(e.icalData, before);
  assert.equal(parseCalendarObject(e.icalData)!.main.attendees.length, 300);
});
