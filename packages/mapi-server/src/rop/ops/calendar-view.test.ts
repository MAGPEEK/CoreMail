/**
 * 10.15.0: the calendar tables a desktop client reads online, replayed from a production
 * trace — the view sorted by recurring / end (both descending) and read with RopSeekRow +
 * RopQueryRows, the range lookup with RopFindRow, RopQueryPosition — and what every row and
 * message has: PidTagDepth 0 (MS-OXCTABL 2.2.1.4), PidTagMessageStatus (MS-OXCMSG 2.2.1.8),
 * the client's own display time zone definition (MS-OXOCAL 2.2.1.42); and the reserved
 * entries of a permissions table (MS-OXCPERM 2.2.5 / 2.2.6).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { RopId } from '../codes.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import { rop, ropInput, ropOutput, decodeLogon, readRow, responseHead, Writer, type Reader } from '../../testing/mapi-client.js';
import { PropType, Tag, tag } from '../../props/tags.js';
import { toFileTime } from '../../props/values.js';
import { makeId } from '../../ids.js';
import { decodeTimeZoneDefinition, encodeTimeZoneDefinition, zoneRule } from '../../calendar/timezone.js';
import { forgetNamedProperties } from '../../props/named.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const MAILBOX = { mailboxId: 'mb1', kind: 'own' as const, email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' };
const CALENDAR = makeId(11n);
const PSETID_APPOINTMENT = Buffer.from('0220060000000000c000000000000046', 'hex');
const ft = (iso: string): bigint => toFileTime(new Date(iso));
const T = PropType;
const WEB_EVENT = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:web-1\r\nSUMMARY:Web\r\n'
  + 'DTSTART;TZID=Europe/Berlin:20261222T100000\r\nDTEND;TZID=Europe/Berlin:20261222T110000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';

function ok(r: Reader): void {
  const head = responseHead(r);
  assert.equal(head.returnValue, 0, `ROP 0x${head.ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
}

async function harness(): Promise<{ run: (...rops: Buffer[]) => Promise<Reader>; store: MemoryStore; calendarId: string }> {
  const store = new MemoryStore();
  const session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  store.addMailbox(MAILBOX);
  const calendarId = store.addCalendar('u1', 'Calendar', { isDefault: true }).id;
  let handles: number[] = Array.from({ length: 10 }, () => U);
  const run = async (...rops: Buffer[]): Promise<Reader> => {
    const deps = { session, store, registry: ROP_REGISTRY, now: () => new Date('2026-12-18T22:22:00Z') };
    const out = ropOutput(await executeRopBuffer(ropInput(rops, handles), deps, 0x8000));
    handles = out.handles;
    return out.responses;
  };
  decodeLogon(await run(rop.logon(0)));
  return { run, store, calendarId };
}

test('10.15.0 the calendar view rows of a web event and of an appointment a client just saved', async () => {
  const { run, store, calendarId } = await harness();
  await store.createCalendarEvent(MAILBOX, calendarId, WEB_EVENT, null);

  const lids = [0x820d, 0x820e, 0x8223, 0x825e, 0x825f, 0x8205];
  const names = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(lids.length);
  for (const lid of lids) names.u8(0).bytes(PSETID_APPOINTMENT).u32(lid);
  let r = await run(names.toBuffer());
  ok(r);
  const ids = Array.from({ length: r.u16() }, () => r.u16());
  const named = (lid: number, type: number): number => tag(ids[lids.indexOf(lid)]!, type);
  const START = named(0x820d, T.Time), END = named(0x820e, T.Time), RECURRING = named(0x8223, T.Boolean);
  const ZONE_START = named(0x825e, T.Binary), ZONE_END = named(0x825f, T.Binary);

  // the appointment as the client writes it, with its own zone key name
  const zone = encodeTimeZoneDefinition('W. Europe Standard Time', [zoneRule('Europe/Berlin', 2026)], 0, false);
  r = await run(rop.openFolder(0, 1, CALENDAR), rop.createMessage(1, 2, CALENDAR), rop.setProperties(2, [
    { tag: Tag.MessageClass, value: 'IPM.Appointment' }, { tag: Tag.Subject, value: 'Neu' },
    { tag: START, value: ft('2026-12-19T09:00:00Z') }, { tag: END, value: ft('2026-12-19T09:30:00Z') },
    { tag: RECURRING, value: false }, { tag: named(0x8205, T.Integer32), value: 2 },
    { tag: ZONE_START, value: zone }, { tag: ZONE_END, value: zone },
  ]), rop.saveChangesMessage(2, 2));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r);

  r = await run(rop.getPropertiesSpecific(2, [Tag.MessageStatus]));
  ok(r);
  assert.deepEqual(readRow(r, [Tag.MessageStatus]), [0], 'the open message has a status');

  // the view: [Recurring desc, EndWhole desc], RopQueryPosition, then RopSeekRow(beginning, 0) + RopQueryRows
  const columns = [Tag.RowType, Tag.Depth, Tag.MessageClass, Tag.MessageStatus, Tag.Subject, START, END, RECURRING, ZONE_START, ZONE_END];
  const sort = new Writer().u8(RopId.SortTable).u8(0).u8(3).u8(0).u16(2).u16(0).u16(0).u32(RECURRING).u8(1).u32(END).u8(1).toBuffer();
  const position = new Writer().u8(RopId.QueryPosition).u8(0).u8(3).toBuffer();
  const seek = new Writer().u8(RopId.SeekRow).u8(0).u8(3).u8(0).i32(0).u8(0).toBuffer();
  r = await run(rop.getContentsTable(1, 3), rop.setColumns(3, columns), sort, position);
  ok(r); r.u32(); ok(r); r.u8(); ok(r); r.u8(); ok(r);
  assert.deepEqual([r.u32(), r.u32()], [0, 2], 'position 0 of 2 rows');
  r = await run(seek, rop.queryRows(3, 50));
  ok(r); assert.equal(r.u8(), 0, 'nothing sought less'); assert.equal(r.i32(), 0); ok(r);
  assert.equal(r.u8(), 0x02, 'all rows read: BOOKMARK_END');
  assert.equal(r.u16(), 2);
  const rows = [readRow(r, columns), readRow(r, columns)];
  assert.deepEqual(rows.map((row) => row[4]), ['Web', 'Neu'], 'the later end first');
  for (const row of rows) {
    assert.deepEqual(row.slice(0, 4), [1, 0, 'IPM.Appointment', 0], 'a leaf row at depth 0 with a status');
    assert.equal(row[7], false);
  }
  assert.deepEqual(rows[1]!.slice(5, 7), [ft('2026-12-19T09:00:00Z'), ft('2026-12-19T09:30:00Z')]);
  assert.ok((rows[1]![8] as Buffer).equals(zone) && (rows[1]![9] as Buffer).equals(zone), 'the definition the client wrote');
  assert.equal(decodeTimeZoneDefinition(rows[0]![8] as Buffer).rule.bias, -60, 'a web event gets a computed definition');

  // the range lookup: or(EndWhole >= date, Recurring != false) from the beginning finds the first row
  const restriction = new Writer().u8(0x01).u16(2)
    .u8(0x04).u8(3).u32(END).u32(END).u64(ft('2026-10-31T23:00:00Z'))
    .u8(0x04).u8(5).u32(RECURRING).u32(RECURRING).u8(0).toBuffer();
  r = await run(new Writer().u8(RopId.FindRow).u8(0).u8(3).u8(0).u16(restriction.length).bytes(restriction).u8(0).u16(0).toBuffer(), position);
  ok(r);
  assert.deepEqual([r.u8(), r.u8()], [0, 1], 'row visible, row data follows');
  assert.equal(readRow(r, columns)[4], 'Web');
  ok(r);
  assert.deepEqual([r.u32(), r.u32()], [0, 2], 'the cursor is on the found row');
});

test('10.15.0 a permissions table has the default and the anonymous entry, without rights', async () => {
  const { run } = await harness();
  const columns = [Tag.MemberId, Tag.EntryId, Tag.MemberRights, Tag.MemberName];
  const table = new Writer().u8(RopId.GetPermissionsTable).u8(0).u8(1).u8(2).u8(0).toBuffer();
  const r = await run(rop.openFolder(0, 1, CALENDAR), table, rop.setColumns(2, columns), rop.queryRows(2, 10));
  ok(r); r.u8(); r.u8(); ok(r); ok(r); r.u8(); ok(r);
  r.u8();
  assert.equal(r.u16(), 2);
  assert.deepEqual(readRow(r, columns), [0n, Buffer.alloc(0), 0, '']);
  assert.deepEqual(readRow(r, columns), [0xffff_ffff_ffff_ffffn, Buffer.alloc(0), 0, 'Anonymous']);
});

/** A webmail event exactly as api-gateway stores it (all-day, VALARM, organizer with a non-ASCII CN). */
const WEBMAIL_ALL_DAY = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//CoreMail//CoreMail Calendar//EN\r\nCALSCALE:GREGORIAN\r\nBEGIN:VEVENT\r\n'
  + 'UID:ec0d80e2-dad6-46ac-a7ad-a191ce5fd208@mail.example.test\r\nDTSTAMP:20261219T125531Z\r\nDTSTART;VALUE=DATE:20261219\r\nDTEND;VALUE=DATE:20261220\r\n'
  + 'SUMMARY:fhfhfghfhfgh\r\nSEQUENCE:0\r\nORGANIZER;CN=User Ünë:mailto:user@example.test\r\nTRANSP:OPAQUE\r\nX-MICROSOFT-CDO-BUSYSTATUS:BUSY\r\n'
  + 'BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:fhfhfghfhfgh\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';

