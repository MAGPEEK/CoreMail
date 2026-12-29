/**
 * ROP handlers against the in-memory store: request parsing and response
 * bytes per ROP, and the vertical slice Logon → Inbox → contents table →
 * OpenMessage → body stream → CreateMessage → recipients → Save → Submit.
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
  rop, ropInput, ropOutput, decodeLogon, decodeQueryRows, decodeOpenMessage, decodeReadRecipients, readRow, responseHead, Writer, TAG,
  type Reader,
} from '../../testing/mapi-client.js';
import { Tag, PropType, tag } from '../../props/tags.js';
import { folderCounterForRow, folderEntryId, makeId, storeGuids } from '../../ids.js';
import { PS_MAPI } from '../../props/named.js';
import { MAX_ATTACHMENTS, MAX_RECIPIENTS } from './message.js';
import { MAX_RESTRICTION_NODES } from './table.js';
import { sessionFootprint } from '../../objects/footprint.js';
import { BufferReader, WireFormatError } from '../../wire/reader.js';
import { logonRops } from './logon.js';
import { folderRops } from './folder.js';
import { tableRops } from './table.js';
import { messageRops } from './message.js';
import { propertyRops } from './property.js';
import { streamRops } from './stream.js';
import { syncRops } from './sync.js';
import { syncImportRops } from './sync-import.js';
import { transportRops } from './transport.js';
import { fastTransferRops } from './fast-transfer.js';
import { unsupportedRops } from './unsupported.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = [U, U, U, U, U, U, U, U];
  folderIds: bigint[] = [];

  constructor() {
    this.store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
  }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }

  async logon(): Promise<void> {
    this.folderIds = decodeLogon(await this.run(rop.logon(0))).folderIds;
  }

  get inbox(): bigint { return this.folderIds[4]!; }
  get outbox(): bigint { return this.folderIds[5]!; }
}

function ok(r: Reader, ropId: number, index?: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
  if (index !== undefined) assert.equal(head.index, index);
}

test('GetReceiveFolder returns the Inbox id and an empty explicit class', async () => {
  const h = new Harness();
  await h.logon();
  const r = await h.run(rop.getReceiveFolder(0));
  ok(r, RopId.GetReceiveFolder, 0);
  assert.equal(r.u64(), h.inbox);
  assert.equal(r.asciiZ(), '');
});

test('OpenFolder + GetHierarchyTable on the IPM subtree lists the CoreMail folders, the Outbox and the desktop client special folders', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, h.folderIds[3]!), rop.getHierarchyTable(1, 2));
  ok(r, RopId.OpenFolder, 1);
  assert.deepEqual([r.u8(), r.u8()], [0, 0], 'HasRules, IsGhosted');
  ok(r, RopId.GetHierarchyTable, 2);
  assert.equal(r.u32(), 12, 'six default folders + Outbox + Calendar, Contacts, Journal, Notes, Tasks');
  r = await h.run(rop.setColumns(2, [TAG.DisplayName, TAG.FolderId]), rop.queryRows(2, 50));
  ok(r, RopId.SetColumns, 2);
  assert.equal(r.u8(), 0, 'TableStatus complete');
  const q = decodeQueryRows(r, [TAG.DisplayName, TAG.FolderId]);
  assert.equal(q.origin, 2, 'cursor at the end');
  assert.deepEqual(q.rows.map((x) => x[0]).sort(), ['Archive', 'Calendar', 'Contacts', 'Deleted Items', 'Drafts', 'Inbox', 'Journal', 'Junk Email', 'Notes', 'Outbox', 'Sent Items', 'Tasks']);
  assert.ok(q.rows.some((x) => x[1] === h.inbox));
});

test('10.10.18: a desktop client finds its special folders from the Inbox and the root folder; they take no items', async () => {
  const h = new Harness();
  await h.logon();
  const pim = [Tag.IpmAppointmentEntryId, Tag.IpmContactEntryId, Tag.IpmJournalEntryId, Tag.IpmNoteEntryId, Tag.IpmTaskEntryId];
  for (const fid of [h.inbox, h.folderIds[0]!]) {
    const r = await h.run(rop.openFolder(0, 1, fid), rop.getPropertiesSpecific(1, pim));
    ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
    ok(r, RopId.GetPropertiesSpecific);
    const ids = readRow(r, pim) as Buffer[];
    assert.ok(ids.every((b) => Buffer.isBuffer(b) && b.length === 46), 'folder entry IDs');
    assert.equal(new Set(ids.map((b) => b.toString('hex'))).size, 5, 'five different folders');
  }
  const calendar = makeId(11n);
  let r = await h.run(rop.openFolder(0, 1, calendar), rop.getPropertiesSpecific(1, [Tag.ContainerClass, Tag.ContentCount]));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.ContainerClass, Tag.ContentCount]), ['IPF.Appointment', 0]);
  r = await h.run(rop.createMessage(0, 2, calendar));
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'no items in the special folders yet');
});

test('10.10.18: the Reminders search folder is found from the Inbox; its search criteria round-trip; other folders are no search folders', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getPropertiesSpecific(1, [Tag.RemindersOnlineEntryId]));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.equal((readRow(r, [Tag.RemindersOnlineEntryId])[0] as Buffer).length, 46);
  const reminders = makeId(16n);
  const res = new Writer().u8(0x08).u32(TAG.Subject).toBuffer(); // RES_EXIST
  const set = new Writer().u8(RopId.SetSearchCriteria).u8(0).u8(1).u16(res.length).bytes(res).u16(1).u64(h.inbox).u32(0x04).toBuffer();
  const get = new Writer().u8(RopId.GetSearchCriteria).u8(0).u8(1).u8(1).u8(1).u8(1).toBuffer();
  r = await h.run(rop.openFolder(0, 1, reminders), rop.getPropertiesSpecific(1, [Tag.FolderType, Tag.ContainerClass]), set, get);
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.FolderType, Tag.ContainerClass]), [2, 'Outlook.Reminder']);
  ok(r, RopId.SetSearchCriteria, 1);
  ok(r, RopId.GetSearchCriteria, 1);
  assert.equal(r.u16(), res.length);
  assert.deepEqual(r.bytes(res.length), res);
  assert.equal(r.u8(), 0, 'LogonId');
  assert.equal(r.u16(), 1);
  assert.equal(r.u64(), h.inbox);
  assert.equal(r.u32(), 0x1000, 'SEARCH_COMPLETE');
  r = await h.run(rop.openFolder(0, 1, h.inbox), get);
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.NotSearchFolder);
});

test('10.10.18: folder pointers a client sets on the Inbox are kept and change its change key; other tags stay computed', async () => {
  const h = new Harness();
  await h.logon();
  const tags = [Tag.AdditionalRenEntryIdsEx, Tag.IpmAppointmentEntryId, Tag.ChangeKey];
  const read = async (): Promise<unknown[]> => {
    const r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getPropertiesSpecific(1, tags));
    ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
    ok(r, RopId.GetPropertiesSpecific);
    return readRow(r, tags);
  };
  const before = await read();
  const blob = Buffer.from('0180040000', 'hex');
  const r = await h.run(rop.openFolder(0, 1, h.inbox), rop.setProperties(1, [
    { tag: Tag.AdditionalRenEntryIdsEx, value: blob }, { tag: Tag.IpmAppointmentEntryId, value: Buffer.from('ff', 'hex') },
  ]));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.SetProperties, 1);
  assert.deepEqual([...h.store.pointers.get('mb1')!.keys()], [Tag.AdditionalRenEntryIdsEx], 'only pointer tags are stored');
  const after = await read();
  assert.deepEqual(after[0], blob);
  assert.deepEqual(after[1], before[1], 'the server-provided Calendar ID stays');
  assert.notDeepEqual(after[2], before[2], 'new change key: a cached client downloads the Inbox again');
});

test('10.10.18: DeletePropertiesNoReplicate on a folder and GetPermissionsTable (10.15.0: the reserved entries) succeed', async () => {
  const h = new Harness();
  await h.logon();
  const del = new Writer().u8(RopId.DeletePropertiesNoReplicate).u8(0).u8(1).u16(1).u32(TAG.Subject).toBuffer();
  const perms = new Writer().u8(RopId.GetPermissionsTable).u8(0).u8(1).u8(2).u8(0).toBuffer();
  const r = await h.run(rop.openFolder(0, 1, h.inbox), del, perms, rop.setColumns(2, [TAG.DisplayName]), rop.queryRows(2, 10));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.DeletePropertiesNoReplicate, 1);
  assert.equal(r.u16(), 0, 'no property problems');
  ok(r, RopId.GetPermissionsTable, 2);
  ok(r, RopId.SetColumns, 2); r.u8();
  assert.equal(decodeQueryRows(r, [TAG.DisplayName]).rows.length, 2, 'default and anonymous');
});

test('10.23: the sync helper folders a client names in AdditionalRenEntryIds are marked clientHidden; Junk and other folders are not', async () => {
  const h = new Harness();
  const sync = h.store.addFolder('mb1', 'Synchronisierungsprobleme', null);
  const conflicts = h.store.addFolder('mb1', 'Synchronisierungsprobleme.Konflikte', sync.id, 'Konflikte');
  const other = h.store.addFolder('mb1', 'Projekte', null);
  await h.logon();
  const fe = (id: string): Buffer => folderEntryId(storeGuids('mb1'), folderCounterForRow(id));
  const r = await h.run(rop.openFolder(0, 1, h.inbox), rop.setProperties(1, [
    { tag: Tag.AdditionalRenEntryIds, value: [fe(conflicts.id), fe(sync.id), Buffer.alloc(0), Buffer.alloc(0), fe(other.id)] },
  ]));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.SetProperties, 1);
  const hidden = (id: string): boolean => h.store.folders.find((x) => x.id === id)?.clientHidden === true;
  assert.equal(hidden(sync.id), true);
  assert.equal(hidden(conflicts.id), true);
  assert.equal(hidden(other.id), false, 'entry 4 is the Junk slot, never hidden');

  const inboxRow = h.store.folders.find((x) => x.mailboxId === 'mb1' && x.name === 'INBOX')!;
  const r2 = await h.run(rop.openFolder(0, 1, h.inbox), rop.setProperties(1, [{ tag: Tag.AdditionalRenEntryIds, value: [fe(inboxRow.id)] }]));
  ok(r2, RopId.OpenFolder, 1); r2.u8(); r2.u8();
  ok(r2, RopId.SetProperties, 1);
  assert.equal(hidden(inboxRow.id), false, 'a default folder is never hidden');
});

test('12.6.3: the Quick Step and conversation action folders of AdditionalRenEntryIdsEx are marked clientHidden, RSS Feeds is not', async () => {
  const h = new Harness();
  const rss = h.store.addFolder('mb1', 'RSS-Feeds', null);
  const actions = h.store.addFolder('mb1', 'Einstellungen für Unterhaltungsaktionen', null);
  const quick = h.store.addFolder('mb1', 'Einstellungen für QuickSteps', null);
  await h.logon();
  const rec = (id: number, data: Buffer): Buffer => { const b = Buffer.alloc(4); b.writeUInt16LE(id, 0); b.writeUInt16LE(data.length, 2); return Buffer.concat([b, data]); };
  const block = (id: number, folderId: string): Buffer => rec(id, rec(1, folderEntryId(storeGuids('mb1'), folderCounterForRow(folderId))));
  const r = await h.run(rop.openFolder(0, 1, h.inbox), rop.setProperties(1, [
    { tag: Tag.AdditionalRenEntryIdsEx, value: Buffer.concat([block(0x8001, rss.id), block(0x8006, actions.id), block(0x8007, quick.id)]) },
  ]));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.SetProperties, 1);
  const hidden = (id: string): boolean => h.store.folders.find((x) => x.id === id)?.clientHidden === true;
  assert.deepEqual([rss, actions, quick].map((f) => hidden(f.id)), [false, true, true]);
});

test('10.10.18 review: a mail folder named like a special folder is shown apart; a delegate cannot set folder pointers', async () => {
  const h = new Harness();
  h.store.addFolder('mb1', 'Notes', null);
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, h.folderIds[3]!), rop.getHierarchyTable(1, 2), rop.setColumns(2, [TAG.DisplayName]), rop.queryRows(2, 50));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetHierarchyTable, 2); r.u32();
  ok(r, RopId.SetColumns); r.u8();
  const names = decodeQueryRows(r, [TAG.DisplayName]).rows.map((x) => x[0]);
  assert.equal(names.filter((n) => n === 'Notes').length, 1, 'one Notes folder (the server one)');
  assert.ok(names.includes('Notes (mail)'));

  const d = new Harness();
  d.store.addMailbox({ mailboxId: 'mb2', kind: 'delegated', email: 'boss@example.test', displayName: 'Boss', readOnly: false, directoryId: 'u2' });
  d.store.access.set('u1', [d.store.mailboxes.get('mb2')!]);
  const ids = decodeLogon(await d.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=u2'))).folderIds;
  r = await d.run(rop.openFolder(0, 1, ids[4]!), rop.setProperties(1, [{ tag: Tag.AdditionalRenEntryIdsEx, value: Buffer.from('01', 'hex') }]));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.SetProperties, 1);
  assert.equal(d.store.pointers.get('mb2'), undefined, 'not stored for a delegate');
});

test('10.10.18: the store-opening ROPs a desktop client sends all succeed in one Execute', async () => {
  const h = new Harness();
  await h.logon();
  const r = await h.run(
    new Writer().u8(0x49).u8(0).u8(0).toBuffer(), // RopGetAddressTypes
    new Writer().u8(0x47).u8(0).u8(0).toBuffer(), // RopSetSpooler
    new Writer().u8(0x6d).u8(0).u8(0).toBuffer(), // RopGetTransportFolder
    new Writer().u8(0x6f).u8(0).u8(0).asciiZ('SMTP').u8(1).toBuffer(), // RopOptionsData
    new Writer().u8(0x7b).u8(0).u8(0).toBuffer(), // RopGetStoreState
    new Writer().u8(0x68).u8(0).u8(0).toBuffer(), // RopGetReceiveFolderTable
    new Writer().u8(0x60).u8(0).u8(0).bytes(Buffer.alloc(16)).toBuffer(), // RopGetPerUserLongTermIds
    new Writer().u8(0x09).u8(0).u8(0).toBuffer(), // RopGetPropertiesList
  );
  ok(r, RopId.GetAddressTypes, 0);
  assert.equal(r.u16(), 2);
  assert.equal(r.u16(), 8);
  assert.deepEqual([r.asciiZ(), r.asciiZ()], ['SMTP', 'EX']);
  ok(r, RopId.SetSpooler, 0);
  ok(r, RopId.GetTransportFolder, 0);
  assert.equal(r.u64(), h.outbox);
  ok(r, RopId.OptionsData, 0);
  assert.deepEqual([r.u8(), r.u16(), r.u16()], [1, 0, 0], 'Reserved, no OptionsInfo, no help file');
  ok(r, RopId.GetStoreState, 0);
  assert.equal(r.u32(), 0);
  ok(r, RopId.GetReceiveFolderTable, 0);
  assert.equal(r.u32(), 4);
  for (const [cls, fid] of [['', h.inbox], ['IPM', h.inbox], ['REPORT.IPM', h.inbox], ['IPC', h.folderIds[0]!]] as const) {
    assert.equal(r.u8(), 0, 'StandardPropertyRow');
    assert.equal(r.u64(), fid);
    assert.equal(r.asciiZ(), cls);
    r.u64();
  }
  ok(r, RopId.GetPerUserLongTermIds, 0);
  assert.equal(r.u16(), 0);
  ok(r, RopId.GetPropertiesList, 0);
  const count = r.u16();
  const tags = Array.from({ length: count }, () => r.u32());
  assert.ok(tags.includes(Tag.IpmSubtreeEntryId), 'store properties listed');
});

test('contents table: SortTable, Restrict, QueryRows paging, SeekRow and QueryPosition', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  h.store.addMessage(inbox.id, { subject: 'Beta', rawSize: 20 });
  h.store.addMessage(inbox.id, { subject: 'Alpha', rawSize: 10 });
  h.store.addMessage(inbox.id, { subject: 'Gamma report', rawSize: 30 });
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getContentsTable(1, 2));
  ok(r, RopId.OpenFolder);
  r.u8(); r.u8();
  ok(r, RopId.GetContentsTable, 2);
  assert.equal(r.u32(), 3);

  const sort = new Writer().u8(RopId.SortTable).u8(0).u8(2).u8(0).u16(1).u16(0).u16(0).u32(TAG.Subject).u8(0).toBuffer();
  r = await h.run(sort, rop.setColumns(2, [TAG.Subject]), rop.queryRows(2, 2));
  ok(r, RopId.SortTable); r.u8();
  ok(r, RopId.SetColumns); r.u8();
  let q = decodeQueryRows(r, [TAG.Subject]);
  assert.deepEqual(q.rows.map((x) => x[0]), ['Alpha', 'Beta']);
  assert.equal(q.origin, 1);
  r = await h.run(rop.queryRows(2, 2));
  q = decodeQueryRows(r, [TAG.Subject]);
  assert.deepEqual(q.rows.map((x) => x[0]), ['Gamma report']);

  const seek = new Writer().u8(RopId.SeekRow).u8(0).u8(2).u8(0).i32(5).u8(1).toBuffer();
  r = await h.run(seek, new Writer().u8(RopId.QueryPosition).u8(0).u8(2).toBuffer());
  ok(r, RopId.SeekRow);
  assert.equal(r.u8(), 1, 'HasSoughtLess');
  assert.equal(r.i32(), 3, 'RowsSought');
  ok(r, RopId.QueryPosition);
  assert.deepEqual([r.u32(), r.u32()], [3, 3]);

  const restriction = new Writer().u8(0x03).u16(0x0001).u16(0x0001).u32(TAG.Subject).u32(TAG.Subject).utf16Z('REPORT').toBuffer();
  const restrict = new Writer().u8(RopId.Restrict).u8(0).u8(2).u8(0).u16(restriction.length).bytes(restriction).toBuffer();
  r = await h.run(restrict, rop.queryRows(2, 10));
  ok(r, RopId.Restrict); r.u8();
  assert.deepEqual(decodeQueryRows(r, [TAG.Subject]).rows.map((x) => x[0]), ['Gamma report']);
});

test('10.10.18: RopFindRow returns the first matching row and moves the cursor; no match is ecNotFound', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  for (const s of ['Alpha', 'Gamma report', 'Beta report']) h.store.addMessage(inbox.id, { subject: s });
  await h.logon();
  const sort = new Writer().u8(RopId.SortTable).u8(0).u8(2).u8(0).u16(1).u16(0).u16(0).u32(TAG.Subject).u8(0).toBuffer();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getContentsTable(1, 2), sort, rop.setColumns(2, [TAG.Subject]));
  const find = (text: string, origin = 0, flags = 0): Buffer => {
    const res = new Writer().u8(0x03).u16(0x0001).u16(0x0001).u32(TAG.Subject).u32(TAG.Subject).utf16Z(text).toBuffer();
    return new Writer().u8(RopId.FindRow).u8(0).u8(2).u8(flags).u16(res.length).bytes(res).u8(origin).u16(0).toBuffer();
  };
  r = await h.run(find('REPORT'), new Writer().u8(RopId.QueryPosition).u8(0).u8(2).toBuffer());
  ok(r, RopId.FindRow, 2);
  assert.deepEqual([r.u8(), r.u8()], [0, 1], 'RowNoLongerVisible, HasRowData');
  assert.deepEqual(readRow(r, [TAG.Subject]), ['Beta report']);
  ok(r, RopId.QueryPosition, 2);
  assert.equal(r.u32(), 1, 'cursor on the found row');
  r = await h.run(find('REPORT', 2, 1)); // backward from the end
  ok(r, RopId.FindRow, 2); r.u8(); r.u8();
  assert.deepEqual(readRow(r, [TAG.Subject]), ['Gamma report']);
  r = await h.run(find('nothing'));
  assert.equal(responseHead(r).returnValue, Ec.NotFound);
});

test('QueryRows without SetColumns fails with ecNullObject (MS-OXCTABL, Processing RopQueryRows)', async () => {
  const h = new Harness();
  await h.logon();
  const r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getContentsTable(1, 2), rop.queryRows(2, 1));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetContentsTable); r.u32();
  assert.equal(responseHead(r).returnValue, Ec.NullObject);
});

test('vertical slice: read a message from the Inbox (contents row, OpenMessage, body stream, read flag)', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  const stored = h.store.addMessage(inbox.id, { subject: 'RE: Planning', toAddrs: ['user@example.test'], ccAddrs: ['cc@example.test'], bodyText: 'Plain body ü', bodyHtml: '<p>Hi</p>' });
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getContentsTable(1, 2), rop.setColumns(2, [TAG.Mid, TAG.Subject, TAG.MessageFlags, TAG.SenderEmailAddress]), rop.queryRows(2, 10));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetContentsTable); assert.equal(r.u32(), 1);
  ok(r, RopId.SetColumns); r.u8();
  const row = decodeQueryRows(r, [TAG.Mid, TAG.Subject, TAG.MessageFlags, TAG.SenderEmailAddress]).rows[0]!;
  assert.equal(row[0], makeId(BigInt(stored.summary.uid)));
  assert.deepEqual(row.slice(1), ['RE: Planning', 0, 'sender@example.test']);

  r = await h.run(rop.openMessage(1, 3, h.inbox, row[0] as bigint));
  const opened = decodeOpenMessage(r);
  assert.equal(opened.returnValue, 0);
  assert.equal(opened.subject, 'RE: Planning');
  assert.deepEqual(opened.recipients, [
    { type: 1, email: 'user@example.test', name: 'user@example.test' },
    { type: 2, email: 'cc@example.test', name: 'cc@example.test' },
  ]);
  assert.equal(opened.recipientCount, 2);
  // RowIds of a mail's recipients are their positions: RopReadRecipients from 1 returns the Cc row
  const read = decodeReadRecipients(await h.run(rop.readRecipients(3, 1)), opened.columns);
  assert.deepEqual(read.rows.map((x) => [x.rowId, x.type, x.email]), [[1, 2, 'cc@example.test']]);

  r = await h.run(rop.getPropertiesSpecific(3, [TAG.Subject, TAG.NativeBody, tag(0x0037, PropType.String8), TAG.DisplayName]));
  ok(r, RopId.GetPropertiesSpecific, 3);
  assert.deepEqual(readRow(r, [TAG.Subject, TAG.NativeBody, tag(0x0037, PropType.String8), TAG.DisplayName]), ['RE: Planning', 3, 'RE: Planning', { error: 0x8004010f }]);

  r = await h.run(rop.openStream(3, 4, TAG.Body), rop.readStream(4, 4), rop.readStream(4, 1000));
  ok(r, RopId.OpenStream, 4);
  const size = r.u32();
  assert.equal(size, Buffer.byteLength('Plain body ü', 'utf16le'));
  ok(r, RopId.ReadStream);
  const first = r.bytes(r.u16());
  ok(r, RopId.ReadStream);
  const rest = r.bytes(r.u16());
  assert.equal(Buffer.concat([first, rest]).toString('utf16le'), 'Plain body ü');

  r = await h.run(new Writer().u8(RopId.SetMessageReadFlag).u8(0).u8(3).u8(3).u8(0x00).toBuffer());
  ok(r, RopId.SetMessageReadFlag, 3);
  assert.equal(r.u8(), 0, 'ReadStatusChanged only reports public folders');
  assert.ok(stored.summary.flags.includes('\\Seen'));
});

test('vertical slice: compose in Drafts, save, submit (recipients by type, Sent copy requested, draft removed)', async () => {
  const h = new Harness();
  await h.logon();
  const drafts = h.store.folderByName('mb1', 'Drafts');
  const rowsR = await h.run(rop.openFolder(0, 1, h.folderIds[3]!), rop.getHierarchyTable(1, 2), rop.setColumns(2, [TAG.DisplayName, TAG.FolderId]), rop.queryRows(2, 50));
  ok(rowsR, RopId.OpenFolder); rowsR.u8(); rowsR.u8();
  ok(rowsR, RopId.GetHierarchyTable); rowsR.u32();
  ok(rowsR, RopId.SetColumns); rowsR.u8();
  const draftsId = decodeQueryRows(rowsR, [TAG.DisplayName, TAG.FolderId]).rows.find((x) => x[0] === 'Drafts')![1] as bigint;

  let r = await h.run(
    rop.openFolder(0, 1, draftsId),
    rop.createMessage(1, 3, draftsId),
    rop.setProperties(3, [{ tag: TAG.Subject, value: 'Status' }, { tag: TAG.Body, value: 'Weekly status' }]),
    rop.modifyRecipients(3, [
      { rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' },
      { rowId: 1, type: 3, email: 'hidden@example.test', name: 'Hidden' },
    ]),
    rop.saveChangesMessage(3, 3),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage, 3);
  assert.equal(r.u8(), 0, 'no message id before the first save');
  ok(r, RopId.SetProperties, 3);
  assert.equal(r.u16(), 0, 'no property problems');
  ok(r, RopId.ModifyRecipients, 3);
  ok(r, RopId.SaveChangesMessage, 3);
  assert.equal(r.u8(), 3);
  const mid = r.u64();
  const saved = h.store.messages.find((m) => m.summary.folderId === drafts.id && !m.deleted)!;
  assert.equal(mid, makeId(BigInt(saved.summary.uid)));
  assert.equal(saved.summary.subject, 'Status');
  assert.deepEqual(saved.summary.flags, ['\\Draft', '\\Seen']);

  r = await h.run(rop.submitMessage(3));
  ok(r, RopId.SubmitMessage, 3);
  assert.equal(h.store.sent.length, 1);
  const sent = h.store.sent[0]!;
  assert.deepEqual([sent.message.to, sent.message.bcc, sent.message.subject, sent.message.bodyText], [['bob@example.test'], ['hidden@example.test'], 'Status', 'Weekly status']);
  assert.equal(sent.saveCopy, true);
  assert.equal(saved.deleted, true, 'the draft row is removed after sending');

  r = await h.run(rop.submitMessage(3));
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'a message is sent once');
});

/** An uncompressed (MS-OXRTFCP "MELA") PidTagRtfCompressed value. */
function rtfValue(rtf: string): Buffer {
  const body = Buffer.from(rtf, 'latin1');
  const header = Buffer.alloc(16);
  header.writeUInt32LE(body.length + 12, 0);
  header.writeUInt32LE(body.length, 4);
  header.writeUInt32LE(0x414c454d, 8);
  return Buffer.concat([header, body]);
}

