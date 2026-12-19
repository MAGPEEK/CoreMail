/**
 * 10.16.3: RopTransportSend (MS-OXOMSG 2.2.5.4, 3.2.4.8, 3.3.5.7). In cached mode a desktop client
 * is its own spooler: it creates a copy of the message in the transport folder (RopGetTransportFolder:
 * the Outbox), has the server send it with RopTransportSend, then files its local item in Sent Items
 * and uploads that — RopSynchronizationImportMessageMove from its Outbox, which the server does not
 * have (ecNotFound), then the item as new (MS-OXCFXICS 3.3.4.3.3.2.1.2). Before 10.16.3 the ROP was
 * ecNotSupported and the client wrote a non-delivery report for every message.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRawMessage } from '@coremail/storage/mime';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { Ec, RopId } from '../codes.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import {
  decodeLogon, decodeOpenEmbeddedMessage, globcntOfId, responseHead, rop, ropInput, ropOutput, TAG, type Reader,
} from '../../testing/mapi-client.js';
import { Tag } from '../../props/tags.js';
import { toFileTime } from '../../props/values.js';
import { replicaGuid } from '../../ids.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const EMBEDDED = 5;
const CREATE = 0x02;
const LOGO = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
const REPLY = [
  { tag: TAG.Subject, value: 'RE: Offer' }, { tag: TAG.Body, value: 'Thanks, see below' },
  { tag: Tag.InReplyToId, value: '<offer-1@example.test>' },
];
const BOB = [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }];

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
  get outbox(): bigint { return this.folderIds[5]!; }
  get sentItems(): bigint { return this.folderIds[6]!; }
}

/** Bytes after the 6-byte head of the success responses read here. */
const TAIL: Partial<Record<number, (r: Reader) => void>> = {
  [RopId.OpenFolder]: (r) => { r.u8(); r.u8(); },
  [RopId.CreateMessage]: (r) => { r.u8(); },
  [RopId.SetProperties]: (r) => assert.equal(r.u16(), 0, 'no property problems'),
  [RopId.CreateAttachment]: (r) => { r.u32(); },
  [RopId.SaveChangesMessage]: (r) => { r.u8(); r.u64(); },
  [RopId.SynchronizationImportMessageChange]: (r) => { r.u64(); },
};

/** Reads one success response of each RopId in order (RopOpenEmbeddedMessage: its whole response). */
function expectOk(r: Reader, ...ropIds: number[]): void {
  for (const id of ropIds) {
    if (id === RopId.OpenEmbeddedMessage) { assert.equal(decodeOpenEmbeddedMessage(r).returnValue, 0, 'RopOpenEmbeddedMessage'); continue; }
    const head = responseHead(r);
    assert.equal(head.ropId, id);
    assert.equal(head.returnValue, 0, `ROP 0x${id.toString(16)} returned 0x${head.returnValue.toString(16)}`);
    TAIL[id]?.(r);
  }
}

/** RopTransportSend succeeded: ReturnValue 0 and NoPropertiesReturned 0x01, nothing after it (MS-OXOMSG 2.2.5.4.2). */
function expectSent(r: Reader, index: number): void {
  assert.deepEqual(responseHead(r), { ropId: RopId.TransportSend, index, returnValue: 0 });
  assert.equal(r.u8(), 0x01, 'NoPropertiesReturned');
}

function sourceKey(globcnt: bigint): Buffer {
  const b = Buffer.alloc(22);
  replicaGuid('mb1').copy(b, 0);
  b.writeUIntBE(Number(globcnt), 16, 6);
  return b;
}

/** The transport folder (asked as the client does) with a new message at handle 2 (folder at 1). */
async function createInTransportFolder(h: Harness): Promise<void> {
  let r = await h.run(rop.getTransportFolder(0));
  assert.deepEqual(responseHead(r), { ropId: RopId.GetTransportFolder, index: 0, returnValue: 0 });
  const transport = r.u64();
  assert.equal(transport, h.outbox, 'the Outbox');
  r = await h.run(rop.openFolder(0, 1, transport), rop.createMessage(1, 2, transport));
  expectOk(r, RopId.OpenFolder, RopId.CreateMessage);
}

