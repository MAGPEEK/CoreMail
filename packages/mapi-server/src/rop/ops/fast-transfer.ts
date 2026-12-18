/**
 * 10.11.1: FastTransfer copy operations (MS-OXCFXICS 2.2.3.1, 3.2.5.8; MS-OXCROPS 2.2.12):
 *  - download: RopFastTransferSourceCopyTo / CopyProperties (Message, Attachment, Folder
 *    object) and RopFastTransferSourceCopyMessages put a FastTransfer download context
 *    whose stream (ics/copy-stream.ts) RopFastTransferSourceGetBuffer hands out;
 *  - upload: RopFastTransferDestinationConfigure puts an upload context on a Message,
 *    Attachment or Folder object, RopFastTransferDestinationPutBuffer(Extended) feed it
 *    (ics/fx-upload.ts); RopSaveChangesMessage persists the result;
 *  - RopTellVersion is accepted on both kinds of context (server-to-client-to-server, 3.3.4.2.1).
 * A desktop client copies a message this way (a source context on one message, a
 * destination context on another, GetBuffer → PutBuffer) before it sends it.
 *
 * Deviations: unknown CopyFlags / SendOptions bits are ignored (SHOULD fail; logged at
 * debug); CopyTo with Move answers InvalidParameter (allowed, 3.2.5.8.1.1), Move of the
 * other operations is a copy (the client deletes the source itself); a folder is copied
 * with its properties only (subobjects → NotSupported); RopFastTransferSourceCopyFolder
 * and uploads of messages or folders into a folder stay unsupported (unsupported.ts / NotSupported);
 * CopyMessages takes at most MAX_COPY_MESSAGES IDs (more → TooComplex) and leaves unknown IDs out.
 */
import { createLogger } from '@coremail/core';
import { Ec, RopError, RopId } from '../codes.js';
import { assertMemory, assertWritable, defineRop, memoryLeft, objectOf, okResponse, putObject, type RopContext, type RopDef } from '../context.js';
import { folderNode, refreshView } from './common.js';
import { ensureContent } from './content.js';
import { findMessages, MAX_ATTACHMENTS, MAX_RECIPIENTS, recipientAddress } from './message.js';
import { folderBag } from '../../objects/props.js';
import { sessionFootprint } from '../../objects/footprint.js';
import {
  attachmentContent, copyFilter, folderProps, FOLDER_SUBOBJECTS, KNOWN_SEND_OPTIONS, messageContent, messageList,
  stringFormOf, type CopyContext,
} from '../../ics/copy-stream.js';
import { FxUpload, SourceOperation, type UploadTarget } from '../../ics/fx-upload.js';
import { FastTransferSource, fixedSource } from '../../ics/transfer.js';
import type { MessageState } from '../../objects/state.js';
import type { BufferReader } from '../../wire/reader.js';

const log = createLogger('mapi:fast-transfer');

const COPY_MOVE = 0x01;
/** CopyTo CopyFlags (2.2.3.1.1.1.1): Move, Unused1–3, Unused4–6, BestBody. */
const KNOWN_COPY_TO_FLAGS = 0x01 | 0x02 | 0x04 | 0x08 | 0x200 | 0x400 | 0x2000;
/** CopyProperties (Move, Unused1–3) and CopyMessages (Move, Unused1–2, BestBody, SendEntryId) CopyFlags. */
const KNOWN_COPY_PROPERTIES_FLAGS = 0x0f;
const KNOWN_COPY_MESSAGES_FLAGS = 0x01 | 0x02 | 0x04 | 0x10 | 0x20;
const TRANSFER_PARTIAL = 0x0001;
const TRANSFER_DONE = 0x0003;
/** Message IDs of one RopFastTransferSourceCopyMessages (no limit in MS-OXCFXICS; more → ecTooComplex). */
export const MAX_COPY_MESSAGES = 1000;