test('10.11.1: a message written only as PidTagRtfCompressed is sent with its text or encapsulated HTML body', async () => {
  const h = new Harness();
  await h.logon();
  const plain = rtfValue('{\\rtf1\\ansi\\ansicpg1252\\fromtext \\deff0{\\fonttbl{\\f0\\fswiss Arial;}}\\f0 Hello\\par Bob}');
  const html = rtfValue('{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 \\deff0{\\fonttbl{\\f0\\fswiss Arial;}}{\\*\\htmltag64}'
    + '{\\*\\htmltag <p>}{\\htmlrtf \\b \\htmlrtf0 Bring}{\\*\\htmltag </p>}\\htmlrtf\\par\\htmlrtf0}');
  for (const [i, rtf] of [plain, html].entries()) {
    const r = await h.run(
      rop.openFolder(0, 1, h.outbox), rop.createMessage(1, 2, h.outbox),
      rop.setProperties(2, [{ tag: TAG.Subject, value: 'RTF' }, { tag: Tag.RtfCompressed, value: rtf }]),
      rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }]),
      rop.submitMessage(2),
    );
    ok(r, RopId.OpenFolder); r.u8(); r.u8();
    ok(r, RopId.CreateMessage); r.u8();
    ok(r, RopId.SetProperties); r.u16();
    ok(r, RopId.ModifyRecipients);
    ok(r, RopId.SubmitMessage);
    const sent = h.store.sent[i]!.message;
    if (i === 0) assert.deepEqual([sent.bodyText, sent.bodyHtml], ['Hello\r\nBob', '']);
    else assert.deepEqual([sent.bodyText, sent.bodyHtml.trim()], ['', '<p>Bring</p>']);
  }
});

