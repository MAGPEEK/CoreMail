/**
 * 10.11.1: the FastTransfer streams of the copy operations
 * (RopFastTransferSourceCopyTo / CopyProperties / CopyMessages, MS-OXCFXICS 2.2.4.3):
 *   messageContent    = propList messageChildren
 *   messageChildren   = [MetaTagFXDelProp] *recipient [MetaTagFXDelProp] *attachment
 *   recipient         = StartRecip propList EndToRecip          (PidTagRowid first)
 *   attachment        = NewAttach PidTagAttachNumber attachmentContent EndAttach
 *   attachmentContent = propList [StartEmbed messageContent EndEmbed]
 *   messageList       = *message;  message = (StartMessage / StartFAIMsg) messageContent EndMessage
 *   folderContent     = propList (only: CoreMail sends folders without their messages or subfolders)
 *
 * Filters (3.2.5.10) work on property IDs and only on the copied object itself:
 * CopyTo lists what to leave out, CopyProperties what to copy; a subobject
 * (recipients, attachments, an embedded message) is copied when its property is
 * kept, and Level ≠ 0 leaves out the recipients and attachments of a message.
 * Never in a propList: property errors, what the client derives or the server
 * owns (identifiers, change keys, display strings, elements.ts NOT_IN_PROPLIST),
 * and the provider-defined internal non-transmittable range 0x6600–0x67FF
 * (3.2.5.12) — except PidTagMid, which a messageList carries (2.2.4.3.15).
 *
 * Strings (SendOptions, 3.2.5.8.1.1): UseCpid → code page type 0x84B0 (UTF-16,
 * strings are stored as Unicode), else Unicode / ForceUnicode → PtypString,
 * else PtypString8. The message is one element, then each attachment is one
 * (its data is loaded when it is sent), so memory holds one attachment at a time.
 */
import { makeId } from '../ids.js';
import { setProperty, tagForUnicodePreference, type PropertyBag } from '../props/bag.js';
import { PropType, propIdOf, propTypeOf, tag as makeTag, Tag } from '../props/tags.js';
import { isPropError } from '../props/values.js';
import { NOT_IN_PROPLIST, recipientBag } from './elements.js';
import { CODEPAGE_UNICODE_TYPE, FxWriter, Marker, type FxPiece } from './fx-stream.js';
import { embedLevelOf, isEmbeddedAttachment, MAX_EMBED_DEPTH, readEmbedded } from '../objects/embedded.js';
import type { AttachmentState, LogonState, MessageState } from '../objects/state.js';
import type { MailStore } from '../store/types.js';

/** SendOptions (2.2.3.1.1.1.4). */
export const SendOption = { Unicode: 0x01, UseCpid: 0x02, RecoverMode: 0x04, ForceUnicode: 0x08, PartialItem: 0x10 } as const;
export const KNOWN_SEND_OPTIONS = 0x1f;

/** MetaTagFXDelProp (2.2.4.1.5.1). */
export const META_FX_DEL_PROP = 0x40160003;
/** Folder subobjects (2.2.1.7): PidTagContainerHierarchy, PidTagContainerContents, PidTagFolderAssociatedContents. */
export const FOLDER_SUBOBJECTS = [0x360e000d, 0x360f000d, 0x3610000d];
const ATTACH_DATA_ID = propIdOf(Tag.AttachDataBinary);

export type StringForm = 'string8' | 'unicode' | 'codepage';

export function stringFormOf(sendOptions: number): StringForm {
  if (sendOptions & SendOption.UseCpid) return 'codepage';
  return sendOptions & (SendOption.Unicode | SendOption.ForceUnicode) ? 'unicode' : 'string8';
}

export interface CopyFilter {
  /** A property (by ID) or subobject property of the copied object is copied. */
  keep(tag: number): boolean;
  /** Level 0: a message's recipients and attachments may be copied. */
  subobjects: boolean;
}

export const COPY_ALL: CopyFilter = { keep: () => true, subobjects: true };

/** CopyTo: `tags` are left out; CopyProperties (`include`): only `tags` are copied. */
export function copyFilter(tags: readonly number[], include: boolean, level: number): CopyFilter {
  const listed = new Set(tags.map(propIdOf));
  return { keep: (t) => listed.has(propIdOf(t)) === include, subobjects: level === 0 };
}

export interface CopyContext {
  store: MailStore;
  logon: LogonState;
  form: StringForm;
  /** CopyMessages: the messages not streamed yet (session memory budget, objects/footprint.ts). */
  pending?: MessageState[];
}

function transmittable(t: number): boolean {
  const id = propIdOf(t);
  return !NOT_IN_PROPLIST.has(id) && (id < 0x6600 || id > 0x67ff) && propTypeOf(t) !== PropType.Object;
}

function stringTag(t: number, form: StringForm): number {
  const type = propTypeOf(t);
  if (form === 'codepage' && (type === PropType.String || type === PropType.String8)) return makeTag(propIdOf(t), CODEPAGE_UNICODE_TYPE);
  return tagForUnicodePreference(t, form !== 'string8');
}

