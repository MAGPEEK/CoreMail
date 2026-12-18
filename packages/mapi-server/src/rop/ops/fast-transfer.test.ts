/**
 * 10.11.1: FastTransfer copy operations (fast-transfer.ts, ics/copy-stream.ts,
 * ics/fx-upload.ts, ics/fx-reader.ts): download through RopFastTransferSourceGetBuffer,
 * upload through RopFastTransferDestinationPutBuffer(Extended), RopTellVersion; the session
 * memory budget over upload targets, rollback of a failed upload, the CopyMessages ID lookup.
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
  decodeGetBuffer, decodeLogon, decodeOpenMessage, decodeQueryRows, readFxStream, readRow, responseHead, rop, ropInput, ropOutput, Writer, TAG,
  type FxToken, type Reader,
} from '../../testing/mapi-client.js';
import { makeId } from '../../ids.js';
import { Tag } from '../../props/tags.js';
import { FxWriter, Marker } from '../../ics/fx-stream.js';
import { FxFormatError, FxReader, type FxToken as ServerToken } from '../../ics/fx-reader.js';
import { BufferReader, WireFormatError } from '../../wire/reader.js';
import { MAX_COPY_MESSAGES } from './fast-transfer.js';
import { sessionFootprint } from '../../objects/footprint.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const FOR_UPLOAD = 0x03;
const FX_DEL_PROP = 0x40160003;
const RECIPIENTS = 0x0e12000d;
const ATTACHMENTS = 0x0e13000d;
const cp = (t: number): number => ((t & 0xffff0000) | 0x84b0) >>> 0;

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

  /** A stored Inbox message with a recipient and an attachment, opened at handle 2 (folder at 1). */
  async openStored(readOnly = false): Promise<void> {
    const inbox = this.store.folderByName('mb1', 'INBOX');
    const m = this.store.addMessage(inbox.id, {
      subject: 'Report', toAddrs: ['bob@example.test'], bodyText: 'Hello Bob',
      attachments: [{ id: 'a1', filename: 'a.txt', mimeType: 'text/plain', size: 3, contentId: null, inline: false, data: Buffer.from('abc') }],
    });
    const r = await this.run(rop.openFolder(0, 1, this.inbox), rop.openMessage(1, 2, this.inbox, makeId(BigInt(m.summary.uid)), readOnly ? 0x00 : 0x03));
    ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
    assert.equal(decodeOpenMessage(r).returnValue, 0);
  }

  /** A new Outbox message at handle 6 (Outbox folder at 5). */
  async newOutboxMessage(): Promise<void> {
    const r = await this.run(rop.openFolder(0, 5, this.outbox), rop.createMessage(5, 6, this.outbox));
    ok(r, RopId.OpenFolder, 5); r.u8(); r.u8();
    ok(r, RopId.CreateMessage, 6); r.u8();
  }

  /** Every GetBuffer of the download context at `index`, `size` bytes at a time. */
  async download(index: number, size = 0x4000): Promise<Buffer[]> {
    const parts: Buffer[] = [];
    for (let i = 0; i < 1000; i++) {
      const g = decodeGetBuffer(await this.run(rop.getBuffer(index, size)));
      assert.equal(g.returnValue, 0, 'GetBuffer');
      parts.push(g.data);
      if (g.status === 0x0003) return parts;
    }
    throw new Error('download does not end');
  }

  /** PutBuffer (odd calls Extended) of every chunk; returns the ReturnValues. */
  async upload(index: number, chunks: Buffer[]): Promise<number[]> {
    const codes: number[] = [];
    for (const [i, data] of chunks.entries()) {
      const wide = i % 2 === 1;
      const r = await this.run(wide ? rop.putBufferExtended(index, data) : rop.putBuffer(index, data));
      const head = responseHead(r);
      assert.equal(head.ropId, wide ? RopId.FastTransferDestinationPutBufferExtended : RopId.FastTransferDestinationPutBuffer);
      r.u16();
      if (wide) { r.u32(); r.u32(); } else { r.u16(); r.u16(); }
      r.u8();
      const used = r.u16();
      if (head.returnValue === 0) assert.equal(used, data.length, 'BufferUsedSize = TransferDataSize');
      codes.push(head.returnValue);
    }
    return codes;
  }
}

function ok(r: Reader, ropId: number, index?: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
  if (index !== undefined) assert.equal(head.index, index);
}

