/**
 * Notifications: NotificationData / RopNotify / RopPending byte fixtures
 * (MS-OXCNOTIF 2.2.1.4.1.2, MS-OXCROPS 2.2.14), the per-session queue
 * (coalescing, bound, output space), the planner (subscription matching,
 * counts, tables) and the change bus over the in-memory store.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveConnectionRegistry } from '@coremail/core';
import { folderModifiedData, newMailData, ropNotify, ropPending, tableChangedData, tableRowModifiedData } from './data.js';
import { MAX_QUEUED_NOTIFICATIONS, NotificationQueue } from './queue.js';
import { planNotifications, type FolderFacts, type PlanInput } from './planner.js';
import { dispatchMailboxChange, dispatchUserEvent } from './bus.js';
import { makeId, SpecialCounter } from '../../ids.js';
import { SessionRegistry } from '../../session/registry.js';
import { MemoryRedis } from '../../testing/memory-redis.js';
import { MemoryStore } from '../../testing/memory-store.js';
import { executeRopBuffer } from '../../rop/engine.js';
import { ROP_REGISTRY } from '../../rop/registry.js';
import { ropInput, rop, HANDLE_UNUSED, decodeLogon, decodeQueryRows, readRow, responseHead, ropOutput, TAG, type Reader, type Value } from '../../testing/mapi-client.js';
import { Tag } from '../../props/tags.js';
import { toFileTime } from '../../props/values.js';
import type { NotificationSubscription } from '../../objects/state.js';

const hex = (s: string): string => s.replace(/\s+/g, '');
const utf16z = (s: string): string => Buffer.from(`${s}\u0000`, 'utf16le').toString('hex');

test('NotificationData: NewMail (M bit, FID, MID, flags, Unicode class), folder counts (T|U, TagCount 0), TableChanged', () => {
  const fid = makeId(4n);
  const mid = makeId(0x65n);
  assert.equal(newMailData(fid, mid, 0, 'IPM.Note').toString('hex'),
    hex(`0280 0100000000000004 0100000000000065 00000000 01 ${utf16z('IPM.Note')}`));
  assert.equal(folderModifiedData(fid, 7, 2).toString('hex'), hex('1030 0100000000000004 0000 07000000 02000000'));
  assert.equal(tableChangedData().toString('hex'), '00010100');
  assert.equal(tableRowModifiedData(fid, makeId(3n), Buffer.from([0, 7])).toString('hex'),
    hex('0001 0500 0100000000000004 0100000000000003 0200 0007'), 'TableRowModified: no M bit, folder IDs, row size, row');
});

test('RopNotify: RopId 0x2A, NotificationHandle, LogonId, data; RopPending: 0x6E + SessionIndex', () => {
  assert.equal(ropNotify(0x11223344, 2, Buffer.from([0xaa])).toString('hex'), '2a4433221102aa');
  assert.equal(ropPending().toString('hex'), '6e0000');
});

const n = (key: string, handle = 1, size = 4): { key: string; handle: number; logonId: number; data: Buffer } =>
  ({ key, handle, logonId: 0, data: Buffer.alloc(size, 1) });

test('queue: same key replaces (moved to the end), bounded, wakes waiters once, drop by handle / logon', () => {
  const q = new NotificationQueue();
  let woken = 0;
  q.onPending(() => { woken += 1; });
  q.push([n('a'), n('b'), n('a', 1, 6)]);
  assert.equal(woken, 1);
  assert.equal(q.size, 2);
  const out = q.take(1000);
  assert.equal(out.length, 6 + 4 + 6 + 6, 'b, then the newer a (6 data bytes)');
  assert.equal(out[10], 0x2a);
  for (let i = 0; i < MAX_QUEUED_NOTIFICATIONS + 5; i++) q.push([n(`k${i}`)]);
  assert.equal(q.size, MAX_QUEUED_NOTIFICATIONS);
  q.drop({ handle: 1 });
  assert.equal(q.pending, false);
  q.push([{ ...n('x', 9), logonId: 3 }]);
  q.drop({ logonId: 3 });
  assert.equal(q.pending, false);
});

test('queue.take: only what fits, RopPending when some are left', () => {
  const q = new NotificationQueue();
  q.push([n('a'), n('b'), n('c')]);
  const first = q.take(10 + 3 + 10);
  assert.equal(first.length, 10 + 10 + 3);
  assert.equal(first.subarray(20).toString('hex'), '6e0000');
  assert.equal(q.size, 1);
  assert.equal(q.take(5).toString('hex'), '6e0000', 'none fits: only RopPending');
  assert.equal(q.take(100).length, 10);
});

function facts(...list: Array<[bigint, number, number]>): Map<bigint, FolderFacts> {
  return new Map(list.map(([counter, total, unread]) => [counter, { counter, total, unread }]));
}

const whole = (types: number): NotificationSubscription => ({ notificationTypes: types, wholeStore: true, folderId: 0n, messageId: 0n });

function plan(over: Partial<PlanInput>): ReturnType<typeof planNotifications> {
  return planNotifications({
    logonId: 0, kinds: ['messages'], changedFolders: new Set([10n]),
    before: facts([10n, 1, 1], [11n, 5, 0]), after: facts([10n, 2, 2], [11n, 5, 0]),
    newMessages: [{ folderCounter: 10n, counter: 7n, read: false }], subscriptions: [], tables: [], ...over,
  });
}

test('planner: whole-store subscription gets NewMail + ObjectModified for the recounted folder only', () => {
  const out = plan({ subscriptions: [{ handle: 5, subscription: whole(0x0002 | 0x0010) }] });
  assert.deepEqual(out.map((x) => x.key), ['5:new:10:7', '5:folder:10']);
  assert.equal(out[1]!.data.toString('hex'), folderModifiedData(makeId(10n), 2, 2).toString('hex'));
});

test('planner: folder subscriptions match their folder; message subscriptions and unwanted types get nothing', () => {
  const folderSub: NotificationSubscription = { notificationTypes: 0x0002, wholeStore: false, folderId: makeId(10n), messageId: 0n };
  const otherSub: NotificationSubscription = { notificationTypes: 0x0002, wholeStore: false, folderId: makeId(11n), messageId: 0n };
  const msgSub: NotificationSubscription = { notificationTypes: 0x0002, wholeStore: false, folderId: makeId(10n), messageId: makeId(7n) };
  const out = plan({ subscriptions: [{ handle: 1, subscription: folderSub }, { handle: 2, subscription: otherSub }, { handle: 3, subscription: msgSub }, { handle: 4, subscription: whole(0x0100) }] });
  assert.deepEqual(out.map((x) => x.handle), [1]);
});

test('planner: TableChanged for contents tables of changed folders and hierarchy tables on folder / count changes', () => {
  const tables = [
    { handle: 20, source: { kind: 'contents' as const, folderCounter: 10n, associated: false } },
    { handle: 21, source: { kind: 'contents' as const, folderCounter: 11n, associated: false } },
    { handle: 22, source: { kind: 'contents' as const, folderCounter: 10n, associated: true } },
    { handle: 23, source: { kind: 'hierarchy' as const, folderCounter: 4n, depth: true } },
  ];
  assert.deepEqual(plan({ tables }).map((x) => x.handle), [20, 23]);
  const flagsOnly = plan({ tables, kinds: ['flags'], after: facts([10n, 1, 1], [11n, 5, 0]) });
  assert.deepEqual(flagsOnly.map((x) => x.handle), [20], 'no count change: hierarchy tables stay');
  const folders = plan({ tables, kinds: ['folders'], changedFolders: null, after: facts([10n, 1, 1], [11n, 5, 0]), newMessages: [] });
  assert.deepEqual(folders.map((x) => x.handle), [23]);
});

test('10.16.2 planner: a changed commit value alone is a folder change; hierarchy tables with rows get TableRowModified, else TableChanged', () => {
  const asked: bigint[][] = [];
  const rowChanges = (counters: readonly bigint[]) => { asked.push([...counters]); return [{ counter: 10n, after: makeId(9n), data: Buffer.from([0]) }]; };
  const tables = [
    { handle: 23, source: { kind: 'hierarchy' as const, folderCounter: 1n, depth: true }, rowChanges },
    { handle: 24, source: { kind: 'hierarchy' as const, folderCounter: 4n, depth: false }, rowChanges: () => null },
  ];
  const before = new Map([[10n, { counter: 10n, total: 1, unread: 0, commit: '1:0' }]]);
  const after = new Map([[10n, { counter: 10n, total: 1, unread: 0, commit: '2:0' }]]);
  const subscriptions = [{ handle: 5, subscription: whole(0x0010) }];
  const out = plan({ kinds: ['flags'], before, after, newMessages: [], tables, subscriptions });
  assert.deepEqual(out.map((x) => x.key), ['5:folder:10', '23:row:10', '24:table']);
  assert.deepEqual(asked, [[10n]]);
  assert.equal(out[1]!.data.toString('hex'), tableRowModifiedData(makeId(10n), makeId(9n), Buffer.from([0])).toString('hex'));
  assert.deepEqual(plan({ kinds: ['flags'], before, after: before, newMessages: [], tables, subscriptions }), [], 'nothing changed');
  assert.deepEqual(plan({ kinds: ['messages', 'folders'], before, after, newMessages: [], tables }).map((x) => x.key), ['23:table', '24:table'],
    'the folder list changed: rows may have moved');
});

test('bus: a delivery queues NewMail for the subscribed logon; Sent copies never; the next Execute output carries the queue', async () => {
  const store = new MemoryStore();
  store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: 'u@example.test', displayName: 'U', readOnly: false, directoryId: 'u1' });
  const sessions = new SessionRegistry({ redis: new MemoryRedis(), live: new LiveConnectionRegistry('test'), idleMs: 60_000 });
  const { session } = await sessions.create({ user: { userId: 'u1', email: 'u@example.test', displayName: 'U', domainId: 'd' }, credential: 'password', authKey: 'k' }, Date.now());
  const run = (rops: Buffer[], handles: number[]): Promise<Buffer> =>
    executeRopBuffer(ropInput(rops, handles), { session, store, registry: ROP_REGISTRY, tail: (room) => session.notifications.take(room) }, 0x8000);
  const logon = ropOutput(await run([rop.logon(0)], [HANDLE_UNUSED]));
  decodeLogon(logon.responses);
  await run([rop.registerNotification(0, 1, 0x0002)], [logon.handles[0]!, HANDLE_UNUSED]);

  const inbox = store.folderByName('mb1', 'INBOX');
  const sent = store.folderByName('mb1', 'Sent');
  store.addMessage(sent.id, { subject: 'my copy' });
  assert.equal(await dispatchMailboxChange({ mailboxId: 'mb1', kinds: ['messages'], folderIds: [sent.id] }, { sessions, store }), 1);
  assert.equal(session.notifications.pending, false, 'nothing for the Sent copy');
  store.addMessage(inbox.id, { subject: 'new' });
  store.addMessage(inbox.id, { subject: 'newer' });
  await dispatchMailboxChange({ mailboxId: 'mb1', kinds: ['messages'] }, { sessions, store });
  assert.equal(session.notifications.size, 2);
  await dispatchMailboxChange({ mailboxId: 'mb1', kinds: ['messages'] }, { sessions, store });
  assert.equal(session.notifications.size, 2, 'announced messages are not announced again');

  const out = ropOutput(await run([], []));
  assert.equal(out.responses.u8(), 0x2a);
  assert.equal(session.notifications.pending, false);
  await sessions.end(session);
  store.addMessage(inbox.id, { subject: 'after the end' });
  assert.equal(await dispatchMailboxChange({ mailboxId: 'mb1', kinds: ['messages'] }, { sessions, store }), 0);
});

test('10.11 bus: a calendar change of another client queues ObjectModified (event count) and TableChanged for the calendar folder of the own logon only', async () => {
  const store = new MemoryStore();
  store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: 'u@example.test', displayName: 'U', readOnly: false, directoryId: 'u1' });
  const main = store.addCalendar('u1', 'Calendar', { isDefault: true });
  const other = store.addCalendar('u2', 'Calendar', { isDefault: true });
  const sessions = new SessionRegistry({ redis: new MemoryRedis(), live: new LiveConnectionRegistry('test'), idleMs: 60_000 });
  const { session } = await sessions.create({ user: { userId: 'u1', email: 'u@example.test', displayName: 'U', domainId: 'd' }, credential: 'password', authKey: 'k' }, Date.now());
  const run = (rops: Buffer[], handles: number[]): Promise<Buffer> =>
    executeRopBuffer(ropInput(rops, handles), { session, store, registry: ROP_REGISTRY, tail: (room) => session.notifications.take(room) }, 0x8000);
  const logon = ropOutput(await run([rop.logon(0)], [HANDLE_UNUSED]));
  decodeLogon(logon.responses);
  await run([rop.registerNotification(0, 1, 0x0010)], [logon.handles[0]!, HANDLE_UNUSED]);

  assert.equal(await dispatchUserEvent('u2', { type: 'calendar', action: 'update', calendarIds: [other.id] }, { sessions, store }), 0, 'another user');
  assert.equal(await dispatchUserEvent('u1', { type: 'tasks', action: 'update' }, { sessions, store }), 0, 'not a calendar change');
  store.addEvent(main.id, 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
  assert.equal(await dispatchUserEvent('u1', { type: 'calendar', action: 'create', calendarIds: [main.id] }, { sessions, store }), 1);
  assert.equal(session.notifications.size, 1);
  const out = ropOutput(await run([], []));
  assert.equal(out.responses.u8(), 0x2a, 'RopNotify');
  out.responses.u32(); out.responses.u8();
  assert.equal(out.responses.bytes(out.responses.remaining).toString('hex'), folderModifiedData(makeId(11n), 1, 0).toString('hex'), 'Calendar (11): one appointment');

  await dispatchUserEvent('u1', { type: 'calendar', action: 'update', calendarIds: [main.id] }, { sessions, store });
  assert.equal(session.notifications.size, 1, 'a change in place: ObjectModified with the same counts');
  await sessions.end(session);
});

/** RopNotify of a TableRowModified (MS-OXCNOTIF 2.2.1.4.1.2): handle, folder, row before, the row in `columns`. */
function readRowModified(r: Reader, columns: number[]): { handle: number; folderId: bigint; after: bigint; row: Value[] } {
  assert.equal(r.u8(), 0x2a, 'RopNotify');
  const handle = r.u32();
  r.u8();
  assert.equal(r.u16(), 0x0100, 'TableModified, no M bit');
  assert.equal(r.u16(), 0x0005, 'TableRowModified');
  const folderId = r.u64();
  const after = r.u64();
  const size = r.u16();
  const row = readRow(r, columns);
  assert.ok(size > 0);
  return { handle, folderId, after, row };
}

