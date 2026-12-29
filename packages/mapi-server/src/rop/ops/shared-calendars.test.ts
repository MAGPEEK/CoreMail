/**
 * 10.12 calendars of other users over MAPI (online mode): calendars shared with the user
 * (CalendarShare READ / WRITE) as "[Geteilt] <name>" subfolders of Calendar, masked like
 * REST / CalDAV (PRIVATE busy, CONFIDENTIAL hidden), read-only shares and masked events never
 * written; delegated logons show the delegator's calendars, shared mailboxes none. Deleted
 * appointments: a move to Deleted Items keeps the appointment there, a move back restores it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { Ec, RopId } from '../codes.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import { rop, ropInput, ropOutput, decodeLogon, decodeQueryRows, decodeOpenMessage, readRow, responseHead, Writer, TAG, type Reader } from '../../testing/mapi-client.js';
import { parseCalendarObject } from '@coremail/core/calendar';
import { PropType, Tag, tag } from '../../props/tags.js';
import { toFileTime } from '../../props/values.js';
import { calendarFolderCounter, folderCounterForRow, makeId } from '../../ids.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const NOW = new Date('2026-03-01T00:00:00Z');
const CALENDAR = makeId(11n);
const PSETID_APPOINTMENT = Buffer.from('0220060000000000c000000000000046', 'hex');
const READ_ONLY_RIGHTS = [0x401, 0x02];

const ical = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', 'DTSTAMP:20260101T000000Z', ...lines, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
const event = (uid: string, summary: string, ...extra: string[]): string =>
  ical(`UID:${uid}@example.test`, 'DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', `SUMMARY:${summary}`, ...extra);

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = [U, U, U, U, U, U, U, U];
  main: string;
  boss: string;
  bossOther: string;

  constructor(permission: 'READ' | 'WRITE' = 'READ') {
    this.store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
    this.main = this.store.addCalendar('u1', 'Calendar', { isDefault: true }).id;
    this.store.addEvent(this.main, event('review', 'Review'));
    this.store.users.set('u2', { email: 'boss@example.test', displayName: 'Boss' });
    this.boss = this.store.addCalendar('u2', 'Calendar', { isDefault: true }).id;
    this.bossOther = this.store.addCalendar('u2', 'Other', { sortOrder: 1 }).id;
    this.store.addEvent(this.boss, event('board', 'Board', 'LOCATION:Room 1'));
    this.store.addEvent(this.boss, event('doctor', 'Doctor', 'LOCATION:Clinic', 'DESCRIPTION:Diagnosis', 'CLASS:PRIVATE'), { classification: 'PRIVATE' });
    this.store.addEvent(this.boss, event('secret', 'Secret', 'CLASS:CONFIDENTIAL'), { classification: 'CONFIDENTIAL' });
    this.store.addEvent(this.boss, event('hidden', 'Hidden', 'CLASS:CONFIDENTIAL')); // CONFIDENTIAL in the object only (column PUBLIC)
    this.store.addEvent(this.bossOther, event('other', 'Other event'));
    this.store.shares.push({ calendarId: this.boss, granteeId: 'u1', permission });
  }

  get shared(): bigint { return makeId(calendarFolderCounter(this.boss)); }
  get trash(): bigint { return makeId(folderCounterForRow(this.store.folderByName('mb1', 'Trash').id)); }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY, now: () => NOW }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }

  /** PidLidAppointmentStartWhole / EndWhole of a new appointment (MS-OXOCAL 2.2.1.5 / 2.2.1.6). */
  async times(): Promise<Array<{ tag: number; value: bigint }>> {
    const w = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(2);
    for (const lid of [0x820d, 0x820e]) w.u8(0).bytes(PSETID_APPOINTMENT).u32(lid);
    const r = await this.run(w.toBuffer());
    ok(r, RopId.GetPropertyIdsFromNames);
    r.u16();
    return ['2026-04-14T08:00:00Z', '2026-04-14T09:00:00Z'].map((iso) => ({ tag: tag(r.u16(), PropType.Time), value: toFileTime(new Date(iso)) }));
  }

  async location(): Promise<number> {
    const r = await this.run(new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(1).u8(0).bytes(PSETID_APPOINTMENT).u32(0x8208).toBuffer());
    ok(r, RopId.GetPropertyIdsFromNames);
    r.u16();
    return tag(r.u16(), PropType.String);
  }

  uidsIn(calendarId: string): string[] {
    return this.store.events.filter((e) => e.calendarId === calendarId).map((e) => parseCalendarObject(e.icalData)!.main.uid!.split('@')[0]!).sort();
  }
}

