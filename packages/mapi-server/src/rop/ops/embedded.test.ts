/**
 * 10.11.2: attached messages (PidTagAttachMethod afEmbeddedMessage) of a draft
 * (objects/embedded.ts, rop/ops/compose.ts): built with RopOpenEmbeddedMessage, sent and
 * saved as message/rfc822 parts (MS-OXCMAIL) — nested ones too — and read back as embedded
 * messages when the draft is opened again (original octets kept while unchanged).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRawMessage } from '@coremail/storage/mime';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { RopId } from '../codes.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import {
  decodeGetBuffer, decodeLogon, decodeOpenEmbeddedMessage, decodeOpenMessage, decodeQueryRows, readFxStream, readRow, responseHead,
  rop, ropInput, ropOutput, TAG, type Reader,
} from '../../testing/mapi-client.js';
import { Tag } from '../../props/tags.js';
import { toFileTime } from '../../props/values.js';
import { Marker } from '../../ics/fx-stream.js';
import { buildMime } from '../../store/prisma-store.js';
import { makeId } from '../../ids.js';
import { attachedMessageName } from './compose.js';
import { newAttachment } from '../../objects/props.js';
import type { MessageState } from '../../objects/state.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const EMBEDDED = 5;
const CREATE = 0x02;
const READ_ONLY = 0x00;
const READ_WRITE = 0x01;

class Harness {
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = [U, U, U, U, U, U, U, U];
  drafts = 0n;
  folderIds: bigint[] = [];

  constructor(readonly store = new MemoryStore()) {
    if (!store.mailboxes.has('mb1')) {
      store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
    }
  }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }

  /** Logon (handle 0) and the Drafts folder ID. */
  async logon(): Promise<void> {
    this.folderIds = decodeLogon(await this.run(rop.logon(0))).folderIds;
    const subtree = this.folderIds[3]!;
    const r = await this.run(rop.openFolder(0, 1, subtree), rop.getHierarchyTable(1, 2), rop.setColumns(2, [TAG.DisplayName, TAG.FolderId]), rop.queryRows(2, 50));
    ok(r, RopId.OpenFolder); r.u8(); r.u8();
    ok(r, RopId.GetHierarchyTable); r.u32();
    ok(r, RopId.SetColumns); r.u8();
    this.drafts = decodeQueryRows(r, [TAG.DisplayName, TAG.FolderId]).rows.find((x) => x[0] === 'Drafts')![1] as bigint;
  }
}

function ok(r: Reader, ropId: number, index?: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
  if (index !== undefined) assert.equal(head.index, index);
}

/** Reads the responses of `kinds` in order (each checked for success). */
function expectAll(r: Reader, kinds: Array<'folder' | 'create' | 'set' | 'rcpt' | 'attach' | 'embed' | 'save' | 'saveAttach' | 'open' | 'get'>): void {
  for (const k of kinds) {
    if (k === 'embed') { assert.equal(decodeOpenEmbeddedMessage(r).returnValue, 0, 'OpenEmbeddedMessage'); continue; }
    if (k === 'open') { assert.equal(decodeOpenMessage(r).returnValue, 0, 'OpenMessage'); continue; }
    const head = responseHead(r);
    assert.equal(head.returnValue, 0, `${k} (ROP 0x${head.ropId.toString(16)}) returned 0x${head.returnValue.toString(16)}`);
    if (k === 'folder') { r.u8(); r.u8(); }
    else if (k === 'create') r.u8();
    else if (k === 'set') assert.equal(r.u16(), 0, 'no property problems');
    else if (k === 'attach') r.u32();
    else if (k === 'save') { r.u8(); r.u64(); }
  }
}

/**
 * A draft (handle 3, Drafts at 1) with an attached message "Report" (attachment 4, embedded 5)
 * that has an attached message of its own (attachment 6, embedded 7); saved.
 */