const OWN_REF = { mailboxId: 'mb1', kind: 'own' as const, email: 'u@example.test', displayName: 'U', readOnly: false, directoryId: 'u1' };

/** A logged-on session over `store` (own mailbox mb1); `run` executes ROPs with the notification tail. */
async function cachedSession(store: MemoryStore) {
  const sessions = new SessionRegistry({ redis: new MemoryRedis(), live: new LiveConnectionRegistry('test'), idleMs: 60_000 });
  const { session } = await sessions.create({ user: { userId: 'u1', email: 'u@example.test', displayName: 'U', domainId: 'd' }, credential: 'password', authKey: 'k' }, Date.now());
  const run = async (rops: Buffer[], handles: number[]): Promise<{ responses: Reader; handles: number[] }> =>
    ropOutput(await executeRopBuffer(ropInput(rops, handles), { session, store, registry: ROP_REGISTRY, tail: (room) => session.notifications.take(room) }, 0x8000));
  const logon = await run([rop.logon(0)], [HANDLE_UNUSED]);
  const { folderIds } = decodeLogon(logon.responses);
  /** Opens the Root hierarchy table with Depth (handle 2) and reads its rows. */
  const rootTable = async (columns: number[]): Promise<{ handle: number; rows: Value[][] }> => {
    const U = HANDLE_UNUSED;
    const o = await run([rop.openFolder(0, 1, makeId(SpecialCounter.Root)), rop.getHierarchyTable(1, 2, 0x44), rop.setColumns(2, columns), rop.queryRows(2, 100)], [logon.handles[0]!, U, U]);
    const r = o.responses;
    responseHead(r); r.u8(); r.u8();
    responseHead(r); r.u32();
    responseHead(r); r.u8();
    return { handle: o.handles[2]!, rows: decodeQueryRows(r, columns).rows };
  };
  const notifications = async (): Promise<Reader> => (await run([], [])).responses;
  return { sessions, session, run, logonHandle: logon.handles[0]!, inboxFid: folderIds[4]!, rootTable, notifications };
}

