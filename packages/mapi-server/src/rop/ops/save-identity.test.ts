/**
 * 10.14.1: what a client reads from a Message object right after RopSaveChangesMessage —
 * the server-assigned identity (MS-OXCMSG 3.2.5.3, MS-OXCFXICS 2.2.1.2) and the access
 * (MS-OXCPRPT 2.2.1.1 / 2.2.1.2) — and the debug descriptions of objects and tags.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { RopId } from '../codes.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import {
  rop, ropInput, ropOutput, decodeLogon, decodeOpenMessage, decodeQueryRows, readRow, responseHead, Writer, type Reader,
} from '../../testing/mapi-client.js';
import { PropType, Tag, tag } from '../../props/tags.js';
import { toFileTime } from '../../props/values.js';
import { makeId } from '../../ids.js';
import { encodeTimeZoneDefinition, zoneRule } from '../../calendar/timezone.js';
import { describeObject, describeTag } from './debug.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const CALENDAR = makeId(11n);
const PSETID_APPOINTMENT = Buffer.from('0220060000000000c000000000000046', 'hex');
const PSETID_COMMON = Buffer.from('0820060000000000c000000000000046', 'hex');
const ft = (iso: string): bigint => toFileTime(new Date(iso));

/** Assigned by the server when the message is stored. */
const IDENTITY = [
  Tag.Mid, Tag.InstID, Tag.FolderId, Tag.ParentFolderId, Tag.EntryId, Tag.ParentEntryId, Tag.RecordKey, Tag.InstanceKey, Tag.SearchKey,
  Tag.SourceKey, Tag.ParentSourceKey, Tag.ChangeKey, Tag.PredecessorChangeList, Tag.ChangeNumber, Tag.CreationTime, Tag.LastModificationTime, Tag.MessageSize,
];
const isError = (v: unknown): boolean => typeof v === 'object' && v !== null && 'error' in v;

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = Array.from({ length: 10 }, () => U);
  now = new Date('2026-03-01T00:00:00Z');
  folderIds: bigint[] = [];
  constructor() {
    this.store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
    this.store.addCalendar('u1', 'Calendar', { isDefault: true });
  }
  async run(...rops: Buffer[]): Promise<Reader> {
    const deps = { session: this.session, store: this.store, registry: ROP_REGISTRY, now: () => this.now };
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), deps, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }
  async logon(): Promise<void> { this.folderIds = decodeLogon(await this.run(rop.logon(0))).folderIds; }
  async ids(names: Array<[Buffer, number]>): Promise<number[]> {
    const w = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(names.length);
    for (const [guid, lid] of names) w.u8(0).bytes(guid).u32(lid);
    const r = await this.run(w.toBuffer());
    ok(r);
    return Array.from({ length: r.u16() }, () => r.u16());
  }
  /** RopGetPropertiesSpecific on the object at `index`. */
  async read(index: number, tags: number[]): Promise<unknown[]> {
    const r = await this.run(rop.getPropertiesSpecific(index, tags));
    ok(r);
    return readRow(r, tags);
  }
}