test('submit from the Outbox without recipients fails ecNoRecipients; DeleteAfterSubmit skips the Sent copy', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, h.outbox), rop.createMessage(1, 2, h.outbox), rop.submitMessage(2));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.NoRecipients);
  r = await h.run(
    rop.setProperties(2, [{ tag: Tag.DeleteAfterSubmit, value: true }]),
    rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }]),
    rop.submitMessage(2),
  );
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.ModifyRecipients);
  ok(r, RopId.SubmitMessage);
  assert.equal(h.store.sent[0]!.saveCopy, false);
});

test('attachments: CreateAttachment + SetProperties + SaveChangesAttachment, then GetAttachmentTable', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, h.outbox), rop.createMessage(1, 2, h.outbox), new Writer().u8(RopId.CreateAttachment).u8(0).u8(2).u8(3).toBuffer());
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.CreateAttachment, 3);
  assert.equal(r.u32(), 0, 'attachment number');
  r = await h.run(
    rop.setProperties(3, [{ tag: Tag.AttachLongFilename, value: 'a.txt' }, { tag: Tag.AttachDataBinary, value: Buffer.from('data') }]),
    new Writer().u8(RopId.SaveChangesAttachment).u8(0).u8(3).u8(3).u8(0).toBuffer(),
    new Writer().u8(RopId.GetAttachmentTable).u8(0).u8(2).u8(4).u8(0).toBuffer(),
    rop.setColumns(4, [Tag.AttachNumber, Tag.AttachLongFilename]),
    rop.queryRows(4, 10),
    rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }]),
    rop.submitMessage(2),
  );
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesAttachment, 3);
  ok(r, RopId.GetAttachmentTable, 4);
  ok(r, RopId.SetColumns); r.u8();
  assert.deepEqual(decodeQueryRows(r, [Tag.AttachNumber, Tag.AttachLongFilename]).rows, [[0, 'a.txt']]);
  ok(r, RopId.ModifyRecipients);
  ok(r, RopId.SubmitMessage);
  const att = h.store.sent[0]!.message.attachments[0]!;
  assert.deepEqual([att.filename, att.content.toString()], ['a.txt', 'data']);
});