const isMarker = (t: FxToken, m: number): boolean => 'marker' in t && t.marker === m;
const valueOf = (tokens: FxToken[], tag: number): unknown => (tokens.find((t) => 'tag' in t && t.tag === tag) as { value: unknown } | undefined)?.value;

/** Splits a buffer into chunks of the sizes in `sizes`, repeated. */
function split(buf: Buffer, sizes: number[]): Buffer[] {
  const out: Buffer[] = [];
  for (let p = 0, i = 0; p < buf.length; i++) {
    const n = sizes[i % sizes.length]!;
    out.push(buf.subarray(p, p + n));
    p += n;
  }
  return out;
}

/** A client-side FastTransfer stream (MS-OXCFXICS 2.2.4.1), written by hand. */
class Fx {
  w = new Writer();
  marker(m: number): this { this.w.u32(m); return this; }
  i32(t: number, v: number): this { this.w.u32(t).u32(v); return this; }
  str(t: number, s: string): this { const b = Buffer.from(`${s}\u0000`, 'utf16le'); this.w.u32(t).u32(b.length).bytes(b); return this; }
  str8(t: number, s: string): this { const b = Buffer.from(`${s}\u0000`, 'latin1'); this.w.u32(t).u32(b.length).bytes(b); return this; }
  bin(t: number, b: Buffer): this { this.w.u32(t).u32(b.length).bytes(b); return this; }
  raw(b: Buffer): this { this.w.bytes(b); return this; }
  toBuffer(): Buffer { return this.w.toBuffer(); }
}

const X_GUID = Buffer.from('00112233445566778899aabbccddeeff', 'hex');

/** A reply as a desktop client uploads it (ForUpload: code page 1200 strings). */
function replyStream(): Buffer {
  return new Fx()
    .str8(0x4008001e, '/o=ignored') // MetaTagDnPrefix
    .str(cp(Tag.Subject), 'RE: Report')
    .str(cp(Tag.Body), 'Thanks, Bob')
    .str8(0x001a001e, 'IPM.Note')
    .raw(new Writer().u32(0x8000001f).bytes(X_GUID).u8(0x01).utf16Z('X-Test').u32(6).utf16Z('ok').toBuffer()) // named
    .i32(0x66100003, 1) // non-transmittable range: ignored
    .bin(0x674a0102, Buffer.alloc(8)) // the PidTagMid ID with another type: ignored by ID
    .i32(FX_DEL_PROP, RECIPIENTS)
    .marker(Marker.StartRecip).i32(Tag.Rowid, 0).i32(Tag.RecipientType, 1).str(cp(Tag.DisplayName), 'Bob')
    .str(cp(Tag.AddressType), 'SMTP').str(cp(Tag.EmailAddress), 'bob@example.test').marker(Marker.EndToRecip)
    .marker(Marker.StartRecip).i32(Tag.Rowid, 1).i32(Tag.RecipientType, 2).str(cp(Tag.DisplayName), 'Carol')
    .str(cp(Tag.SmtpAddress), 'carol@example.test').marker(Marker.EndToRecip)
    .i32(FX_DEL_PROP, ATTACHMENTS)
    .marker(Marker.NewAttach).i32(Tag.AttachNumber, 7)
    .i32(Tag.AttachMethod, 1).str(cp(Tag.AttachLongFilename), 'notes.txt').str(cp(Tag.AttachMimeTag), 'text/plain')
    .bin(Tag.AttachDataBinary, Buffer.from('hello world'))
    .marker(Marker.EndAttach)
    .toBuffer();
}

// ── Download ─────────────────────────────────────────────────────────────────

