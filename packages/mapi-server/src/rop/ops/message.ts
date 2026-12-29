/**
 * Message ROPs (MS-OXCMSG 2.2.3, MS-OXOMSG 2.2.3.1): RopOpenMessage,
 * RopCreateMessage, RopSaveChangesMessage, RopModifyRecipients,
 * RopSetMessageReadFlag, RopSubmitMessage, RopTransportSend and the attachment ROPs
 * RopGetAttachmentTable, RopOpenAttachment, RopCreateAttachment,
 * RopSaveChangesAttachment.
 *
 * Storage model: a message created by the client lives in the session until
 * RopSaveChangesMessage writes it as a draft (raw MIME through the message
 * store) or RopSubmitMessage sends it. 10.16.0: a message saved in the Outbox is
 * a Drafts row the Outbox lists and opens until it is sent (outboxRows; before,
 * it stayed in the session); folder-associated messages are stored by their properties.
 * Saving an opened received message does not rewrite it (CoreMail keeps the
 * original MIME). 10.11: an appointment (calendar folder, own logon) is saved
 * into its calendar event (objects/appointment-write.ts); an embedded message
 * (appointment exception) is committed to its attachment, which the appointment's
 * save writes. Meeting requests, cancellations and responses are sent as iMIP
 * (rop/ops/meeting.ts); other meeting classes are refused.
 */
import { Ec, RopError, RopId } from '../codes.js';
import {
  assertMemory, assertWritable, defineRop, NeedsMoreSpace, objectAt, objectOf, okResponse, putObject, type RopContext, type RopDef,
} from '../context.js';
import { valueBytes } from '../../objects/footprint.js';
import { lookupProperty, setProperty, stringProp, type PropertyBag } from '../../props/bag.js';
import { MessageFlag, RecipientKind, Tag, propIdOf } from '../../props/tags.js';
import { isPropError } from '../../props/values.js';
import { FREEBUSY_ITEMS_KEY, makeId, messageEntryId } from '../../ids.js';
import { isLocalReplicaId, messageCounter, sourceKey } from '../../ics/keys.js';
import { appointmentMessage, appointmentOf, clientOwnedTags, ownsCategories, snapshotOf, takeKeywords } from '../../objects/appointment.js';
import { AppointmentWriteError, appointmentBag, newAppointment, patchedAppointment } from '../../objects/appointment-write.js';
import { associatedBag, decodeAssociated, encodeAssociated } from '../../objects/associated.js';
import { appointmentWritable, assertCalendarWritable, assertEventWritable, countersOf, eventCounter } from './calendar.js';
import { afterMeeting, prepareMeeting } from './meeting.js';
import { isMeetingClass, meetingKindOf } from '../../objects/meeting.js';
import type { BufferWriter } from '../../wire/writer.js';
import {
  messageSummaryBag, newAttachment, newMessageBag, newMessageId, recipientsFromRow, splitSubject,
} from '../../objects/props.js';
import { counterOf, folderNode, keepMessageId, refreshView } from './common.js';
import { ensureContent } from './content.js';
import { composeMessage } from './compose.js';
import { describeObject, describeTag, ropLog } from './debug.js';
import { embeddedFromRaw, embedLevelOf, isEmbeddedAttachment, MAX_EMBED_DEPTH, originalOf } from '../../objects/embedded.js';
import { blockingUpload } from '../../ics/fx-upload.js';
import { adoptEventId, keepableClientId, recordChange, saveImported } from './sync-import.js';
import { openContacts, persistContact, startContact } from './contacts.js';
import {
  APPOINTMENT_RECIPIENT_COLUMNS, readRecipientRow, writeSmtpRecipientRow, writeTypedString, type ParsedRecipientRow,
} from './recipients.js';
import type { ImportTarget, LogonState, MessageState, RecipientState, TableState } from '../../objects/state.js';
import {
  MailboxFullError, MAX_ASSOCIATED_BYTES, MAX_ASSOCIATED_PER_FOLDER, type AssociatedRecord, type CalendarEventRecord, type FolderRecord, type MailStore,
} from '../../store/types.js';
import type { FolderNode } from '../../objects/mailbox-view.js';
import type { BufferReader } from '../../wire/reader.js';

const OPEN_READ_ONLY = 0x00;
const DRAFT_FLAG = '\\Draft';
/**
 * Per-message caps (the submission limits of the user still apply when the
 * message is sent; the session memory budget bounds what a client can pile up):
 *  - attachments: RopCreateAttachment beyond the cap → ecMaxAttachmentExceeded
 *    (MS-OXCMSG 3.2.5.13);
 *  - recipients: RopModifyRecipients has no count error (MS-OXCMSG 3.2.5.5) —
 *    the memory budget protects it; the hard cap is checked at RopSubmitMessage
 *    with ecTooManyRecips (MS-OXCDATA 2.4.1), as high as the largest per-mailbox
 *    recipient limit (storage MAX_FLOW_RECIPIENTS).
 */
export const MAX_RECIPIENTS = 10_000;
/** 10.16.0: Message-IDs a logon remembers as its own until they are sent (LogonState.messageIds). */
const MAX_ASSIGNED_IDS = 256;
export const MAX_ATTACHMENTS = 250;

/** PidTagAccess of a message (MS-OXCPRPT 2.2.1.1): read, or modify | read | delete. */
const MESSAGE_ACCESS_READ = 0x02;
const MESSAGE_ACCESS_FULL = 0x01 | 0x02 | 0x04;

/**
 * Message properties including the recipient display strings; 10.14.1: and the access of
 * the client to the message (PidTagAccess, PidTagAccessLevel: MS-OXCPRPT 2.2.1.1 / 2.2.1.2).
 */
export function messageBagWithRecipients(
  message: Pick<MessageState, 'props' | 'summary' | 'contentLoaded' | 'recipients' | 'attachments' | 'readOnly'>,
): PropertyBag {
  const bag = new Map(message.props);
  setProperty(bag, Tag.Access, message.readOnly ? MESSAGE_ACCESS_READ : MESSAGE_ACCESS_FULL);
  setProperty(bag, Tag.AccessLevel, message.readOnly ? 0 : 1);
  // 10.15.0: every message has a status (MS-OXCMSG 2.2.1.8); no status bit is kept, so it is 0
  if (!bag.has(Tag.MessageStatus)) bag.set(Tag.MessageStatus, 0);
  if (message.summary === null || message.contentLoaded) {
    const display = (t: number): string => message.recipients.filter((r) => r.type === t).map((r) => r.displayName || r.email).join('; ');
    bag.set(Tag.DisplayTo, display(RecipientKind.To));
    bag.set(Tag.DisplayCc, display(RecipientKind.Cc));
    bag.set(Tag.DisplayBcc, display(RecipientKind.Bcc));
  }
  const attached = message.attachments.some((a) => a.saved);
  bag.set(Tag.HasAttachments, attached);
  const flags = lookupProperty(bag, Tag.MessageFlags);
  const base = flags.found && 'value' in flags && typeof flags.value === 'number' ? flags.value : 0;
  bag.set(Tag.MessageFlags, attached ? base | MessageFlag.HasAttach : base & ~MessageFlag.HasAttach);
  return bag;
}