test('WriteStream + CommitStream on the body of a new message; read-only streams refuse writes', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(
    rop.openFolder(0, 1, h.outbox), rop.createMessage(1, 2, h.outbox), rop.openStream(2, 3, TAG.Body, 0x02),
    new Writer().u8(RopId.WriteStream).u8(0).u8(3).u16(6).bytes(Buffer.from('Hey', 'utf16le')).toBuffer(),
    new Writer().u8(RopId.CommitStream).u8(0).u8(3).toBuffer(),
    new Writer().u8(RopId.GetStreamSize).u8(0).u8(3).toBuffer(),
    rop.getPropertiesSpecific(2, [TAG.Body]),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.OpenStream); assert.equal(r.u32(), 0);
  ok(r, RopId.WriteStream); assert.equal(r.u16(), 6);
  ok(r, RopId.CommitStream);
  ok(r, RopId.GetStreamSize); assert.equal(r.u32(), 6);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [TAG.Body]), ['Hey']);

  const inbox = h.store.folderByName('mb1', 'INBOX');
  const m = h.store.addMessage(inbox.id);
  r = await h.run(rop.openMessage(1, 4, h.outbox, makeId(BigInt(m.summary.uid))));
  assert.equal(responseHead(r).returnValue, Ec.NotFound, 'messages are addressed within their folder');
  r = await h.run(rop.openFolder(0, 1, h.inbox), rop.openMessage(1, 4, h.inbox, makeId(BigInt(m.summary.uid)), 0x00), rop.openStream(4, 5, TAG.Body, 0x00),
    new Writer().u8(RopId.WriteStream).u8(0).u8(5).u16(2).bytes(Buffer.from('x', 'utf16le')).toBuffer());
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.OpenStream); r.u32();
  const w = responseHead(r);
  assert.equal(w.returnValue, 0x80030005);
  assert.equal(r.u16(), 0, 'WrittenSize 0 on failure');
});

test('CreateFolder (and OpenExisting), DeleteFolder; default folders are protected', async () => {
  const h = new Harness();
  await h.logon();
  const create = (name: string, openExisting: boolean): Buffer =>
    new Writer().u8(RopId.CreateFolder).u8(0).u8(1).u8(2).u8(1).u8(1).u8(openExisting ? 1 : 0).u8(0).utf16Z(name).utf16Z('').toBuffer();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), create('Projects', false));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateFolder, 2);
  const fid = r.u64();
  assert.equal(r.u8(), 0, 'IsExistingFolder');
  assert.ok(h.store.folders.some((f) => f.name === 'INBOX.Projects' && f.displayName === 'Projects'));
  r = await h.run(create('Projects', false));
  assert.equal(responseHead(r).returnValue, Ec.CollidingNames);
  r = await h.run(create('projects', true));
  ok(r, RopId.CreateFolder);
  assert.equal(r.u64(), fid);
  assert.deepEqual([r.u8(), r.u8(), r.u8()], [1, 0, 0]);

  r = await h.run(new Writer().u8(RopId.DeleteFolder).u8(0).u8(1).u8(0x05).u64(fid).toBuffer());
  ok(r, RopId.DeleteFolder, 1);
  assert.equal(r.u8(), 0, 'PartialCompletion');
  r = await h.run(rop.openFolder(0, 1, h.folderIds[3]!), new Writer().u8(RopId.DeleteFolder).u8(0).u8(1).u8(0x05).u64(h.inbox).toBuffer());
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  const head = responseHead(r);
  assert.equal(head.returnValue, Ec.AccessDenied);
  assert.equal(r.u8(), 0, 'failure response keeps PartialCompletion');
});

test('DeleteMessages and MoveCopyMessages (including the null-destination failure)', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  const a = h.store.addMessage(inbox.id);
  const b = h.store.addMessage(inbox.id);
  await h.logon();
  const archiveFolder = h.store.folderByName('mb1', 'Archive');
  const del = new Writer().u8(RopId.DeleteMessages).u8(0).u8(1).u8(0).u8(0).u16(1).u64(makeId(BigInt(a.summary.uid))).toBuffer();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), del);
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.DeleteMessages, 1);
  assert.equal(r.u8(), 0);
  assert.equal(a.deleted, true);

  const move = (dest: number): Buffer => new Writer().u8(RopId.MoveCopyMessages).u8(0).u8(1).u8(dest).u16(1).u64(makeId(BigInt(b.summary.uid))).u8(0).u8(0).toBuffer();
  r = await h.run(move(6));
  assert.deepEqual(responseHead(r), { ropId: RopId.MoveCopyMessages, index: 1, returnValue: Ec.NullDestinationObject });
  assert.deepEqual([r.u32(), r.u8()], [6, 0]);

  const archiveFid = (await (async () => {
    const q = await h.run(rop.openFolder(0, 2, h.folderIds[3]!), rop.getHierarchyTable(2, 3), rop.setColumns(3, [TAG.DisplayName, TAG.FolderId]), rop.queryRows(3, 50));
    ok(q, RopId.OpenFolder); q.u8(); q.u8(); ok(q, RopId.GetHierarchyTable); q.u32(); ok(q, RopId.SetColumns); q.u8();
    return decodeQueryRows(q, [TAG.DisplayName, TAG.FolderId]).rows.find((x) => x[0] === 'Archive')![1] as bigint;
  })());
  r = await h.run(rop.openFolder(0, 4, archiveFid), move(4));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.MoveCopyMessages, 1);
  assert.equal(r.u8(), 0);
  assert.equal(b.summary.folderId, archiveFolder.id);
});

