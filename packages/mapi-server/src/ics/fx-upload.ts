/**
 * 10.11.1: a FastTransfer upload context (RopFastTransferDestinationConfigure,
 * MS-OXCFXICS 3.2.5.8.2): the stream the client puts in buffers is read
 * (fx-reader.ts) and applied to the target as RopSetProperties,
 * RopModifyRecipients and RopCreateAttachment + RopSaveChangesAttachment would:
 *  - Message object (messageContent): properties into the message, recipients
 *    replaced by PidTagRowid, attachments added with a server-assigned number,
 *    MetaTagFXDelProp empties the recipients / attachments that follow, an
 *    embedded message (StartEmbed) becomes the attachment's embedded message;
 *  - Attachment object (attachmentContent): its properties, data and embedded message;
 *  - Folder object (folderContent): its properties are accepted without effect
 *    (as RopSetProperties on a folder); messages and subfolders are not supported.
 * Nothing is stored here: RopSaveChangesMessage persists the message (3.2.5.8.2.1).
 *
 * Ignored on upload: the provider-defined non-transmittable range 0x6600–0x67FF
 * (3.2.5.11), what the server owns (identifiers, change keys, sizes, display
 * strings), property errors and PtypObject values, MetaTagDnPrefix and
 * MetaTagEcWarning. Named properties are mapped to this mailbox's IDs by name.
 *
 * No partial write: the target is restored as it was at configure time when the
 * stream turns out malformed or too large, and the context answers every later
 * buffer with the same error.
 */
import { Ec, RopError } from '../rop/codes.js';
import { setProperty, stringProp, type PropertyBag } from '../props/bag.js';
import { PropType, propIdOf, propTypeOf, tag as makeTag, Tag } from '../props/tags.js';
import type { NamedPropertyMap } from '../props/named.js';
import { newAttachment } from '../objects/props.js';
import { valueBytes } from '../objects/footprint.js';
import { MAX_EMBED_DEPTH } from '../objects/embedded.js';
import { NOT_IN_PROPLIST } from './elements.js';
import { META_FX_DEL_PROP } from './copy-stream.js';
import { Marker } from './fx-stream.js';
import { FxFormatError, FxMemoryError, FxReader, type FxToken } from './fx-reader.js';
import type { AttachmentState, MessageState, RecipientState, ServerObject } from '../objects/state.js';
import type { ParsedRecipientRow } from '../rop/ops/recipients.js';
import type { PropValue } from '../props/values.js';

/** SourceOperation of RopFastTransferDestinationConfigure (2.2.3.1.2.1.1). */
export const SourceOperation = { CopyTo: 1, CopyProperties: 2, CopyMessages: 3, CopyFolder: 4 } as const;

/** MetaTagDnPrefix and MetaTagEcWarning (2.2.4.1.5), by ID (the reader keeps strings as PtypString): ignored on receipt. */
const IGNORED_META = new Set<number>([0x4008, 0x400f]);
const ROW_TYPE_MASK = 0x0f;

export type UploadTarget =
  | { kind: 'message'; message: MessageState }
  | { kind: 'attachment'; message: MessageState; attachment: AttachmentState }
  | { kind: 'folder' };

export interface UploadLimits { maxRecipients: number; maxAttachments: number }

/** A recipient row completed by the stream; the caller resolves its SMTP address. */
export interface UploadedRecipient { recipient: RecipientState; row: ParsedRecipientRow }

type Frame =
  | { kind: 'message'; message: MessageState; phase: 0 | 1 | 2; end: number | null }
  | { kind: 'recipient'; owner: MessageState; props: PropertyBag }
  | { kind: 'attachment'; owner: MessageState | null; attachment: AttachmentState; embedded: boolean }
  | { kind: 'folder' };

function emptyEmbedded(attachment: AttachmentState): MessageState {
  return {
    folderCounter: 0n, counter: 0n, summary: null, props: new Map(), recipients: [], attachments: [], nextAttachNum: 0,
    readOnly: false, contentLoaded: true, submitted: false, associated: false, imported: null, embeddedIn: attachment,
  };
}

function ignoredOnUpload(t: number, value: PropValue): boolean {
  const id = propIdOf(t);
  const type = propTypeOf(t);
  return NOT_IN_PROPLIST.has(id) || (id >= 0x6600 && id <= 0x67ff) || type === PropType.Object || type === PropType.ErrorCode || value === null;
}

/** Restores the target in place (open handles share its objects). */
function snapshot(target: UploadTarget): () => void {
  const bag = (b: PropertyBag): (() => void) => {
    const copy = new Map(b);
    return () => { b.clear(); for (const [t, v] of copy) b.set(t, v); };
  };
  if (target.kind === 'message') {
    const m = target.message;
    const props = bag(m.props);
    // copies: other handlers may change the arrays in place while the upload is open
    const recipients = [...m.recipients];
    const attachments = [...m.attachments];
    const { nextAttachNum } = m;
    return () => { props(); m.recipients = recipients; m.attachments = attachments; m.nextAttachNum = nextAttachNum; };
  }
  if (target.kind === 'attachment') {
    const a = target.attachment;
    const props = bag(a.props);
    const { data, embedded, record } = a;
    return () => {
      props();
      a.data = data;
      a.record = record;
      if (embedded) a.embedded = embedded;
      else delete a.embedded;
    };
  }
  return () => undefined;
}