function ok(r: Reader, ropId: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
}

function refused(r: Reader, ec: number, message: string): void {
  assert.equal(responseHead(r).returnValue, ec, message);
}

async function rows(h: Harness, folder: bigint, columns: number[], table: 'contents' | 'hierarchy' = 'contents'): Promise<unknown[][]> {
  const open = table === 'contents' ? rop.getContentsTable(1, 2) : rop.getHierarchyTable(1, 2);
  const r = await h.run(rop.openFolder(0, 1, folder), open, rop.setColumns(2, columns), rop.queryRows(2, 50));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, table === 'contents' ? RopId.GetContentsTable : RopId.GetHierarchyTable); r.u32();
  ok(r, RopId.SetColumns); r.u8();
  return decodeQueryRows(r, columns).rows;
}

async function midOf(h: Harness, folder: bigint, subject: string): Promise<bigint> {
  return (await rows(h, folder, [TAG.Mid, TAG.Subject])).find((x) => x[1] === subject)![0] as bigint;
}

const subjectsIn = async (h: Harness, folder: bigint): Promise<unknown[]> => (await rows(h, folder, [TAG.Subject])).map((x) => x[0]).sort();

test('10.12 a READ share: a "[Geteilt]" subfolder of Calendar with only that calendar, read-only rights; PRIVATE busy, CONFIDENTIAL hidden', async () => {
  const h = new Harness();
  h.store.users.set('u3', { email: 'carol@example.test', displayName: 'Carol' });
  const carol = h.store.addCalendar('u3', 'Calendar', { isDefault: true, sortOrder: 1 });
  h.store.shares.push({ calendarId: carol.id, granteeId: 'u1', permission: 'READ' });
  decodeLogon(await h.run(rop.logon(0)));

  const folders = await rows(h, CALENDAR, [TAG.DisplayName, TAG.FolderId], 'hierarchy');
  assert.deepEqual(folders, [['[Geteilt] Calendar', h.shared], ['[Geteilt] Calendar (Carol)', makeId(calendarFolderCounter(carol.id))]],
    'shared calendars only; a second one of the same name carries its owner; never the owner\'s other calendars');
  assert.deepEqual(await subjectsIn(h, CALENDAR), ['Review'], 'the own Calendar folder keeps the own default calendar');

  let r = await h.run(rop.openFolder(0, 1, h.shared), rop.getPropertiesSpecific(1, [Tag.Rights, Tag.Access, Tag.ContentCount]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.Rights, Tag.Access, Tag.ContentCount]), [...READ_ONLY_RIGHTS, 2], 'the count leaves out the hidden events');

  const location = await h.location();
  const seen = (await rows(h, h.shared, [TAG.Subject, location])).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  assert.deepEqual(seen.map((x) => x[0]), ['Beschäftigt', 'Board'], 'PRIVATE masked, both CONFIDENTIAL events hidden');
  assert.equal(seen[1]![1], 'Room 1');
  assert.notEqual(seen[0]![1], 'Clinic', 'a masked event has no location');

  const doctor = await midOf(h, h.shared, 'Beschäftigt');
  r = await h.run(rop.openMessage(1, 3, h.shared, doctor), rop.getPropertiesSpecific(3, [TAG.Subject, TAG.Body]));
  decodeOpenMessage(r);
  ok(r, RopId.GetPropertiesSpecific);
  assert.equal(JSON.stringify(readRow(r, [TAG.Subject, TAG.Body])).includes('Diagnosis'), false, 'no description');
});