test('read-only mailbox (shared, READ_ONLY): writes are refused with ecAccessDenied', async () => {
  const h = new Harness();
  h.store.addMailbox({ mailboxId: 'mb2', kind: 'shared', email: 'team@example.test', displayName: 'Team', readOnly: true, directoryId: 'sm1' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb2')!]);
  const r0 = await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=sm1'));
  const ids = decodeLogon(r0).folderIds;
  assert.equal(ids.length, 13);
  const r = await h.run(rop.openFolder(0, 1, ids[4]!), rop.createMessage(1, 2, ids[4]!));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied);
});

test('named properties: ids from names (create flag), names from ids, unknown names warn', async () => {
  const h = new Harness();
  await h.logon();
  const guid = Buffer.from('0820060000000000c000000000000046', 'hex');
  const names = new Writer().u8(0).bytes(guid).u32(0x8503).u8(1).bytes(guid).u8(8).utf16Z('abc').toBuffer();
  let r = await h.run(new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(2).bytes(names).toBuffer());
  ok(r, RopId.GetPropertyIdsFromNames, 0);
  assert.equal(r.u16(), 2);
  const [id1, id2] = [r.u16(), r.u16()];
  assert.ok(id1 > 0x8000 && id2 === id1 + 1, 'registered IDs are greater than 0x8000');
  r = await h.run(new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x00).u16(1).u8(0).bytes(guid).u32(0x9999).toBuffer());
  assert.equal(responseHead(r).returnValue, Ec.WarnWithErrors);
  assert.deepEqual([r.u16(), r.u16()], [1, 0]);
  r = await h.run(new Writer().u8(RopId.GetNamesFromPropertyIds).u8(0).u8(0).u16(2).u16(id1).u16(0x0037).toBuffer());
  ok(r, RopId.GetNamesFromPropertyIds);
  assert.equal(r.u16(), 2);
  assert.equal(r.u8(), 0);
  assert.deepEqual(r.bytes(16), guid);
  assert.equal(r.u32(), 0x8503);
  assert.equal(r.u8(), 0x00, 'an ID below 0x8000 is named PS_MAPI / LID');
  assert.deepEqual(r.bytes(16), PS_MAPI);
  assert.equal(r.u32(), 0x0037);
});

test('GetNamesFromPropertyIds (MS-OXCPRPT 3.2.5.9): an ID without a name is the Kind byte 0xFF alone, the next entry follows at once', async () => {
  const h = new Harness();
  await h.logon();
  const guid = Buffer.from('0820060000000000c000000000000046', 'hex');
  let r = await h.run(new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(1).u8(0).bytes(guid).u32(0x8503).toBuffer());
  ok(r, RopId.GetPropertyIdsFromNames, 0);
  r.u16();
  const known = r.u16();
  r = await h.run(new Writer().u8(RopId.GetNamesFromPropertyIds).u8(0).u8(0).u16(3).u16(0xfffe).u16(known).u16(0xfffd).toBuffer());
  ok(r, RopId.GetNamesFromPropertyIds);
  const body = r.bytes(r.remaining);
  const expected = Buffer.concat([
    Buffer.from([0x03, 0x00]), // PropertyNameCount
    Buffer.from([0xff]), // unnamed ID: Kind only
    Buffer.from([0x00]), guid, Buffer.from([0x03, 0x85, 0x00, 0x00]), // Kind 0x00, GUID, LID 0x8503
    Buffer.from([0xff]),
  ]);
  assert.deepEqual(body, expected);
});

test('GetPropertiesAll on the store object returns tagged values incl. the IPM subtree EntryID', async () => {
  const h = new Harness();
  await h.logon();
  const r = await h.run(new Writer().u8(RopId.GetPropertiesAll).u8(0).u8(0).u16(0).u16(1).toBuffer());
  ok(r, RopId.GetPropertiesAll, 0);
  const n = r.u16();
  const tags = new Map<number, unknown>();
  for (let i = 0; i < n; i++) {
    const t = r.u32();
    const type = t & 0xffff;
    tags.set(t, type === PropType.String ? r.utf16Z() : type === PropType.Binary ? r.bytes(r.u16()) : type === PropType.Boolean ? r.u8() : r.u32());
  }
  assert.equal(tags.get(Tag.MailboxOwnerName), 'User One');
  assert.equal((tags.get(Tag.IpmSubtreeEntryId) as Buffer).length, 46);
});

test('GetPropertiesSpecific: large values come back as ecMAPIOOM below the size limit', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  const m = h.store.addMessage(inbox.id, { bodyText: 'x'.repeat(5000) });
  await h.logon();
  const r = await h.run(rop.openFolder(0, 1, h.inbox), rop.openMessage(1, 2, h.inbox, makeId(BigInt(m.summary.uid))), rop.getPropertiesSpecific(2, [TAG.Body, TAG.Subject], 1000));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  decodeOpenMessage(r);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [TAG.Body, TAG.Subject]), [{ error: Ec.OutOfMemory }, 'Hello']);
});

// ── Review 9.4: limits on hostile / oversized input, spec corrections ───────

/** Harness whose session has a small memory budget. */
function smallBudget(bytes: number): Harness {
  const h = new Harness();
  h.session = new MapiSession('s-small', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now(), bytes);
  return h;
}

/** Opens the Outbox at index 1 and creates a message at index 2. */
async function outboxMessage(h: Harness): Promise<void> {
  const r = await h.run(rop.openFolder(0, 1, h.outbox), rop.createMessage(1, 2, h.outbox));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
}

const writeStream = (index: number, data: Buffer): Buffer =>
  new Writer().u8(RopId.WriteStream).u8(0).u8(index).u16(data.length).bytes(data).toBuffer();

/** Opens a folder of the IPM subtree by display name at `out`. */
async function openByName(h: Harness, name: string, out: number): Promise<bigint> {
  const t = await h.run(rop.openFolder(0, 6, h.folderIds[3]!), rop.getHierarchyTable(6, 7), rop.setColumns(7, [TAG.DisplayName, TAG.FolderId]), rop.queryRows(7, 50));
  ok(t, RopId.OpenFolder); t.u8(); t.u8(); ok(t, RopId.GetHierarchyTable); t.u32(); ok(t, RopId.SetColumns); t.u8();
  const id = decodeQueryRows(t, [TAG.DisplayName, TAG.FolderId]).rows.find((x) => x[0] === name)![1] as bigint;
  const r = await h.run(rop.openFolder(0, out, id));
  ok(r, RopId.OpenFolder, out);
  return id;
}

test('session memory budget: WriteStream past it fails with STG_E_MEDIUMFULL, SetProperties with ecMAPIOOM', async () => {
  const h = smallBudget(64 * 1024);
  await h.logon();
  await outboxMessage(h);
  let r = await h.run(rop.openStream(2, 3, Tag.Html, 0x02), writeStream(3, Buffer.alloc(30_000, 0x61)));
  ok(r, RopId.OpenStream); r.u32();
  ok(r, RopId.WriteStream); assert.equal(r.u16(), 30_000);
  r = await h.run(writeStream(3, Buffer.alloc(30_000, 0x62)), writeStream(3, Buffer.alloc(30_000, 0x63)));
  ok(r, RopId.WriteStream); assert.equal(r.u16(), 30_000, 'the capacity falls back to the exact size');
  assert.equal(responseHead(r).returnValue, Ec.StreamSizeError);
  assert.equal(r.u16(), 0, 'WrittenSize 0');
  r = await h.run(rop.setProperties(2, [{ tag: TAG.Body, value: 'x'.repeat(10_000) }]));
  assert.equal(responseHead(r).returnValue, Ec.OutOfMemory);
  // Release commits the stream into the message; releasing the message frees both.
  r = await h.run(rop.release(3), rop.release(2), rop.createMessage(1, 2, h.outbox), rop.setProperties(2, [{ tag: TAG.Body, value: 'x'.repeat(10_000) }]));
  ok(r, RopId.CreateMessage, 2); r.u8();
  ok(r, RopId.SetProperties, 2);
  assert.equal(r.u16(), 0);
});

test('10.9.6 session memory budget: contents table rows count, so opening tables in one Execute stops with ecMAPIOOM', async () => {
  const h = smallBudget(256 * 1024);
  const inbox = h.store.folderByName('mb1', 'INBOX');
  for (let i = 0; i < 100; i++) h.store.addMessage(inbox.id, { subject: `Message ${i} `.padEnd(200, 'x') });
  await h.logon();
  const tables = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((out) => rop.getContentsTable(1, out));
  const r = await h.run(rop.openFolder(0, 1, h.inbox), ...tables);
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetContentsTable, 2); assert.equal(r.u32(), 100);
  const held = sessionFootprint(h.session.objects.all());
  assert.ok(held > 0 && held <= 256 * 1024, `the kept tables fit the budget (${held})`);
  const codes: number[] = [];
  for (let out = 3; out <= 11 && r.remaining > 0; out++) {
    const head = responseHead(r);
    codes.push(head.returnValue);
    if (head.returnValue === 0) r.u32();
  }
  assert.ok(codes.includes(Ec.OutOfMemory), `a table past the budget fails: ${codes.join(',')}`);
});