export class FxUpload {
  readonly reader = new FxReader();
  /** RopTellVersion (2.2.3.1.1.6): the version of the source server, recorded only. */
  version: Buffer | null = null;
  private readonly stack: Frame[];
  private readonly restore: () => void;
  private failure: number | null = null;
  private fresh: UploadedRecipient[] = [];
  private staged = 0;

  constructor(readonly target: UploadTarget, private readonly names: NamedPropertyMap, private readonly limits: UploadLimits) {
    this.restore = snapshot(target);
    this.stack = [target.kind === 'message' ? { kind: 'message', message: target.message, phase: 0, end: null }
      : target.kind === 'attachment' ? { kind: 'attachment', owner: null, attachment: target.attachment, embedded: false }
        : { kind: 'folder' }];
  }

  /** The message the upload writes into (null for a folder). */
  get message(): MessageState | null { return this.target.kind === 'folder' ? null : this.target.message; }
  get failed(): number | null { return this.failure; }
  /** The stream stopped inside an element (a recipient, an attachment, an atom). */
  get unfinished(): boolean { return this.stack.length > 1 || !this.reader.atBoundary; }
  /** Bytes held for elements not yet in the target (memory budget). */
  get heldBytes(): number { return this.reader.heldBytes + this.staged; }

  /**
   * Reads and applies one buffer; `allowance` = bytes its values may take. A
   * failure restores the target, is remembered and thrown as RopError.
   */
  put(data: Buffer, allowance: number): void {
    if (this.failure !== null) throw new RopError(this.failure, 'the FastTransfer upload failed before');
    try {
      for (const t of this.reader.read(data, allowance)) this.apply(t);
    } catch (e) {
      throw this.fail(e);
    }
  }

  /** Recipients completed since the last call (their address is resolved by the caller). */
  takeRecipients(): UploadedRecipient[] {
    const out = this.fresh;
    this.fresh = [];
    return out;
  }

  /** Restores the target and remembers the failure; returns the RopError to throw. */
  fail(e: unknown): RopError {
    const code = e instanceof RopError ? e.code
      : e instanceof FxMemoryError ? Ec.OutOfMemory
        : e instanceof FxFormatError ? Ec.CorruptData : Ec.GeneralFailure;
    if (this.failure === null) {
      this.restore();
      this.failure = code;
      this.stack.length = 1;
      this.fresh = [];
      this.staged = 0;
    }
    return e instanceof RopError ? e : new RopError(code, e instanceof Error ? e.message : String(e));
  }

  private apply(t: FxToken): void {
    const top = this.stack[this.stack.length - 1]!;
    if (t.kind === 'prop') {
      if (IGNORED_META.has(propIdOf(t.tag))) return;
      if (t.tag === META_FX_DEL_PROP) return this.delProp(top, Number(t.value));
      return this.prop(top, t);
    }
    switch (t.marker) {
      case Marker.StartRecip: {
        const m = this.messageFrame(top, 1);
        if (m.message.recipients.length >= this.limits.maxRecipients) throw new RopError(Ec.TooManyRecips, 'too many recipients');
        this.stack.push({ kind: 'recipient', owner: m.message, props: new Map() });
        return;
      }
      case Marker.EndToRecip:
        if (top.kind !== 'recipient') break;
        this.stack.pop();
        this.finishRecipient(top.owner, top.props);
        return this.settle();
      case Marker.NewAttach: {
        const m = this.messageFrame(top, 2);
        if (m.message.attachments.length >= this.limits.maxAttachments) throw new RopError(Ec.MaxAttachmentExceeded, 'too many attachments');
        const attachment = newAttachment(m.message.nextAttachNum++);
        this.stack.push({ kind: 'attachment', owner: m.message, attachment, embedded: false });
        return;
      }
      case Marker.EndAttach:
        if (top.kind !== 'attachment' || !top.owner) break;
        this.stack.pop();
        top.attachment.saved = true;
        top.owner.attachments = [...top.owner.attachments, top.attachment];
        return this.settle();
      case Marker.StartEmbed: {
        if (top.kind !== 'attachment' || top.embedded) break;
        if (this.stack.filter((f) => f.kind === 'message').length > MAX_EMBED_DEPTH) throw new FxFormatError('embedded messages nested too deep');
        this.stack.push({ kind: 'message', message: emptyEmbedded(top.attachment), phase: 0, end: Marker.EndEmbed });
        return;
      }
      case Marker.EndEmbed: {
        if (top.kind !== 'message' || top.end !== Marker.EndEmbed) break;
        this.stack.pop();
        const parent = this.stack[this.stack.length - 1]!;
        if (parent.kind !== 'attachment') break;
        parent.attachment.embedded = top.message;
        // 10.11.2: the uploaded message replaces the octets an attached message was read from (objects/embedded.ts)
        parent.attachment.record = null;
        parent.attachment.data = null;
        parent.embedded = true;
        return this.settle();
      }
      default:
        if (top.kind === 'folder') throw new RopError(Ec.NotSupported, 'messages and subfolders are not uploaded into folders');
    }
    throw new FxFormatError(`marker 0x${t.marker.toString(16)} not allowed here`);
  }