async function composeNested(h: Harness): Promise<void> {
  const r = await h.run(
    rop.openFolder(0, 1, h.drafts),
    rop.createMessage(1, 3, h.drafts),
    rop.setProperties(3, [{ tag: TAG.Subject, value: 'Fwd: Report' }, { tag: TAG.Body, value: 'See the attached mail' }]),
    rop.modifyRecipients(3, [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }]),
    rop.createAttachment(3, 4),
    rop.setProperties(4, [{ tag: Tag.AttachMethod, value: EMBEDDED }, { tag: Tag.DisplayName, value: 'Report' }]),
    rop.openEmbeddedMessage(4, 5, CREATE),
    rop.setProperties(5, [
      { tag: TAG.Subject, value: 'Report' }, { tag: TAG.Body, value: 'Quarterly numbers' },
      { tag: Tag.SentRepresentingName, value: 'Carol' }, { tag: Tag.SentRepresentingSmtpAddress, value: 'carol@example.test' },
      { tag: Tag.ClientSubmitTime, value: toFileTime(new Date('2026-03-02T09:30:00Z')) },
      { tag: Tag.InternetMessageId, value: '<report-1@example.test>' },
    ]),
    rop.modifyRecipients(5, [{ rowId: 0, type: 1, email: 'dave@example.test', name: 'Dave' }, { rowId: 1, type: 2, email: 'erin@example.test', name: 'Erin' }]),
    rop.createAttachment(5, 6),
    rop.setProperties(6, [{ tag: Tag.AttachMethod, value: EMBEDDED }]),
    rop.openEmbeddedMessage(6, 7, CREATE),
    rop.setProperties(7, [{ tag: TAG.Subject, value: 'Raw data' }, { tag: TAG.Body, value: 'deep body' }, { tag: Tag.SenderSmtpAddress, value: 'frank@example.test' }]),
    rop.saveChangesMessage(7, 7), rop.saveChangesAttachment(6, 6),
    rop.saveChangesMessage(5, 5), rop.saveChangesAttachment(4, 4),
    rop.saveChangesMessage(3, 3),
  );
  expectAll(r, ['folder', 'create', 'set', 'rcpt', 'attach', 'set', 'embed', 'set', 'rcpt', 'attach', 'set', 'embed', 'set', 'save', 'saveAttach', 'save', 'saveAttach', 'save']);
}

/** The one message/rfc822 part of a composed message, parsed. */
async function attachedOf(raw: Buffer): Promise<{ part: { filename: string; mimeType: string; buffer: Buffer }; inner: Awaited<ReturnType<typeof parseRawMessage>> }> {
  const outer = await parseRawMessage(raw);
  assert.equal(outer.attachments.length, 1);
  const part = outer.attachments[0]!;
  assert.equal(part.mimeType, 'message/rfc822');
  return { part, inner: await parseRawMessage(part.buffer) };
}

test('10.11.2 a submitted draft carries its attached message as a message/rfc822 part, nested ones inside it', async () => {
  const h = new Harness();
  await h.logon();
  await composeNested(h);
  const r = await h.run(rop.submitMessage(3));
  ok(r, RopId.SubmitMessage, 3);

  const sent = h.store.sent[0]!.message;
  assert.equal(sent.attachments.length, 1);
  assert.deepEqual([sent.attachments[0]!.filename, sent.attachments[0]!.mimeType, sent.attachments[0]!.embeddedMessage], ['Report.eml', 'message/rfc822', true]);
  const raw = buildMime(sent, { address: USER.email, name: USER.displayName }, new Date('2026-03-03T08:00:00Z'));
  assert.match(raw.toString('latin1'), /Content-Type: message\/rfc822; name="Report.eml"\r\nContent-Transfer-Encoding: 7bit\r\nContent-Disposition: attachment; filename="Report.eml"/,
    'unencoded (RFC 2046 5.2.1: no base64 for message/rfc822)');

  const { part, inner } = await attachedOf(raw);
  assert.equal(part.filename, 'Report.eml', '10.12.1: the display name had no extension');
  // what storage storeRawInFolder keeps as the attachment row (the parser's attachment): the composed part itself
  assert.ok(part.buffer.equals(sent.attachments[0]!.content), 'the stored row holds the whole attached message');
  assert.equal((await parseRawMessage(raw)).bodyText.trim(), 'See the attached mail', 'the attached message stays out of the body');
  assert.deepEqual(
    [inner.subject, inner.fromName, inner.fromAddr, inner.toAddrs, inner.ccAddrs, inner.date.toISOString(), inner.bodyText.trim(), inner.messageId],
    ['Report', 'Carol', 'carol@example.test', ['dave@example.test'], ['erin@example.test'], '2026-03-02T09:30:00.000Z', 'Quarterly numbers', '<report-1@example.test>'],
  );
  assert.equal(inner.attachments.length, 1, 'the nested attached message');
  const nested = inner.attachments[0]!;
  assert.deepEqual([nested.mimeType, nested.filename], ['message/rfc822', 'Raw data.eml'], 'named after its subject');
  const deep = await parseRawMessage(nested.buffer);
  assert.deepEqual([deep.subject, deep.fromAddr, deep.bodyText.trim()], ['Raw data', 'frank@example.test', 'deep body'], 'From falls back to the sender');
});