test('ModifyRecipients has no count error; more than MAX_RECIPIENTS → ecTooManyRecips at SubmitMessage; rows replace by RowId', async () => {
  const h = new Harness();
  await h.logon();
  await outboxMessage(h);
  h.store.limits = { maxMessageBytes: 25 * 1024 * 1024, maxRecipients: 2 * MAX_RECIPIENTS };
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ rowId: from + i, type: 1, email: `r${from + i}@example.test`, name: `R${from + i}` }));
  for (let start = 0; start < MAX_RECIPIENTS; start += 500) ok(await h.run(rop.modifyRecipients(2, rows(start, 500))), RopId.ModifyRecipients);
  ok(await h.run(rop.modifyRecipients(2, rows(0, 10))), RopId.ModifyRecipients, 2);
  ok(await h.run(rop.modifyRecipients(2, rows(MAX_RECIPIENTS, 1))), RopId.ModifyRecipients, 2);
  let r = await h.run(rop.submitMessage(2));
  // byte level: RopId 0x32, InputHandleIndex 2, ReturnValue ecTooManyRecips 0x00000505
  assert.deepEqual(r.bytes(6), Buffer.from([0x32, 0x02, 0x05, 0x05, 0x00, 0x00]));
  assert.equal(h.store.sent.length, 0);
  // remove the extra row (RowId MAX_RECIPIENTS, RecipientRowSize 0)
  const remove = new Writer().u8(RopId.ModifyRecipients).u8(0).u8(2).u16(0).u16(1).u32(MAX_RECIPIENTS).u8(1).u16(0).toBuffer();
  r = await h.run(remove, rop.submitMessage(2));
  ok(r, RopId.ModifyRecipients);
  ok(r, RopId.SubmitMessage);
  assert.equal(h.store.sent[0]!.message.to.length, MAX_RECIPIENTS, 'replaced rows are not duplicated');
});

test('CreateAttachment: beyond MAX_ATTACHMENTS → ecMaxAttachmentExceeded (MS-OXCMSG 3.2.5.13)', async () => {
  const h = new Harness();
  await h.logon();
  await outboxMessage(h);
  const create = new Writer().u8(RopId.CreateAttachment).u8(0).u8(2).u8(3).toBuffer();
  for (let i = 0; i < MAX_ATTACHMENTS; i++) ok(await h.run(create, rop.release(3)), RopId.CreateAttachment, 3);
  const r = await h.run(create);
  // byte level: RopId, OutputHandleIndex 3, ReturnValue 0x000004DB
  assert.deepEqual(r.bytes(6), Buffer.from([RopId.CreateAttachment, 0x03, 0xdb, 0x04, 0x00, 0x00]));
});

test('SubmitMessage (MS-OXOMSG): ecTooManyRecips, ecMaxSubmissionExceeded from the server limits; FAI → ecAccessDenied', async () => {
  const h = new Harness();
  await h.logon();
  h.store.limits = { maxMessageBytes: 100, maxRecipients: 1 };
  await outboxMessage(h);
  let r = await h.run(
    rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: 'a@example.test', name: 'A' }, { rowId: 1, type: 2, email: 'b@example.test', name: 'B' }]),
    rop.submitMessage(2),
  );
  ok(r, RopId.ModifyRecipients);
  assert.equal(responseHead(r).returnValue, Ec.TooManyRecips);
  const removeRow1 = new Writer().u8(RopId.ModifyRecipients).u8(0).u8(2).u16(0).u16(1).u32(1).u8(2).u16(0).toBuffer();
  r = await h.run(removeRow1, rop.setProperties(2, [{ tag: TAG.Body, value: 'y'.repeat(200) }]), rop.submitMessage(2));
  ok(r, RopId.ModifyRecipients); ok(r, RopId.SetProperties); r.u16();
  assert.equal(responseHead(r).returnValue, Ec.MaxSubmissionExceeded);
  assert.equal(h.store.sent.length, 0);

  const fai = new Writer().u8(RopId.CreateMessage).u8(0).u8(1).u8(4).u16(1252).u64(h.outbox).u8(1).toBuffer();
  r = await h.run(fai, rop.modifyRecipients(4, [{ rowId: 0, type: 1, email: 'a@example.test', name: 'A' }]), rop.submitMessage(4));
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.ModifyRecipients);
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'folder associated information is never sent');
});

test('10.5: SubmitMessage over the hourly send rate → ecQuotaExceeded, nothing sent', async () => {
  const h = new Harness();
  await h.logon();
  h.store.rateLimited = true;
  await outboxMessage(h);
  const r = await h.run(rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: 'a@example.test', name: 'A' }]), rop.submitMessage(2));
  ok(r, RopId.ModifyRecipients);
  assert.equal(responseHead(r).returnValue, Ec.QuotaExceeded);
  assert.equal(h.store.sent.length, 0);
});

test('store properties: PidTagMaximumSubmitMessageSize follows the server limit (in KB)', async () => {
  const h = new Harness();
  h.store.limits = { maxMessageBytes: 10 * 1024 * 1024, maxRecipients: 100 };
  await h.logon();
  const r = await h.run(rop.getPropertiesSpecific(0, [Tag.MaximumSubmitMessageSize]));
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.MaximumSubmitMessageSize]), [10 * 1024]);
});

test('QueryRows Origin (MS-OXCTABL): END when a forward read leaves no rows, BEGINNING for a backward one, else CURRENT', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  for (const s of ['A', 'B', 'C']) h.store.addMessage(inbox.id, { subject: s });
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getContentsTable(1, 2), rop.setColumns(2, [TAG.Subject]), rop.queryRows(2, 2));
  ok(r, RopId.OpenFolder); r.u8(); r.u8(); ok(r, RopId.GetContentsTable); r.u32(); ok(r, RopId.SetColumns); r.u8();
  assert.equal(decodeQueryRows(r, [TAG.Subject]).origin, 1, 'rows left → CURRENT');
  assert.equal(decodeQueryRows(await h.run(rop.queryRows(2, 5)), [TAG.Subject]).origin, 2, 'forward read reached the end → END');
  const back = decodeQueryRows(await h.run(rop.queryRows(2, 2, false)), [TAG.Subject]);
  assert.deepEqual([back.origin, back.rows.map((x) => x[0])], [1, ['B', 'C']], 'backward rows in table order, rows left → CURRENT');
  assert.equal(decodeQueryRows(await h.run(rop.queryRows(2, 5, false)), [TAG.Subject]).origin, 0, 'backward read reached the start → BEGINNING');

  await openByName(h, 'Archive', 3);
  r = await h.run(rop.getContentsTable(3, 4), rop.setColumns(4, [TAG.Subject]), rop.queryRows(4, 5));
  ok(r, RopId.GetContentsTable); r.u32(); ok(r, RopId.SetColumns); r.u8();
  const none = decodeQueryRows(r, [TAG.Subject]);
  assert.deepEqual([none.origin, none.rows.length], [2, 0], 'empty table, forward read → END');
});

test('QueryRows NoAdvance (MS-OXCTABL 3.2.5.5): the cursor stays; Origin as for the same read with advance', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  for (const s of ['A', 'B', 'C']) h.store.addMessage(inbox.id, { subject: s });
  await h.logon();
  // RopQueryRows: RopId, LogonId, InputHandleIndex, QueryRowsFlags, ForwardRead, RowCount
  const peek = (count: number, forward = true): Buffer => new Writer().u8(RopId.QueryRows).u8(0).u8(2).u8(0x01).u8(forward ? 1 : 0).u16(count).toBuffer();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getContentsTable(1, 2), rop.setColumns(2, [TAG.Subject]), peek(2));
  ok(r, RopId.OpenFolder); r.u8(); r.u8(); ok(r, RopId.GetContentsTable); r.u32(); ok(r, RopId.SetColumns); r.u8();
  let q = decodeQueryRows(r, [TAG.Subject]);
  assert.deepEqual([q.origin, q.rows.map((x) => x[0])], [1, ['A', 'B']], 'rows left after the read → CURRENT');
  q = decodeQueryRows(await h.run(peek(5)), [TAG.Subject]);
  assert.deepEqual([q.origin, q.rows.map((x) => x[0])], [2, ['A', 'B', 'C']], 'same rows again (cursor not moved); none left → END');
  q = decodeQueryRows(await h.run(peek(1, false)), [TAG.Subject]);
  assert.deepEqual([q.origin, q.rows.length], [0, 0], 'backward at the start → BEGINNING');
  q = decodeQueryRows(await h.run(rop.queryRows(2, 1)), [TAG.Subject]);
  assert.deepEqual([q.origin, q.rows.map((x) => x[0])], [1, ['A']], 'a normal read still starts at the beginning');
  // byte level, cursor at 1: RopId 0x15, InputHandleIndex 2, ReturnValue 0, Origin 0x00 BEGINNING, RowCount 1, row A
  const raw = await h.run(peek(1, false));
  assert.deepEqual(raw.bytes(9), Buffer.from([0x15, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00]));
  assert.deepEqual(readRow(raw, [TAG.Subject]), ['A']);
  q = decodeQueryRows(await h.run(rop.queryRows(2, 1)), [TAG.Subject]);
  assert.deepEqual(q.rows.map((x) => x[0]), ['B'], 'the backward peek did not move the cursor either');
});