function isDraft(message: MessageState): boolean {
  return message.summary === null || message.summary.flags.includes(DRAFT_FLAG);
}

// ── RopOpenMessage ───────────────────────────────────────────────────────────

/** OpenRecipientRow header (7) + SMTP RecipientRow (flags, two strings, column count, row flag, column values). */
function openRecipientRowSize(r: RecipientState, columns: number): number {
  return 7 + 2 + (r.email.length + 1) * 2 + ((r.displayName || r.email).length + 1) * 2 + 2 + 1 + columns * 5;
}

interface OpenReq { inputIndex: number; outputIndex: number; folderId: bigint; mode: number; messageId: bigint }

/** RopId … ReturnValue (6) + HasNamedProperties (1) + 2 TypedStrings (≥2) + counts (5). */
const OPEN_MIN = 14;

export const ropOpenMessage = defineRop<OpenReq>({
  id: RopId.OpenMessage,
  name: 'RopOpenMessage',
  parse(r) {
    const inputIndex = r.u8();
    const outputIndex = r.u8();
    r.u16(); // CodePageId
    const folderId = r.u64();
    const mode = r.u8();
    return { inputIndex, outputIndex, folderId, mode, messageId: r.u64() };
  },
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon } = objectOf(ctx, req.inputIndex, 'logon', 'folder');
    await refreshView(ctx.store, logon);
    const readOnly = req.mode === OPEN_READ_ONLY || logon.mailbox.readOnly;
    const message = await findMessage(ctx.store, logon, counterOf(req.folderId), req.messageId, readOnly, ctx.now());
    if (!message) throw new RopError(Ec.NotFound, 'message not found');
    // 10.11: the content first: an iMIP mail's recipient rows are its organizer and attendees (with their flags)
    await ensureContent(ctx.store, message, logon);
    putObject(ctx, req.outputIndex, { kind: 'message', logon, message });
    return openResponse(okResponse(RopId.OpenMessage, req.outputIndex), message, ctx.budget);
  },
});

/**
 * The message `messageId` of a folder as RopOpenMessage opens it (content not loaded yet):
 * a FAI message, an appointment or a stored message; null when there is none. The
 * logon's view must be current (refreshView).
 */
export async function findMessage(store: MailStore, logon: LogonState, folderCounter: bigint, messageId: bigint, readOnly: boolean, now: Date): Promise<MessageState | null> {
  return (await findMessages(store, logon, folderCounter, [messageId], readOnly, now))[0] ?? null;
}

/**
 * findMessage for several IDs, one lookup per kind (10.11.1, RopFastTransferSourceCopyMessages):
 * the result has one entry per ID, null where there is no message.
 */
export async function findMessages(
  store: MailStore, logon: LogonState, folderCounter: bigint, messageIds: readonly bigint[], readOnly: boolean, now: Date,
): Promise<Array<MessageState | null>> {
  const node = folderNode(logon, folderCounter);
  const counters = messageIds.map(counterOf);
  const out: Array<MessageState | null> = counters.map(() => null);
  const missing = (): number[] => out.flatMap((m, i) => (m ? [] : [i]));
  if (counters.some(isLocalReplicaId)) {
    // A folder-associated message (its ID comes from the client range, like cached-mode IDs);
    // 10.14.0: or a normal message of Freebusy Data, kept the same way under its own key.
    const mailboxId = logon.mailbox.mailboxId;
    const bags = new Map<bigint, { r: AssociatedRecord; associated: boolean }>();
    if (node.special === 'freebusy') for (const r of await store.listAssociated(mailboxId, FREEBUSY_ITEMS_KEY)) bags.set(r.counter, { r, associated: false });
    for (const r of await store.listAssociated(mailboxId, folderCounter)) bags.set(r.counter, { r, associated: true });
    counters.forEach((counter, i) => {
      const hit = isLocalReplicaId(counter) ? bags.get(counter) : undefined;
      if (!hit) return;
      out[i] = {
        folderCounter, counter, summary: null, props: associatedBag(logon.guids, logon.named, hit.r, hit.associated ? undefined : folderCounter),
        recipients: [], attachments: [], nextAttachNum: 0, readOnly, contentLoaded: true, submitted: false, associated: hit.associated, imported: null,
      };
    });
  }
  const calendar = node.calendar;
  if (calendar && missing().length > 0) {
    const { keys, counters: byId } = await countersOf(store, logon);
    const eventIds = new Map(keys.filter((k) => k.calendarId === calendar.id).map((k) => [byId.get(k.id)!, k.id]));
    const wanted = missing().flatMap((i) => (eventIds.has(counters[i]!) ? [i] : []));
    if (wanted.length > 0) {
      const records = new Map((await store.calendarEvents(logon.mailbox, [...new Set(wanted.map((i) => eventIds.get(counters[i]!)!))])).map((r) => [r.id, r]));
      for (const i of wanted) {
        const record = records.get(eventIds.get(counters[i]!)!);
        // 10.12: writable where the logon may write the calendar, never a masked event
        if (record) out[i] = appointmentMessage(logon, folderCounter, counters[i]!, record, now, !readOnly && appointmentWritable(logon, calendar, record));
      }
    }
  }
  if (node.contacts) await openContacts(store, logon, node, counters, out, readOnly); // 10.16.0
  // Other special folders hold no stored messages; 10.16.0: the Outbox those of outboxRows.
  const outbox = outboxRows(logon, node);
  const record = node.record ?? outbox?.folder;
  if (record && missing().length > 0) {
    const rest = missing().filter((i) => !outbox || outbox.counters.has(counters[i]!));
    const found = await store.findMessagesByCounters(record.id, rest.map((i) => counters[i]!));
    for (const i of rest) {
      const summary = found.get(counters[i]!);
      if (!summary) continue;
      out[i] = {
        folderCounter, counter: messageCounter(summary), summary,
        props: messageSummaryBag(logon, folderCounter, summary),
        recipients: recipientsFromRow(summary, null), attachments: [], nextAttachNum: 0,
        readOnly, contentLoaded: false, submitted: false, associated: false, imported: null,
      };
    }
  }
  return out;
}

/**
 * 10.16.0: the messages of the Outbox (it has no folder row): the Drafts rows saved through it
 * in this logon (persistDraft), until they are sent; null for any other folder or none.
 */
export function outboxRows(logon: LogonState, node: FolderNode): { folder: FolderRecord; counters: Set<bigint> } | null {
  const folder = node.special === 'outbox' && logon.outbox?.size ? logon.view.role('drafts')?.record : undefined;
  return folder ? { folder, counters: logon.outbox! } : null;
}