function unknownFlags(rop: string, field: string, value: number, known: number): void {
  if (value & ~known) log.debug({ rop, field, value }, 'unknown flags ignored');
}

function readTags(r: BufferReader): number[] {
  const tags: number[] = [];
  for (let n = r.u16(); n > 0; n--) tags.push(r.u32());
  return tags;
}

// ── Download: CopyTo / CopyProperties ────────────────────────────────────────

interface CopyReq {
  inputIndex: number; outputIndex: number; level: number; copyFlags: number; sendOptions: number; tags: number[];
}

/** The download context of a CopyTo (`include` false) or CopyProperties (`include` true). */
async function copySource(ctx: RopContext, copy: CopyContext, req: CopyReq, include: boolean): Promise<FastTransferSource> {
  const obj = objectOf(ctx, req.inputIndex, 'message', 'attachment', 'folder');
  const filter = copyFilter(req.tags, include, req.level);
  if (obj.kind === 'message') {
    await ensureContent(ctx.store, obj.message, obj.logon);
    return new FastTransferSource(messageContent(copy, obj.message, filter), 1 + obj.message.attachments.length);
  }
  if (obj.kind === 'attachment') return new FastTransferSource(attachmentContent(copy, obj.attachment, filter), 1);
  if (filter.subobjects && FOLDER_SUBOBJECTS.some((t) => filter.keep(t))) {
    throw new RopError(Ec.NotSupported, 'folders are copied without their messages and subfolders');
  }
  await refreshView(ctx.store, obj.logon);
  return fixedSource(folderProps(copy, folderBag(obj.logon, folderNode(obj.logon, obj.counter)), filter));
}

function copyRop(id: number, name: string, include: boolean): RopDef {
  return defineRop<CopyReq>({
    id, name,
    parse(r) {
      const inputIndex = r.u8();
      const outputIndex = r.u8();
      const level = r.u8();
      // CopyTo: 4-byte CopyFlags (MS-OXCROPS 2.2.12.6), CopyProperties: 1 byte (2.2.12.7)
      const copyFlags = include ? r.u8() : r.u32();
      return { inputIndex, outputIndex, level, copyFlags, sendOptions: r.u8(), tags: readTags(r) };
    },
    responseIndex: (req) => req.outputIndex,
    async execute(ctx, req) {
      unknownFlags(name, 'CopyFlags', req.copyFlags, include ? KNOWN_COPY_PROPERTIES_FLAGS : KNOWN_COPY_TO_FLAGS);
      unknownFlags(name, 'SendOptions', req.sendOptions, KNOWN_SEND_OPTIONS);
      // Exchange-compatible: CopyTo does not support Move (3.2.5.8.1.1).
      if (!include && req.copyFlags & COPY_MOVE) throw new RopError(Ec.InvalidParameter, 'CopyTo with Move');
      const { logon } = objectOf(ctx, req.inputIndex, 'message', 'attachment', 'folder');
      const copy: CopyContext = { store: ctx.store, logon, form: stringFormOf(req.sendOptions) };
      const source = await copySource(ctx, copy, req, include);
      putObject(ctx, req.outputIndex, { kind: 'fastTransfer', logon, source, copy });
      return okResponse(id, req.outputIndex).toBuffer();
    },
  });
}

export const ropFastTransferSourceCopyTo = copyRop(RopId.FastTransferSourceCopyTo, 'RopFastTransferSourceCopyTo', false);
export const ropFastTransferSourceCopyProperties = copyRop(RopId.FastTransferSourceCopyProperties, 'RopFastTransferSourceCopyProperties', true);

// ── Download: CopyMessages ───────────────────────────────────────────────────

interface CopyMessagesReq { inputIndex: number; outputIndex: number; messageIds: bigint[]; copyFlags: number; sendOptions: number }

/**
 * The messages found at configure time (CopyContext.pending, counted in the session memory
 * budget), each with its content loaded when the stream reaches it (through the store of the
 * Execute that asks, CopyContext.store) and let go after; a message deleted since is left out.
 */
