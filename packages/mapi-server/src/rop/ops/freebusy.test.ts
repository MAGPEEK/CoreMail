/**
 * 10.13.1 delegate data folder (MS-OXODLGT 2.2.1, 3.1.4.1-2): "Freebusy Data"
 * below Root, found and opened (RopCreateFolder with OpenExisting) but never
 * listed outside the MAPI root; the Delegate Information object "LocalFreebusy"
 * created, saved, reopened, synchronized and deleted; PidTagFreeBusyEntryIds
 * kept on Root and Inbox (MS-OXOSFLD 2.2.6); the empty rules table (MS-OXORULE).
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
  rop, ropInput, ropOutput, decodeLogon, decodeQueryRows, decodeOpenMessage, decodeGetBuffer, decodeIcsStream, readRow, responseHead, ICS, Writer, TAG, type Reader,
} from '../../testing/mapi-client.js';
import { PropType, Tag, tag } from '../../props/tags.js';
import { FREEBUSY_ITEMS_KEY, makeId, replicaGuid } from '../../ids.js';
import { describeRestriction, parseRestriction } from '../../props/restriction.js';
import { BufferReader } from '../../wire/reader.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const ROOT = makeId(1n);
const FREEBUSY = makeId(17n);
const NORMALIZED_SUBJECT = tag(0x0e1d, PropType.String);
const DELEGATE_NAMES = tag(0x6844, PropType.String | 0x1000); // PidTagScheduleInfoDelegateNamesW
const WANTS_COPY = tag(0x6842, PropType.Boolean); // PidTagScheduleInfoDelegatorWantsCopy
const HIDDEN = tag(0x10f4, PropType.Boolean);
const ASSOCIATED_COUNT = tag(0x3617, PropType.Integer32);
const FREEBUSY_ENTRY_IDS = tag(0x36e4, PropType.Binary | 0x1000);
const CLASS = 'IPM.Microsoft.ScheduleData.FreeBusy';

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = Array.from({ length: 10 }, () => U);
  folderIds: bigint[] = [];

  constructor() {
    this.store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
  }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }

  async logon(): Promise<void> { this.folderIds = decodeLogon(await this.run(rop.logon(0))).folderIds; }
  get inbox(): bigint { return this.folderIds[4]!; }
}

function ok(r: Reader, ropId: number, index?: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
  if (index !== undefined) assert.equal(head.index, index);
}

/** RopFindRow from the beginning with a RES_PROPERTY EQ restriction on a string. */
function findRowEq(index: number, t: number, value: string): Buffer {
  const res = new Writer().u8(0x04).u8(0x04).u32(t).u32(t).utf16Z(value).toBuffer();
  return new Writer().u8(RopId.FindRow).u8(0).u8(index).u8(0).u16(res.length).bytes(res).u8(0).u16(0).toBuffer();
}

async function tableRows(h: Harness, fid: bigint, open: Buffer, cols: number[]): Promise<unknown[][]> {
  const r = await h.run(rop.openFolder(0, 1, fid), open, rop.setColumns(2, cols), rop.queryRows(2, 50));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, open[0]!); r.u32(); // RopGetHierarchyTable / RopGetContentsTable: RowCount
  ok(r, RopId.SetColumns); r.u8();
  return decodeQueryRows(r, cols).rows;
}

test('10.13.1 Freebusy Data: a hidden folder below Root, found by name, opened by RopCreateFolder (OpenExisting); no other folder there; not in the IPM subtree', async () => {
  const h = new Harness();
  await h.logon();
  const cols = [TAG.FolderId, TAG.DisplayName, HIDDEN];
  const rootRows = await tableRows(h, ROOT, rop.getHierarchyTable(1, 2), cols);
  assert.deepEqual(rootRows.find((row) => row[1] === 'Freebusy Data'), [FREEBUSY, 'Freebusy Data', true]);

  let r = await h.run(findRowEq(2, TAG.DisplayName, 'Freebusy Data'));
  ok(r, RopId.FindRow, 2); r.u8(); assert.equal(r.u8(), 1, 'HasRowData');
  assert.deepEqual(readRow(r, cols), [FREEBUSY, 'Freebusy Data', true]);

  const ipm = await tableRows(h, h.folderIds[3]!, rop.getHierarchyTable(1, 2, 0x44), [TAG.DisplayName]);
  assert.ok(!ipm.some((row) => row[0] === 'Freebusy Data'), 'not below the IPM subtree');

  r = await h.run(rop.openFolder(0, 1, ROOT), rop.createFolder(1, 2, 'freebusy data', true));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateFolder, 2);
  assert.equal(r.u64(), FREEBUSY);
  assert.equal(r.u8(), 1, 'IsExistingFolder');
  r = await h.run(rop.createFolder(1, 3, 'Freebusy Data', false));
  assert.equal(responseHead(r).returnValue, Ec.CollidingNames, 'without OpenExisting a duplicate');
  r = await h.run(rop.createFolder(1, 3, 'Something Else', true));
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'no new folders below Root');
  assert.equal(h.store.folders.length, 6, 'no folder row: webmail, IMAP, ActiveSync and JMAP never list it');
});

