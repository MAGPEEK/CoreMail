/**
 * 10.16.3: a cached-mode client keeps its calendar in step with webmail across its own uploads
 * (production log of 10.16.2): the root hierarchy table it watches, the folder sweep (commit values
 * before / after a download), webmail creates announced as TableRowModified, an upload through the
 * collector followed by the client's download, and webmail creates after it. Every change must move
 * the commit values forward and reach the client in its next download.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveConnectionRegistry } from '@coremail/core';
import { executeRopBuffer } from '../rop/engine.js';
import { ROP_REGISTRY } from '../rop/registry.js';
import { RopId } from '../rop/codes.js';
import { SessionRegistry } from '../session/registry.js';
import { MemoryRedis } from '../testing/memory-redis.js';
import { MemoryStore } from '../testing/memory-store.js';
import { dispatchUserEvent } from '../emsmdb/notify/bus.js';
import {
  rop, ropInput, ropOutput, decodeLogon, decodeQueryRows, decodeGetBuffer, decodeIcsStream, mergeUploadState, readRow, responseHead,
  HANDLE_UNUSED, ICS, TAG, Writer, type Reader, type Value,
} from '../testing/mapi-client.js';
import { makeId, replicaGuid, SpecialCounter } from '../ids.js';
import { PropType, Tag, tag } from '../props/tags.js';
import { toFileTime } from '../props/values.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const OWN = { mailboxId: 'mb1', kind: 'own' as const, email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' };
const REPLICA = replicaGuid('mb1');
const NOW = new Date('2026-03-01T00:00:00Z');
const CALENDAR = makeId(SpecialCounter.Calendar);
const FLAGS = ICS.FlagUnicode | ICS.FlagNormal | ICS.FlagReadState | ICS.FlagFAI;
const EXTRA = ICS.ExtraEid | ICS.ExtraCN;
const PSETID_APPOINTMENT = Buffer.from('0220060000000000c000000000000046', 'hex');
/** The columns a cached-mode client sets on its root hierarchy table (production log, `hierarchy(1)`). */
const ROOT_COLUMNS = [
  TAG.FolderId, 0x3001001f, 0x360a000b, 0x67490014, 0x36e00102, Tag.DeletedCountTotal, Tag.LocalCommitTimeMax,
  0x66a80003, 0x40820040, TAG.ContentCount, Tag.ContentUnreadCount,
];
const COMMIT_COLUMNS = [Tag.LocalCommitTimeMax, Tag.DeletedCountTotal, Tag.ContentUnreadCount, TAG.ContentCount];
const LCTM = ROOT_COLUMNS.indexOf(Tag.LocalCommitTimeMax);
const COUNT = ROOT_COLUMNS.indexOf(TAG.ContentCount);
/** Handle table slots: logon, root folder, root hierarchy table, calendar folder, download, collector, imported message, state. */
const S = { logon: 0, root: 1, table: 2, calendar: 3, download: 4, collector: 5, message: 6, state: 7 };

const event = (uid: string, summary: string): string => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20260101T000000Z',
  'DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', `SUMMARY:${summary}`, 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');

function ok(r: Reader, ropId: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
}

function sourceKey(globcnt: bigint): Buffer {
  const b = Buffer.alloc(22);
  REPLICA.copy(b, 0);
  b.writeUIntBE(Number(globcnt), 16, 6);
  return b;
}

async function client(store: MemoryStore) {
  const sessions = new SessionRegistry({ redis: new MemoryRedis(), live: new LiveConnectionRegistry('test'), idleMs: 60_000 });
  const { session } = await sessions.create({ user: USER, credential: 'password', authKey: 'k' }, Date.now());
  let handles: number[] = Array.from({ length: 8 }, () => U);
  /** One Execute; `notify`: the queued notifications follow the responses. */
  const run = async (rops: Buffer[], notify = false): Promise<Reader> => {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, handles), {
      session, store, registry: ROP_REGISTRY, now: () => NOW, ...(notify ? { tail: (room: number) => session.notifications.take(room) } : {}),
    }, 0x8000));
    handles = out.handles;
    return out.responses;
  };
  const folderIds = decodeLogon(await run([rop.logon(S.logon)])).folderIds;
  assert.ok(folderIds.length > 0);
  return { sessions, session, run };
}