function ok(r: Reader): void {
  const head = responseHead(r);
  assert.equal(head.returnValue, 0, `ROP 0x${head.ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
}

test('10.14.1 a new appointment has its stored identity on the open object right after the save, as reopened and as its table row', async () => {
  const h = new Harness();
  await h.logon();
  const [startId, endId, tzId, reminderSetId] = await h.ids([[PSETID_APPOINTMENT, 0x820d], [PSETID_APPOINTMENT, 0x820e], [PSETID_APPOINTMENT, 0x825e], [PSETID_COMMON, 0x8503]]);
  const START = tag(startId!, PropType.Time);
  const END = tag(endId!, PropType.Time);
  const TZ_START = tag(tzId!, PropType.Binary);
  const REMINDER_SET = tag(reminderSetId!, PropType.Boolean);
  const zone = encodeTimeZoneDefinition('W. Europe Standard Time', [zoneRule('Europe/Berlin', 2026)], 0, false);
  const cols = [...IDENTITY, Tag.Access, Tag.AccessLevel, Tag.Read, Tag.HasAttachments, Tag.DisplayTo, Tag.Subject, START, REMINDER_SET];

  let r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.createMessage(1, 2, CALENDAR));
  ok(r); r.u8(); r.u8(); ok(r); r.u8();
  const before = await h.read(2, [Tag.EntryId, Tag.SourceKey, Tag.ChangeKey, Tag.Access, Tag.AccessLevel]);
  assert.deepEqual(before.slice(0, 3).map(isError), [true, true, true], 'nothing is assigned before the first save');
  assert.deepEqual(before.slice(3), [0x07, 1], 'the client may change the message it created');

  r = await h.run(
    rop.setProperties(2, [
      { tag: Tag.MessageClass, value: 'IPM.Appointment' }, { tag: Tag.Subject, value: 'Review' },
      { tag: START, value: ft('2026-04-14T08:00:00Z') }, { tag: END, value: ft('2026-04-14T08:30:00Z') }, { tag: TZ_START, value: zone },
    ]),
    rop.saveChangesMessage(2, 2),
    rop.getPropertiesSpecific(2, cols),
  );
  ok(r); assert.equal(r.u16(), 0);
  ok(r); r.u8();
  const mid = r.u64();
  ok(r);
  const saved = readRow(r, cols);
  assert.deepEqual(cols.filter((_c, i) => isError(saved[i])), [], 'every property is on the saved object');
  assert.equal(saved[0], mid);
  assert.deepEqual(saved.slice(IDENTITY.length, IDENTITY.length + 5), [0x07, 1, true, false, '']);

  r = await h.run(rop.openMessage(1, 3, CALENDAR, mid), rop.getPropertiesSpecific(3, cols));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r);
  assert.deepEqual(saved, readRow(r, cols), 'the same values as the message opened again');

  r = await h.run(rop.getContentsTable(1, 4), rop.setColumns(4, cols), rop.queryRows(4, 10));
  ok(r); r.u32(); ok(r); r.u8();
  assert.deepEqual(decodeQueryRows(r, cols).rows, [saved], 'and as its row in the contents table');
  assert.deepEqual((await h.read(2, [TZ_START]))[0], zone, 'what the client set stays as it set it');

  // a second save in place: the same identity, the new version
  h.now = new Date('2026-03-02T00:00:00Z');
  r = await h.run(rop.setProperties(2, [{ tag: Tag.Subject, value: 'Review v2' }]), rop.saveChangesMessage(2, 2));
  ok(r); r.u16(); ok(r);
  const again = await h.read(2, cols);
  const at = (list: unknown[], t: number): unknown => list[cols.indexOf(t)];
  assert.deepEqual(at(again, Tag.EntryId), at(saved, Tag.EntryId));
  assert.notDeepEqual(at(again, Tag.ChangeKey), at(saved, Tag.ChangeKey));
  assert.equal(at(again, Tag.Subject), 'Review v2');
  r = await h.run(rop.release(3), rop.openMessage(1, 3, CALENDAR, mid, 0x00), rop.getPropertiesSpecific(3, cols));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r);
  const readOnly = readRow(r, cols);
  assert.deepEqual([at(readOnly, Tag.Access), at(readOnly, Tag.AccessLevel)], [0x02, 0], 'opened read-only');
  assert.deepEqual(readOnly.filter((_v, i) => i < IDENTITY.length), again.slice(0, IDENTITY.length));
});

test('10.14.1 a saved draft and a saved folder-associated message have their identity on the open object', async () => {
  const h = new Harness();
  await h.logon();
  const keys = [Tag.Mid, Tag.EntryId, Tag.RecordKey, Tag.InstanceKey, Tag.SourceKey, Tag.ChangeKey, Tag.PredecessorChangeList, Tag.LastModificationTime];
  const cols = [Tag.DisplayName, Tag.FolderId];
  let r = await h.run(rop.openFolder(0, 1, h.folderIds[3]!), rop.getHierarchyTable(1, 2), rop.setColumns(2, cols), rop.queryRows(2, 50));
  ok(r); r.u8(); r.u8(); ok(r); r.u32(); ok(r); r.u8();
  const drafts = decodeQueryRows(r, cols).rows.find((x) => x[0] === 'Drafts')![1] as bigint;

  r = await h.run(rop.openFolder(0, 1, drafts), rop.createMessage(1, 3, drafts), rop.setProperties(3, [{ tag: Tag.Subject, value: 'Status' }]), rop.saveChangesMessage(3, 3));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r); r.u8();
  const draftId = r.u64();
  const draft = await h.read(3, keys);
  assert.deepEqual(keys.filter((_k, i) => isError(draft[i])), []);
  r = await h.run(rop.openMessage(1, 4, drafts, draftId), rop.getPropertiesSpecific(4, keys));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r);
  assert.deepEqual(draft, readRow(r, keys));

  const createAssociated = new Writer().u8(RopId.CreateMessage).u8(0).u8(1).u8(5).u16(1252).u64(CALENDAR).u8(1).toBuffer();
  r = await h.run(rop.openFolder(0, 1, CALENDAR), createAssociated, rop.setProperties(5, [{ tag: Tag.MessageClass, value: 'IPM.Configuration.Calendar' }]), rop.saveChangesMessage(5, 5));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r); r.u8();
  const faiId = r.u64();
  const fai = await h.read(5, keys);
  assert.deepEqual(keys.filter((_k, i) => isError(fai[i])), []);
  r = await h.run(rop.openMessage(1, 6, CALENDAR, faiId), rop.getPropertiesSpecific(6, keys));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r);
  assert.deepEqual(fai, readRow(r, keys));
});

test('10.14.1 debug descriptions: objects by kind and ID, named properties by set and LID, no content', async () => {
  const h = new Harness();
  await h.logon();
  const [startId] = await h.ids([[PSETID_APPOINTMENT, 0x820d]]);
  const r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.createMessage(1, 2, CALENDAR), rop.setProperties(2, [{ tag: Tag.Subject, value: 'Secret plan' }]));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r);
  const message = h.session.objects.get(h.handles[2]!);
  const described = describeObject(message);
  assert.match(described, /^appointment\(folder 11, mid 0x[0-9a-f]+, IPM\.Appointment, not stored\)$/);
  assert.ok(!described.includes('Secret'));
  assert.equal(describeObject(h.session.objects.get(h.handles[1]!)), 'folder(11)');
  assert.equal(describeTag(message.logon.named, Tag.EntryId), '0x0fff0102');
  assert.equal(describeTag(message.logon.named, tag(startId!, PropType.Time)), `0x${startId!.toString(16)}0040(02200600:0x820d)`);
});