test('10.13.1 LocalFreebusy: created in Freebusy Data, listed as a normal message, reopened by its NormalizedSubject, saved again in place, deleted', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, FREEBUSY), rop.createMessage(1, 2, FREEBUSY), rop.setProperties(2, [
    { tag: TAG.MessageClass, value: CLASS }, { tag: NORMALIZED_SUBJECT, value: 'LocalFreebusy' },
    { tag: DELEGATE_NAMES, value: ['Assistant'] }, { tag: WANTS_COPY, value: true },
  ]), rop.saveChangesMessage(2, 2));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  const mid = r.u64();
  assert.deepEqual(h.store.associated.map((a) => a.folderCounter), [FREEBUSY_ITEMS_KEY], 'kept as a property bag under its own key');

  const cols = [TAG.Mid, TAG.MessageClass, Tag.Associated, TAG.FolderId];
  assert.deepEqual(await tableRows(h, FREEBUSY, rop.getContentsTable(1, 2), cols), [[mid, CLASS, false, FREEBUSY]]);
  assert.deepEqual(await tableRows(h, FREEBUSY, rop.getContentsTable(1, 2, 0x42), cols), [], 'not a FAI message');
  r = await h.run(rop.openFolder(0, 1, FREEBUSY), rop.getPropertiesSpecific(1, [TAG.ContentCount, ASSOCIATED_COUNT]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [TAG.ContentCount, ASSOCIATED_COUNT]), [1, 0]);

  r = await h.run(rop.openMessage(1, 3, FREEBUSY, mid), rop.getPropertiesSpecific(3, [DELEGATE_NAMES, WANTS_COPY, TAG.EntryId]));
  const opened = decodeOpenMessage(r);
  assert.equal(opened.returnValue, 0);
  assert.equal(opened.subject, 'LocalFreebusy', 'the subject a client checks (MS-OXODLGT 4.1.3.1)');
  ok(r, RopId.GetPropertiesSpecific);
  const [names, copy, entryId] = readRow(r, [DELEGATE_NAMES, WANTS_COPY, TAG.EntryId]);
  assert.deepEqual([names, copy, (entryId as Buffer).length], [['Assistant'], true, 70]);

  r = await h.run(rop.setProperties(3, [{ tag: WANTS_COPY, value: false }]), rop.saveChangesMessage(3, 3));
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), mid, 'saved in place');
  assert.equal(h.store.associated.length, 1);

  r = await h.run(rop.openFolder(0, 1, FREEBUSY), rop.deleteMessages(1, [mid]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.DeleteMessages); r.u8();
  assert.equal(h.store.associated.length, 0);
});

test('10.13.1 Freebusy Data contents sync: the Delegate Information object downloads as a normal message and is not reported deleted afterwards', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, FREEBUSY), rop.createMessage(1, 2, FREEBUSY),
    rop.setProperties(2, [{ tag: TAG.MessageClass, value: CLASS }, { tag: NORMALIZED_SUBJECT, value: 'LocalFreebusy' }]), rop.saveChangesMessage(2, 2));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  const download = async (state?: Map<number, Buffer>): Promise<ReturnType<typeof decodeIcsStream>> => {
    r = await h.run(rop.openFolder(0, 1, FREEBUSY), rop.syncConfigure(1, 2, ICS.SyncContents, ICS.FlagUnicode | ICS.FlagNormal | ICS.FlagFAI, ICS.ExtraEid));
    ok(r, RopId.OpenFolder); r.u8(); r.u8();
    ok(r, RopId.SynchronizationConfigure);
    for (const [t, value] of state ?? []) {
      r = await h.run(rop.uploadStateBegin(2, t, value.length), rop.uploadStateContinue(2, value), rop.uploadStateEnd(2));
      ok(r, RopId.SynchronizationUploadStateStreamBegin); ok(r, RopId.SynchronizationUploadStateStreamContinue); ok(r, RopId.SynchronizationUploadStateStreamEnd);
    }
    const parts: Buffer[] = [];
    for (;;) {
      const g = decodeGetBuffer(await h.run(rop.getBuffer(2, 0x1000)));
      assert.equal(g.returnValue, 0);
      parts.push(g.data);
      if (g.status === 0x0003) break;
    }
    return decodeIcsStream(Buffer.concat(parts));
  };
  const first = await download();
  assert.deepEqual(first.messages.map((m) => [m.props.get(TAG.MessageClass), m.header.get(Tag.Associated)]), [[CLASS, false]]);
  const again = await download(first.state);
  assert.deepEqual([again.messages.length, again.deleted], [0, []]);
});