/**
 * The subject parts of RopOpenMessage; 10.14.0: a message the client gave only
 * PidTagSubjectPrefix / PidTagNormalizedSubject (the Delegate Information object "LocalFreebusy",
 * which a client recognizes by this NormalizedSubject, MS-OXODLGT 4.1.3.1) answers with those.
 */
function subjectParts(props: PropertyBag): { prefix: string; normalized: string } {
  const subject = stringProp(props, Tag.Subject);
  if (subject !== undefined) return splitSubject(subject);
  return { prefix: stringProp(props, Tag.SubjectPrefix) ?? '', normalized: stringProp(props, Tag.NormalizedSubject) ?? '' };
}

/** The tail RopOpenMessage and RopOpenEmbeddedMessage share: names flag, subject, recipient rows. */
function openResponse(w: BufferWriter, message: MessageState, budget: number): Buffer {
  const { prefix, normalized } = subjectParts(message.props);
  w.u8([...message.props.keys()].some((t) => propIdOf(t) >= 0x8000) ? 1 : 0);
  writeTypedString(w, prefix);
  writeTypedString(w, normalized);
  const columns = recipientColumns(message);
  const room = budget - w.length - 5 - columns.length * 4;
  if (room < 0) throw new NeedsMoreSpace(OPEN_MIN);
  const recipients = sortedRecipients(message);
  const rows = fittingRows(recipients, columns, room, 0, 255);
  // RecipientCount = all recipients; the client reads those that did not fit with RopReadRecipients (MS-OXCMSG 3.1.5.6).
  w.u16(Math.min(recipients.length, 0xffff)).u16(columns.length);
  for (const c of columns) w.u32(c);
  w.u8(rows.length);
  for (const rcpt of rows) writeRecipientRow(w, rcpt, columns);
  return w.toBuffer();
}

/** 10.11: appointment recipients carry PidTagRecipientFlags / …TrackStatus (organizer, responses) as columns. */
function recipientColumns(message: MessageState): readonly number[] {
  return message.recipients.some((r) => r.props.has(Tag.RecipientFlags)) ? APPOINTMENT_RECIPIENT_COLUMNS : [];
}

/** The recipients in RowId order (the order RopOpenMessage sends them and RopReadRecipients counts from). */
function sortedRecipients(message: MessageState): RecipientState[] {
  return [...message.recipients].sort((a, b) => a.rowId - b.rowId);
}

/** The leading recipients (at most `max`) whose rows (+ `extra` bytes each) fit into `room` bytes. */
function fittingRows(recipients: readonly RecipientState[], columns: readonly number[], room: number, extra: number, max: number): RecipientState[] {
  const rows: RecipientState[] = [];
  let used = 0;
  for (const rcpt of recipients.slice(0, max)) {
    const size = openRecipientRowSize(rcpt, columns.length) + extra;
    if (used + size > room) break;
    rows.push(rcpt);
    used += size;
  }
  return rows;
}

/** RecipientType, CodePageId, Reserved, RecipientRowSize, RecipientRow (OpenRecipientRow; ReadRecipientRow after its RowId). */
function writeRecipientRow(w: BufferWriter, rcpt: RecipientState, columns: readonly number[]): void {
  w.u8(rcpt.type).u16(0x04e4).u16(0);
  const sizeAt = w.length;
  w.u16(0);
  writeSmtpRecipientRow(w, rcpt.displayName, rcpt.email, columns, rcpt.props);
  w.patchU16(sizeAt, w.length - sizeAt - 2);
}

// ── RopReadRecipients ────────────────────────────────────────────────────────

interface ReadRecipientsReq { inputIndex: number; rowId: number }

/** ReadRecipientRow: RowId (4) before the OpenRecipientRow fields. */
const READ_ROW_EXTRA = 4;
/** RowCount is less than 0xFF (MS-OXCMSG 2.2.3.6.2). */
const MAX_READ_ROWS = 254;

/**
 * MS-OXCMSG 3.2.5.6: the recipients from the one with RowId on (in RowId order), as many as fit;
 * the columns are those RopOpenMessage announced. No recipient from there on: ecNotFound.
 */
export const ropReadRecipients = defineRop<ReadRecipientsReq>({
  id: RopId.ReadRecipients,
  name: 'RopReadRecipients',
  parse(r) {
    const inputIndex = r.u8();
    const rowId = r.u32();
    r.u16(); // Reserved
    return { inputIndex, rowId };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    await ensureContent(ctx.store, message, logon);
    const columns = recipientColumns(message);
    const from = sortedRecipients(message).filter((r) => r.rowId >= req.rowId);
    if (from.length === 0) throw new RopError(Ec.NotFound, 'no recipient from this row on');
    const w = okResponse(RopId.ReadRecipients, req.inputIndex);
    const rows = fittingRows(from, columns, ctx.budget - w.length - 1, READ_ROW_EXTRA, MAX_READ_ROWS);
    // never an empty answer while rows remain: the client would ask again for ever
    if (rows.length === 0) throw new NeedsMoreSpace(w.length + 1 + READ_ROW_EXTRA + openRecipientRowSize(from[0]!, columns.length));
    w.u8(rows.length);
    for (const rcpt of rows) {
      w.u32(rcpt.rowId);
      writeRecipientRow(w, rcpt, columns);
    }
    return w.toBuffer();
  },
});

// ── RopCreateMessage ─────────────────────────────────────────────────────────

interface CreateReq { inputIndex: number; outputIndex: number; folderId: bigint; associated: boolean }