test('10.16.3 RopTransportSend sends a reply with an attachment made in the transport folder (the cached-mode sequence), once and without a Sent Items copy', async () => {
  const h = new Harness();
  await h.logon();
  await createInTransportFolder(h);
  let r = await h.run(rop.createAttachment(2, 3));
  expectOk(r, RopId.CreateAttachment);
  r = await h.run(rop.setProperties(3, [
    { tag: Tag.AttachMethod, value: 1 }, { tag: Tag.AttachLongFilename, value: 'logo.png' },
    { tag: Tag.AttachMimeTag, value: 'image/png' }, { tag: Tag.AttachDataBinary, value: LOGO },
  ]), rop.saveChangesAttachment(3, 3));
  expectOk(r, RopId.SetProperties, RopId.SaveChangesAttachment);
  // the Execute that failed in production with ecNotSupported (0x80040102); a ROP after it reads the answer's end
  r = await h.run(
    rop.release(3), rop.setProperties(2, REPLY.slice(0, 2)), rop.setProperties(2, REPLY.slice(2)), rop.modifyRecipients(2, BOB),
    rop.setProperties(2, [{ tag: Tag.ClientSubmitTime, value: toFileTime(new Date('2026-12-19T08:00:00Z')) }]),
    rop.transportSend(2), rop.getReceiveFolder(0),
  );
  expectOk(r, RopId.SetProperties, RopId.SetProperties, RopId.ModifyRecipients, RopId.SetProperties);
  expectSent(r, 2);
  expectOk(r, RopId.GetReceiveFolder);

  assert.equal(h.store.sent.length, 1);
  const { message, saveCopy } = h.store.sent[0]!;
  assert.equal(saveCopy, false, 'the client files its own Sent Items copy: the server keeps none (no duplicate)');
  assert.deepEqual([message.subject, message.bodyText, message.inReplyTo, message.to], ['RE: Offer', 'Thanks, see below', '<offer-1@example.test>', ['bob@example.test']]);
  assert.match(message.messageId ?? '', /^<[0-9a-f-]{36}@example\.test>$/, 'the Message-ID the create assigned');
  assert.deepEqual(message.attachments.map((a) => [a.filename, a.mimeType, a.content.equals(LOGO)]), [['logo.png', 'image/png', true]]);
  assert.deepEqual(h.store.messages.filter((m) => !m.deleted), [], 'nothing stored: no draft, no copy');

  // the same request again (a lost answer): success, not sent twice
  r = await h.run(rop.transportSend(2));
  expectSent(r, 2);
  assert.equal(h.store.sent.length, 1, 'sent once');
});

test('10.16.3 RopTransportSend: an attached message of the thread goes as a message/rfc822 part', async () => {
  const h = new Harness();
  await h.logon();
  await createInTransportFolder(h);
  const r = await h.run(
    rop.setProperties(2, REPLY), rop.modifyRecipients(2, BOB),
    rop.createAttachment(2, 3), rop.setProperties(3, [{ tag: Tag.AttachMethod, value: EMBEDDED }, { tag: Tag.DisplayName, value: 'Offer' }]),
    rop.openEmbeddedMessage(3, 4, CREATE),
    rop.setProperties(4, [
      { tag: TAG.Subject, value: 'Offer' }, { tag: TAG.Body, value: 'Our offer' },
      { tag: Tag.SentRepresentingSmtpAddress, value: 'bob@example.test' }, { tag: Tag.InternetMessageId, value: '<offer-1@example.test>' },
    ]),
    rop.saveChangesMessage(4, 4), rop.saveChangesAttachment(3, 3), rop.release(4), rop.release(3),
    rop.transportSend(2),
  );
  expectOk(r, RopId.SetProperties, RopId.ModifyRecipients, RopId.CreateAttachment, RopId.SetProperties, RopId.OpenEmbeddedMessage,
    RopId.SetProperties, RopId.SaveChangesMessage, RopId.SaveChangesAttachment);
  expectSent(r, 2);
  const parts = h.store.sent[0]!.message.attachments;
  assert.deepEqual(parts.map((a) => [a.filename, a.mimeType, a.embeddedMessage]), [['Offer.eml', 'message/rfc822', true]]);
  const inner = await parseRawMessage(parts[0]!.content);
  assert.deepEqual([inner.subject, inner.fromAddr, inner.messageId, inner.bodyText.trim()], ['Offer', 'bob@example.test', '<offer-1@example.test>', 'Our offer']);
});