test('CopyTo of a message streams messageContent: propList, FXDelProp + recipients, FXDelProp + attachments', async () => {
  const h = new Harness();
  await h.logon();
  await h.openStored();
  const r = await h.run(rop.copyTo(2, 3, 0, 0, FOR_UPLOAD), rop.tellVersion(3));
  ok(r, RopId.FastTransferSourceCopyTo, 3);
  ok(r, RopId.TellVersion, 3);
  const tokens = readFxStream(Buffer.concat(await h.download(3, 37)));
  assert.equal(valueOf(tokens, cp(Tag.Subject)), 'Report', 'strings as code page 1200 (UseCpid)');
  assert.equal(valueOf(tokens, cp(Tag.Body)), 'Hello Bob');
  for (const t of [TAG.Mid, TAG.EntryId, 0x65e00102, Tag.LastModificationTime, Tag.HasAttachments]) assert.equal(valueOf(tokens, t), undefined, `0x${t.toString(16)} not copied`);
  const del = tokens.flatMap((t, i) => ('tag' in t && t.tag === FX_DEL_PROP ? [[i, t.value]] : []));
  assert.deepEqual(del.map((d) => d[1]), [RECIPIENTS, ATTACHMENTS]);
  const start = tokens.findIndex((t) => isMarker(t, Marker.StartRecip));
  assert.ok(start > (del[0]![0] as number), 'recipients after their FXDelProp');
  assert.deepEqual(tokens[start + 1], { tag: Tag.Rowid, value: 0 }, 'PidTagRowid first');
  assert.equal(valueOf(tokens, cp(Tag.SmtpAddress)), 'bob@example.test');
  const attach = tokens.findIndex((t) => isMarker(t, Marker.NewAttach));
  assert.deepEqual(tokens[attach + 1], { tag: Tag.AttachNumber, value: 0 });
  assert.deepEqual(valueOf(tokens, Tag.AttachDataBinary), Buffer.from('abc'));
  assert.ok(isMarker(tokens[tokens.length - 1]!, Marker.EndAttach));
});

test('CopyTo filters: excluded attachments, Level 1, String8 / Unicode, CopyProperties includes, Move refused', async () => {
  const h = new Harness();
  await h.logon();
  await h.openStored();
  let r = await h.run(rop.copyTo(2, 3, 0, 0, 0x00, [ATTACHMENTS, TAG.Body]));
  ok(r, RopId.FastTransferSourceCopyTo, 3);
  let tokens = readFxStream(Buffer.concat(await h.download(3)));
  assert.equal(valueOf(tokens, 0x0037001e), 'Report', 'PtypString8 without Unicode');
  assert.equal(valueOf(tokens, 0x1000001e), undefined, 'excluded property');
  assert.deepEqual(tokens.filter((t) => 'tag' in t && t.tag === FX_DEL_PROP).map((t) => (t as { value: unknown }).value), [RECIPIENTS]);
  assert.ok(!tokens.some((t) => isMarker(t, Marker.NewAttach)), 'attachments left out');

  r = await h.run(rop.copyTo(2, 3, 1, 0, 0x01));
  ok(r, RopId.FastTransferSourceCopyTo, 3);
  tokens = readFxStream(Buffer.concat(await h.download(3)));
  assert.equal(valueOf(tokens, TAG.Subject), 'Report', 'PtypString with Unicode');
  assert.ok(!tokens.some((t) => 'marker' in t || ('tag' in t && t.tag === FX_DEL_PROP)), 'Level 1: no subobjects');

  r = await h.run(rop.copyProperties(2, 3, 0, 0, 0x01, [TAG.Subject, RECIPIENTS]));
  ok(r, RopId.FastTransferSourceCopyProperties, 3);
  tokens = readFxStream(Buffer.concat(await h.download(3)));
  assert.deepEqual(tokens.slice(0, 2), [{ tag: TAG.Subject, value: 'Report' }, { tag: FX_DEL_PROP, value: RECIPIENTS }]);
  assert.ok(!tokens.some((t) => isMarker(t, Marker.NewAttach)));

  r = await h.run(rop.copyTo(2, 4, 0, 0x01, 0x01));
  assert.deepEqual(responseHead(r), { ropId: RopId.FastTransferSourceCopyTo, index: 4, returnValue: Ec.InvalidParameter });
  assert.equal(h.handles[4], U);
});