type Client = Awaited<ReturnType<typeof client>>;

/** The TableRowModified notifications an empty Execute fetches: folder ID → row. */
async function rowNotifications(c: Client): Promise<Map<bigint, Value[]>> {
  const r = await c.run([], true);
  const out = new Map<bigint, Value[]>();
  while (r.remaining > 0) {
    assert.equal(r.u8(), 0x2a, 'RopNotify');
    r.u32(); r.u8();
    assert.equal(r.u16(), 0x0100, 'TableModified');
    assert.equal(r.u16(), 0x0005, 'TableRowModified');
    const folderId = r.u64();
    r.u64();
    r.u16();
    out.set(folderId, readRow(r, ROOT_COLUMNS));
  }
  return out;
}

/** The commit values of the open calendar folder (what the client reads before and after a download). */
async function commitValues(c: Client): Promise<Value[]> {
  const r = await c.run([rop.getPropertiesSpecific(S.calendar, COMMIT_COLUMNS)]);
  ok(r, RopId.GetPropertiesSpecific);
  return readRow(r, COMMIT_COLUMNS);
}

async function uploadState(c: Client, index: number, state: Map<number, Buffer>): Promise<void> {
  for (const [t, value] of state) {
    const r = await c.run([rop.uploadStateBegin(index, t, value.length), rop.uploadStateContinue(index, value), rop.uploadStateEnd(index)]);
    ok(r, RopId.SynchronizationUploadStateStreamBegin); ok(r, RopId.SynchronizationUploadStateStreamContinue); ok(r, RopId.SynchronizationUploadStateStreamEnd);
  }
}

async function readStream(c: Client, index: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (;;) {
    const g = decodeGetBuffer(await c.run([rop.getBuffer(index, 0x1000)]));
    assert.equal(g.returnValue, 0);
    parts.push(g.data);
    if (g.status === 0x0003) return Buffer.concat(parts);
  }
}

/** A contents download of the open calendar folder from `state`. */
async function download(c: Client, state: Map<number, Buffer> = new Map()) {
  ok(await c.run([rop.syncConfigure(S.calendar, S.download, ICS.SyncContents, FLAGS, EXTRA)]), RopId.SynchronizationConfigure);
  await uploadState(c, S.download, state);
  return decodeIcsStream(await readStream(c, S.download));
}

const subjects = (res: { messages: Array<{ props: Map<number, unknown> }> }): unknown[] => res.messages.map((m) => m.props.get(TAG.Subject));