test('10.16.3 RopTransportSend: a logon handle is ecNotSupported; a refused send fails with its code, sends nothing and can be retried', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.transportSend(0));
  assert.deepEqual(responseHead(r), { ropId: RopId.TransportSend, index: 0, returnValue: Ec.NotSupported });

  await createInTransportFolder(h);
  r = await h.run(rop.setProperties(2, REPLY), rop.transportSend(2));
  expectOk(r, RopId.SetProperties);
  assert.deepEqual(responseHead(r), { ropId: RopId.TransportSend, index: 2, returnValue: Ec.NoRecipients }, 'no recipients');

  h.store.rateLimited = true;
  r = await h.run(rop.modifyRecipients(2, BOB), rop.transportSend(2));
  expectOk(r, RopId.ModifyRecipients);
  assert.deepEqual(responseHead(r), { ropId: RopId.TransportSend, index: 2, returnValue: Ec.QuotaExceeded }, 'the hourly send rate');
  assert.equal(h.store.sent.length, 0);

  h.store.rateLimited = false;
  expectSent(await h.run(rop.transportSend(2)), 2);
  assert.equal(h.store.sent.length, 1);
});

test('10.16.3 after RopTransportSend the client files its item in Sent Items: the move from its Outbox is ecNotFound, the upload as a new item is the one copy', async () => {
  const h = new Harness();
  await h.logon();
  await createInTransportFolder(h);
  let r = await h.run(rop.setProperties(2, REPLY), rop.modifyRecipients(2, BOB), rop.transportSend(2));
  expectOk(r, RopId.SetProperties, RopId.ModifyRecipients);
  expectSent(r, 2);

  // the client's local Outbox item has a client-assigned ID the server never saw
  r = await h.run(rop.getLocalReplicaIds(0, 2));
  assert.equal(responseHead(r).returnValue, 0);
  r.bytes(16);
  const localId = BigInt(r.bytes(6).readUIntBE(0, 6));
  r = await h.run(
    rop.openFolder(0, 5, h.sentItems), rop.openCollector(5, 6, true),
    rop.importMessageMove(6, sourceKey(globcntOfId(h.outbox)), sourceKey(localId), sourceKey(localId + 1n)),
  );
  expectOk(r, RopId.OpenFolder, RopId.SynchronizationOpenCollector);
  assert.deepEqual(responseHead(r), { ropId: RopId.SynchronizationImportMessageMove, index: 6, returnValue: Ec.NotFound },
    'MS-OXCFXICS 3.3.4.3.3.2.1.2: no server Outbox copy to move');

  r = await h.run(
    rop.importMessageChange(6, 7, sourceKey(localId + 1n)),
    rop.setProperties(7, [...REPLY, { tag: Tag.MessageFlags, value: 1 }]), rop.modifyRecipients(7, BOB), rop.saveChangesMessage(7, 7),
  );
  expectOk(r, RopId.SynchronizationImportMessageChange, RopId.SetProperties, RopId.ModifyRecipients, RopId.SaveChangesMessage);
  const sent = (await h.store.listMessages(h.store.folderByName('mb1', 'Sent').id)).map((m) => m.subject);
  assert.deepEqual(sent, ['RE: Offer'], 'one Sent Items copy');
  assert.equal(h.store.sent[0]!.saveCopy, false);
});
