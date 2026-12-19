/**
 * 10.16.0: a mail message the client creates (RopCreateMessage) has a server-generated
 * PidTagSearchKey (MS-OXCMSG 3.2.5.2) and a PidTagChangeKey (MS-OXCMSG 2.2.1.1) right away,
 * and the search key stays the message's through saves, a reopen and sending
 * (MS-OXCPRPT 2.2.1.9: a copy, such as the Sent Items copy, keeps it).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import {
  rop, ropInput, ropOutput, decodeLogon, decodeOpenMessage, decodeQueryRows, readRow, responseHead, type Reader,
} from '../../testing/mapi-client.js';
import { Tag } from '../../props/tags.js';
import { makeId, objectKey } from '../../ids.js';
import { messageCounter } from '../../ics/keys.js';
import { buildMime } from '../../store/prisma-store.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const READ = [Tag.SearchKey, Tag.ChangeKey, Tag.MessageClass];
const isError = (v: unknown): boolean => typeof v === 'object' && v !== null && 'error' in v;

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = Array.from({ length: 8 }, () => U);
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
  get outbox(): bigint { return this.folderIds[5]!; }
  async drafts(): Promise<bigint> {
    const cols = [Tag.DisplayName, Tag.FolderId];
    const r = await this.run(rop.openFolder(0, 1, this.folderIds[3]!), rop.getHierarchyTable(1, 2), rop.setColumns(2, cols), rop.queryRows(2, 50));
    ok(r); r.u8(); r.u8(); ok(r); r.u32(); ok(r); r.u8();
    return decodeQueryRows(r, cols).rows.find((x) => x[0] === 'Drafts')![1] as bigint;
  }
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

const REPLY = [
  { tag: Tag.Subject, value: 'RE: Status' }, { tag: Tag.Body, value: 'Thanks' }, { tag: Tag.InReplyToId, value: '<orig@example.test>' },
];
const BOB = [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }];

test('10.16.0 a reply created in the Outbox has its search and change key at once, and is sent with the search key it was given', async () => {
  const h = new Harness();
  await h.logon();
  // the production sequence: create, set properties and read the keys in one Execute
  let r = await h.run(rop.openFolder(0, 1, h.outbox), rop.createMessage(1, 2, h.outbox), rop.setProperties(2, REPLY), rop.getPropertiesSpecific(2, READ));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); assert.equal(r.u16(), 0); ok(r);
  const created = readRow(r, READ);
  assert.deepEqual(READ.filter((_t, i) => isError(created[i])), [], 'nothing missing');
  assert.equal(created[2], 'IPM.Note');
  const [searchKey, changeKey] = created as [Buffer, Buffer];
  assert.equal(searchKey.length, 16);
  assert.equal(changeKey.length, 22, 'an XID (MS-OXCFXICS 2.2.2.2)');

  const after = [...READ, Tag.EntryId, Tag.RecordKey, Tag.SourceKey];
  r = await h.run(rop.modifyRecipients(2, BOB), rop.saveChangesMessage(2, 2), rop.getPropertiesSpecific(2, after), rop.submitMessage(2));
  ok(r); ok(r); r.u8(); r.u64(); ok(r);
  const saved = readRow(r, after);
  assert.deepEqual(saved[0], searchKey, 'the save keeps the search key');
  assert.deepEqual(after.filter((_t, i) => isError(saved[i])), [], 'and the message has the identity of a saved message');
  ok(r);
  const sent = h.store.sent[0]!.message;
  assert.equal(sent.inReplyTo, '<orig@example.test>');
  assert.match(sent.messageId ?? '', /^<[0-9a-f-]{36}@example\.test>$/);
  assert.deepEqual(objectKey('message-search', sent.messageId!), searchKey, 'the Sent copy (stored with this Message-ID) has the same search key');
});

test('10.16.0 a draft keeps the search key it got at create through saves, a reopen and sending', async () => {
  const h = new Harness();
  await h.logon();
  const drafts = await h.drafts();
  let r = await h.run(rop.openFolder(0, 1, drafts), rop.createMessage(1, 3, drafts), rop.setProperties(3, REPLY), rop.getPropertiesSpecific(3, READ));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r);
  const [searchKey, provisional] = readRow(r, READ) as [Buffer, Buffer];
  assert.ok(Buffer.isBuffer(searchKey) && Buffer.isBuffer(provisional));

  r = await h.run(rop.modifyRecipients(3, BOB), rop.saveChangesMessage(3, 3), rop.getPropertiesSpecific(3, READ));
  ok(r); ok(r); r.u8();
  const mid = r.u64();
  ok(r);
  const saved = readRow(r, READ) as [Buffer, Buffer];
  assert.deepEqual(saved[0], searchKey, 'the save keeps the search key');
  assert.notDeepEqual(saved[1], provisional, 'the change key is the stored version\'s from the save on');

  r = await h.run(rop.openMessage(1, 4, drafts, mid), rop.getPropertiesSpecific(4, READ));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r);
  assert.deepEqual(readRow(r, READ)[0], searchKey, 'reopened');

  r = await h.run(rop.setProperties(4, [{ tag: Tag.Body, value: 'Thanks again' }]), rop.saveChangesMessage(4, 4), rop.getPropertiesSpecific(4, READ));
  ok(r); r.u16(); ok(r); r.u8(); r.u64(); ok(r);
  assert.deepEqual(readRow(r, READ)[0], searchKey, 'saved again');
  const stored = h.store.messages.filter((m) => !m.deleted);
  assert.equal(stored.length, 1);
  assert.deepEqual(objectKey('message-search', stored[0]!.summary.messageIdHeader!), searchKey);

  r = await h.run(rop.submitMessage(4));
  ok(r);
  assert.deepEqual(objectKey('message-search', h.store.sent[0]!.message.messageId!), searchKey, 'sent with the same Message-ID');
});

test('10.16.0 a message saved in the Outbox is opened again by its ID and listed there until it is sent', async () => {
  const h = new Harness();
  await h.logon();
  const drafts = await h.drafts();
  const cols = [Tag.SearchKey, Tag.EntryId, Tag.Subject, Tag.Mid];
  let r = await h.run(rop.openFolder(0, 1, h.outbox), rop.createMessage(1, 2, h.outbox), rop.setProperties(2, REPLY), rop.modifyRecipients(2, BOB), rop.saveChangesMessage(2, 2));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r); ok(r); r.u8();
  const mid = r.u64();
  const saved = await h.read(2, cols);
  assert.deepEqual(cols.filter((_t, i) => isError(saved[i])), []);
  assert.equal(saved[3], mid);

  r = await h.run(rop.release(2), rop.openMessage(1, 3, h.outbox, mid), rop.getPropertiesSpecific(3, cols));
  assert.equal(decodeOpenMessage(r).returnValue, 0, 'reopened by folder and message ID');
  ok(r);
  assert.deepEqual(readRow(r, cols), saved);
  const outboxRows = async (): Promise<unknown[][]> => {
    const q = await h.run(rop.getContentsTable(1, 4), rop.setColumns(4, cols), rop.queryRows(4, 10));
    ok(q); const rowCount = q.u32(); ok(q); q.u8();
    const rows = decodeQueryRows(q, cols).rows;
    // the table's RowCount, the folder's PidTagContentCount and its hierarchy row agree with the rows
    assert.equal(rowCount, rows.length);
    assert.deepEqual(await h.read(1, [Tag.ContentCount]), [rows.length]);
    const hc = [Tag.FolderId, Tag.ContentCount];
    const f = await h.run(rop.openFolder(0, 4, h.folderIds[3]!), rop.getHierarchyTable(4, 4), rop.setColumns(4, hc), rop.queryRows(4, 50));
    ok(f); f.u8(); f.u8(); ok(f); f.u32(); ok(f); f.u8();
    assert.equal(decodeQueryRows(f, hc).rows.find((x) => x[0] === h.outbox)![1], rows.length);
    return rows;
  };
  assert.deepEqual(await outboxRows(), [saved], 'its row in the Outbox');

  r = await h.run(rop.openMessage(1, 5, h.outbox, mid + 1n));
  assert.notEqual(decodeOpenMessage(r).returnValue, 0, 'no other message in the Outbox');
  r = await h.run(rop.openFolder(0, 6, drafts), rop.createMessage(6, 7, drafts), rop.setProperties(7, REPLY), rop.saveChangesMessage(7, 7));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r); r.u8();
  const draftMid = r.u64();
  r = await h.run(rop.openMessage(1, 5, h.outbox, draftMid));
  assert.notEqual(decodeOpenMessage(r).returnValue, 0, 'a draft saved in Drafts is not in the Outbox');

  // saved again on Send (autosave, then Send): a new ID, still one Outbox row
  r = await h.run(rop.setProperties(3, [{ tag: Tag.Subject, value: 'Re: second save' }]), rop.saveChangesMessage(3, 3));
  ok(r); r.u16(); ok(r); r.u8();
  const mid2 = r.u64();
  const resaved = await h.read(3, cols);
  assert.deepEqual(resaved[0], saved[0], 'the search key stays');
  r = await h.run(rop.openMessage(1, 5, h.outbox, mid));
  assert.notEqual(decodeOpenMessage(r).returnValue, 0, 'the old ID is gone');
  assert.deepEqual(await outboxRows(), [resaved]);
  assert.equal(resaved[3], mid2);

  // a meeting message saved in the Outbox keeps the session path: no Drafts row
  const before = h.store.messages.filter((m) => !m.deleted).length;
  r = await h.run(rop.createMessage(1, 7, h.outbox), rop.setProperties(7, [{ tag: Tag.MessageClass, value: 'IPM.Schedule.Meeting.Resp.Pos' }]), rop.saveChangesMessage(7, 7));
  ok(r); r.u8(); ok(r); r.u16(); ok(r);
  assert.equal(h.store.messages.filter((m) => !m.deleted).length, before, 'no Drafts row for a meeting message');
  r = await h.run(rop.release(7));

  r = await h.run(rop.submitMessage(3));
  ok(r);
  assert.deepEqual(objectKey('message-search', h.store.sent[0]!.message.messageId!), saved[0], 'sent with its Message-ID');
  assert.equal(h.store.sent[0]!.message.subject, 'Re: second save');
  assert.equal(h.store.sent[0]!.message.inReplyTo, '<orig@example.test>');
  assert.deepEqual(await outboxRows(), [], 'gone from the Outbox once sent');
  r = await h.run(rop.openMessage(1, 5, h.outbox, mid2));
  assert.notEqual(decodeOpenMessage(r).returnValue, 0);
  assert.equal(h.store.messages.filter((m) => !m.deleted).length, 1, 'only the draft saved in Drafts is left');
});

test('10.16.0 a message saved in the Outbox and deleted there is gone; a draft cannot be deleted through the Outbox', async () => {
  const h = new Harness();
  await h.logon();
  const drafts = await h.drafts();
  let r = await h.run(rop.openFolder(0, 6, drafts), rop.createMessage(6, 7, drafts), rop.setProperties(7, REPLY), rop.saveChangesMessage(7, 7));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r); r.u8();
  const draftMid = r.u64();
  r = await h.run(rop.openFolder(0, 1, h.outbox), rop.createMessage(1, 2, h.outbox), rop.setProperties(2, REPLY), rop.saveChangesMessage(2, 2));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r); r.u8();
  const mid = r.u64();
  r = await h.run(rop.release(2), rop.deleteMessages(1, [mid, draftMid]));
  ok(r);
  assert.equal(r.u8(), 1, 'partial: the Drafts draft is not in the Outbox');
  assert.deepEqual(await h.read(1, [Tag.ContentCount]), [0], 'the Outbox count follows the delete');
  r = await h.run(rop.openMessage(1, 3, h.outbox, mid));
  assert.notEqual(decodeOpenMessage(r).returnValue, 0);
  assert.equal(h.store.messages.filter((m) => !m.deleted).length, 1, 'only the Drafts draft is left');
});

test('10.16.0 a Message-ID the client writes (a copied PidTagInternetMessageId) is never stored or sent', async () => {
  const h = new Harness();
  await h.logon();
  const drafts = await h.drafts();
  const copied = [{ tag: Tag.Subject, value: 'Again' }, { tag: Tag.InternetMessageId, value: '<copied@example.test>' }];
  for (const [folder, index] of [[h.outbox, 2], [drafts, 3]] as const) {
    let r = await h.run(rop.openFolder(0, 1, folder), rop.createMessage(1, index, folder), rop.setProperties(index, copied), rop.getPropertiesSpecific(index, READ));
    ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r);
    const [searchKey] = readRow(r, READ) as [Buffer];
    r = await h.run(rop.modifyRecipients(index, BOB), rop.saveChangesMessage(index, index), rop.getPropertiesSpecific(index, READ), rop.submitMessage(index));
    ok(r); ok(r); r.u8(); r.u64(); ok(r);
    assert.deepEqual(readRow(r, READ)[0], searchKey);
    ok(r);
    const sent = h.store.sent.at(-1)!.message;
    assert.notEqual(sent.messageId, '<copied@example.test>');
    assert.deepEqual(objectKey('message-search', sent.messageId!), searchKey);
  }
  assert.ok(h.store.messages.every((m) => m.summary.messageIdHeader !== '<copied@example.test>'), 'not stored either');
});

test('10.16.0 the stored and sent MIME carry the Message-ID the message was created with', () => {
  const message = { subject: 's', bodyText: 'b', bodyHtml: '', from: null, to: ['bob@example.test'], cc: [], bcc: [], inReplyTo: null, attachments: [] };
  const raw = buildMime({ ...message, messageId: '<0f0e-11@example.test>' }, { address: 'user@example.test', name: 'User' }, new Date('2026-03-01T00:00:00Z'));
  assert.match(raw.toString('utf8'), /\r\nMessage-ID: <0f0e-11@example\.test>\r\n/);
  assert.match(buildMime(message, { address: 'user@example.test', name: 'User' }, new Date()).toString('utf8'), /\r\nMessage-ID: <[0-9a-f-]{36}@example\.test>\r\n/);
});

test('10.16.0 only a Message-ID this logon assigned is sent, and once: a copied draft or a draft of another protocol gets a new one', async () => {
  const h = new Harness();
  await h.logon();
  const drafts = await h.drafts();
  let r = await h.run(rop.openFolder(0, 1, drafts), rop.createMessage(1, 2, drafts), rop.setProperties(2, REPLY), rop.modifyRecipients(2, BOB), rop.saveChangesMessage(2, 2));
  ok(r); r.u8(); r.u8(); ok(r); r.u8(); ok(r); r.u16(); ok(r); ok(r); r.u8(); r.u64();
  const original = h.store.messages.find((m) => !m.deleted)!.summary;
  // a copy keeps the Message-ID; another protocol may store one in the server's own format
  const copy = h.store.addMessage(original.folderId, { flags: ['\\Draft'], messageIdHeader: original.messageIdHeader });
  const foreign = h.store.addMessage(original.folderId, { flags: ['\\Draft'], messageIdHeader: '<0b7c6f1e-2a4d-4c3e-9f00-1234567890ab@example.test>' });
  r = await h.run(rop.openMessage(1, 3, drafts, makeId(messageCounter(copy.summary))), rop.submitMessage(3));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r);
  r = await h.run(rop.submitMessage(2));
  ok(r);
  r = await h.run(rop.openMessage(1, 4, drafts, makeId(messageCounter(foreign.summary))), rop.submitMessage(4));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r);
  // absent: the store generates a new one (buildMime)
  assert.deepEqual(h.store.sent.map((s) => s.message.messageId), [original.messageIdHeader, undefined, undefined]);
});