export const ropCreateMessage = defineRop<CreateReq>({
  id: RopId.CreateMessage,
  name: 'RopCreateMessage',
  parse(r) {
    const inputIndex = r.u8();
    const outputIndex = r.u8();
    r.u16(); // CodePageId
    const folderId = r.u64();
    return { inputIndex, outputIndex, folderId, associated: r.u8() !== 0 };
  },
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon } = objectOf(ctx, req.inputIndex, 'logon', 'folder');
    assertWritable(logon);
    const folderCounter = counterOf(req.folderId);
    const node = folderNode(logon, folderCounter);
    // 10.11: folder-associated messages may live in any folder; appointments in a calendar of the own mailbox.
    // 10.14.0: the Delegate Information object in Freebusy Data (MS-OXODLGT 3.1.4.2).
    const calendar = req.associated ? undefined : node.calendar;
    const contacts = req.associated ? undefined : node.contacts; // 10.16.0: a new contact
    if (!req.associated && !node.record && node.special !== 'outbox' && node.special !== 'freebusy' && !calendar && !contacts) {
      throw new RopError(Ec.AccessDenied, 'messages cannot be created here');
    }
    if (calendar) assertCalendarWritable(logon, calendar);
    const counter = ctx.session.nextDraftCounter();
    // 10.16.0: mail (a mail folder or the Outbox) gets its Message-ID, search and change key at once (objects/props.ts)
    const messageId = !req.associated && !calendar && (!!node.record || node.special === 'outbox') ? newMessageId(logon.mailbox.email) : undefined;
    const message: MessageState = {
      folderCounter, counter, summary: null, props: newMessageBag(logon, folderCounter, counter, ctx.now(), messageId),
      recipients: [], attachments: [], nextAttachNum: 0, readOnly: false, contentLoaded: true,
      submitted: false, associated: req.associated, imported: null, ...(messageId ? { messageId } : {}),
    };
    if (messageId) {
      // only a Message-ID this logon assigned is ever sent, and once (ropSubmitMessage); the oldest are forgotten
      const ids = (logon.messageIds ??= new Set());
      ids.add(messageId);
      if (ids.size > MAX_ASSIGNED_IDS) ids.delete(ids.values().next().value!);
    }
    if (req.associated) {
      message.props.set(Tag.Associated, true);
      message.props.set(Tag.MessageFlags, MessageFlag.Read | MessageFlag.Associated);
    }
    if (calendar) {
      message.props.set(Tag.MessageClass, 'IPM.Appointment');
      message.props.set(Tag.MessageFlags, MessageFlag.Read);
      message.appointment = { calendarId: calendar.id, record: null, base: null };
    }
    if (contacts) startContact(logon, contacts, message);
    putObject(ctx, req.outputIndex, { kind: 'message', logon, message });
    return okResponse(RopId.CreateMessage, req.outputIndex).u8(0).toBuffer();
  },
});

// ── RopSaveChangesMessage ────────────────────────────────────────────────────

interface SaveReq { responseIndex: number; inputIndex: number; saveFlags: number }

/** 10.11: the import an appointment / FAI message came from (RopSynchronizationImportMessageChange), else null. */
export function objectImportOf(message: MessageState): Extract<ImportTarget, { kind: 'object' }> | null {
  return message.imported?.kind === 'object' ? message.imported : null;
}

/**
 * 10.11: after an imported appointment / FAI message was saved: its change number goes into
 * the collector's state (unless its client ID was replaced: the next download sends the
 * server copy), and a second save changes the same object.
 */
export function importSaved(logon: LogonState, message: MessageState, imp: Extract<ImportTarget, { kind: 'object' }>, cn: bigint, replaced: boolean): void {
  if (!replaced) recordChange(imp.uploadState, logon.guids, cn, message.associated ? 'fai' : 'seen');
  message.imported = { ...imp, clientId: null };
}

/**
 * 10.14.1: what the server assigns when it stores a message — IDs, keys, version, times and
 * size (MS-OXCMSG 3.2.5.3; PidTagSourceKey, PidTagChangeKey and PidTagPredecessorChangeList:
 * MS-OXCFXICS 2.2.1.2). The open Message object has them from the save on, as a later
 * RopOpenMessage or a table row has; a client reads them right after RopSaveChangesMessage.
 */
const ASSIGNED_ON_SAVE = [
  Tag.Mid, Tag.InstID, Tag.InstanceNum, Tag.RowType, Tag.FolderId, Tag.ParentFolderId, Tag.EntryId, Tag.ParentEntryId,
  Tag.RecordKey, Tag.InstanceKey, Tag.SearchKey, Tag.SourceKey, Tag.ParentSourceKey, Tag.ChangeKey, Tag.PredecessorChangeList,
  Tag.ChangeNumber, Tag.CreationTime, Tag.LastModificationTime, Tag.MessageSize,
];

export function adoptStored(message: MessageState, stored: PropertyBag): void {
  for (const t of ASSIGNED_ON_SAVE) {
    const v = stored.get(t);
    if (v !== undefined && !isPropError(v)) setProperty(message.props, t, v);
  }
}

/** 10.14.0: a normal message of Freebusy Data (the Delegate Information object), kept as a property bag like FAI. */
export function isFreebusyItem(logon: LogonState, message: MessageState): boolean {
  return !message.associated && logon.view.get(message.folderCounter)?.special === 'freebusy';
}

/**
 * 10.11: stores a folder-associated message (its properties only; objects/associated.ts);
 * 10.14.0: also a normal message of Freebusy Data, under FREEBUSY_ITEMS_KEY.
 */
async function persistAssociated(store: MailStore, logon: LogonState, message: MessageState): Promise<void> {
  const props = encodeAssociated(message.props, logon.named);
  if (props.length > MAX_ASSOCIATED_BYTES) throw new RopError(Ec.QuotaExceeded, `associated message over ${MAX_ASSOCIATED_BYTES} bytes`);
  const imp = objectImportOf(message);
  const mailboxId = logon.mailbox.mailboxId;
  // A stored FAI message has its ID from the client range; a new one still has its session counter,
  // an imported new one keeps the client's ID when it may.
  let stored = isLocalReplicaId(message.counter) ? message.counter : null;
  const keep = stored === null && imp?.clientId != null && await keepableClientId(store, mailboxId, imp.clientId);
  if (keep) stored = imp!.clientId;
  const key = message.associated ? message.folderCounter : FREEBUSY_ITEMS_KEY;
  const saved = await store.saveAssociated(logon.mailbox, key, stored, props, { keepCounter: keep, pcl: imp?.pcl ?? null });
  if (saved === 'folder-full') throw new RopError(Ec.QuotaExceeded, `more than ${MAX_ASSOCIATED_PER_FOLDER} associated messages in the folder`);
  const replaced = stored === null && imp?.clientId != null;
  if (replaced && isLocalReplicaId(imp.clientId!)) await store.addReplacedLocalIds(mailboxId, [imp.clientId!]);
  if (imp) importSaved(logon, message, imp, saved.changeNumber, replaced);
  message.counter = saved.counter;
  adoptStored(message, associatedBag(logon.guids, logon.named, saved, message.associated ? undefined : message.folderCounter));
}

async function persistDraft(store: MailStore, logon: LogonState, message: MessageState): Promise<void> {
  if (message.associated || isFreebusyItem(logon, message)) return persistAssociated(store, logon, message);
  const node = folderNode(logon, message.folderCounter);
  // 10.16.0: a message saved in the Outbox is committed (MS-OXCMSG 3.2.5.3) as a Drafts row the Outbox shows (outboxRows)
  // (mail only: meeting messages and reports keep the session path, as before 10.16.0)
  const outbox = !node.record && node.special === 'outbox';
  const mail = /^ipm\.note(\.|$)/i.test(stringProp(message.props, Tag.MessageClass) ?? '');
  const folder = outbox ? (mail ? logon.view.role('drafts')?.record : undefined) : node.record;
  if (!folder || !isDraft(message)) return outbox ? outboxSaved(logon, message) : undefined;
  const composed = await composeMessage(store, message);
  const previous = message.summary;
  const saved = await store.saveDraft(logon.mailbox, folder.id, composed, previous).catch((err: unknown) => {
    if (outbox && err instanceof MailboxFullError) return null; // a full mailbox can still send it, as before 10.16.0
    throw err instanceof MailboxFullError ? new RopError(Ec.QuotaExceeded, err.message) : err;
  });
  if (!saved) return outboxSaved(logon, message);
  // A draft the client created in cached mode keeps the ID it assigned.
  message.summary = previous?.clientId != null ? await keepMessageId(store, logon, previous, saved, null) : saved;
  if (outbox) {
    logon.outbox ??= new Set();
    logon.outbox.delete(message.counter);
    logon.outbox.add(messageCounter(message.summary));
  }
  message.counter = messageCounter(message.summary);
  adoptStored(message, messageSummaryBag(logon, message.folderCounter, message.summary));
}