test('a row larger than any output buffer: QueryRows fails with ecBufferTooSmall, the next ROP still runs', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  h.store.addMessage(inbox.id, { subject: 'S'.repeat(400) });
  await h.logon();
  const cols = Array<number>(100).fill(TAG.Subject);
  const r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getContentsTable(1, 2), rop.setColumns(2, cols), rop.queryRows(2, 1), rop.getReceiveFolder(0));
  ok(r, RopId.OpenFolder); r.u8(); r.u8(); ok(r, RopId.GetContentsTable); r.u32(); ok(r, RopId.SetColumns); r.u8();
  const head = responseHead(r);
  assert.deepEqual([head.ropId, head.returnValue], [RopId.QueryRows, Ec.BufferTooSmall]);
  ok(r, RopId.GetReceiveFolder, 0);
});

test('Restrict: more than MAX_RESTRICTION_NODES nodes → ecTooComplex', async () => {
  const h = new Harness();
  await h.logon();
  const exist = new Writer().u8(0x08).u32(TAG.Subject).toBuffer();
  const or = (n: number): Buffer => Buffer.concat([new Writer().u8(0x01).u16(n).toBuffer(), ...Array<Buffer>(n).fill(exist)]);
  const restrict = (data: Buffer): Buffer => new Writer().u8(RopId.Restrict).u8(0).u8(2).u8(0).u16(data.length).bytes(data).toBuffer();
  const r = await h.run(rop.openFolder(0, 1, h.inbox), rop.getContentsTable(1, 2), restrict(or(MAX_RESTRICTION_NODES)), restrict(or(MAX_RESTRICTION_NODES - 1)));
  ok(r, RopId.OpenFolder); r.u8(); r.u8(); ok(r, RopId.GetContentsTable); r.u32();
  assert.equal(responseHead(r).returnValue, Ec.TooComplex, 'OR + 1024 children = 1025 nodes');
  ok(r, RopId.Restrict); r.u8();
});

