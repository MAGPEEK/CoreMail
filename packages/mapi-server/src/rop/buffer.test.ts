/**
 * ROP input/output buffers and the engine (MS-OXCROPS 2.2.1, 3.2.4.3, 3.2.5):
 * parsing, ecRpcFormat for unknown/malformed requests, RopRelease without a
 * response, handle table updates, failure responses and RopBufferTooSmall.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRopOutput, parseRopInput } from './buffer.js';
import { describeRequest, executeRopBuffer, MAX_LOADS_PER_EXECUTE, SLOW_EXECUTE_MS, type ExecuteLog } from './engine.js';
import { legacyDnFor } from '@coremail/storage';
import { ROP_REGISTRY } from './registry.js';
import { Ec, RopId } from './codes.js';
import { HANDLE_UNUSED } from './handles.js';
import { WireFormatError } from '../wire/reader.js';
import { MapiSession } from '../session/session.js';
import { MemoryStore } from '../testing/memory-store.js';
import { rop, ropInput, ropOutput, decodeLogon, readRow, responseHead, Writer, TAG, type Reader } from '../testing/mapi-client.js';
import { makeId } from '../ids.js';

const hex = (s: string): Buffer => Buffer.from(s.replace(/\s+/g, ''), 'hex');
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };

function setup(): { store: MemoryStore; session: MapiSession; run: (rops: Buffer[], handles: number[], maxOut?: number) => Promise<Buffer> } {
  const store = new MemoryStore();
  store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
  const session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  const run = (rops: Buffer[], handles: number[], maxOut = 0x8000): Promise<Buffer> =>
    executeRopBuffer(ropInput(rops, handles), { session, store, registry: ROP_REGISTRY }, maxOut);
  return { store, session, run };
}

test('ROP input buffer: RopSize counts itself; the handle table follows', () => {
  const parsed = parseRopInput(hex('0500 010001 01000000 ffffffff'));
  assert.deepEqual(parsed.ropsList, hex('010001'));
  assert.deepEqual(parsed.handles, [1, HANDLE_UNUSED]);
  assert.deepEqual(buildRopOutput(hex('aa'), [7]), hex('0300 aa 07000000'));
  assert.throws(() => parseRopInput(hex('0900 0100')), WireFormatError);
  assert.throws(() => parseRopInput(hex('0200 010203')), WireFormatError, 'handle table not a multiple of 4');
});

test('engine: an unknown RopId fails the whole buffer (ecRpcFormat) before anything runs', async () => {
  const { run, session } = setup();
  await assert.rejects(run([rop.logon(0), Buffer.from([0x3c, 0x00, 0x00])], [HANDLE_UNUSED]), WireFormatError);
  assert.equal(session.logons.size, 0, 'the logon before it was not executed');
});

test('engine: a truncated request is a wire format error', async () => {
  const { run } = setup();
  await assert.rejects(run([rop.logon(0).subarray(0, 8)], [HANDLE_UNUSED]), WireFormatError);
});

test('RopLogon: private mailbox response, handle stored at the output index', async () => {
  const { run, session } = setup();
  const out = ropOutput(await run([rop.logon(0)], [HANDLE_UNUSED]));
  const logon = decodeLogon(out.responses);
  assert.equal(logon.returnValue, 0);
  assert.equal(logon.folderIds.length, 13);
  assert.ok(logon.folderIds[4]! > 0n, 'Inbox id');
  assert.equal(logon.folderIds[5], 0x0500000000000001n, 'Outbox = replica 1, counter 5');
  assert.notEqual(out.handles[0], HANDLE_UNUSED);
  assert.equal(session.logons.get(0)?.mailbox.mailboxId, 'mb1');
  assert.equal(out.responses.remaining, 0);
});

test('RopLogon to a mailbox without access: ecLoginPerm failure response', async () => {
  const { run } = setup();
  const out = ropOutput(await run([rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=someone-else')], [HANDLE_UNUSED]));
  assert.deepEqual(responseHead(out.responses), { ropId: RopId.Logon, index: 0, returnValue: Ec.LoginPerm });
  assert.equal(out.handles[0], HANDLE_UNUSED);
});

test('10.14.0: the debug view of a failed RopLogon keeps the whole Essdn (the id after the 80-character prefix)', () => {
  const essdn = legacyDnFor('cmxhs48af000yxgryql8orx2s');
  assert.equal(describeRequest({ essdn, data: Buffer.alloc(3) }).essdn, essdn);
  assert.equal(describeRequest({ data: Buffer.alloc(3) }).data, '<3 bytes>');
});

test('RopRelease has no response and frees the handle; a released handle then fails ecInvalidObject', async () => {
  const { run, session } = setup();
  const first = ropOutput(await run([rop.logon(0)], [HANDLE_UNUSED]));
  const handle = first.handles[0]!;
  const second = ropOutput(await run([rop.release(0), rop.getReceiveFolder(0)], [handle]));
  assert.deepEqual(responseHead(second.responses), { ropId: RopId.GetReceiveFolder, index: 0, returnValue: Ec.InvalidObject });
  assert.equal(session.objects.size, 0);
  assert.equal(session.logons.size, 0, 'releasing the logon removes it from the logon map');
});

test('a ROP on an unused handle slot answers ecNullObject; later ROPs still run', async () => {
  const { run } = setup();
  const out = ropOutput(await run([rop.getReceiveFolder(1), rop.logon(0)], [HANDLE_UNUSED, HANDLE_UNUSED]));
  assert.equal(responseHead(out.responses).returnValue, Ec.NullObject);
  assert.equal(decodeLogon(out.responses).returnValue, 0);
});

test('10.10.7: repeated GetContentsTable+Release stops after the load cap; the rest comes back in RopBufferTooSmall', async () => {
  const { run, store } = setup();
  const logon = decodeLogon(ropOutput(await run([rop.logon(0)], [HANDLE_UNUSED])).responses);
  const prep = ropOutput(await run([rop.logon(0), rop.openFolder(0, 1, logon.folderIds[4]!)], [HANDLE_UNUSED, HANDLE_UNUSED, HANDLE_UNUSED]));
  let loads = 0;
  for (const m of ['listFolders', 'listMessages', 'listSyncRows'] as const) {
    const orig = store[m].bind(store) as (...a: unknown[]) => unknown;
    (store as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => { loads++; return orig(...a); };
  }
  const pair = [rop.getContentsTable(1, 2), rop.release(2)];
  const out = await run(Array.from({ length: 500 }, () => pair).flat(), prep.handles);
  assert.ok(loads >= MAX_LOADS_PER_EXECUTE && loads < MAX_LOADS_PER_EXECUTE + 4, `${loads} loads`);
  const responses = out.subarray(2, out.readUInt16LE(0));
  const tail = Buffer.concat(pair);
  assert.ok(responses.subarray(-tail.length).equals(tail), 'the unexecuted requests end the buffer');
});

test('RopBufferTooSmall: QueryRows that cannot fit one row returns the unexecuted requests', async () => {
  const { run, store } = setup();
  const inbox = store.folderByName('mb1', 'INBOX');
  store.addMessage(inbox.id, { subject: 'x'.repeat(200) });
  const logon = decodeLogon(ropOutput(await run([rop.logon(0)], [HANDLE_UNUSED])).responses);
  const inboxFid = logon.folderIds[4]!;
  const prep = ropOutput(await run([
    rop.logon(0), rop.openFolder(0, 1, inboxFid), rop.getContentsTable(1, 2), rop.setColumns(2, [TAG.Subject]),
  ], [HANDLE_UNUSED, HANDLE_UNUSED, HANDLE_UNUSED]));
  const query = rop.queryRows(2, 10);
  const release = rop.release(1);
  const small = ropOutput(await run([query, release], prep.handles, 2 + 12 + 40));
  const r = small.responses;
  assert.equal(r.u8(), RopId.BufferTooSmall);
  const sizeNeeded = r.u16();
  assert.ok(sizeNeeded > 54, `SizeNeeded ${sizeNeeded}`);
  assert.deepEqual(r.bytes(r.remaining), Buffer.concat([query, release]), 'RequestBuffers = the unexecuted requests');
  const big = ropOutput(await run([query], prep.handles, 0x8000));
  assert.equal(responseHead(big.responses).returnValue, 0);
});

function ok(r: Reader, ropId: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
}

/** Counts the calls of MemoryStore.listFolders. */
function countFolderLoads(store: MemoryStore): { n: number } {
  const calls = { n: 0 };
  const orig = store.listFolders.bind(store);
  store.listFolders = (mailboxId) => { calls.n++; return orig(mailboxId); };
  return calls;
}