/**
 * 10.16.0: an Outbox message that is not written (not mail, no Drafts folder, mailbox full) stays in
 * the session until it is sent; from the save on it has the identity of a saved message
 * (MS-OXCMSG 3.2.5.3), from its folder and session counter, but cannot be opened again.
 */
function outboxSaved(logon: LogonState, message: MessageState): void {
  const { guids } = logon;
  const entryId = messageEntryId(guids, message.folderCounter, message.counter);
  const identity: PropertyBag = new Map();
  identity.set(Tag.InstID, makeId(message.counter));
  identity.set(Tag.EntryId, entryId);
  identity.set(Tag.RecordKey, entryId);
  identity.set(Tag.SourceKey, sourceKey(guids, message.counter));
  identity.set(Tag.ParentSourceKey, sourceKey(guids, message.folderCounter));
  adoptStored(message, identity);
}

/** MailStore calendar write failures. */
const EVENT_WRITE_ERRORS = { 'not-found': Ec.NotFound, invalid: Ec.InvalidParameter, 'uid-clash': Ec.CollidingNames } as const;

/**
 * 10.11: writes an appointment into its calendar event: a new one is created, a stored
 * one gets only what the client changed since it was served (patched, never rebuilt),
 * plus the property bag of what iCalendar cannot hold.
 */
async function persistAppointment(ctx: RopContext, logon: LogonState, message: MessageState): Promise<void> {
  const a = message.appointment!;
  // 10.12: the calendar's access now (a share or delegation may have changed since the message was opened)
  const calendar = (await refreshView(ctx.store, logon)).ofCalendar(a.calendarId)?.calendar;
  assertCalendarWritable(logon, calendar);
  assertEventWritable(a.record);
  // a shared calendar's events belong to its owner: own response and default organizer are the owner's (as read: record.owner)
  const author = calendar.sharedBy ? { ...logon, mailbox: { ...logon.mailbox, email: calendar.sharedBy.email, displayName: calendar.sharedBy.displayName } } : logon;
  const now = ctx.now();
  const foreign = !ownsCategories(logon, calendar.sharedBy);
  if (foreign) takeKeywords(logon, message.props);
  const bagFor = (record: CalendarEventRecord, counter: bigint): Buffer | null => {
    const computed = appointmentOf(logon, message.folderCounter, counter, { ...record, mapiProps: null }, now, false);
    // the owner's from before 12.8.0 stay
    const props: PropertyBag = foreign && record.mapiProps ? new Map([...message.props, ...takeKeywords(logon, decodeAssociated(record.mapiProps, logon.named))]) : message.props;
    return computed ? appointmentBag(logon, props, computed.props) : null;
  };
  const imp = objectImportOf(message);
  const pcl = imp?.pcl ?? null;
  let id: string;
  let replaced = false;
  try {
    if (!a.record) {
      const icalData = newAppointment(author, message, now);
      const draft = { id: '', calendarId: a.calendarId, icalData, createdAt: now, updatedAt: now, mapiProps: null, changeNumber: 0n, pcl: null };
      const result = await ctx.store.createCalendarEvent(logon.mailbox, a.calendarId, icalData, bagFor(draft, message.counter), pcl);
      if (!result.ok) throw new RopError(EVENT_WRITE_ERRORS[result.reason], `appointment not created: ${result.reason}`);
      id = result.id;
      // an imported new appointment keeps the client's ID when it may (MapiObject)
      if (imp?.clientId != null) replaced = !(await adoptEventId(ctx.store, logon, calendar, id, imp.clientId));
    } else {
      const current = (await ctx.store.calendarEvents(logon.mailbox, [a.record.id]))[0];
      if (!current) throw new RopError(Ec.NotFound, 'the appointment was deleted');
      // a cached-mode import carries the whole message; an online save only what the client set
      const icalData = patchedAppointment(author, a.base ?? snapshotOf(message), message, current.icalData, now, imp !== null);
      const bag = bagFor({ ...current, icalData: icalData ?? current.icalData }, message.counter);
      const sameBag = bag === null ? current.mapiProps === null : current.mapiProps?.equals(bag) === true;
      if (icalData !== null || !sameBag) {
        const result = await ctx.store.updateCalendarEvent(logon.mailbox, current.id, icalData, bag, pcl);
        if (!result.ok) throw new RopError(EVENT_WRITE_ERRORS[result.reason], `appointment not saved: ${result.reason}`);
      }
      id = current.id;
    }
  } catch (err) {
    if (err instanceof AppointmentWriteError) throw new RopError(err.unsupported ? Ec.NotSupported : Ec.InvalidParameter, err.message);
    throw err;
  }
  const record = (await ctx.store.calendarEvents(logon.mailbox, [id]))[0];
  const counter = await eventCounter(ctx.store, logon, id);
  if (!record || counter === null) throw new RopError(Ec.GeneralFailure, 'saved appointment not visible');
  if (imp) importSaved(logon, message, imp, record.changeNumber, replaced);
  message.counter = counter;
  setProperty(message.props, Tag.Mid, makeId(counter));
  const stored = appointmentOf(logon, message.folderCounter, counter, record, now);
  if (stored) {
    adoptStored(message, stored.props);
    // and what the stored appointment has beyond what the client set (read state, an empty body …)
    // but not the computed values a client may own (reminder times): a later save would store them as the client's
    const have = new Set([...[...message.props.keys()].map(propIdOf), ...clientOwnedTags(logon.named, false)]);
    for (const [t, v] of stored.props) if (!have.has(propIdOf(t))) message.props.set(t, v);
  }
  a.record = record;
  a.base = snapshotOf(message);
}

/** 10.11: RopSaveChangesMessage on an embedded message: its attachment holds it from now on (MS-OXCMSG 3.2.5.16). */
function commitEmbedded(message: MessageState): void {
  const attachment = message.embeddedIn!;
  const copy = snapshotOf(message);
  attachment.embedded = { ...message, props: copy.props, recipients: copy.recipients, attachments: copy.attachments };
  // 10.11.2: changed — the octets it was read from no longer describe it (objects/embedded.ts)
  attachment.record = null;
  attachment.data = null;
}