function expectTableChanged(r: Reader, handle: number, what: string): void {
  assert.deepEqual([r.u8(), r.u32(), r.u8(), r.u16(), r.u16()], [0x2a, handle, 0, 0x0100, 0x0001], what);
}

test('10.16.2 cached mode: a webmail event / contact change moves the commit values of its folder and reaches the watched root hierarchy table as TableRowModified; mail folders unchanged', async () => {
  const store = new MemoryStore();
  store.addMailbox(OWN_REF);
  const main = store.addCalendar('u1', 'Calendar', { isDefault: true });
  const inbox = store.folderByName('mb1', 'INBOX');
  store.addMessage(inbox.id, { subject: 'old' });
  const { sessions, session, run, logonHandle: L, inboxFid, rootTable, notifications } = await cachedSession(store);
  const U = HANDLE_UNUSED;

  // What a cached-mode client watches (production log): the Root hierarchy table with Depth and the
  // commit columns, and the same values of each folder before and after it synchronizes the folder.
  const COLUMNS = [TAG.FolderId, Tag.LocalCommitTimeMax, Tag.DeletedCountTotal, TAG.ContentCount];
  const { handle: table, rows } = await rootTable(COLUMNS);
  const rowOf = (counter: bigint): Value[] => rows.find((x) => x[0] === makeId(counter))!;
  for (const counter of [SpecialCounter.Calendar, SpecialCounter.Contacts]) {
    assert.equal(typeof rowOf(counter)[1], 'bigint', `PidTagLocalCommitTimeMax of folder ${counter} (was NotFound)`);
    assert.equal(rowOf(counter)[2], 0, 'PidTagDeletedCountTotal');
  }
  const NOT_FOUND = { error: 0x8004010f };
  assert.deepEqual(rows.find((x) => x[0] === inboxFid)!.slice(1, 3), [NOT_FOUND, NOT_FOUND], 'mail folders: not served (as before 10.16.2)');
  const opened = await run([
    rop.openFolder(0, 1, makeId(SpecialCounter.Calendar)), rop.getPropertiesSpecific(1, [Tag.LocalCommitTimeMax, Tag.DeletedCountTotal]),
    rop.openFolder(0, 2, inboxFid), rop.getPropertiesSpecific(2, [Tag.LocalCommitTimeMax, Tag.DeletedCountTotal]),
  ], [L, U, U]);
  const r = opened.responses;
  responseHead(r); r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, 0);
  assert.equal(readRow(r, [Tag.LocalCommitTimeMax, Tag.DeletedCountTotal])[0], rowOf(SpecialCounter.Calendar)[1], 'folder object and table row agree');
  responseHead(r); r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, 0);
  assert.deepEqual(readRow(r, [Tag.LocalCommitTimeMax, Tag.DeletedCountTotal]), [NOT_FOUND, NOT_FOUND], 'mail folder object: not served');
  const folder = opened.handles[1]!;

  // a folder-list change of another client: TableChanged drops the snapshot, the client does not read again
  await dispatchMailboxChange({ mailboxId: 'mb1', kinds: ['folders'] }, { sessions, store });
  expectTableChanged(await notifications(), table, 'TableChanged');

  // webmail creates an appointment (calendar writer + realtime calendar event)
  const created = new Date('2026-02-01T10:00:00Z'); // before the memory store's write clock (deletions)
  const ev = store.addEvent(main.id, 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:w1\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n', { createdAt: created, updatedAt: created });
  await dispatchUserEvent('u1', { type: 'calendar', action: 'create', calendarIds: [main.id] }, { sessions, store });
  let n = readRowModified(await notifications(), COLUMNS);
  assert.deepEqual([n.handle, n.folderId], [table, makeId(SpecialCounter.Calendar)]);
  assert.deepEqual(n.row.slice(1), [toFileTime(created), 0, 1], 'new commit time, the new count');
  assert.equal(n.after, rows[rows.findIndex((x) => x[0] === makeId(SpecialCounter.Calendar)) - 1]![0], 'after the row before it');
  const again = await run([rop.getPropertiesSpecific(0, [Tag.LocalCommitTimeMax, Tag.DeletedCountTotal])], [folder]);
  assert.equal(responseHead(again.responses).returnValue, 0);
  assert.deepEqual(readRow(again.responses, [Tag.LocalCommitTimeMax, Tag.DeletedCountTotal]), [toFileTime(created), 0], 'what the client compares after the change');

  // webmail creates a contact
  const added = new Date('2026-02-01T11:00:00Z');
  store.addContact('u1', 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c1\r\nFN:New\r\nEND:VCARD\r\n', { createdAt: added, updatedAt: added });
  await dispatchUserEvent('u1', { type: 'contacts', action: 'create' }, { sessions, store });
  n = readRowModified(await notifications(), COLUMNS);
  assert.deepEqual([n.folderId, ...n.row.slice(1)], [makeId(SpecialCounter.Contacts), toFileTime(added), 0, 1]);

  // webmail deletes the appointment (with its DAV tombstone): the deleted count moves
  await store.deleteCalendarEvents(OWN_REF, [ev.id]);
  await dispatchUserEvent('u1', { type: 'calendar', action: 'delete', calendarIds: [main.id] }, { sessions, store });
  n = readRowModified(await notifications(), COLUMNS);
  assert.deepEqual([n.folderId, n.row[2], n.row[3]], [makeId(SpecialCounter.Calendar), 1, 0]);
  assert.ok((n.row[1] as bigint) > toFileTime(created), 'the deletion is the newest change');

  // new mail of another client: the hierarchy table gets TableChanged, as before 10.16.2
  store.addMessage(inbox.id, { subject: 'new' });
  await dispatchMailboxChange({ mailboxId: 'mb1', kinds: ['messages'], folderIds: [inbox.id] }, { sessions, store });
  expectTableChanged(await notifications(), table, 'a mail folder recount: TableChanged');
  await sessions.end(session);
});