test('10.12 a READ share is read-only: create, change, delete, move away, rename and delete the folder are refused', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const board = await midOf(h, h.shared, 'Board');
  let r = await h.run(
    rop.openFolder(0, 1, h.shared), rop.createMessage(1, 2, h.shared),
    rop.openMessage(1, 3, h.shared, board), rop.setProperties(3, [{ tag: TAG.Subject, value: 'Board v2' }]), rop.saveChangesMessage(3, 3),
    rop.deleteMessages(1, [board]), rop.openFolder(0, 4, h.trash), rop.moveCopyMessages(1, 4, [board], false),
    rop.openFolder(0, 5, CALENDAR), rop.deleteFolder(5, h.shared), rop.setProperties(1, [{ tag: TAG.DisplayName, value: 'Mine now' }]),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  refused(r, Ec.AccessDenied, 'no appointment in a read-only calendar');
  decodeOpenMessage(r);
  refused(r, Ec.AccessDenied, 'opened read-only');
  refused(r, Ec.AccessDenied, 'not saved');
  refused(r, Ec.AccessDenied, 'not deleted'); r.u8(); // PartialCompletion
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  refused(r, Ec.AccessDenied, 'not moved to Deleted Items'); r.u8();
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  refused(r, Ec.AccessDenied, 'a shared calendar is never deleted'); r.u8();
  refused(r, Ec.AccessDenied, 'a shared calendar is never renamed');
  r = await h.run(new Writer().u8(RopId.MoveFolder).u8(0).u8(5).u8(4).u8(0).u8(1).u64(h.shared).utf16Z('[Geteilt] Calendar').toBuffer());
  refused(r, Ec.AccessDenied, '10.17.1: a shared calendar moved into Deleted Items is not deleted'); r.u8();
  assert.deepEqual(h.uidsIn(h.boss), ['board', 'doctor', 'hidden', 'secret']);
  assert.equal(h.store.eventWrites.length, 0);
  assert.deepEqual(h.store.calendars.map((c) => c.name), ['Calendar', 'Calendar', 'Other'], 'never renamed');
});