test('10.11.1: every Execute logs a debug summary; one over the threshold logs its slowest ROPs at info', async () => {
  const { store, session } = setup();
  let t = 0;
  const lines: Array<{ level: string; obj: object; msg: string }> = [];
  const recorder: ExecuteLog = {
    info: (obj, msg) => { lines.push({ level: 'info', obj, msg }); },
    debug: (obj, msg) => { lines.push({ level: 'debug', obj, msg }); },
  };
  const run = (rops: Buffer[], handles: number[]): Promise<Buffer> =>
    executeRopBuffer(ropInput(rops, handles), { session, store, registry: ROP_REGISTRY, clock: () => t, log: recorder }, 0x8000);
  const first = ropOutput(await run([rop.logon(0)], [HANDLE_UNUSED, HANDLE_UNUSED, HANDLE_UNUSED]));
  const inbox = decodeLogon(first.responses).folderIds[4]!;
  assert.deepEqual(lines, [{ level: 'debug', obj: { ms: 0, rops: ['RopLogon'], loads: 1, tooSmall: false, session: session.id.slice(0, 8) }, msg: 'MAPI Execute' }]);

  lines.length = 0;
  const listMessages = store.listMessages.bind(store);
  store.listMessages = (folderId) => { t += SLOW_EXECUTE_MS + 100; return listMessages(folderId); };
  const rops = [rop.openFolder(0, 1, inbox), rop.getContentsTable(1, 2), rop.getReceiveFolder(0)];
  await run(rops, first.handles);
  assert.deepEqual(lines.map((l) => [l.level, l.msg]), [['debug', 'MAPI Execute'], ['info', 'slow MAPI request']]);
  assert.deepEqual(lines[0]!.obj, { ms: SLOW_EXECUTE_MS + 100, rops: ['RopOpenFolder', 'RopGetContentsTable', 'RopGetReceiveFolder'], loads: 2, tooSmall: false, session: session.id.slice(0, 8) });
  assert.deepEqual(lines[1]!.obj, {
    ms: SLOW_EXECUTE_MS + 100,
    slowest: [{ rop: 'RopGetContentsTable', ms: SLOW_EXECUTE_MS + 100 }, { rop: 'RopOpenFolder', ms: 0 }, { rop: 'RopGetReceiveFolder', ms: 0 }],
    ropCount: 3, loads: 2, requestBytes: ropInput(rops, first.handles).length,
  });
});