test('CopyTo of an attachment streams attachmentContent; CopyMessages a messageList with PidTagMid', async () => {
  const h = new Harness();
  await h.logon();
  await h.openStored();
  let r = await h.run(rop.openAttachment(2, 3, 0), rop.copyTo(3, 4, 0, 0, 0x01));
  ok(r, RopId.OpenAttachment, 3);
  ok(r, RopId.FastTransferSourceCopyTo, 4);
  let tokens = readFxStream(Buffer.concat(await h.download(4)));
  assert.ok(!tokens.some((t) => 'marker' in t), 'no NewAttach around attachmentContent');
  assert.equal(valueOf(tokens, Tag.AttachLongFilename), 'a.txt');
  assert.deepEqual(valueOf(tokens, Tag.AttachDataBinary), Buffer.from('abc'));

  const inbox = h.store.folderByName('mb1', 'INBOX');
  const mid = makeId(BigInt(h.store.messages.find((m) => m.summary.folderId === inbox.id)!.summary.uid));
  r = await h.run(rop.copyMessages(1, 4, [mid, makeId(999_999n)]));
  ok(r, RopId.FastTransferSourceCopyMessages, 4);
  tokens = readFxStream(Buffer.concat(await h.download(4)));
  assert.ok(isMarker(tokens[0]!, Marker.StartMessage));
  assert.deepEqual(tokens[1], { tag: TAG.Mid, value: mid }, 'PidTagMid in the messageList');
  assert.equal(valueOf(tokens, TAG.Subject), 'Report');
  assert.ok(isMarker(tokens[tokens.length - 1]!, Marker.EndMessage));
  assert.equal(tokens.filter((t) => isMarker(t, Marker.StartMessage)).length, 1, 'an unknown ID is left out');
});

test('a folder is copied with its properties only', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.openFolder(0, 1, h.inbox), rop.copyProperties(1, 2, 0, 0, 0x01, [TAG.DisplayName]));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.FastTransferSourceCopyProperties, 2);
  assert.deepEqual(readFxStream(Buffer.concat(await h.download(2))), [{ tag: TAG.DisplayName, value: 'Inbox' }]);
  r = await h.run(rop.copyTo(1, 2, 0, 0, 0x01));
  assert.equal(responseHead(r).returnValue, Ec.NotSupported, 'messages and subfolders are not streamed');
  r = await h.run(rop.copyTo(1, 2, 1, 0, 0x01));
  ok(r, RopId.FastTransferSourceCopyTo, 2);
});

// ── Upload ───────────────────────────────────────────────────────────────────

test('a reply uploaded in odd chunks is saved and sent like RopSetProperties + RopModifyRecipients + attachments', async () => {
  const h = new Harness();
  await h.logon();
  await h.newOutboxMessage();
  let r = await h.run(rop.destinationConfigure(6, 7, 1), rop.tellVersion(7));
  ok(r, RopId.FastTransferDestinationConfigure, 7);
  ok(r, RopId.TellVersion, 7);
  assert.deepEqual(await h.upload(7, split(replyStream(), [1, 7, 3, 13, 2, 5, 64])), new Array(split(replyStream(), [1, 7, 3, 13, 2, 5, 64]).length).fill(0));

  const message = h.session.objects.all().find((o) => o.kind === 'message')!;
  assert.ok(message.kind === 'message');
  const props = message.message.props;
  assert.ok(![...props.keys()].some((t) => t >>> 16 === 0x6610 || t === 0x674a0102 || t >>> 16 === 0x4008), 'ignored properties');
  assert.ok([...props.entries()].some(([t, v]) => t >>> 16 >= 0x8000 && v === 'ok'), 'the named property under this mailbox\'s ID');

  r = await h.run(rop.saveChangesMessage(6, 6), rop.submitMessage(6));
  ok(r, RopId.SaveChangesMessage, 6); r.u8(); r.u64();
  ok(r, RopId.SubmitMessage, 6);
  assert.equal(h.store.sent.length, 1);
  const sent = h.store.sent[0]!.message;
  assert.deepEqual([sent.subject, sent.bodyText, sent.to, sent.cc], ['RE: Report', 'Thanks, Bob', ['bob@example.test'], ['carol@example.test']]);
  assert.deepEqual(sent.attachments.map((a) => [a.filename, a.mimeType, a.content.toString()]), [['notes.txt', 'text/plain', 'hello world']]);
});

test('server-to-client-to-server copy: GetBuffer of one message → PutBuffer into a new one, then sent', async () => {
  const h = new Harness();
  await h.logon();
  await h.openStored();
  await h.newOutboxMessage();
  let r = await h.run(rop.copyTo(2, 3, 0, 0, FOR_UPLOAD), rop.destinationConfigure(6, 7, 1), rop.tellVersion(3), rop.tellVersion(7));
  ok(r, RopId.FastTransferSourceCopyTo, 3);
  ok(r, RopId.FastTransferDestinationConfigure, 7);
  ok(r, RopId.TellVersion, 3);
  ok(r, RopId.TellVersion, 7);
  const parts = await h.download(3, 29);
  assert.ok(parts.length > 3, 'several buffers');
  assert.ok((await h.upload(7, parts)).every((c) => c === 0));
  r = await h.run(rop.submitMessage(6));
  ok(r, RopId.SubmitMessage, 6);
  const sent = h.store.sent[0]!.message;
  assert.deepEqual([sent.subject, sent.bodyText, sent.to], ['Report', 'Hello Bob', ['bob@example.test']]);
  assert.deepEqual(sent.attachments.map((a) => [a.filename, a.content.toString()]), [['a.txt', 'abc']]);
});