async function* messagesOf(copy: CopyContext): AsyncGenerator<MessageState> {
  for (let m = copy.pending?.shift(); m; m = copy.pending?.shift()) {
    try {
      await ensureContent(copy.store, m, copy.logon);
    } catch (e) {
      if (m.summary && !(await copy.store.findMessagesByCounters(m.summary.folderId, [m.counter])).has(m.counter)) continue;
      throw e;
    }
    yield m;
  }
}

export const ropFastTransferSourceCopyMessages = defineRop<CopyMessagesReq>({
  id: RopId.FastTransferSourceCopyMessages,
  name: 'RopFastTransferSourceCopyMessages',
  parse(r) {
    const inputIndex = r.u8();
    const outputIndex = r.u8();
    const messageIds: bigint[] = [];
    for (let n = r.u16(); n > 0; n--) messageIds.push(r.u64());
    return { inputIndex, outputIndex, messageIds, copyFlags: r.u8(), sendOptions: r.u8() };
  },
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    unknownFlags('RopFastTransferSourceCopyMessages', 'CopyFlags', req.copyFlags, KNOWN_COPY_MESSAGES_FLAGS);
    unknownFlags('RopFastTransferSourceCopyMessages', 'SendOptions', req.sendOptions, KNOWN_SEND_OPTIONS);
    if (req.messageIds.length > MAX_COPY_MESSAGES) throw new RopError(Ec.TooComplex, 'too many messages in one CopyMessages');
    const { logon, counter } = objectOf(ctx, req.inputIndex, 'folder');
    await refreshView(ctx.store, logon);
    folderNode(logon, counter);
    // one lookup for all IDs; IDs without a message are left out of the stream
    const messages = (await findMessages(ctx.store, logon, counter, req.messageIds, true, ctx.now())).filter((m): m is MessageState => m !== null);
    assertMemory(ctx, sessionFootprint(messages.map((message) => ({ kind: 'message', logon, message }))));
    const copy: CopyContext = { store: ctx.store, logon, form: stringFormOf(req.sendOptions), pending: messages };
    const source = new FastTransferSource(messageList(copy, messagesOf(copy)), messages.length);
    putObject(ctx, req.outputIndex, { kind: 'fastTransfer', logon, source, copy });
    return okResponse(RopId.FastTransferSourceCopyMessages, req.outputIndex).toBuffer();
  },
});

// ── Upload ───────────────────────────────────────────────────────────────────

interface ConfigureReq { inputIndex: number; outputIndex: number; sourceOperation: number; copyFlags: number }

export const ropFastTransferDestinationConfigure = defineRop<ConfigureReq>({
  id: RopId.FastTransferDestinationConfigure,
  name: 'RopFastTransferDestinationConfigure',
  parse: (r) => ({ inputIndex: r.u8(), outputIndex: r.u8(), sourceOperation: r.u8(), copyFlags: r.u8() }),
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    unknownFlags('RopFastTransferDestinationConfigure', 'CopyFlags', req.copyFlags, COPY_MOVE);
    const op = req.sourceOperation;
    if (op < SourceOperation.CopyTo || op > SourceOperation.CopyFolder) throw new RopError(Ec.InvalidParameter, `unknown SourceOperation ${op}`);
    const obj = objectOf(ctx, req.inputIndex, 'message', 'attachment', 'folder');
    assertWritable(obj.logon);
    let target: UploadTarget;
    if (obj.kind === 'folder') {
      if (op === SourceOperation.CopyMessages || op === SourceOperation.CopyFolder) {
        throw new RopError(Ec.NotSupported, 'messages and folders are not uploaded into folders');
      }
      target = { kind: 'folder' };
    } else {
      if (op !== SourceOperation.CopyTo && op !== SourceOperation.CopyProperties) throw new RopError(Ec.InvalidParameter, 'messages are copied into folders');
      if (obj.message.readOnly || obj.message.submitted) throw new RopError(Ec.AccessDenied, 'message is read-only');
      // the stored content first, so a later load never replaces what the stream writes
      await ensureContent(ctx.store, obj.message, obj.logon);
      target = obj.kind === 'message' ? { kind: 'message', message: obj.message } : { kind: 'attachment', message: obj.message, attachment: obj.attachment };
    }
    const upload = new FxUpload(target, obj.logon.named, { maxRecipients: MAX_RECIPIENTS, maxAttachments: MAX_ATTACHMENTS });
    putObject(ctx, req.outputIndex, { kind: 'fastTransferUpload', logon: obj.logon, upload });
    return okResponse(RopId.FastTransferDestinationConfigure, req.outputIndex).toBuffer();
  },
});