test('10.11.1: a folder switch loads the folder tree once per Execute; the next Execute loads it again', async () => {
  const { run, store } = setup();
  const inbox = store.folderByName('mb1', 'INBOX');
  store.addMessage(inbox.id, { subject: 'B' });
  store.addMessage(inbox.id, { subject: 'A' });
  const logon = ropOutput(await run([rop.logon(0)], [HANDLE_UNUSED, HANDLE_UNUSED, HANDLE_UNUSED]));
  const inboxFid = decodeLogon(logon.responses).folderIds[4]!;
  const folders = countFolderLoads(store);
  const messageLoads = { n: 0 };
  const listMessages = store.listMessages.bind(store);
  store.listMessages = (folderId) => { messageLoads.n++; return listMessages(folderId); };
  const sort = new Writer().u8(RopId.SortTable).u8(0).u8(2).u8(0).u16(1).u16(0).u16(0).u32(TAG.Subject).u8(0).toBuffer();
  const out = ropOutput(await run([
    rop.openFolder(0, 1, inboxFid), rop.getContentsTable(1, 2), rop.setColumns(2, [TAG.Subject]), sort,
    rop.queryRows(2, 10), rop.getPropertiesSpecific(1, [TAG.ContentCount]),
  ], logon.handles));
  assert.equal(folders.n, 1, 'OpenFolder, GetContentsTable, the table reload after SortTable and GetPropertiesSpecific share one view');
  // shortcut: SortTable drops the loaded rows, so QueryRows lists the messages again; re-sorting the loaded rows would save it
  assert.equal(messageLoads.n, 2);
  const r = out.responses;
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetContentsTable); assert.equal(r.u32(), 2);
  ok(r, RopId.SetColumns); r.u8();
  ok(r, RopId.SortTable); r.u8();
  ok(r, RopId.QueryRows); r.u8();
  assert.equal(r.u16(), 2);
  assert.deepEqual([readRow(r, [TAG.Subject]), readRow(r, [TAG.Subject])], [['A'], ['B']], 'sorted');
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [TAG.ContentCount]), [2]);
  await run([rop.openFolder(0, 1, inboxFid)], out.handles);
  assert.equal(folders.n, 2, 'a new Execute loads again');
});

test('10.11.1: a store write in the same Execute drops the memoized folder tree', async () => {
  const { run, store } = setup();
  const inbox = store.folderByName('mb1', 'INBOX');
  const m = store.addMessage(inbox.id, { subject: 'A' });
  store.addMessage(inbox.id, { subject: 'B' });
  const logon = ropOutput(await run([rop.logon(0)], [HANDLE_UNUSED, HANDLE_UNUSED, HANDLE_UNUSED, HANDLE_UNUSED]));
  const ids = decodeLogon(logon.responses).folderIds;
  let out = ropOutput(await run([
    rop.openFolder(0, 1, ids[4]!), rop.getPropertiesSpecific(1, [TAG.ContentCount]),
    rop.deleteMessages(1, [makeId(BigInt(m.summary.uid))]), rop.getPropertiesSpecific(1, [TAG.ContentCount]),
  ], logon.handles));
  let r = out.responses;
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [TAG.ContentCount]), [2]);
  ok(r, RopId.DeleteMessages); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [TAG.ContentCount]), [1], 'the count after the delete');

  out = ropOutput(await run([
    rop.openFolder(0, 1, ids[3]!), rop.getHierarchyTable(1, 2), rop.createFolder(1, 3, 'Projects'), rop.getHierarchyTable(1, 2),
  ], out.handles));
  r = out.responses;
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetHierarchyTable);
  const before = r.u32();
  ok(r, RopId.CreateFolder); r.u64(); r.u8();
  ok(r, RopId.GetHierarchyTable);
  assert.equal(r.u32(), before + 1, 'the new folder is in the next hierarchy table');
});