test('a malformed stream fails, restores the message and keeps failing; nothing is saved or sent', async () => {
  const h = new Harness();
  await h.logon();
  await h.newOutboxMessage();
  let r = await h.run(rop.setProperties(6, [{ tag: TAG.Subject, value: 'Original' }]), rop.destinationConfigure(6, 7, 2));
  ok(r, RopId.SetProperties, 6); r.u16();
  ok(r, RopId.FastTransferDestinationConfigure, 7);
  const bad = new Fx().str(cp(Tag.Subject), 'Changed').i32(FX_DEL_PROP, RECIPIENTS).marker(Marker.StartRecip).i32(Tag.Rowid, 0)
    .raw(new Writer().u32(0x00990099).u32(0).toBuffer()).toBuffer();
  assert.deepEqual(await h.upload(7, [bad.subarray(0, 20), bad.subarray(20)]), [0, Ec.CorruptData]);
  assert.deepEqual(await h.upload(7, [new Fx().str(cp(Tag.Body), 'x').toBuffer()]), [Ec.CorruptData], 'the context stays failed');
  r = await h.run(rop.getPropertiesSpecific(6, [TAG.Subject]));
  ok(r, RopId.GetPropertiesSpecific, 6);
  assert.deepEqual(readRow(r, [TAG.Subject]), ['Original'], 'the subject written before the error is rolled back');
  r = await h.run(rop.modifyRecipients(6, [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }]), rop.saveChangesMessage(6, 6), rop.submitMessage(6));
  ok(r, RopId.ModifyRecipients, 6);
  assert.equal(responseHead(r).returnValue, Ec.CorruptData, 'SaveChanges refused while the failed upload is open');
  assert.equal(responseHead(r).returnValue, Ec.CorruptData, 'SubmitMessage refused');
  assert.equal(h.store.sent.length, 0);
  r = await h.run(rop.release(7), rop.submitMessage(6));
  ok(r, RopId.SubmitMessage, 6);
  assert.equal(h.store.sent[0]!.message.subject, 'Original', 'after the release the message is the one before the upload');
});

test('a stream cut inside an attachment blocks the submit; hostile lengths, counts and order fail', async () => {
  const h = new Harness();
  await h.logon();
  await h.newOutboxMessage();
  let r = await h.run(rop.destinationConfigure(6, 7, 1));
  ok(r, RopId.FastTransferDestinationConfigure, 7);
  const full = replyStream();
  const cut = full.subarray(0, full.length - 12);
  assert.ok((await h.upload(7, split(cut, [11]))).every((c) => c === 0));
  r = await h.run(rop.submitMessage(6));
  assert.equal(responseHead(r).returnValue, Ec.CorruptData, 'unfinished upload');
  assert.equal(h.store.sent.length, 0);

  const cases: Array<[string, Buffer, number]> = [
    ['a value larger than the session budget', new Writer().u32(Tag.AttachDataBinary).u32(0x7fffffff).toBuffer(), Ec.OutOfMemory],
    ['a multi-valued count beyond the limit', new Writer().u32(0x0001101f).u32(0x7fffffff).toBuffer(), Ec.CorruptData],
    ['a recipient after the attachments', new Fx().i32(FX_DEL_PROP, ATTACHMENTS).marker(Marker.StartRecip).toBuffer(), Ec.CorruptData],
    ['an end marker without its start', new Fx().marker(Marker.EndAttach).toBuffer(), Ec.CorruptData],
    ['a named property of unknown kind', new Writer().u32(0x80010003).bytes(X_GUID).u8(0x05).u32(0).toBuffer(), Ec.CorruptData],
    ['a UTF-16 string with an odd length', new Writer().u32(TAG.Subject).u32(3).bytes(Buffer.from('abc')).toBuffer(), Ec.CorruptData],
  ];
  for (const [name, stream, code] of cases) {
    r = await h.run(rop.release(7), rop.destinationConfigure(6, 7, 1)); // RopRelease has no response
    ok(r, RopId.FastTransferDestinationConfigure, 7);
    assert.deepEqual(await h.upload(7, [stream]), [code], name);
  }
});