  /** The message frame a child element starts in; `phase` 1 = recipients, 2 = attachments. */
  private messageFrame(top: Frame, phase: 1 | 2): Extract<Frame, { kind: 'message' }> {
    if (top.kind !== 'message' || top.phase > phase) throw new FxFormatError('recipient or attachment out of place');
    top.phase = phase;
    return top;
  }

  private delProp(top: Frame, subobject: number): void {
    const id = propIdOf(subobject);
    if (top.kind === 'folder') throw new RopError(Ec.NotSupported, 'messages and subfolders are not uploaded into folders');
    if (top.kind === 'message' && id === propIdOf(Tag.MessageRecipients) && top.phase === 0) {
      top.message.recipients = [];
      top.phase = 1;
      return;
    }
    if (top.kind === 'message' && id === propIdOf(Tag.MessageAttachments) && top.phase <= 1) {
      top.message.attachments = [];
      top.phase = 2;
      return;
    }
    throw new FxFormatError(`MetaTagFXDelProp 0x${subobject.toString(16)} not allowed here`);
  }

  private prop(top: Frame, t: Extract<FxToken, { kind: 'prop' }>): void {
    let tag = t.tag;
    if (t.name) {
      const id = this.names.lookup(t.name, true);
      if (typeof id !== 'number') return;
      tag = makeTag(id, propTypeOf(tag));
    }
    // The server keeps its own attachment number (as RopCreateAttachment).
    if (top.kind === 'attachment' && propIdOf(tag) === propIdOf(Tag.AttachNumber)) return;
    if (ignoredOnUpload(tag, t.value)) return;
    if (this.stack.length > 1) this.staged += valueBytes(t.value);
    switch (top.kind) {
      case 'message':
        if (top.phase !== 0) throw new FxFormatError('message property after its recipients or attachments');
        setProperty(top.message.props, tag, t.value);
        return;
      case 'recipient':
        setProperty(top.props, tag, t.value);
        return;
      case 'attachment':
        if (top.embedded) throw new FxFormatError('attachment property after its embedded message');
        if (propIdOf(tag) === propIdOf(Tag.AttachDataBinary) && Buffer.isBuffer(t.value)) top.attachment.data = t.value;
        else setProperty(top.attachment.props, tag, t.value);
        return;
      case 'folder':
        return;
    }
  }

  /** A complete recipient row: replaces the row with its PidTagRowid (RopModifyRecipients). */
  private finishRecipient(owner: MessageState, props: PropertyBag): void {
    const rowValue = props.get(Tag.Rowid);
    const rowId = typeof rowValue === 'number' ? rowValue : owner.recipients.length;
    const typeValue = props.get(Tag.RecipientType);
    const displayName = stringProp(props, Tag.DisplayName) ?? stringProp(props, Tag.TransmittableDisplayName) ?? null;
    const recipient: RecipientState = {
      rowId, type: typeof typeValue === 'number' ? typeValue & ROW_TYPE_MASK : 1, email: '', displayName: displayName ?? '', props,
    };
    owner.recipients = [...owner.recipients.filter((r) => r.rowId !== rowId), recipient].sort((a, b) => a.rowId - b.rowId);
    this.fresh.push({
      recipient,
      row: { addressType: stringProp(props, Tag.AddressType) ?? '', x500Dn: null, emailAddress: stringProp(props, Tag.EmailAddress) ?? null, displayName, props },
    });
  }

  /** Back at the target: what was staged is part of it now. */
  private settle(): void {
    if (this.stack.length === 1) this.staged = 0;
  }
}

/**
 * An upload into `message` (or one of its attachments) that failed or stopped inside an
 * element: RopSaveChangesMessage and RopSubmitMessage refuse the message while it is open,
 * so a broken stream never becomes a saved or sent message.
 */
export function blockingUpload(objects: Iterable<ServerObject>, message: MessageState): RopError | null {
  for (const o of objects) {
    if (o.kind !== 'fastTransferUpload' || o.upload.message !== message) continue;
    if (o.upload.failed !== null) return new RopError(o.upload.failed, 'the FastTransfer upload into this message failed');
    if (o.upload.unfinished) return new RopError(Ec.CorruptData, 'the FastTransfer upload into this message is unfinished');
  }
  return null;
}