test('10.11.2 a saved draft opened again: the part is an attached message again (nested too), its octets kept until it changes', async () => {
  const first = new Harness();
  await first.logon();
  await composeNested(first);
  const store = first.store;
  assert.equal(store.savedDrafts.length, 1);
  const original = store.savedDrafts[0]!.attachments[0]!.content;
  const draft = store.messages.find((m) => !m.deleted && m.summary.flags.includes('\\Draft'))!;
  const mid = BigInt(draft.summary.uid);

  // a new session opens the stored draft: method 5, RopOpenEmbeddedMessage reads the part
  const h = new Harness(store);
  await h.logon();
  let r = await h.run(
    rop.openFolder(0, 1, h.drafts), rop.openMessage(1, 2, h.drafts, makeId(mid), 0x03),
    rop.openAttachment(2, 3, 0), rop.getPropertiesSpecific(3, [Tag.AttachMethod, Tag.AttachLongFilename, Tag.DisplayName]),
    rop.openEmbeddedMessage(3, 4, READ_ONLY), rop.getPropertiesSpecific(4, [TAG.Body, Tag.SentRepresentingSmtpAddress]),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.OpenAttachment, 3);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.AttachMethod, Tag.AttachLongFilename, Tag.DisplayName]), [EMBEDDED, 'Report.eml', 'Report'], 'shown without the .eml again');
  const embedded = decodeOpenEmbeddedMessage(r);
  assert.equal(embedded.returnValue, 0);
  assert.equal(embedded.subject, 'Report');
  assert.deepEqual(embedded.recipients.map((x) => [x.type, x.email]), [[1, 'dave@example.test'], [2, 'erin@example.test']], 'To and Cc');
  ok(r, RopId.GetPropertiesSpecific);
  const [body, from] = readRow(r, [TAG.Body, Tag.SentRepresentingSmtpAddress]);
  assert.deepEqual([String(body).trim(), from], ['Quarterly numbers', 'carol@example.test']);

  r = await h.run(
    rop.openAttachment(4, 5, 0), rop.getPropertiesSpecific(5, [Tag.AttachMethod]), rop.openEmbeddedMessage(5, 6, READ_ONLY),
  );
  ok(r, RopId.OpenAttachment, 5);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.AttachMethod]), [EMBEDDED], 'the nested part is an attached message too');
  const deep = decodeOpenEmbeddedMessage(r);
  assert.deepEqual([deep.returnValue, deep.subject], [0, 'Raw data']);

  // a FastTransfer copy of the draft streams the attached messages as embedded messages, not as data
  r = await h.run(rop.copyTo(2, 7, 0, 0, 0x01));
  ok(r, RopId.FastTransferSourceCopyTo, 7);
  const parts: Buffer[] = [];
  for (let i = 0; i < 100; i++) {
    const g = decodeGetBuffer(await h.run(rop.getBuffer(7, 0x4000)));
    assert.equal(g.returnValue, 0);
    parts.push(g.data);
    if (g.status === 0x0003) break;
  }
  const tokens = readFxStream(Buffer.concat(parts));
  assert.equal(tokens.filter((t) => 'marker' in t && t.marker === Marker.StartEmbed).length, 2, 'two levels');
  assert.ok(!tokens.some((t) => 'tag' in t && t.tag === Tag.AttachDataBinary), 'no octets beside an embedded message');
  assert.ok(tokens.some((t) => 'tag' in t && t.value === 'Raw data'));

  // saved again without touching the attached message: its original octets go out unchanged
  r = await h.run(rop.setProperties(2, [{ tag: TAG.Subject, value: 'Fwd: Report (2)' }]), rop.saveChangesMessage(2, 2));
  expectAll(r, ['set', 'save']);
  assert.ok(store.savedDrafts[1]!.attachments[0]!.content.equals(original), 'byte-identical part');

  // changed: rebuilt from its properties, the nested attached message kept
  r = await h.run(
    rop.openEmbeddedMessage(3, 4, READ_WRITE), rop.setProperties(4, [{ tag: TAG.Subject, value: 'Report (edited)' }]),
    rop.saveChangesMessage(4, 4), rop.saveChangesAttachment(3, 3), rop.saveChangesMessage(2, 2),
  );
  expectAll(r, ['embed', 'set', 'save', 'saveAttach', 'save']);
  const saved = store.savedDrafts[2]!;
  assert.equal(saved.attachments.length, 1);
  assert.ok(!saved.attachments[0]!.content.equals(original));
  const { inner } = await attachedOf(buildMime(saved, { address: USER.email, name: '' }, new Date()));
  assert.deepEqual([inner.subject, inner.fromAddr, inner.toAddrs, inner.ccAddrs], ['Report (edited)', 'carol@example.test', ['dave@example.test'], ['erin@example.test']]);
  assert.equal((await parseRawMessage(inner.attachments[0]!.buffer)).subject, 'Raw data', 'the nested part survives');
});