test('DestinationConfigure: SourceOperation, read-only messages and folders; TellVersion only on FastTransfer contexts', async () => {
  const h = new Harness();
  await h.logon();
  await h.openStored(true);
  let r = await h.run(rop.destinationConfigure(2, 3, 1));
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied, 'read-only message');
  await h.newOutboxMessage();
  r = await h.run(rop.destinationConfigure(6, 7, 9), rop.destinationConfigure(6, 7, 3), rop.tellVersion(6));
  assert.equal(responseHead(r).returnValue, Ec.InvalidParameter, 'unknown SourceOperation');
  assert.equal(responseHead(r).returnValue, Ec.InvalidParameter, 'CopyMessages into a message');
  assert.equal(responseHead(r).returnValue, Ec.NotSupported, 'TellVersion on a message');
  r = await h.run(rop.destinationConfigure(5, 7, 3), rop.destinationConfigure(5, 7, 2));
  assert.equal(responseHead(r).returnValue, Ec.NotSupported, 'messages are not uploaded into folders');
  ok(r, RopId.FastTransferDestinationConfigure, 7);
  assert.deepEqual(await h.upload(7, [new Fx().str(cp(Tag.DisplayName), 'Outbox').toBuffer()]), [0], 'folder properties accepted');
  assert.deepEqual(await h.upload(7, [new Fx().marker(Marker.StartMessage).toBuffer()]), [Ec.NotSupported]);
  r = await h.run(rop.putBuffer(7, Buffer.alloc(1)));
  assert.equal(responseHead(r).returnValue, Ec.NotSupported, 'a failed context stays failed');
  r = await h.run(rop.destinationConfigure(6, 7, 1), rop.putBuffer(7, Buffer.alloc(0)));
  ok(r, RopId.FastTransferDestinationConfigure, 7);
  assert.equal(responseHead(r).returnValue, Ec.InvalidParameter, 'TransferDataSize 0');
});

test('a failed upload rolls back the attachments it added: nothing half-uploaded is saved after the release', async () => {
  const h = new Harness();
  await h.logon();
  await h.newOutboxMessage();
  let r = await h.run(rop.destinationConfigure(6, 7, 1));
  ok(r, RopId.FastTransferDestinationConfigure, 7);
  // no FXDelProp: the attachment joins the message's own array
  const attachment = new Fx().marker(Marker.NewAttach).str(cp(Tag.AttachLongFilename), 'half.txt')
    .bin(Tag.AttachDataBinary, Buffer.from('half')).marker(Marker.EndAttach).toBuffer();
  const bad = new Writer().u32(0x00990099).u32(0).toBuffer();
  assert.deepEqual(await h.upload(7, [attachment, bad]), [0, Ec.CorruptData]);
  const message = h.session.objects.all().find((o) => o.kind === 'message')!;
  assert.ok(message.kind === 'message');
  assert.deepEqual([message.message.attachments.length, message.message.nextAttachNum], [0, 0], 'the target as it was at configure time');
  r = await h.run(rop.release(7), rop.modifyRecipients(6, [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }]),
    rop.saveChangesMessage(6, 6), rop.submitMessage(6));
  ok(r, RopId.ModifyRecipients, 6);
  ok(r, RopId.SaveChangesMessage, 6); r.u8(); r.u64();
  ok(r, RopId.SubmitMessage, 6);
  assert.deepEqual(h.store.sent[0]!.message.attachments, [], 'the half-uploaded attachment is not sent');
});

/** PutBuffers of `make(i)` until one fails; the ReturnValues. */
async function fill(h: Harness, index: number, make: (i: number) => Buffer, max = 40): Promise<number[]> {
  const codes: number[] = [];
  for (let i = 0; i < max && !codes.some((c) => c !== 0); i++) codes.push(...await h.upload(index, [make(i)]));
  return codes;
}

const CHUNK = Buffer.alloc(30_000, 7);
const LIMIT = 200_000;