test('10.16.3 cached mode: webmail creates before and after the client\'s own upload all move the commit values forward and arrive in the next download', async () => {
  const store = new MemoryStore();
  store.addMailbox(OWN);
  const main = store.addCalendar('u1', 'Calendar', { isDefault: true }).id;
  store.addEvent(main, event('old@example.test', 'Old'), { createdAt: new Date('2026-02-01T00:00:00Z'), updatedAt: new Date('2026-02-01T00:00:00Z') });
  const c = await client(store);
  const served: bigint[] = [];
  /** Every commit time the client sees must be later than all it saw before. */
  const forward = (value: Value, what: string): void => {
    assert.equal(typeof value, 'bigint', what);
    assert.ok(served.every((v) => (value as bigint) > v), `${what}: ${String(value)} after ${served.join(', ')}`);
    served.push(value as bigint);
  };

  // the root hierarchy table with Depth and the commit columns
  let r = await c.run([rop.openFolder(S.logon, S.root, makeId(SpecialCounter.Root)), rop.getHierarchyTable(S.root, S.table, 0x44), rop.setColumns(S.table, ROOT_COLUMNS), rop.queryRows(S.table, 100)]);
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetHierarchyTable); r.u32();
  ok(r, RopId.SetColumns); r.u8();
  const rootRow = decodeQueryRows(r, ROOT_COLUMNS).rows.find((x) => x[0] === CALENDAR)!;

  // the sweep: commit values, a full download, commit values again
  r = await c.run([rop.openFolder(S.logon, S.calendar, CALENDAR)]);
  ok(r, RopId.OpenFolder);
  const before = await commitValues(c);
  assert.equal(before[0], rootRow[LCTM], 'folder and table row agree');
  forward(before[0], 'initial commit time');
  const first = await download(c);
  assert.deepEqual(subjects(first), ['Old']);
  assert.deepEqual(await commitValues(c), before, 'nothing changed during the download');
  let state = first.state;

  // webmail: "Test2"
  store.addEvent(main, event('test2@example.test', 'Test2'), { createdAt: new Date('2026-03-01T11:00:00Z'), updatedAt: new Date('2026-03-01T11:00:00Z') });
  await dispatchUserEvent('u1', { type: 'calendar', action: 'create', calendarIds: [main] }, { sessions: c.sessions, store });
  let rows = await rowNotifications(c);
  forward(rows.get(CALENDAR)?.[LCTM], 'Test2 row');
  assert.equal(rows.get(CALENDAR)![COUNT], 2);
  let next = await download(c, state);
  assert.deepEqual(subjects(next), ['Test2']);
  state = next.state;

  // the client creates "ddsa" offline and uploads it (production: OpenCollector, its state, ImportMessageChange, Save, GetTransferState)
  r = await c.run([rop.getLocalReplicaIds(S.logon, 4)]);
  ok(r, RopId.GetLocalReplicaIds); r.bytes(16);
  const localId = BigInt(r.bytes(6).readUIntBE(0, 6));
  const names = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(S.logon).u8(0x02).u16(2);
  names.u8(0).bytes(PSETID_APPOINTMENT).u32(0x820d).u8(0).bytes(PSETID_APPOINTMENT).u32(0x820e);
  r = await c.run([names.toBuffer()]);
  ok(r, RopId.GetPropertyIdsFromNames); r.u16();
  const [start, end] = [tag(r.u16(), PropType.Time), tag(r.u16(), PropType.Time)];
  ok(await c.run([rop.openCollector(S.calendar, S.collector, true)]), RopId.SynchronizationOpenCollector);
  await uploadState(c, S.collector, state);
  r = await c.run([
    rop.importMessageChange(S.collector, S.message, sourceKey(localId)),
    rop.setProperties(S.message, [
      { tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'ddsa' },
      { tag: start, value: toFileTime(new Date('2026-03-12T08:00:00Z')) }, { tag: end, value: toFileTime(new Date('2026-03-12T09:00:00Z')) },
    ]),
    rop.saveChangesMessage(S.message, S.message),
  ]);
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), makeId(localId), 'the appointment keeps the client ID');
  await dispatchUserEvent('u1', { type: 'calendar', action: 'create', calendarIds: [main] }, { sessions: c.sessions, store });
  rows = await rowNotifications(c);
  forward(rows.get(CALENDAR)?.[LCTM], 'echo row of the client\'s own upload');
  ok(await c.run([rop.getTransferState(S.collector, S.state)]), RopId.SynchronizationGetTransferState);
  const uploaded = decodeIcsStream(await readStream(c, S.state)).state;
  state = mergeUploadState(state, uploaded, { replica: REPLICA, ids: [localId] });
  next = await download(c, state);
  assert.deepEqual(subjects(next), [], 'no echo of the client\'s own appointment');
  state = next.state;

  // webmail: "Cool Danke", then one more right after it
  store.addEvent(main, event('cool@example.test', 'Cool Danke'), { createdAt: new Date('2026-03-01T12:30:00Z'), updatedAt: new Date('2026-03-01T12:30:00Z') });
  await dispatchUserEvent('u1', { type: 'calendar', action: 'create', calendarIds: [main] }, { sessions: c.sessions, store });
  rows = await rowNotifications(c);
  forward(rows.get(CALENDAR)?.[LCTM], 'Cool Danke row');
  assert.equal(rows.get(CALENDAR)![COUNT], 4);
  store.addEvent(main, event('more@example.test', 'More'), { createdAt: new Date('2026-03-01T12:30:00.400Z'), updatedAt: new Date('2026-03-01T12:30:00.400Z') });
  await dispatchUserEvent('u1', { type: 'calendar', action: 'create', calendarIds: [main] }, { sessions: c.sessions, store });
  rows = await rowNotifications(c);
  forward(rows.get(CALENDAR)?.[LCTM], 'second row');
  next = await download(c, state);
  assert.deepEqual(subjects(next).sort(), ['Cool Danke', 'More']);
  await c.sessions.end(c.session);
});