interface PutReq { inputIndex: number; data: Buffer }

/** Applies one buffer; recipients that completed get their SMTP address (RopModifyRecipients rules). */
async function put(ctx: RopContext, req: PutReq): Promise<FxUpload> {
  const { upload } = objectOf(ctx, req.inputIndex, 'fastTransferUpload');
  if (req.data.length === 0) throw new RopError(Ec.InvalidParameter, 'TransferDataSize 0');
  try {
    upload.put(req.data, memoryLeft(ctx));
    for (const { recipient, row } of upload.takeRecipients()) {
      recipient.email = (await recipientAddress(ctx.store, row)) ?? '';
      if (!recipient.displayName) recipient.displayName = recipient.email;
    }
  } catch (e) {
    throw upload.fail(e);
  }
  return upload;
}

function putRop(id: number, name: string, wide: boolean): RopDef {
  return defineRop<PutReq>({
    id, name,
    parse: (r) => {
      const inputIndex = r.u8();
      return { inputIndex, data: r.bytes(r.u16()) };
    },
    responseIndex: (req) => req.inputIndex,
    // TransferStatus, InProgressCount, TotalStepCount, Reserved, BufferUsedSize follow ReturnValue.
    failureTail: new Array<number>(wide ? 2 + 4 + 4 + 1 + 2 : 2 + 2 + 2 + 1 + 2).fill(0),
    async execute(ctx, req) {
      const upload = await put(ctx, req);
      const w = okResponse(id, req.inputIndex).u16(upload.unfinished ? TRANSFER_PARTIAL : TRANSFER_DONE);
      if (wide) w.u32(0).u32(0);
      else w.u16(0).u16(0);
      return w.u8(0).u16(req.data.length).toBuffer();
    },
  });
}

export const ropFastTransferDestinationPutBuffer = putRop(RopId.FastTransferDestinationPutBuffer, 'RopFastTransferDestinationPutBuffer', false);
export const ropFastTransferDestinationPutBufferExtended = putRop(RopId.FastTransferDestinationPutBufferExtended, 'RopFastTransferDestinationPutBufferExtended', true);

// ── RopTellVersion ───────────────────────────────────────────────────────────

export const ropTellVersion = defineRop<{ inputIndex: number; version: Buffer }>({
  id: RopId.TellVersion,
  name: 'RopTellVersion',
  parse: (r) => ({ inputIndex: r.u8(), version: r.bytes(6) }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    // The server version of the other side; nothing here depends on it (recorded for uploads).
    const obj = objectOf(ctx, req.inputIndex, 'fastTransfer', 'fastTransferUpload');
    if (obj.kind === 'fastTransferUpload') obj.upload.version = req.version;
    return okResponse(RopId.TellVersion, req.inputIndex).toBuffer();
  },
});

export const fastTransferRops: RopDef[] = [
  ropFastTransferSourceCopyTo, ropFastTransferSourceCopyProperties, ropFastTransferSourceCopyMessages,
  ropFastTransferDestinationConfigure, ropFastTransferDestinationPutBuffer, ropFastTransferDestinationPutBufferExtended,
  ropTellVersion,
];