test('10.13.1 PidTagFreeBusyEntryIds set on Root is returned on Root and Inbox', async () => {
  const h = new Harness();
  await h.logon();
  const value = [Buffer.alloc(0), Buffer.alloc(70, 1), Buffer.alloc(0), Buffer.alloc(46, 2)];
  let r = await h.run(rop.openFolder(0, 1, ROOT), rop.setProperties(1, [{ tag: FREEBUSY_ENTRY_IDS, value }]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SetProperties, 1);
  for (const fid of [ROOT, h.inbox]) {
    r = await h.run(rop.openFolder(0, 1, fid), rop.getPropertiesSpecific(1, [FREEBUSY_ENTRY_IDS]));
    ok(r, RopId.OpenFolder); r.u8(); r.u8();
    ok(r, RopId.GetPropertiesSpecific);
    assert.deepEqual(readRow(r, [FREEBUSY_ENTRY_IDS]), [value]);
  }
});

test('10.13.1 RopGetRulesTable: an empty rules table (SetColumns, Restrict, SeekRow, QueryRows as a desktop client reads it)', async () => {
  const h = new Harness();
  await h.logon();
  const getRules = new Writer().u8(RopId.GetRulesTable).u8(0).u8(1).u8(2).u8(0x40).toBuffer();
  const cols = [tag(0x6674, PropType.Integer64), tag(0x6682, PropType.String)]; // PidTagRuleId, PidTagRuleName
  const exist = new Writer().u8(0x08).u32(cols[0]!).toBuffer(); // RES_EXIST
  const restrict = new Writer().u8(RopId.Restrict).u8(0).u8(2).u8(0).u16(exist.length).bytes(exist).toBuffer();
  const seek = new Writer().u8(RopId.SeekRow).u8(0).u8(2).u8(0).i32(0).u8(0).toBuffer(); // from the beginning
  const r = await h.run(rop.openFolder(0, 1, h.inbox), getRules, rop.setColumns(2, cols), restrict, seek, rop.queryRows(2, 10));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetRulesTable, 2);
  ok(r, RopId.SetColumns); r.u8();
  ok(r, RopId.Restrict); r.u8();
  ok(r, RopId.SeekRow); r.u8(); assert.equal(r.i32(), 0);
  assert.deepEqual(decodeQueryRows(r, cols), { returnValue: 0, origin: 2, rows: [] });
});

test('10.13.1 describeRestriction (RopFindRow debug log): names and classes shown, other strings only by length', () => {
  const res = new Writer().u8(0x00).u16(2) // RES_AND
    .u8(0x04).u8(0x04).u32(TAG.MessageClass).u32(TAG.MessageClass).utf16Z('IPM.Configuration.WorkHours')
    .u8(0x03).u16(0x0001).u16(0x0001).u32(TAG.Subject).u32(TAG.Subject).utf16Z('private search') // RES_CONTENT
    .toBuffer();
  assert.equal(
    describeRestriction(parseRestriction(new BufferReader(res))),
    'and(prop(0x001a001f op4 "IPM.Configuration.WorkHours"),content(0x0037001f~<string 14>,fuzzy=1/1))',
  );
});

test('10.13.1 cached mode: "Freebusy Data" uploaded below Root takes the server folder\'s place; LocalFreebusy uploads into it', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.getLocalReplicaIds(0, 4));
  ok(r, RopId.GetLocalReplicaIds); r.bytes(16);
  const localId = BigInt(r.bytes(6).readUIntBE(0, 6));
  const key = (gc: bigint): Buffer => { const b = Buffer.alloc(22); replicaGuid('mb1').copy(b, 0); b.writeUIntBE(Number(gc), 16, 6); return b; };
  r = await h.run(rop.openFolder(0, 1, ROOT), rop.openCollector(1, 4, false), rop.importHierarchyChange(4, Buffer.alloc(0), key(localId), 'Freebusy Data'),
    rop.importHierarchyChange(4, Buffer.alloc(0), key(localId + 1n), 'Elsewhere'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportHierarchyChange); r.u64();
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'any other new folder below Root is refused');
  assert.equal((await h.store.replacedLocalIds('mb1')).has(localId), true, 'the client ID is replaced by the server folder');

  r = await h.run(rop.openFolder(0, 1, FREEBUSY), rop.openCollector(1, 4, true), rop.importMessageChange(4, 5, key(localId + 2n)),
    rop.setProperties(5, [{ tag: TAG.MessageClass, value: CLASS }, { tag: NORMALIZED_SUBJECT, value: 'LocalFreebusy' }]), rop.saveChangesMessage(5, 5));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  assert.deepEqual(h.store.associated.map((a) => [a.folderCounter, a.counter]), [[FREEBUSY_ITEMS_KEY, localId + 2n]], 'kept under the client ID');
});