test('named properties (MS-OXCPRPT): a read-only logon never registers names; no names on a Logon object lists every ID', async () => {
  const h = new Harness();
  h.store.addMailbox({ mailboxId: 'mb-ro', kind: 'shared', email: 'ro@example.test', displayName: 'RO', readOnly: true, directoryId: 'smro' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb-ro')!]);
  await h.logon();
  const guid = Buffer.from('0820060000000000c000000000000046', 'hex');
  const dn = Buffer.from('/o=CoreMail/ou=Exchange Administrative Group (FYDIBOHF23SPDLT)/cn=Recipients/cn=smro\u0000', 'ascii');
  const roLogon = new Writer().u8(RopId.Logon).u8(1).u8(1).u8(0x01).u32(0).u32(0).u16(dn.length).bytes(dn).toBuffer();
  const ask = (logonId: number, index: number, lid: number): Buffer =>
    new Writer().u8(RopId.GetPropertyIdsFromNames).u8(logonId).u8(index).u8(0x02).u16(1).u8(0).bytes(guid).u32(lid).toBuffer();
  let r = await h.run(roLogon, ask(1, 1, 0x8540));
  ok(r, RopId.Logon, 1); r.bytes(1 + 13 * 8 + 1 + 16 + 2 + 16 + 8 + 8 + 4);
  assert.equal(responseHead(r).returnValue, Ec.WarnWithErrors);
  assert.deepEqual([r.u16(), r.u16()], [1, 0], 'not registered for a read-only mailbox');
  r = await h.run(ask(0, 0, 0x8541), ask(0, 0, 0x8542));
  ok(r, RopId.GetPropertyIdsFromNames); r.u16(); const a = r.u16();
  ok(r, RopId.GetPropertyIdsFromNames); r.u16(); const b = r.u16();
  r = await h.run(new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0).u16(0).toBuffer());
  ok(r, RopId.GetPropertyIdsFromNames);
  const all = Array.from({ length: r.u16() }, () => r.u16());
  assert.ok(all.includes(a) && all.includes(b) && a > 0x8000);
});

test('folders of a read-only mailbox: PidTagRights ReadAny | FolderVisible, PidTagAccess read', async () => {
  const h = new Harness();
  h.store.addMailbox({ mailboxId: 'mb2', kind: 'shared', email: 'team@example.test', displayName: 'Team', readOnly: true, directoryId: 'sm1' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb2')!]);
  const ids = decodeLogon(await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=sm1'))).folderIds;
  const r = await h.run(rop.openFolder(0, 1, ids[4]!), rop.getPropertiesSpecific(1, [Tag.Rights, Tag.Access]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.Rights, Tag.Access]), [0x401, 0x02]);
});

// ── ROPs without an implementation; RopMoveFolder; RopRemoveAllRecipients ──────

/** Every RopId with a request buffer in MS-OXCROPS 2.2 (RopNotify, RopPending, RopBackoff, RopBufferTooSmall have none). */
const SPEC_REQUEST_ROP_IDS = [
  0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14,
  0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x29,
  0x2b, 0x2c, 0x2d, 0x2e, 0x2f, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x3b, 0x3e, 0x3f, 0x40,
  0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f, 0x50, 0x51, 0x52, 0x53, 0x54,
  0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x5b, 0x5c, 0x5d, 0x5e, 0x5f, 0x60, 0x61, 0x63, 0x64, 0x66, 0x67, 0x68, 0x69, 0x6b,
  0x6c, 0x6d, 0x6f, 0x70, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x7b, 0x7e, 0x7f, 0x80, 0x81, 0x82, 0x86,
  0x89, 0x90, 0x91, 0x92, 0x93, 0x9d, 0xa3, 0xfe,
];

const w = (): Writer => new Writer();
const b = (n: number): Buffer => Buffer.alloc(n, 0xab);
const ruleValues = w()
  .u32(0x667900fd).u8(0x08).u32(TAG.Subject) // PidTagRuleCondition: RES_EXIST
  .u32(0x668000fe).u16(1).u16(9).u8(0x01).u32(0).u32(0) // PidTagRuleActions: one ActionBlock without ActionData
  .u32(0x6682001f).utf16Z('rule') // PidTagRuleName
  .toBuffer();
const setBody = w().u16(1).u32(TAG.Subject).utf16Z('x').toBuffer();

/** A minimal well-formed request (fields after RopId/LogonId) per stubbed ROP, and the handle index its response carries. */
const STUB_REQUESTS: ReadonlyArray<[number, Buffer, number]> = [
  [0x10, w().u8(0).u16(0).toBuffer(), 0],
  [0x16, w().u8(0).toBuffer(), 0],
  [0x19, w().u8(0).u16(2).bytes(b(2)).u32(1).u8(1).toBuffer(), 0],
  [0x1a, w().u8(0).u32(1).u32(2).toBuffer(), 0],
  [0x1b, w().u8(0).toBuffer(), 0],
  [0x1f, w().u8(0).u64(1n).toBuffer(), 0],
  [0x20, w().u8(0).u64(1n).u32(0).u32(0).toBuffer(), 0],
  [0x26, w().u8(0).u64(1n).asciiZ('IPM.Note').toBuffer(), 0],
  [0x2e, w().u8(0).u8(0).u64(0n).toBuffer(), 0],
  [0x2f, w().u8(0).u64(0n).toBuffer(), 0],
  [0x34, w().u8(0).u64(1n).u64(2n).toBuffer(), 0],
  [0x36, w().u8(0).u8(1).u8(0).u8(1).u8(1).u64(1n).utf16Z('Copy').toBuffer(), 0],
  [0x37, w().u8(0).toBuffer(), 0],
  [0x38, w().u8(0).toBuffer(), 0],
  [0x39, w().u8(0).u8(1).u8(0).u8(0).u8(0).u16(1).u32(TAG.Subject).toBuffer(), 0],
  [0x3a, w().u8(0).u8(1).u64(10n).toBuffer(), 0],
  [0x3b, w().u8(0).u8(1).toBuffer(), 1],
  [0x40, w().u8(0).u8(0).u16(1).u8(0x01).u16(2).u32(TAG.EntryId).u16(3).bytes(b(3)).u32(0x66730003).u32(0x800).toBuffer(), 0],
  [0x41, w().u8(0).u8(0).u16(1).u8(0x01).u16(3).bytes(ruleValues).toBuffer(), 0],
  [0x42, w().u8(0).u64(1n).toBuffer(), 0],
  [0x45, w().u8(0).u64(1n).toBuffer(), 0],
  [0x48, w().u8(0).u64(1n).u8(0).toBuffer(), 0],
  [0x4c, w().u8(0).u8(1).u8(0).u8(0).toBuffer(), 1],
  [0x50, w().u8(0).u8(0).toBuffer(), 0],
  [0x51, w().u8(0).u64(1n).u64(2n).asciiZ('IPM.Note').u32(0).toBuffer(), 0],
  [0x52, w().u8(0).toBuffer(), 0],
  [0x57, w().u8(0).u16(2).bytes(b(2)).u16(2).bytes(b(2)).toBuffer(), 0],
  [0x58, w().u8(0).u8(0).u8(0).toBuffer(), 0],
  [0x59, w().u8(0).u16(10).u64(1n).toBuffer(), 0],
  [0x5a, w().u8(0).u64(1n).toBuffer(), 0],
  [0x5b, w().u8(0).u64(0n).u64(0n).u32(0).toBuffer(), 0],
  [0x5c, w().u8(0).u64(0n).u64(0n).u32(0).toBuffer(), 0],
  [0x5f, w().u8(0).u8(0).u8(1).bytes(b(16)).toBuffer(), 0],
  [0x61, w().u8(0).bytes(b(24)).toBuffer(), 0],
  [0x63, w().u8(0).bytes(b(24)).u8(0).u32(0).u16(100).toBuffer(), 0],
  [0x64, w().u8(0).bytes(b(24)).u8(1).u32(0).u16(2).bytes(b(2)).bytes(b(16)).toBuffer(), 0],
  [0x66, w().u8(0).u8(0).u8(0).u16(1).u64(1n).toBuffer(), 0],
  [0x67, w().u8(0).u8(1).u8(0).u8(0).u16(1).u32(TAG.Subject).toBuffer(), 0],
  [0x6b, w().u8(0).u64(1n).u32(0).toBuffer(), 0],
  [0x6c, w().u8(0).u16(2).bytes(b(2)).toBuffer(), 0],
  [0x81, w().u8(0).toBuffer(), 0],
  [0x89, w().u8(0).u16(2).bytes(b(2)).toBuffer(), 0],
  [0x90, w().u8(0).u16(2).bytes(b(2)).toBuffer(), 0],
  [0x91, w().u8(0).u8(0).u8(0).u16(1).u64(1n).toBuffer(), 0],
  [0x92, w().u8(0).u8(0).u8(0).toBuffer(), 0],
  [0xa3, w().u8(0).u16(2).bytes(b(2)).toBuffer(), 0],
];

test('every RopId with a request in MS-OXCROPS is registered, once', () => {
  const all = [logonRops, folderRops, tableRops, messageRops, propertyRops, streamRops, syncRops, syncImportRops, transportRops, fastTransferRops, unsupportedRops].flat();
  assert.equal(new Set(all.map((d) => d.id)).size, all.length, 'no RopId defined twice');
  assert.deepEqual(SPEC_REQUEST_ROP_IDS.filter((id) => !ROP_REGISTRY.has(id)), []);
  assert.deepEqual([...STUB_REQUESTS.map((x) => x[0])].sort((p, q) => p - q), [...unsupportedRops.map((d) => d.id), RopId.CopyFolder].sort((p, q) => p - q));
});

test('stubbed ROPs: parse consumes exactly the request; a short request is rejected', () => {
  for (const [id, body] of STUB_REQUESTS) {
    const def = ROP_REGISTRY.get(id)!;
    const r = new BufferReader(body);
    def.parse(r);
    assert.ok(r.atEnd, `${def.name} leaves ${r.remaining} bytes`);
    assert.throws(() => def.parse(new BufferReader(body.subarray(0, body.length - 1))), WireFormatError, def.name);
  }
});

test('stubbed ROPs answer ecNotSupported with their failure response and the Execute goes on', async () => {
  const h = new Harness();
  await h.logon();
  const r = await h.run(...STUB_REQUESTS.map(([id, body]) => Buffer.concat([Buffer.from([id, 0]), body])), rop.getReceiveFolder(0));
  for (const [id, , index] of STUB_REQUESTS) {
    const def = ROP_REGISTRY.get(id)!;
    assert.deepEqual(responseHead(r), { ropId: id === RopId.GetMessageStatus ? RopId.SetMessageStatus : id, index, returnValue: Ec.NotSupported }, def.name);
    assert.ok(r.bytes(def.failureTail?.length ?? 0).every((x) => x === 0), def.name);
  }
  ok(r, RopId.GetReceiveFolder, 0);
  assert.equal(r.u64(), h.inbox);
});

test('a stubbed ROP between two known ROPs fails alone (RopFastTransferSourceCopyFolder)', async () => {
  const h = new Harness();
  await h.logon();
  const copyFolder = w().u8(RopId.FastTransferSourceCopyFolder).u8(0).u8(1).u8(3).u8(0x10).u8(0x01).toBuffer();
  const r = await h.run(rop.openFolder(0, 1, h.inbox), copyFolder, rop.getHierarchyTable(1, 2));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  assert.deepEqual(responseHead(r), { ropId: RopId.FastTransferSourceCopyFolder, index: 3, returnValue: Ec.NotSupported });
  ok(r, RopId.GetHierarchyTable, 2);
  assert.equal(r.u32(), 0);
  assert.equal(h.handles[3], U, 'no object for the refused ROP');
});

test('MoveFolder moves a folder into Deleted Items; default folders, cycles and a null destination are refused', async () => {
  const h = new Harness();
  await h.logon();
  const deletedItems = h.folderIds[7]!;
  const create = (input: number, out: number, name: string): Buffer =>
    w().u8(RopId.CreateFolder).u8(0).u8(input).u8(out).u8(1).u8(1).u8(0).u8(0).utf16Z(name).utf16Z('').toBuffer();
  const move = (src: number, dest: number, fid: bigint, name: string): Buffer =>
    w().u8(RopId.MoveFolder).u8(0).u8(src).u8(dest).u8(0).u8(1).u64(fid).utf16Z(name).toBuffer();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), create(1, 2, 'Projects'), create(2, 3, 'Q4'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateFolder, 2); const projects = r.u64(); r.u8();
  ok(r, RopId.CreateFolder, 3); r.u64(); r.u8();

  r = await h.run(move(1, 3, projects, 'Projects'));
  assert.deepEqual(responseHead(r), { ropId: RopId.MoveFolder, index: 1, returnValue: Ec.FolderCycle });
  assert.equal(r.u8(), 0, 'PartialCompletion');
  r = await h.run(move(1, 7, projects, 'Projects'));
  assert.deepEqual(responseHead(r), { ropId: RopId.MoveFolder, index: 1, returnValue: Ec.NullDestinationObject });
  assert.deepEqual([r.u32(), r.u8()], [7, 0]);

  r = await h.run(rop.openFolder(0, 4, deletedItems), move(1, 4, projects, 'Projects'));
  ok(r, RopId.OpenFolder, 4); r.u8(); r.u8();
  ok(r, RopId.MoveFolder, 1);
  assert.equal(r.u8(), 0, 'PartialCompletion');
  r = await h.run(rop.getHierarchyTable(4, 5, 0x40 | 0x04), rop.setColumns(5, [TAG.DisplayName, TAG.FolderId]), rop.queryRows(5, 50));
  ok(r, RopId.GetHierarchyTable, 5); r.u32();
  ok(r, RopId.SetColumns, 5); r.u8();
  const rows = decodeQueryRows(r, [TAG.DisplayName, TAG.FolderId]).rows;
  assert.deepEqual(rows.map((x) => x[0]).sort(), ['Projects', 'Q4'], 'the folder and its subfolder are under Deleted Items');
  assert.ok(rows.some((x) => x[1] === projects), 'the folder keeps its ID');

  r = await h.run(rop.openFolder(0, 6, h.folderIds[3]!), move(6, 4, h.inbox, 'Inbox'));
  ok(r, RopId.OpenFolder, 6); r.u8(); r.u8();
  assert.deepEqual(responseHead(r), { ropId: RopId.MoveFolder, index: 6, returnValue: Ec.AccessDenied });
  assert.equal(r.u8(), 0);
  r = await h.run(move(6, 1, deletedItems, 'Deleted Items'));
  assert.deepEqual(responseHead(r), { ropId: RopId.MoveFolder, index: 6, returnValue: Ec.AccessDenied }, 'Deleted Items itself stays');
});

test('RemoveAllRecipients empties the recipients of a new message; a submitted message is refused', async () => {
  const h = new Harness();
  await h.logon();
  const removeAll = (index: number): Buffer => w().u8(RopId.RemoveAllRecipients).u8(0).u8(index).u32(0).toBuffer();
  let r = await h.run(
    rop.openFolder(0, 1, h.outbox), rop.createMessage(1, 2, h.outbox),
    rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: 'a@example.test', name: 'A' }, { rowId: 1, type: 2, email: 'b@example.test', name: 'B' }]),
    removeAll(2), rop.getPropertiesSpecific(2, [TAG.DisplayTo]),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage, 2); r.u8();
  ok(r, RopId.ModifyRecipients, 2);
  ok(r, RopId.RemoveAllRecipients, 2);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [TAG.DisplayTo]), ['']);
  const obj = h.session.objects.get(h.handles[2]!);
  assert.ok(obj.kind === 'message' && obj.message.recipients.length === 0);
  obj.message.submitted = true;
  r = await h.run(removeAll(2));
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied);
});

test('SetPropertiesNoReplicate sets properties like SetProperties and answers with its own RopId', async () => {
  const h = new Harness();
  await h.logon();
  const noRep = Buffer.concat([Buffer.from([RopId.SetPropertiesNoReplicate, 0, 1]), w().u16(setBody.length).bytes(setBody).toBuffer()]);
  const r = await h.run(rop.createMessage(0, 1, h.inbox), noRep, rop.getPropertiesSpecific(1, [Tag.Subject]));
  ok(r, RopId.CreateMessage, 1); r.u8();
  ok(r, RopId.SetPropertiesNoReplicate, 1);
  assert.equal(r.u16(), 0, 'no problems');
  ok(r, RopId.GetPropertiesSpecific, 1);
  assert.deepEqual(readRow(r, [Tag.Subject]), ['x']);
});