test('10.11.2 an .eml attached by value (as a cached-mode client uploads a downloaded part) is sent as an unencoded message/rfc822 part', async () => {
  const h = new Harness();
  await h.logon();
  const eml = buildMime({ subject: 'Old mail', bodyText: 'old body', bodyHtml: '', from: null, to: ['a@example.test'], cc: [], bcc: [], inReplyTo: null, attachments: [] },
    { address: 'b@example.test', name: '' }, new Date('2026-01-05T10:00:00Z'));
  const r = await h.run(
    rop.openFolder(0, 1, h.drafts), rop.createMessage(1, 3, h.drafts),
    rop.setProperties(3, [{ tag: TAG.Subject, value: 'Fwd: Old mail' }]),
    rop.modifyRecipients(3, [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }]),
    rop.createAttachment(3, 4),
    rop.setProperties(4, [
      { tag: Tag.AttachMethod, value: 1 }, { tag: Tag.AttachMimeTag, value: 'message/rfc822' },
      { tag: Tag.AttachLongFilename, value: 'Old mail.eml' }, { tag: Tag.AttachDataBinary, value: eml },
    ]),
    rop.saveChangesAttachment(4, 4), rop.submitMessage(3),
  );
  expectAll(r, ['folder', 'create', 'set', 'rcpt', 'attach', 'set', 'saveAttach']);
  ok(r, RopId.SubmitMessage, 3);
  const raw = buildMime(h.store.sent[0]!.message, { address: USER.email, name: '' }, new Date());
  assert.match(raw.toString('latin1'), /Content-Type: message\/rfc822; name="Old mail.eml"\r\nContent-Transfer-Encoding: 7bit/);
  const { part, inner } = await attachedOf(raw);
  assert.ok(part.buffer.equals(eml), 'the octets unchanged');
  assert.equal(inner.subject, 'Old mail');
});

test('10.11.2 attached messages: a received mail keeps message/rfc822 as a file; create needs a writable message', async () => {
  const h = new Harness();
  await h.logon();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  const eml = buildMime({ subject: 'Inner', bodyText: 'x', bodyHtml: '', from: null, to: ['a@example.test'], cc: [], bcc: [], inReplyTo: null, attachments: [] },
    { address: 'b@example.test', name: '' }, new Date());
  const m = h.store.addMessage(inbox.id, {
    attachments: [{ id: 'r1', filename: 'Inner.eml', mimeType: 'message/rfc822', size: eml.length, contentId: null, inline: false, data: eml }],
  });
  const inboxId = h.folderIds[4]!;
  const r = await h.run(
    rop.openFolder(0, 1, inboxId), rop.openMessage(1, 2, inboxId, makeId(BigInt(m.summary.uid)), 0x00),
    rop.openAttachment(2, 3, 0), rop.getPropertiesSpecific(3, [Tag.AttachMethod]), rop.openEmbeddedMessage(3, 4, CREATE),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.OpenAttachment, 3);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.AttachMethod]), [1], 'by value, as before');
  assert.notEqual(decodeOpenEmbeddedMessage(r).returnValue, 0, 'a read-only message gets no new embedded message');
});

test('10.12.1 the file name of an attached message always ends in .eml (display name, long file name or subject)', () => {
  const name = (props: Array<[number, string]>, subject?: string): string => {
    const a = newAttachment(0);
    for (const [tag, value] of props) a.props.set(tag, value);
    if (subject !== undefined) a.embedded = { props: new Map([[Tag.Subject, subject]]) } as unknown as MessageState;
    return attachedMessageName(a);
  };
  assert.equal(name([[Tag.DisplayName, 'Report']]), 'Report.eml');
  assert.equal(name([[Tag.DisplayName, 'Version 2.0']]), 'Version 2.0.eml');
  assert.equal(name([[Tag.DisplayName, 'News from example.com']]), 'News from example.com.eml', 'a dot in a subject is no extension');
  assert.equal(name([[Tag.DisplayName, 'Old mail.EML']]), 'Old mail.EML', 'no second .eml');
  assert.equal(name([[Tag.AttachLongFilename, 'a/b'], [Tag.DisplayName, 'ignored']]), 'a_b.eml', 'long file name first, no path separators');
  assert.equal(name([[Tag.DisplayName, '']], 'Quarterly'), 'Quarterly.eml', 'empty name: the subject');
  assert.equal(name([]), 'message.eml', 'nothing: message.eml');
});