export const ropSaveChangesMessage = defineRop<SaveReq>({
  id: RopId.SaveChangesMessage,
  name: 'RopSaveChangesMessage',
  parse: (r) => ({ responseIndex: r.u8(), inputIndex: r.u8(), saveFlags: r.u8() }),
  responseIndex: (req) => req.responseIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    if (message.readOnly || message.submitted) throw new RopError(Ec.AccessDenied, 'message is read-only');
    assertWritable(logon);
    const upload = blockingUpload(ctx.session.objects.all(), message);
    if (upload) throw upload;
    if (message.embeddedIn) {
      commitEmbedded(message);
      return okResponse(RopId.SaveChangesMessage, req.responseIndex).u8(req.inputIndex).u64(makeId(message.counter)).toBuffer();
    }
    await refreshView(ctx.store, logon);
    // a dropped import (conflict, object gone) writes nothing; appointments and FAI messages have their own writers
    if (message.imported?.kind === 'dropped') { /* the server version stays */ }
    else if (message.associated || isFreebusyItem(logon, message)) await persistAssociated(ctx.store, logon, message);
    else if (message.appointment) await persistAppointment(ctx, logon, message);
    else if (message.contact) await persistContact(ctx, logon, message);
    else if (message.imported) await saveImported(ctx.store, logon, message);
    else await persistDraft(ctx.store, logon, message);
    return okResponse(RopId.SaveChangesMessage, req.responseIndex).u8(req.inputIndex).u64(makeId(message.counter)).toBuffer();
  },
});

// ── RopModifyRecipients ──────────────────────────────────────────────────────

interface ModifyRow { rowId: number; type: number; row: ParsedRecipientRow | null }
interface ModifyReq { inputIndex: number; rows: ModifyRow[] }

function recipientRowBytes(row: ParsedRecipientRow): number {
  let n = 64 + valueBytes(row.displayName ?? '') + valueBytes(row.emailAddress ?? '') + valueBytes(row.x500Dn ?? '');
  for (const v of row.props.values()) n += valueBytes(v);
  return n;
}

export const ropModifyRecipients = defineRop<ModifyReq>({
  id: RopId.ModifyRecipients,
  name: 'RopModifyRecipients',
  parse(r: BufferReader) {
    const inputIndex = r.u8();
    const columns: number[] = [];
    const nCols = r.u16();
    for (let i = 0; i < nCols; i++) columns.push(r.u32());
    const nRows = r.u16();
    const rows: ModifyRow[] = [];
    for (let i = 0; i < nRows; i++) {
      const rowId = r.u32();
      const type = r.u8() & 0x0f;
      const size = r.u16();
      rows.push({ rowId, type, row: size > 0 ? readRecipientRow(r.slice(size), columns) : null });
    }
    return { inputIndex, rows };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    assertWritable(logon);
    if (message.readOnly || message.submitted) throw new RopError(Ec.AccessDenied, 'message is read-only');
    // Rows are replaced by RowId; a row without data removes the recipient.
    const kept = new Map(message.recipients.map((r) => [r.rowId, r]));
    const changed = new Map<number, ModifyRow & { row: ParsedRecipientRow }>();
    for (const m of req.rows) {
      kept.delete(m.rowId);
      changed.delete(m.rowId);
      if (m.row) changed.set(m.rowId, { ...m, row: m.row });
    }
    assertMemory(ctx, [...changed.values()].reduce((n, m) => n + recipientRowBytes(m.row), 0));
    for (const m of changed.values()) {
      const email = await recipientAddress(ctx.store, m.row);
      kept.set(m.rowId, {
        rowId: m.rowId, type: m.type, email: email ?? '', displayName: m.row.displayName ?? email ?? '', props: m.row.props,
      });
    }
    message.recipients = [...kept.values()].sort((a, b) => a.rowId - b.rowId);
    return okResponse(RopId.ModifyRecipients, req.inputIndex).toBuffer();
  },
});

// ── RopRemoveAllRecipients ───────────────────────────────────────────────────

/** MS-OXCROPS 2.2.6.4: InputHandleIndex, Reserved (4). Same write checks as RopModifyRecipients. */
export const ropRemoveAllRecipients = defineRop<{ inputIndex: number }>({
  id: RopId.RemoveAllRecipients,
  name: 'RopRemoveAllRecipients',
  parse(r: BufferReader) {
    const inputIndex = r.u8();
    r.u32(); // Reserved
    return { inputIndex };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    assertWritable(logon);
    if (message.readOnly || message.submitted) throw new RopError(Ec.AccessDenied, 'message is read-only');
    await ensureContent(ctx.store, message, logon); // a later content load must not bring the stored recipients back
    message.recipients = [];
    return okResponse(RopId.RemoveAllRecipients, req.inputIndex).toBuffer();
  },
});

/** SMTP address of a recipient row: PidTagSmtpAddress, an SMTP address, or a resolved X500 DN. */
export async function recipientAddress(store: MailStore, row: ParsedRecipientRow): Promise<string | null> {
  const smtp = stringProp(row.props, Tag.SmtpAddress);
  if (smtp) return smtp;
  if (row.addressType.toUpperCase() === 'SMTP' && row.emailAddress) return row.emailAddress;
  const propType = stringProp(row.props, Tag.AddressType);
  const propAddr = stringProp(row.props, Tag.EmailAddress);
  if (propType?.toUpperCase() === 'SMTP' && propAddr) return propAddr;
  const dn = row.x500Dn ?? (propType?.toUpperCase() === 'EX' ? propAddr ?? null : null);
  return dn ? store.resolveLegacyDn(dn) : null;
}

// ── RopSetMessageReadFlag ────────────────────────────────────────────────────

const CLEAR_READ_FLAG = 0x04;
const RECEIPT_ONLY_FLAGS = 0x10 | 0x20 | 0x40;

interface ReadFlagReq { responseIndex: number; inputIndex: number; readFlags: number }

export const ropSetMessageReadFlag = defineRop<ReadFlagReq>({
  id: RopId.SetMessageReadFlag,
  name: 'RopSetMessageReadFlag',
  // ClientData is only present for public-folder logons, which this server does not offer.
  parse: (r) => ({ responseIndex: r.u8(), inputIndex: r.u8(), readFlags: r.u8() }),
  responseIndex: (req) => req.responseIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    if ((req.readFlags & RECEIPT_ONLY_FLAGS) === 0) {
      const read = (req.readFlags & CLEAR_READ_FLAG) === 0;
      if (message.summary) {
        assertWritable(logon);
        await ctx.store.setRead(logon.mailbox, message.summary, read);
        const flags = message.summary.flags.filter((f) => f !== '\\Seen');
        message.summary = { ...message.summary, flags: read ? [...flags, '\\Seen'] : flags };
      }
      const current = lookupProperty(message.props, Tag.MessageFlags);
      const base = current.found && 'value' in current && typeof current.value === 'number' ? current.value : 0;
      message.props.set(Tag.MessageFlags, read ? base | MessageFlag.Read : base & ~MessageFlag.Read);
      message.props.set(Tag.Read, read);
    }
    return okResponse(RopId.SetMessageReadFlag, req.responseIndex).u8(0).toBuffer();
  },
});