test('10.12 a WRITE share: appointments created and changed in the owner\'s calendar; masked events and moves to another owner refused', async () => {
  const h = new Harness('WRITE');
  decodeLogon(await h.run(rop.logon(0)));
  let r = await h.run(rop.openFolder(0, 1, h.shared), rop.getPropertiesSpecific(1, [Tag.Rights]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.notDeepEqual(readRow(r, [Tag.Rights]), [READ_ONLY_RIGHTS[0]]);

  const board = await midOf(h, h.shared, 'Board');
  const doctor = await midOf(h, h.shared, 'Beschäftigt');
  r = await h.run(
    rop.openFolder(0, 1, h.shared), rop.createMessage(1, 2, h.shared),
    rop.setProperties(2, [{ tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Lunch' }, ...await h.times()]),
    rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: 'carol@example.test', name: 'Carol' }]), rop.saveChangesMessage(2, 2),
    rop.openMessage(1, 3, h.shared, board), rop.setProperties(3, [{ tag: TAG.Subject, value: 'Board v2' }]), rop.saveChangesMessage(3, 3),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.ModifyRecipients);
  ok(r, RopId.SaveChangesMessage);
  const lunch = h.store.events.filter((e) => e.calendarId === h.boss && e.icalData.includes('SUMMARY:Lunch'));
  assert.equal(lunch.length, 1, 'created in the owner\'s calendar');
  assert.equal(parseCalendarObject(lunch[0]!.icalData)!.main.organizer, 'boss@example.test', 'the calendar owner organizes');
  assert.match(h.store.events.find((e) => e.icalData.includes('UID:board@'))!.icalData, /SUMMARY:Board v2/);

  const before = h.store.events.find((e) => e.icalData.includes('UID:doctor@'))!.icalData;
  r = await h.run(rop.openMessage(1, 3, h.shared, doctor), rop.setProperties(3, [{ tag: TAG.Subject, value: 'Mine' }]), rop.deleteMessages(1, [doctor]),
    rop.openFolder(0, 4, CALENDAR), rop.moveCopyMessages(1, 4, [board], false));
  decodeOpenMessage(r);
  refused(r, Ec.AccessDenied, 'a masked event is opened read-only');
  refused(r, Ec.AccessDenied, 'a masked event is not deleted'); r.u8();
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.MoveCopyMessages);
  assert.equal(r.u8(), 1, 'PartialCompletion: an event never leaves its owner');
  assert.equal(h.store.events.find((e) => e.icalData.includes('UID:doctor@'))!.icalData, before);
  assert.deepEqual(h.uidsIn(h.main), ['review']);
});

test('12.8 the owner\'s categories: not served to a WRITE grantee, whose own Keywords do not replace them', async () => {
  const h = new Harness('WRITE');
  const uid = 'tagged@example.test';
  h.store.addEvent(h.boss, event('tagged', 'Tagged', 'CATEGORIES:Kunde'));
  decodeLogon(await h.run(rop.logon(0)));
  const name = Buffer.from('Keywords', 'utf16le');
  let r = await h.run(new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(1)
    .u8(1).bytes(Buffer.from('2903020000000000c000000000000046', 'hex')).u8(name.length + 2).bytes(name).u16(0).toBuffer());
  ok(r, RopId.GetPropertyIdsFromNames); r.u16();
  const keywords = tag(r.u16(), PropType.MultipleString);
  const mid = await midOf(h, h.shared, 'Tagged');
  r = await h.run(rop.openFolder(0, 1, h.shared), rop.openMessage(1, 3, h.shared, mid), rop.getPropertiesSpecific(3, [keywords]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  decodeOpenMessage(r);
  ok(r, RopId.GetPropertiesSpecific);
  assert.equal(r.u8(), 1, 'flagged row: the property is not there');
  r = await h.run(rop.setProperties(3, [{ tag: keywords, value: ['Mine'] }, { tag: TAG.Subject, value: 'Tagged v2' }]), rop.saveChangesMessage(3, 3));
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  const main = parseCalendarObject(h.store.events.find((e) => e.icalData.includes(uid))!.icalData)!.main;
  assert.deepEqual([main.summary, main.categories], ['Tagged v2', ['Kunde']]);

  // an event without categories (one from before 12.8.0 has the owner's in its property bag), and a new one
  const old = h.store.events.find((e) => e.icalData.includes('UID:board@'))!;
  h.store.bags.set(old.id, { eventUpdatedAt: old.updatedAt, props: Buffer.from(JSON.stringify([[PropType.MultipleString, ['Alt'], { k: 1, g: '2903020000000000c000000000000046', n: 'Keywords' }]])) });
  const board = await midOf(h, h.shared, 'Board');
  r = await h.run(rop.openFolder(0, 1, h.shared), rop.openMessage(1, 3, h.shared, board), rop.getPropertiesSpecific(3, [keywords]),
    rop.setProperties(3, [{ tag: keywords, value: ['Mine'] }, { tag: TAG.Subject, value: 'Board v2' }]), rop.saveChangesMessage(3, 3),
    rop.createMessage(1, 2, h.shared), rop.setProperties(2, [{ tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'New' }, { tag: keywords, value: ['Mine'] }, ...await h.times()]), rop.saveChangesMessage(2, 2));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  decodeOpenMessage(r);
  ok(r, RopId.GetPropertiesSpecific);
  assert.equal(r.u8(), 1, 'nor from the property bag'); r.u8(); r.u32();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8(); r.u64();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  for (const [summary, kept] of [['Board v2', true], ['New', false]] as const) {
    const e = h.store.events.find((x) => x.icalData.includes(`SUMMARY:${summary}`))!;
    const bag = String(h.store.bags.get(e.id)?.props ?? '');
    assert.deepEqual([parseCalendarObject(e.icalData)!.main.categories, bag.includes('Mine'), bag.includes('Alt')], [[], false, kept], summary);
  }
});

test('10.12 delegated logons show the delegator\'s calendars (masked) and write them with full access; shared mailboxes have none', async () => {
  const h = new Harness();
  h.store.addMailbox({ mailboxId: 'mb2', kind: 'delegated', email: 'boss@example.test', displayName: 'Boss', readOnly: false, directoryId: 'u2' });
  h.store.addMailbox({ mailboxId: 'mb3', kind: 'shared', email: 'team@example.test', displayName: 'Team', readOnly: false, directoryId: 'sm1' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb2')!, h.store.mailboxes.get('mb3')!]);
  decodeLogon(await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=u2')));
  assert.deepEqual(await subjectsIn(h, CALENDAR), ['Beschäftigt', 'Board']);
  assert.deepEqual((await rows(h, CALENDAR, [TAG.DisplayName], 'hierarchy')).map((x) => x[0]), ['Other'], 'the delegator\'s calendars, no share of the delegate');
  const r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.createMessage(1, 2, CALENDAR),
    rop.setProperties(2, [{ tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Booked' }, ...await h.times()]), rop.saveChangesMessage(2, 2));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  assert.equal(h.store.events.filter((e) => e.calendarId === h.boss && e.icalData.includes('SUMMARY:Booked')).length, 1);

  // the delegator's calendars themselves stay the owner's: no create, rename or delete, also with full access
  const other = makeId(calendarFolderCounter(h.bossOther));
  const folders = await h.run(rop.openFolder(0, 1, CALENDAR), rop.createFolder(1, 3, 'Mine'), rop.openFolder(0, 4, other),
    rop.setProperties(4, [{ tag: TAG.DisplayName, value: 'Renamed' }]), rop.deleteFolder(1, other, 0x04));
  ok(folders, RopId.OpenFolder); folders.u8(); folders.u8();
  refused(folders, Ec.AccessDenied, 'a delegate creates no calendar');
  ok(folders, RopId.OpenFolder); folders.u8(); folders.u8();
  refused(folders, Ec.AccessDenied, 'a delegate renames no calendar');
  refused(folders, Ec.AccessDenied, 'a delegate deletes no calendar');
  assert.deepEqual(h.store.calendars.filter((c) => c.userId === 'u2').map((c) => c.name).sort(), ['Calendar', 'Other']);

  h.handles = [U, U, U, U, U, U, U, U];
  decodeLogon(await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=sm1')));
  assert.deepEqual(await subjectsIn(h, CALENDAR), []);
  assert.deepEqual(await rows(h, CALENDAR, [TAG.DisplayName], 'hierarchy'), []);
});

test('10.12 review: a full-access delegate\'s calendar folders advertise event rights only — no owner, subfolder or folder-delete rights', async () => {
  const folderRights = async (h: Harness, folder: bigint): Promise<unknown[]> => {
    const r = await h.run(rop.openFolder(0, 1, folder), rop.getPropertiesSpecific(1, [Tag.Rights, Tag.Access]));
    ok(r, RopId.OpenFolder); r.u8(); r.u8();
    ok(r, RopId.GetPropertiesSpecific);
    return readRow(r, [Tag.Rights, Tag.Access]);
  };
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  assert.deepEqual(await folderRights(h, CALENDAR), [0x7fb, 0x3f], 'the owner: owner rights, full access');

  h.store.addMailbox({ mailboxId: 'mb2', kind: 'delegated', email: 'boss@example.test', displayName: 'Boss', readOnly: false, directoryId: 'u2' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb2')!]);
  h.handles = [U, U, U, U, U, U, U, U];
  decodeLogon(await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=u2')));
  // ReadAny | Create | EditOwned | DeleteOwned | EditAny | DeleteAny | FolderVisible; Modify | Read | CreateContents | CreateAssociated
  for (const folder of [CALENDAR, makeId(calendarFolderCounter(h.bossOther))]) {
    const [rights, access] = await folderRights(h, folder) as [number, number];
    assert.equal(rights, 0x47b, 'editor rights');
    assert.equal(rights & (0x80 | 0x100 | 0x200), 0, 'no CreateSubFolder / FolderOwner / FolderContact');
    assert.equal(access, 0x33, 'no Delete / CreateHierarchy');
  }
  const inbox = makeId(folderCounterForRow(h.store.folderByName('mb2', 'INBOX').id));
  assert.deepEqual(await folderRights(h, inbox), [0x7fb, 0x3f], 'mail folders of the delegation are unchanged');
});

test('10.12 Deleted Items: a moved appointment stays an appointment there; moved back it is the event again; hard delete stays hard', async () => {
  const h = new Harness('WRITE');
  h.store.addMessage(h.store.folderByName('mb1', 'INBOX').id, { subject: 'Mail' });
  decodeLogon(await h.run(rop.logon(0)));
  const review = await midOf(h, CALENDAR, 'Review');
  const board = await midOf(h, h.shared, 'Board');
  let r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.openFolder(0, 2, h.trash), rop.openFolder(0, 3, h.shared),
    rop.moveCopyMessages(1, 2, [review], false), rop.moveCopyMessages(3, 2, [board], false));
  for (let i = 0; i < 3; i++) { ok(r, RopId.OpenFolder); r.u8(); r.u8(); }
  ok(r, RopId.MoveCopyMessages); assert.equal(r.u8(), 0);
  ok(r, RopId.MoveCopyMessages); assert.equal(r.u8(), 0);
  assert.deepEqual([h.uidsIn(h.main), h.uidsIn(h.boss)], [[], ['doctor', 'hidden', 'secret']], 'the events are gone');
  const trashed = await rows(h, h.trash, [TAG.Subject, TAG.MessageClass]);
  assert.deepEqual(trashed.sort(), [['Board', 'IPM.Appointment'], ['Review', 'IPM.Appointment']]);

  const kept = await midOf(h, h.trash, 'Review');
  r = await h.run(rop.openFolder(0, 2, h.trash), rop.openMessage(2, 4, h.trash, kept), rop.getPropertiesSpecific(4, [TAG.MessageClass, Tag.StartDate]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  decodeOpenMessage(r);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [TAG.MessageClass, Tag.StartDate]), ['IPM.Appointment', toFileTime(new Date('2026-03-10T09:00:00Z'))], 'opened as the appointment');

  // back into a calendar: the event again (the same UID), the message goes; mail never becomes an appointment
  const mail = await midOf(h, makeId(folderCounterForRow(h.store.folderByName('mb1', 'INBOX').id)), 'Mail');
  const boardMsg = await midOf(h, h.trash, 'Board');
  r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.openFolder(0, 2, h.trash), rop.openFolder(0, 3, h.shared),
    rop.moveCopyMessages(2, 1, [kept], false), rop.moveCopyMessages(2, 3, [boardMsg], false),
    rop.openFolder(0, 5, makeId(folderCounterForRow(h.store.folderByName('mb1', 'INBOX').id))), rop.moveCopyMessages(5, 1, [mail], false));
  for (let i = 0; i < 3; i++) { ok(r, RopId.OpenFolder); r.u8(); r.u8(); }
  ok(r, RopId.MoveCopyMessages); assert.equal(r.u8(), 0);
  ok(r, RopId.MoveCopyMessages); assert.equal(r.u8(), 0);
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  refused(r, Ec.NotSupported, 'mail into a calendar'); r.u8();
  assert.deepEqual([h.uidsIn(h.main), h.uidsIn(h.boss)], [['review'], ['board', 'doctor', 'hidden', 'secret']], 'restored where they were moved');
  assert.deepEqual(await subjectsIn(h, h.trash), [], 'gone from Deleted Items');

  // a full mailbox keeps the event; a hard delete keeps nothing
  h.store.quotaFull = true;
  const again = await midOf(h, CALENDAR, 'Review');
  r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.openFolder(0, 2, h.trash), rop.moveCopyMessages(1, 2, [again], false));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  refused(r, Ec.QuotaExceeded, 'quota');
  assert.deepEqual(h.uidsIn(h.main), ['review']);
  h.store.quotaFull = false;
  r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.deleteMessages(1, [await midOf(h, CALENDAR, 'Review')]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.DeleteMessages);
  assert.deepEqual([h.uidsIn(h.main), await subjectsIn(h, h.trash)], [[], []]);
});

test('10.12 a deleted appointment is not restored into a read-only calendar', async () => {
  const h = new Harness('READ');
  decodeLogon(await h.run(rop.logon(0)));
  let r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.openFolder(0, 2, h.trash), rop.moveCopyMessages(1, 2, [await midOf(h, CALENDAR, 'Review')], false));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.MoveCopyMessages);
  const kept = await midOf(h, h.trash, 'Review');
  r = await h.run(rop.openFolder(0, 2, h.trash), rop.openFolder(0, 3, h.shared), rop.moveCopyMessages(2, 3, [kept], false));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  refused(r, Ec.AccessDenied, 'read-only calendar');
  assert.deepEqual([h.uidsIn(h.boss), await subjectsIn(h, h.trash)], [['board', 'doctor', 'hidden', 'secret'], ['Review']]);
});