test('the session memory budget counts the upload target after its message handle is released', async () => {
  const h = new Harness();
  h.session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now(), LIMIT);
  await h.logon();
  await h.newOutboxMessage();
  let r = await h.run(rop.destinationConfigure(6, 7, 1), rop.release(6));
  ok(r, RopId.FastTransferDestinationConfigure, 7);
  assert.ok(!h.session.objects.all().some((o) => o.kind === 'message'), 'the message handle is released');
  // a new binary property per buffer: each one is complete, nothing is held by the reader
  const codes = await fill(h, 7, (i) => new Fx().bin(((0x7000 + i) << 16 | 0x0102) >>> 0, CHUNK).toBuffer());
  assert.equal(codes[codes.length - 1], Ec.OutOfMemory);
  assert.ok(codes.length <= LIMIT / CHUNK.length + 1, `failed after ${codes.length} buffers`);
});

test('the session memory budget counts embedded messages of attachments', async () => {
  const h = new Harness();
  h.session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now(), LIMIT);
  await h.logon();
  await h.newOutboxMessage();
  const r = await h.run(rop.destinationConfigure(6, 7, 1));
  ok(r, RopId.FastTransferDestinationConfigure, 7);
  const embedded = (i: number): Buffer => new Fx().raw(i === 0 ? new Fx().i32(FX_DEL_PROP, ATTACHMENTS).toBuffer() : Buffer.alloc(0))
    .marker(Marker.NewAttach).i32(Tag.AttachMethod, 5).marker(Marker.StartEmbed).bin(0x70000102, CHUNK).marker(Marker.EndEmbed)
    .marker(Marker.EndAttach).toBuffer();
  const codes = await fill(h, 7, embedded);
  assert.equal(codes[codes.length - 1], Ec.OutOfMemory);
  assert.ok(codes.length <= LIMIT / CHUNK.length + 1, `failed after ${codes.length} buffers`);
});

const EVENT = (uid: string): string => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', 'DTSTAMP:20260101T000000Z', `UID:${uid}@example.test`,
  'DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', `SUMMARY:${uid}`, 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');

test('CopyMessages resolves its IDs in one lookup (calendar keys loaded once) and caps the ID count', async () => {
  const h = new Harness();
  const calendar = h.store.addCalendar('u1', 'Calendar', { isDefault: true }).id;
  for (const uid of ['one', 'two']) h.store.addEvent(calendar, EVENT(uid));
  await h.logon();
  const CALENDAR = makeId(11n);
  let r = await h.run(rop.openFolder(0, 1, CALENDAR), rop.getContentsTable(1, 2), rop.setColumns(2, [TAG.Mid]), rop.queryRows(2, 50));
  ok(r, RopId.OpenFolder, 1); r.u8(); r.u8();
  ok(r, RopId.GetContentsTable, 2); r.u32();
  ok(r, RopId.SetColumns, 2); r.u8();
  const mids = decodeQueryRows(r, [TAG.Mid]).rows.map((row) => row[0] as bigint);
  assert.equal(mids.length, 2);

  let keyLoads = 0;
  const keys = h.store.calendarEventKeys.bind(h.store);
  h.store.calendarEventKeys = async (mailbox) => { keyLoads++; return keys(mailbox); };
  const unknown = Array.from({ length: 200 }, (_, i) => makeId(900_000n + BigInt(i)));
  const before = sessionFootprint(h.session.objects.all());
  r = await h.run(rop.copyMessages(1, 4, [mids[0]!, ...unknown, mids[1]!]));
  ok(r, RopId.FastTransferSourceCopyMessages, 4);
  assert.ok(sessionFootprint(h.session.objects.all()) > before, 'the messages waiting in the stream count in the memory budget');
  const tokens = readFxStream(Buffer.concat(await h.download(4)));
  assert.equal(tokens.filter((t) => isMarker(t, Marker.StartMessage)).length, 2, 'the two appointments; unknown IDs left out');
  assert.equal(keyLoads, 1, 'calendar keys loaded once for all IDs');
  assert.equal(sessionFootprint(h.session.objects.all()), before, 'streamed messages are let go');

  r = await h.run(rop.copyMessages(1, 5, Array.from({ length: MAX_COPY_MESSAGES + 1 }, (_, i) => makeId(BigInt(i + 1)))));
  assert.deepEqual(responseHead(r), { ropId: RopId.FastTransferSourceCopyMessages, index: 5, returnValue: Ec.TooComplex });
  assert.equal(h.handles[5], U);
});