// ── RopSubmitMessage ─────────────────────────────────────────────────────────

interface SubmitReq { inputIndex: number; submitFlags: number }

/** MS-OXOMSG, Receiving a RopSubmitMessage ROP Request (error codes). */
const SUBMIT_ERRORS = {
  'no-recipients': Ec.NoRecipients,
  'too-many-recipients': Ec.TooManyRecips,
  'too-large': Ec.MaxSubmissionExceeded,
  'sender-not-allowed': Ec.AccessDenied,
  'over-quota': Ec.QuotaExceeded,
  'read-only': Ec.AccessDenied,
  // 10.5: the hourly send rate (storage submission-rate.ts) is a submission quota
  'rate-limited': Ec.QuotaExceeded,
} as const;


export const ropSubmitMessage = defineRop<SubmitReq>({
  id: RopId.SubmitMessage,
  name: 'RopSubmitMessage',
  parse: (r) => ({ inputIndex: r.u8(), submitFlags: r.u8() }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    if (message.submitted) throw new RopError(Ec.AccessDenied, 'already submitted');
    await sendMessage(ctx, logon, message, true);
    return okResponse(RopId.SubmitMessage, req.inputIndex).toBuffer();
  },
});

/**
 * 10.16.3: RopTransportSend (MS-OXOMSG 2.2.5.4, 3.2.4.8, 3.3.5.7): a client that is its own spooler
 * (cached mode) creates the message in the transport folder (RopGetTransportFolder: the Outbox) and
 * has the server send it. The input handle is that Message object (MS-OXOMSG 4.6.5.1; 2.2.5.4.1 says
 * Logon object; a logon or folder handle → ecNotSupported). Same checks and send path as
 * RopSubmitMessage, but without a Sent Items copy: the client files its own (moved from its local
 * Outbox; MS-OXCFXICS 3.3.4.3.3.2.1.2 — the Outbox move is ecNotFound here, the client then uploads
 * the item as new). A refused send fails with the RopSubmitMessage error codes (the client reports
 * them in its own non-delivery report) instead of a server-generated one (3.3.5.7).
 */
export const ropTransportSend = defineRop<{ inputIndex: number }>({
  id: RopId.TransportSend,
  name: 'RopTransportSend',
  parse: (r) => ({ inputIndex: r.u8() }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    if (ropLog.isLevelEnabled('debug')) {
      // the object the client names (a refused kind shows here too) and the property tags of a message
      const obj = objectAt(ctx, req.inputIndex);
      const tags = obj.kind === 'message' ? [...obj.message.props.keys()].map((t) => describeTag(obj.logon.named, t)) : [];
      ropLog.debug({ object: describeObject(obj), tags }, 'RopTransportSend: input object');
    }
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    // the same message again (a resent request): sent once, the answer stays success
    if (!message.submitted) await sendMessage(ctx, logon, message, false);
    // NoPropertiesReturned 0x01: no PropertyValueCount / PropertyValues follow (MS-OXOMSG 2.2.5.4.2)
    return okResponse(RopId.TransportSend, req.inputIndex).u8(0x01).toBuffer();
  },
});

/**
 * The one MAPI send path (RopSubmitMessage, RopTransportSend): refusals before store.submit, nothing
 * after it may fail the ROP (the mail is queued). `sentCopy`: the server files the Sent Items copy
 * (unless PidTagDeleteAfterSubmit); else the client does.
 */
async function sendMessage(ctx: RopContext, logon: LogonState, message: MessageState, sentCopy: boolean): Promise<void> {
  const upload = blockingUpload(ctx.session.objects.all(), message);
  if (upload) throw upload;
  // 10.11: appointments are saved, not sent; meeting messages go as iMIP (own logon, request / cancellation / response only)
  if (message.appointment || message.embeddedIn) throw new RopError(Ec.NotSupported, 'appointments cannot be sent');
  const cls = stringProp(message.props, Tag.MessageClass) ?? '';
  const meeting = isMeetingClass(cls) ? meetingKindOf(cls) : null;
  if (isMeetingClass(cls) && (!meeting || logon.mailbox.kind !== 'own')) throw new RopError(Ec.NotSupported, 'this meeting message cannot be sent');
  if (message.associated || isFreebusyItem(logon, message)) throw new RopError(Ec.AccessDenied, 'folder associated information cannot be sent');
  if (message.readOnly || !isDraft(message)) throw new RopError(Ec.AccessDenied, 'only unsent messages can be submitted');
  if (message.recipients.length > MAX_RECIPIENTS) throw new RopError(Ec.TooManyRecips, `more than ${MAX_RECIPIENTS} recipients`);
  const composed = await composeMessage(ctx.store, message);
  // 10.16.0: a stored Message-ID this logon did not assign (a copy, another protocol's draft) or already sent: a new one
  const assigned = composed.messageId !== undefined && logon.messageIds?.has(composed.messageId) === true;
  if (!assigned) delete composed.messageId;
  const afterSubmit = meeting ? await prepareMeeting(ctx, logon, message, meeting, composed) : null;
  const deleteAfter = lookupProperty(message.props, Tag.DeleteAfterSubmit);
  const result = await ctx.store.submit(ctx.session.user, logon.mailbox, composed, {
    saveCopy: sentCopy && !(deleteAfter.found && 'value' in deleteAfter && deleteAfter.value === true),
    draft: message.summary,
  });
  if (!result.ok) throw new RopError(SUBMIT_ERRORS[result.reason], `submit refused: ${result.reason}`);
  message.submitted = true;
  logon.outbox?.delete(message.counter); // sent: its Drafts row is gone (store.submit)
  if (assigned) logon.messageIds!.delete(composed.messageId!);
  if (afterSubmit) await afterMeeting(afterSubmit);
}

// ── Attachments ──────────────────────────────────────────────────────────────

interface TableReq { inputIndex: number; outputIndex: number; tableFlags: number }

export const ropGetAttachmentTable = defineRop<TableReq>({
  id: RopId.GetAttachmentTable,
  name: 'RopGetAttachmentTable',
  parse: (r) => ({ inputIndex: r.u8(), outputIndex: r.u8(), tableFlags: r.u8() }),
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    await ensureContent(ctx.store, message, logon);
    const table: TableState = {
      source: { kind: 'attachments', message }, columns: [], sort: [], restriction: null, position: 0, rows: null, notify: false,
    };
    putObject(ctx, req.outputIndex, { kind: 'table', logon, table });
    return okResponse(RopId.GetAttachmentTable, req.outputIndex).toBuffer();
  },
});

interface OpenAttachmentReq { inputIndex: number; outputIndex: number; attachmentId: number }