test('10.16.2 a row too large for a notification: TableChanged for that table', async () => {
  const store = new MemoryStore();
  store.addMailbox(OWN_REF);
  const main = store.addCalendar('u1', 'Calendar', { isDefault: true });
  const big = store.addCalendar('u1', 'X'.repeat(300));
  const { sessions, session, rootTable, notifications } = await cachedSession(store);
  // ten display names of 255 characters each (the table truncation): over MAX_TABLE_ROW_SIZE
  const COLUMNS = [TAG.FolderId, ...Array.from({ length: 10 }, () => TAG.DisplayName)];
  const { handle: table, rows } = await rootTable(COLUMNS);
  assert.ok(rows.some((x) => x[1] === 'X'.repeat(255)), 'the second calendar is a folder of the table');

  store.addEvent(big.id, 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:b1\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n');
  await dispatchUserEvent('u1', { type: 'calendar', action: 'create', calendarIds: [big.id] }, { sessions, store });
  expectTableChanged(await notifications(), table, 'oversized row: TableChanged');

  store.addEvent(main.id, 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:m1\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n');
  await dispatchUserEvent('u1', { type: 'calendar', action: 'create', calendarIds: [main.id] }, { sessions, store });
  assert.equal(readRowModified(await notifications(), COLUMNS).folderId, makeId(SpecialCounter.Calendar), 'a small row: TableRowModified');
  await sessions.end(session);
});