test('10.16.1 named property IDs a client resolved stay valid after a service restart (webmail event in the calendar view)', async () => {
  forgetNamedProperties(); // a fresh service process
  const store = new MemoryStore();
  store.addMailbox(MAILBOX);
  const calendarId = store.addCalendar('u1', 'Calendar', { isDefault: true }).id;
  await store.createCalendarEvent(MAILBOX, calendarId, WEBMAIL_ALL_DAY, null);
  const connect = async (): Promise<(...rops: Buffer[]) => Promise<Reader>> => {
    const session = new MapiSession(`s${Math.random()}`, { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
    let handles: number[] = Array.from({ length: 10 }, () => U);
    const run = async (...rops: Buffer[]): Promise<Reader> => {
      const out = ropOutput(await executeRopBuffer(ropInput(rops, handles), { session, store, registry: ROP_REGISTRY, now: () => new Date('2026-12-19T13:00:00Z') }, 0x8000));
      handles = out.handles;
      return out.responses;
    };
    decodeLogon(await run(rop.logon(0)));
    return run;
  };

  // process 1: the client resolves its names first (PSETID_Common before the appointment set)
  const PSETID_COMMON = Buffer.from('0820060000000000c000000000000046', 'hex');
  const names: Array<[Buffer, number, number]> = [
    [PSETID_COMMON, 0x8517, T.Time], [PSETID_COMMON, 0x8516, T.Time], [PSETID_APPOINTMENT, 0x820d, T.Time], [PSETID_APPOINTMENT, 0x820e, T.Time],
    [PSETID_APPOINTMENT, 0x8223, T.Boolean], [PSETID_APPOINTMENT, 0x8208, T.String], [PSETID_APPOINTMENT, 0x8215, T.Boolean],
  ];
  let run = await connect();
  const req = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(names.length);
  for (const [set, lid] of names) req.u8(0).bytes(set).u32(lid);
  let r = await run(req.toBuffer());
  ok(r);
  const ids = Array.from({ length: r.u16() }, () => r.u16());
  const [, , START, END, RECURRING, LOCATION, ALL_DAY] = ids.map((id, i) => tag(id, names[i]![2]));

  // restart: the new process registers the appointment names in its own order before the client asks anything
  forgetNamedProperties();
  run = await connect();
  const columns = [Tag.Subject, START!, END!, RECURRING!, LOCATION!, ALL_DAY!];
  r = await run(rop.openFolder(0, 1, CALENDAR), rop.getContentsTable(1, 2), rop.setColumns(2, columns), rop.queryRows(2, 10));
  ok(r); r.u8(); r.u8(); ok(r); r.u32(); ok(r); r.u8(); ok(r); r.u8();
  assert.equal(r.u16(), 1);
  assert.deepEqual(readRow(r, columns), ['fhfhfghfhfgh', ft('2026-12-19T00:00:00Z'), ft('2026-12-20T00:00:00Z'), false, '', true],
    'the client\'s IDs still name the same properties');

  // the calendar view's range lookup finds the event
  const restriction = new Writer().u8(0x01).u16(2)
    .u8(0x04).u8(3).u32(END!).u32(END!).u64(ft('2026-11-29T23:00:00Z'))
    .u8(0x04).u8(5).u32(RECURRING!).u32(RECURRING!).u8(0).toBuffer();
  r = await run(new Writer().u8(RopId.FindRow).u8(0).u8(2).u8(0).u16(restriction.length).bytes(restriction).u8(0).u16(0).toBuffer());
  ok(r);
  assert.deepEqual([r.u8(), r.u8()], [0, 1]);
  assert.equal(readRow(r, columns)[0], 'fhfhfghfhfgh');
});