function writeProps(w: FxWriter, bag: PropertyBag, form: StringForm, keep: (t: number) => boolean): void {
  for (const [t, v] of bag) {
    if (!isPropError(v) && transmittable(t) && keep(t)) w.prop(stringTag(t, form), v);
  }
}

const saved = (m: MessageState): AttachmentState[] => m.attachments.filter((a) => a.saved);

/** propList and recipients of a message, and the FXDelProp that opens its attachments. */
function writeHead(w: FxWriter, form: StringForm, m: MessageState, filter: CopyFilter): void {
  writeProps(w, m.props, form, filter.keep);
  if (filter.subobjects && filter.keep(Tag.MessageRecipients)) {
    w.prop(META_FX_DEL_PROP, Tag.MessageRecipients);
    for (const r of m.recipients) {
      const bag = recipientBag(r);
      for (const [t, v] of r.props) if (!isPropError(v)) setProperty(bag, t, v);
      w.marker(Marker.StartRecip);
      w.prop(Tag.Rowid, r.rowId);
      writeProps(w, bag, form, (t) => t !== Tag.Rowid);
      w.marker(Marker.EndToRecip);
    }
  }
  if (filter.subobjects && filter.keep(Tag.MessageAttachments)) w.prop(META_FX_DEL_PROP, Tag.MessageAttachments);
}

/**
 * attachmentContent (with NewAttach … EndAttach around it when `framed`); `level` = nesting
 * level of the message the attachment belongs to. 10.11.2: an attached message still held as
 * its octets (objects/embedded.ts) is read for the stream, not kept.
 */
async function writeAttachment(w: FxWriter, ctx: CopyContext, a: AttachmentState, filter: CopyFilter, framed: boolean, level = 0): Promise<void> {
  if (framed) w.marker(Marker.NewAttach).prop(Tag.AttachNumber, a.num);
  writeProps(w, a.props, ctx.form, (t) => t !== Tag.AttachNumber && propIdOf(t) !== ATTACH_DATA_ID && filter.keep(t));
  if (filter.keep(Tag.AttachDataBinary)) {
    // shortcut: below MAX_EMBED_DEPTH an attached message goes as its octets (PidTagAttachDataBinary); no client nests that deep
    const embedded = a.embedded ?? (isEmbeddedAttachment(a) && level < MAX_EMBED_DEPTH ? await readEmbedded(ctx.store, a, level + 1) : null);
    if (embedded) {
      w.marker(Marker.StartEmbed);
      await writeMessage(w, ctx, embedded, level + 1);
      w.marker(Marker.EndEmbed);
    } else {
      const data = a.data ?? (a.record ? await ctx.store.loadAttachment(a.record.id) : null);
      if (data) w.prop(Tag.AttachDataBinary, data);
    }
  }
  if (framed) w.marker(Marker.EndAttach);
}

/** An embedded message, whole. */
async function writeMessage(w: FxWriter, ctx: CopyContext, m: MessageState, level: number): Promise<void> {
  writeHead(w, ctx.form, m, COPY_ALL);
  for (const a of saved(m)) await writeAttachment(w, ctx, a, COPY_ALL, true, level);
}

/** messageContent of `m` (its content loaded), one element for the message, then one per attachment. */
export async function* messageContent(ctx: CopyContext, m: MessageState, filter: CopyFilter, mid: bigint | null = null): AsyncGenerator<FxPiece[]> {
  const w = new FxWriter((id) => ctx.logon.named.nameOf(id));
  if (mid !== null) w.prop(Tag.Mid, makeId(mid));
  writeHead(w, ctx.form, m, filter);
  yield w.pieces;
  if (!filter.subobjects || !filter.keep(Tag.MessageAttachments)) return;
  for (const a of saved(m)) {
    const aw = new FxWriter((id) => ctx.logon.named.nameOf(id));
    await writeAttachment(aw, ctx, a, COPY_ALL, true, embedLevelOf(m));
    yield aw.pieces;
  }
}

/** attachmentContent of `a` (Level does not apply to an attachment, 2.2.3.1.1.1). */
export async function* attachmentContent(ctx: CopyContext, a: AttachmentState, filter: CopyFilter): AsyncGenerator<FxPiece[]> {
  const w = new FxWriter((id) => ctx.logon.named.nameOf(id));
  await writeAttachment(w, ctx, a, filter, false);
  yield w.pieces;
}

/** folderContent of a folder without subobjects: its propList. */
export function folderProps(ctx: Pick<CopyContext, 'form'>, bag: PropertyBag, filter: CopyFilter): FxPiece[] {
  const w = new FxWriter();
  writeProps(w, bag, ctx.form, filter.keep);
  return w.pieces;
}

/**
 * messageList: each message framed by StartMessage (StartFAIMsg) and EndMessage, with
 * PidTagMid; `next` yields the messages (loaded when they are reached), null = skipped.
 */
export async function* messageList(ctx: CopyContext, next: AsyncIterable<MessageState | null>): AsyncGenerator<FxPiece[]> {
  for await (const m of next) {
    if (!m) continue;
    yield new FxWriter().marker(m.associated ? Marker.StartFAIMsg : Marker.StartMessage).pieces;
    yield* messageContent(ctx, m, COPY_ALL, m.counter);
    yield new FxWriter().marker(Marker.EndMessage).pieces;
  }
}