export const ropOpenAttachment = defineRop<OpenAttachmentReq>({
  id: RopId.OpenAttachment,
  name: 'RopOpenAttachment',
  parse(r) {
    const inputIndex = r.u8();
    const outputIndex = r.u8();
    r.u8(); // OpenAttachmentFlags
    return { inputIndex, outputIndex, attachmentId: r.u32() };
  },
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    await ensureContent(ctx.store, message, logon);
    const attachment = message.attachments.find((a) => a.num === req.attachmentId);
    if (!attachment) throw new RopError(Ec.NotFound, 'attachment not found');
    putObject(ctx, req.outputIndex, { kind: 'attachment', logon, message, attachment });
    return okResponse(RopId.OpenAttachment, req.outputIndex).toBuffer();
  },
});

interface CreateAttachmentReq { inputIndex: number; outputIndex: number }

export const ropCreateAttachment = defineRop<CreateAttachmentReq>({
  id: RopId.CreateAttachment,
  name: 'RopCreateAttachment',
  parse: (r) => ({ inputIndex: r.u8(), outputIndex: r.u8() }),
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    assertWritable(logon);
    if (message.readOnly || message.submitted) throw new RopError(Ec.AccessDenied, 'message is read-only');
    await ensureContent(ctx.store, message, logon);
    if (message.attachments.length >= MAX_ATTACHMENTS) throw new RopError(Ec.MaxAttachmentExceeded, `more than ${MAX_ATTACHMENTS} attachments`);
    const attachment = newAttachment(message.nextAttachNum++);
    message.attachments.push(attachment);
    putObject(ctx, req.outputIndex, { kind: 'attachment', logon, message, attachment });
    return okResponse(RopId.CreateAttachment, req.outputIndex).u32(attachment.num).toBuffer();
  },
});

interface SaveAttachmentReq { responseIndex: number; inputIndex: number; saveFlags: number }

export const ropSaveChangesAttachment = defineRop<SaveAttachmentReq>({
  id: RopId.SaveChangesAttachment,
  name: 'RopSaveChangesAttachment',
  parse: (r) => ({ responseIndex: r.u8(), inputIndex: r.u8(), saveFlags: r.u8() }),
  responseIndex: (req) => req.responseIndex,
  async execute(ctx, req) {
    const { attachment } = objectOf(ctx, req.inputIndex, 'attachment');
    attachment.saved = true;
    return okResponse(RopId.SaveChangesAttachment, req.responseIndex).toBuffer();
  },
});

interface DeleteAttachmentReq { inputIndex: number; attachmentId: number }

/** 10.11: MS-OXCMSG 3.2.5.15 — gone from the message; the message's save makes it permanent. */
export const ropDeleteAttachment = defineRop<DeleteAttachmentReq>({
  id: RopId.DeleteAttachment,
  name: 'RopDeleteAttachment',
  parse: (r) => ({ inputIndex: r.u8(), attachmentId: r.u32() }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, message } = objectOf(ctx, req.inputIndex, 'message');
    assertWritable(logon);
    if (message.readOnly || message.submitted) throw new RopError(Ec.AccessDenied, 'message is read-only');
    await ensureContent(ctx.store, message, logon);
    const at = message.attachments.findIndex((a) => a.num === req.attachmentId);
    if (at < 0) throw new RopError(Ec.NotFound, 'attachment not found');
    message.attachments.splice(at, 1);
    return okResponse(RopId.DeleteAttachment, req.inputIndex).toBuffer();
  },
});

interface OpenEmbeddedReq { inputIndex: number; outputIndex: number; mode: number }

/** OpenModeFlags of RopOpenEmbeddedMessage (MS-OXCMSG 2.2.3.16.1). */
const EMBEDDED_READ_ONLY = 0x00;
const EMBEDDED_CREATE = 0x02;

/**
 * 10.11: the embedded message of an attachment — appointment exceptions have one; 10.11.2:
 * an attached message (afEmbeddedMessage) of a draft is read from its message/rfc822 octets
 * (objects/embedded.ts), and any writable message may create one (MS-OXCMSG 3.1.5.11), at most
 * MAX_EMBED_DEPTH deep. The client works on a copy that RopSaveChangesMessage commits to the
 * attachment (MS-OXCMSG 3.2.5.16). Each embedded message gets its own MID of the session.
 */
export const ropOpenEmbeddedMessage = defineRop<OpenEmbeddedReq>({
  id: RopId.OpenEmbeddedMessage,
  name: 'RopOpenEmbeddedMessage',
  parse(r) {
    const inputIndex = r.u8();
    const outputIndex = r.u8();
    r.u16(); // CodePageId
    return { inputIndex, outputIndex, mode: r.u8() };
  },
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon, message: parent, attachment } = objectOf(ctx, req.inputIndex, 'attachment');
    const writable = req.mode !== EMBEDDED_READ_ONLY && !parent.readOnly && !parent.submitted && !logon.mailbox.readOnly;
    const level = embedLevelOf(parent) + 1;
    if (!attachment.embedded) {
      const raw = isEmbeddedAttachment(attachment) ? await originalOf(ctx.store, attachment) : null;
      if (raw) {
        assertMemory(ctx, raw.length * 2); // bodies and parts decoded next to the octets
        attachment.embedded = await embeddedFromRaw(raw, attachment, level);
      } else {
        if (req.mode !== EMBEDDED_CREATE) throw new RopError(Ec.NotFound, 'no embedded message');
        if (!writable) throw new RopError(Ec.AccessDenied, 'message is read-only');
        if (level > MAX_EMBED_DEPTH) throw new RopError(Ec.TooComplex, 'embedded messages nested too deep');
        attachment.embedded = {
          folderCounter: 0n, counter: 0n, summary: null, props: new Map(), recipients: [], attachments: [], nextAttachNum: 0,
          readOnly: false, contentLoaded: true, submitted: false, associated: false, imported: null, embeddedIn: attachment, embedLevel: level,
        };
      }
    }
    const stored = attachment.embedded;
    if (stored.counter === 0n) stored.counter = ctx.session.nextDraftCounter();
    const copy = snapshotOf(stored);
    const message: MessageState = { ...stored, ...copy, readOnly: !writable, embeddedIn: attachment };
    putObject(ctx, req.outputIndex, { kind: 'message', logon, message });
    const w = okResponse(RopId.OpenEmbeddedMessage, req.outputIndex).u8(0).u64(makeId(message.counter));
    return openResponse(w, message, ctx.budget);
  },
});

export const messageRops: RopDef[] = [
  ropOpenMessage, ropCreateMessage, ropSaveChangesMessage, ropReadRecipients, ropModifyRecipients, ropRemoveAllRecipients, ropSetMessageReadFlag,
  ropSubmitMessage, ropTransportSend, ropGetAttachmentTable, ropOpenAttachment, ropCreateAttachment, ropSaveChangesAttachment, ropDeleteAttachment,
  ropOpenEmbeddedMessage,
];