test('CopyMessages leaves out a message deleted between configure and GetBuffer', async () => {
  const h = new Harness();
  await h.logon();
  await h.openStored();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  const stored = h.store.messages.find((m) => m.summary.folderId === inbox.id)!;
  const r = await h.run(rop.copyMessages(1, 4, [makeId(BigInt(stored.summary.uid))]));
  ok(r, RopId.FastTransferSourceCopyMessages, 4);
  h.store.messages.splice(h.store.messages.indexOf(stored), 1);
  assert.deepEqual(Buffer.concat(await h.download(4)), Buffer.alloc(0));
});

// ── Wire ─────────────────────────────────────────────────────────────────────

const REQUESTS: ReadonlyArray<[number, Buffer]> = [
  [RopId.FastTransferSourceCopyMessages, new Writer().u8(0).u8(1).u16(1).u64(1n).u8(0).u8(0).toBuffer()],
  [RopId.FastTransferSourceCopyTo, new Writer().u8(0).u8(1).u8(0).u32(0).u8(0).u16(1).u32(TAG.Subject).toBuffer()],
  [RopId.FastTransferSourceCopyProperties, new Writer().u8(0).u8(1).u8(0).u8(0).u8(0).u16(1).u32(TAG.Subject).toBuffer()],
  [RopId.FastTransferDestinationConfigure, new Writer().u8(0).u8(1).u8(1).u8(0).toBuffer()],
  [RopId.FastTransferDestinationPutBuffer, new Writer().u8(0).u16(3).bytes(Buffer.alloc(3)).toBuffer()],
  [RopId.FastTransferDestinationPutBufferExtended, new Writer().u8(0).u16(3).bytes(Buffer.alloc(3)).toBuffer()],
  [RopId.TellVersion, new Writer().u8(0).u16(15).u16(0).u16(0).toBuffer()],
];

test('FastTransfer ROPs: parse consumes exactly the request; a short request is rejected', () => {
  for (const [id, body] of REQUESTS) {
    const def = ROP_REGISTRY.get(id)!;
    const r = new BufferReader(body);
    def.parse(r);
    assert.ok(r.atEnd, `${def.name} leaves ${r.remaining} bytes`);
    assert.throws(() => def.parse(new BufferReader(body.subarray(0, body.length - 1))), WireFormatError, def.name);
  }
});

/** A stream with every value form the reader knows. */
function sampleStream(): Buffer {
  const w = new FxWriter(() => ({ kind: 0x01, guid: X_GUID, name: 'Name' }));
  w.marker(Marker.StartRecip);
  w.prop(Tag.Rowid, 3);
  w.prop(0x0002_0002, 7); // PtypInteger16
  w.prop(Tag.Associated, true);
  w.prop(0x0003_0014, 1234567890123n);
  w.prop(0x0004_0005, 2.5);
  w.prop(Tag.LastModificationTime, new Date('2026-03-04T05:06:07Z'));
  w.prop(0x0005_0048, X_GUID);
  w.prop(TAG.Subject, 'Grüße');
  w.prop(0x0037_001e, 'latin');
  w.prop(0x8001_001f, 'named');
  w.prop(0x0006_101f, ['a', 'bc']);
  w.prop(0x0007_1003, [1, 2, 3]);
  w.prop(Tag.AttachDataBinary, Buffer.alloc(300, 7));
  w.marker(Marker.EndToRecip);
  return w.toBuffer();
}

test('FxReader: the same tokens however the stream is split', () => {
  const stream = sampleStream();
  const whole = new FxReader().read(stream, 1 << 20);
  assert.equal(whole.length, 15);
  assert.deepEqual(whole[9], { kind: 'prop', tag: 0x0037001f, name: null, value: 'latin' }, 'PtypString8 kept as PtypString');
  assert.deepEqual(whole[10], { kind: 'prop', tag: 0x8001001f, name: { kind: 0x01, guid: X_GUID, name: 'Name' }, value: 'named' });
  for (let cut = 1; cut < stream.length; cut++) {
    const reader = new FxReader();
    const tokens: ServerToken[] = [...reader.read(stream.subarray(0, cut), 1 << 20), ...reader.read(stream.subarray(cut), 1 << 20)];
    assert.deepEqual(tokens, whole, `cut at ${cut}`);
    assert.ok(reader.atBoundary);
  }
  const bytewise = new FxReader();
  const tokens = [...stream].flatMap((b) => bytewise.read(Buffer.from([b]), 1 << 20));
  assert.deepEqual(tokens, whole, 'one byte at a time');
  assert.throws(() => new FxReader().read(new Writer().u32(0x0001_0099).toBuffer(), 1 << 20), FxFormatError);
});
