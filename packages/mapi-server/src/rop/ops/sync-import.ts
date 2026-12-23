/**
 * Incremental change synchronization — upload (MS-OXCFXICS 2.2.3.2.4,
 * MS-OXCROPS 2.2.13): RopSynchronizationOpenCollector and the imports
 * RopSynchronizationImportMessageChange / HierarchyChange / Deletes /
 * ReadStateChanges / MessageMove, plus RopGetLocalReplicaIds and
 * RopSetLocalReplicaMidsetDeleted. Every write goes through the MailStore
 * (message store, raw originals, folder helpers) like the online ROPs.
 *
 * Objects are named by source keys. Client-assigned IDs (3.3.5.2.1): an object
 * the client created keeps the ID it assigned when that ID comes from a range
 * RopGetLocalReplicaIds handed to this mailbox and no object has used it
 * (MapiObject, persistent) — so the object is reachable by that ID at once and
 * a later change updates it; a draft saved again keeps its ID. An ID that
 * cannot be kept is replaced by a server ID (the next download swaps the
 * client's copy). A stored message is never rewritten: an imported change of a
 * received message applies its read state; a changed draft replaces the draft.
 * 10.11: appointments (calendar folders) and folder associated information (FAI,
 * any folder) are written by their own writers (message.ts persistAppointment /
 * persistAssociated), keep client IDs the same way and are versioned by their
 * change numbers; calendar subfolders are created, renamed and deleted as
 * calendars (rop/ops/calendar.ts).
 * 10.16.0: so are contacts (Contacts folder, rop/ops/contacts.ts persistContact); they have no
 * read state, and a contact moved to Deleted Items is deleted.
 *
 * The collector's ICS state records the change number of every change written
 * (CnsetSeen; read states: CnsetRead; FAI messages: CnsetSeenFAI), so the client's next download does not
 * send its own changes back (3.2.5.9.4.3–3.2.5.9.4.6).
 *
 * Conflict detection on RopSynchronizationImportMessageChange (3.1.5.6.1) with
 * the uploaded PidTagPredecessorChangeList against the stored content version
 * (ics/keys contentPcl): the server version includes the client's → the
 * change is already known (IgnoreFailure); the client's includes the server's
 * → it is applied; neither → conflict: with FailOnConflict the ROP fails with
 * SyncConflict, otherwise the server version is kept and the client receives
 * it with the next download (CoreMail's resolution — no conflict resolve
 * message, docs/mapi.md). A change of a message that is gone (deleted, moved
 * away) is dropped.
 */
import { Ec, RopError, RopId } from '../codes.js';
import { assertWritable, defineRop, objectOf, okResponse, putObject, type RopContext, type RopDef } from '../context.js';
import type { BufferReader } from '../../wire/reader.js';
import { lookupProperty, stringProp } from '../../props/bag.js';
import { MessageFlag, Tag, propIdOf } from '../../props/tags.js';
import { readTaggedValue, type PropValue, type TaggedValue } from '../../props/values.js';
import {
  contentPcl, folderChangeNumber, globcntOfSourceKey, isLocalReplicaId, isServerMessageId, messageCounter, parsePcl, pclIncludes,
} from '../../ics/keys.js';
import { emptyState, type IcsState, type SyncKind } from '../../ics/state.js';
import { MAX_LOCAL_IDS_PER_REQUEST, MAX_LOCAL_IDS_PER_SESSION } from '../../store/local-ids.js';
import { composeMessage } from './compose.js';
import { folderNode, folderRecordId, keepFolderPointers, keepMessageId, refreshView } from './common.js';
import {
  assertCalendarWritable, calendarEventIds, calendarSubfolder, createCalendarFolder, deleteCalendarFolder, findCalendarItem, keepsClientIds, renameCalendarFolder,
} from './calendar.js';
import { restoreAppointment, trashAppointment } from './appointment-trash.js';
import { deleteFolderMessages } from './folder.js';
import { appointmentOf, snapshotOf } from '../../objects/appointment.js';
import { contactOf } from '../../objects/contact.js';
import { assertContactsWritable, findContact, moveContacts } from './contacts.js';
import { ropLog } from './debug.js';
import { FREEBUSY_ITEMS_KEY, type StoreGuids } from '../../ids.js';
import type { FolderNode } from '../../objects/mailbox-view.js';
import type { ImportTarget, LogonState, MessageState, SyncUpload } from '../../objects/state.js';
import { MailboxFullError, type CalendarRecord, type MailStore, type MapiObjectTarget, type MessageSummary } from '../../store/types.js';

const IMPORT_ASSOCIATED = 0x10;
const IMPORT_FAIL_ON_CONFLICT = 0x40;
const IMPORT_HIERARCHY = 0x01;
const SEEN = '\\Seen';
const DRAFT = '\\Draft';
/** Largest PidTagPredecessorChangeList kept (a PCL holds one XID per replica that changed the object). */
const MAX_PCL_BYTES = 4096;

function readValues(r: BufferReader): TaggedValue[] {
  const n = r.u16();
  const out: TaggedValue[] = [];
  for (let i = 0; i < n; i++) out.push(readTaggedValue(r));
  return out;
}

function valueOf(values: readonly TaggedValue[], tag: number): PropValue | undefined {
  return values.find((v) => propIdOf(v.tag) === propIdOf(tag))?.value;
}

function binaryOf(values: readonly TaggedValue[], tag: number): Buffer {
  const v = valueOf(values, tag);
  if (!Buffer.isBuffer(v)) throw new RopError(Ec.InvalidParameter, `0x${tag.toString(16)} missing`);
  return v;
}

/** The uploaded PCL (null: none or too large to keep). */
function uploadedPcl(values: readonly TaggedValue[]): Buffer | null {
  const v = valueOf(values, Tag.PredecessorChangeList);
  return Buffer.isBuffer(v) && v.length > 0 && v.length <= MAX_PCL_BYTES ? v : null;
}

/** The upload context at `index`, which must collect `kind` changes, on a writable mailbox. */
function collector(ctx: RopContext, index: number, kind: SyncKind): { logon: LogonState; sync: SyncUpload } {
  const obj = objectOf(ctx, index, 'syncUpload');
  if (obj.sync.kind !== kind) throw new RopError(Ec.InvalidParameter, `not a ${kind} collector`);
  assertWritable(obj.logon);
  return obj;
}

/** Records a written change number in the collector's state (3.2.5.9.4); `set` read: a read state, fai: a FAI message. */
export function recordChange(state: IcsState, guids: StoreGuids, cn: bigint, set: 'seen' | 'read' | 'fai' = 'seen'): void {
  ({ seen: state.cnsetSeen, read: state.cnsetRead, fai: state.cnsetSeenFai })[set].add(guids.replica, [cn]);
}

/**
 * A client ID a new object may keep: from a range RopGetLocalReplicaIds handed
 * to this mailbox (when the counter is known) and used by no object yet.
 */
export async function keepableClientId(store: MailStore, mailboxId: string, id: bigint): Promise<boolean> {
  if (!isLocalReplicaId(id)) return false;
  const below = await store.localIdsHandedOutBelow(mailboxId);
  if (below !== null && id >= below) return false;
  return (await store.clientIdOwner(mailboxId, id)) === null;
}

/** Binds a client ID to a new object when it may keep it, else remembers it as replaced; returns whether it was kept. */
export async function adoptOrReplace(store: MailStore, mailboxId: string, target: MapiObjectTarget, id: bigint | null): Promise<boolean> {
  if (id === null) return false;
  if (await keepableClientId(store, mailboxId, id)) {
    await store.bindMapiObject(mailboxId, target, { clientId: id });
    return true;
  }
  if (isLocalReplicaId(id)) await store.addReplacedLocalIds(mailboxId, [id]);
  return false;
}

/** 10.12: adoptOrReplace for an event: a calendar of another user's mailbox never keeps a client ID (calendar.ts keepsClientIds). */
export async function adoptEventId(store: MailStore, logon: LogonState, calendar: CalendarRecord, eventId: string, id: bigint | null): Promise<boolean> {
  if (keepsClientIds(calendar)) return adoptOrReplace(store, logon.mailbox.mailboxId, { calendarEventId: eventId }, id);
  if (id !== null && isLocalReplicaId(id)) await store.addReplacedLocalIds(logon.mailbox.mailboxId, [id]);
  return false;
}

// ── RopSynchronizationOpenCollector ──────────────────────────────────────────

interface OpenCollectorReq { inputIndex: number; outputIndex: number; contents: boolean }

export const ropOpenCollector = defineRop<OpenCollectorReq>({
  id: RopId.SynchronizationOpenCollector,
  name: 'RopSynchronizationOpenCollector',
  parse: (r) => ({ inputIndex: r.u8(), outputIndex: r.u8(), contents: r.u8() !== 0 }),
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon, counter } = objectOf(ctx, req.inputIndex, 'folder');
    const sync: SyncUpload = { kind: req.contents ? 'contents' : 'hierarchy', folderCounter: counter, state: emptyState(), stateUpload: null };
    putObject(ctx, req.outputIndex, { kind: 'syncUpload', logon, sync });
    return okResponse(RopId.SynchronizationOpenCollector, req.outputIndex).toBuffer();
  },
});

// ── RopSynchronizationImportMessageChange ────────────────────────────────────

interface ImportMessageReq { inputIndex: number; outputIndex: number; importFlag: number; values: TaggedValue[] }

/** The version decision of 3.1.5.6.1: the server has exactly this version ('same') or a successor ('known'), the client's is newer, or a conflict. */
export function compareVersions(guids: StoreGuids, stored: Pick<MessageSummary, 'createdModSeq' | 'pcl'>, uploaded: Buffer | null): 'same' | 'known' | 'newer' | 'conflict' {
  if (!uploaded) return 'newer'; // no PCL: nothing to compare, the change applies
  const client = parsePcl(uploaded);
  const server = contentPcl(guids, stored);
  const clientHasServer = pclIncludes(client, server);
  if (pclIncludes(server, client)) return clientHasServer ? 'same' : 'known';
  return clientHasServer ? 'newer' : 'conflict';
}

/**
 * Ignores an upload the server already has. The same version uploaded again (the answer to the
 * first upload was lost) is recorded in the collector's state like the first one: without its
 * change number the client gets its own item back with the next download. A successor is not
 * recorded, it is downloaded next.
 */
function ignoreKnown(verdict: ReturnType<typeof compareVersions>, sync: SyncUpload, guids: StoreGuids, cn: bigint, set: 'seen' | 'fai'): void {
  if (verdict !== 'same' && verdict !== 'known') return;
  if (verdict === 'same' && cn > 0n) recordChange(sync.state, guids, cn, set);
  ropLog.debug({ folder: sync.folderCounter.toString(), changeNumber: cn.toString(), verdict }, 'RopSynchronizationImportMessageChange: ignored');
  throw new RopError(Ec.SyncIgnore, 'the server has this change or a successor');
}

async function messageImportTarget(
  ctx: RopContext, logon: LogonState, sync: SyncUpload, folderId: string, req: ImportMessageReq,
): Promise<ImportTarget> {
  const id = globcntOfSourceKey(logon.guids, binaryOf(req.values, Tag.SourceKey));
  const pcl = uploadedPcl(req.values);
  const uploadState = sync.state;
  if (id === null) return { kind: 'new', folderId, clientId: null, replacedId: null, pcl, uploadState }; // a foreign source key
  const stored = (await ctx.store.findMessagesByCounters(folderId, [id])).get(id);
  if (stored) {
    const verdict = compareVersions(logon.guids, stored, pcl);
    ignoreKnown(verdict, sync, logon.guids, stored.createdModSeq, 'seen'); // a later flag change still downloads
    if (verdict === 'newer') return { kind: 'existing', summary: stored, pcl, uploadState };
    if (req.importFlag & IMPORT_FAIL_ON_CONFLICT) throw new RopError(Ec.SyncConflict, 'conflicting versions');
    return { kind: 'dropped' }; // conflict: the server version stays and is downloaded next
  }
  // Not in this folder: a server message or a kept client ID that is gone (deleted, moved away) — the deletion wins.
  if (isServerMessageId(id) || (await ctx.store.clientIdOwner(logon.mailbox.mailboxId, id)) !== null) return { kind: 'dropped' };
  return { kind: 'new', folderId, clientId: id, replacedId: null, pcl, uploadState };
}

export const ropImportMessageChange = defineRop<ImportMessageReq>({
  id: RopId.SynchronizationImportMessageChange,
  name: 'RopSynchronizationImportMessageChange',
  parse: (r) => ({ inputIndex: r.u8(), outputIndex: r.u8(), importFlag: r.u8(), values: readValues(r) }),
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon, sync } = collector(ctx, req.inputIndex, 'contents');
    // 10.16.3 (debug): the client's modification time next to the server clock (a skewed client clock shows here)
    if (ropLog.isLevelEnabled('debug')) {
      const modified = valueOf(req.values, Tag.LastModificationTime);
      ropLog.debug({
        folder: sync.folderCounter.toString(), clientModified: modified instanceof Date ? modified.toISOString() : null, serverNow: ctx.now().toISOString(),
      }, 'RopSynchronizationImportMessageChange: times');
    }
    await refreshView(ctx.store, logon);
    const node = folderNode(logon, sync.folderCounter);
    const associated = (req.importFlag & IMPORT_ASSOCIATED) !== 0;
    if (associated || node.calendar || node.contacts || node.special === 'freebusy') {
      putObject(ctx, req.outputIndex, { kind: 'message', logon, message: await objectImport(ctx, logon, sync, node, req, associated) });
      return okResponse(RopId.SynchronizationImportMessageChange, req.outputIndex).u64(0n).toBuffer();
    }
    const imported: ImportTarget = await messageImportTarget(ctx, logon, sync, folderRecordId(node), req);
    // The server object starts without client-settable properties (3.2.5.9.4.2).
    const message: MessageState = {
      folderCounter: sync.folderCounter, counter: ctx.session.nextDraftCounter(), summary: null, props: new Map(),
      recipients: [], attachments: [], nextAttachNum: 0, readOnly: false, contentLoaded: true, submitted: false,
      associated, imported,
    };
    putObject(ctx, req.outputIndex, { kind: 'message', logon, message });
    return okResponse(RopId.SynchronizationImportMessageChange, req.outputIndex).u64(0n).toBuffer();
  },
});

function messageFlags(message: MessageState): number | null {
  const r = lookupProperty(message.props, Tag.MessageFlags);
  return r.found && 'value' in r && typeof r.value === 'number' ? r.value : null;
}

function messageDate(message: MessageState): Date | null {
  for (const t of [Tag.ClientSubmitTime, Tag.MessageDeliveryTime]) {
    const r = lookupProperty(message.props, t);
    if (r.found && 'value' in r && r.value instanceof Date) return r.value;
  }
  return null;
}

const quotaError = (err: unknown): never => {
  throw err instanceof MailboxFullError ? new RopError(Ec.QuotaExceeded, err.message) : err;
};

/** A stored row and the change numbers written for it. */
interface Saved { row: MessageSummary; cns: bigint[] }

/** Drafts are stored read; one uploaded unread (Read flag clear) gets that read state afterwards. */
async function withDraftReadState(store: MailStore, logon: LogonState, row: MessageSummary, read: boolean): Promise<Saved> {
  const cn = read ? null : await store.setRead(logon.mailbox, row, false);
  if (cn === null) return { row, cns: [row.modSeq] };
  return { row: { ...row, flags: row.flags.filter((f) => f !== SEEN), modSeq: cn }, cns: [row.modSeq, cn] };
}

/** The upload's Unsent / Read flags (null: PidTagMessageFlags not set). */
function uploadedFlags(message: MessageState): { unsent: boolean; read: boolean } | null {
  const flags = messageFlags(message);
  return flags === null ? null : { unsent: (flags & MessageFlag.Unsent) !== 0, read: (flags & MessageFlag.Read) !== 0 };
}

/** Applies an imported change of a stored message. */
async function saveExisting(store: MailStore, logon: LogonState, message: MessageState, s: MessageSummary, pcl: Buffer | null): Promise<Saved> {
  const mailboxId = logon.mailbox.mailboxId;
  const flags = uploadedFlags(message);
  if (s.flags.includes(DRAFT) && flags?.unsent) {
    const saved = await store.saveDraft(logon.mailbox, s.folderId, await composeMessage(store, message), s).catch(quotaError);
    return withDraftReadState(store, logon, await keepMessageId(store, logon, s, saved, pcl), flags.read);
  }
  const cn = flags && s.flags.includes(SEEN) !== flags.read ? await store.setRead(logon.mailbox, s, flags.read) : null;
  if (pcl) await store.bindMapiObject(mailboxId, { messageId: s.id }, { pcl }); // the client's version is the stored one now
  return { row: { ...s, pcl: pcl ?? s.pcl }, cns: cn === null ? [] : [cn] };
}

/** Stores a message the client created (no change numbers to record when its ID could not be kept). */
async function saveNew(store: MailStore, logon: LogonState, message: MessageState, target: Extract<ImportTarget, { kind: 'new' }>): Promise<Saved> {
  const flags = uploadedFlags(message);
  const read = flags?.read ?? false;
  const composed = await composeMessage(store, message);
  const saved = flags?.unsent
    ? await store.saveDraft(logon.mailbox, target.folderId, composed, null).catch(quotaError)
    : await store.importMessage(logon.mailbox, target.folderId, composed, { read, date: messageDate(message) }).catch(quotaError);
  const mailboxId = logon.mailbox.mailboxId;
  const kept = await adoptOrReplace(store, mailboxId, { messageId: saved.id }, target.clientId);
  if (target.pcl) await store.bindMapiObject(mailboxId, { messageId: saved.id }, { pcl: target.pcl });
  const row = { ...saved, clientId: kept ? target.clientId : null, pcl: target.pcl };
  const done = flags?.unsent ? await withDraftReadState(store, logon, row, read) : { row, cns: [row.modSeq] };
  // A replaced ID is not recorded: the next download sends the server copy that replaces the client's.
  return kept ? done : { row: done.row, cns: [] };
}

/** RopSaveChangesMessage of a message created by RopSynchronizationImportMessageChange. */
export async function saveImported(store: MailStore, logon: LogonState, message: MessageState): Promise<void> {
  const target = message.imported;
  if (!target || message.associated || target.kind === 'dropped' || target.kind === 'object') return;
  const saved = target.kind === 'existing'
    ? await saveExisting(store, logon, message, target.summary, target.pcl)
    : await saveNew(store, logon, message, target);
  for (const cn of saved.cns) recordChange(target.uploadState, logon.guids, cn);
  message.summary = saved.row;
  message.counter = messageCounter(saved.row);
  // A second save of the same object changes the stored message, never adds another one.
  message.imported = { kind: 'existing', summary: saved.row, pcl: saved.row.pcl, uploadState: target.uploadState };
}

/**
 * 10.11: the new server object of an imported appointment (calendar folder) or FAI message:
 * the version decision against the stored one's change number and PCL; a new object keeps
 * the client's ID when it may (decided when it is saved). The object starts empty.
 */
async function objectImport(ctx: RopContext, logon: LogonState, sync: SyncUpload, node: FolderNode, req: ImportMessageReq, associated: boolean): Promise<MessageState> {
  const id = globcntOfSourceKey(logon.guids, binaryOf(req.values, Tag.SourceKey));
  const pcl = uploadedPcl(req.values);
  const message: MessageState = {
    folderCounter: node.counter, counter: ctx.session.nextDraftCounter(), summary: null, props: new Map(),
    recipients: [], attachments: [], nextAttachNum: 0, readOnly: false, contentLoaded: true, submitted: false,
    associated, imported: { kind: 'object', clientId: null, pcl, uploadState: sync.state },
  };
  // 10.14.0: a normal message of Freebusy Data is kept like a FAI message (ids.ts FREEBUSY_ITEMS_KEY)
  const bagKey = associated ? node.counter : node.special === 'freebusy' ? FREEBUSY_ITEMS_KEY : null;
  // 10.16.0: a contact of the Contacts folder (rop/ops/contacts.ts persistContact)
  if (bagKey === null && node.contacts) {
    assertContactsWritable(logon, node.contacts);
    message.contact = { id: null, base: null };
  } else if (bagKey === null) {
    assertCalendarWritable(logon, node.calendar);
    message.appointment = { calendarId: node.calendar!.id, record: null, base: null };
  }
  if (id === null) return message; // a foreign source key: a new object with a server ID
  let stored: { changeNumber: bigint; pcl: Buffer | null } | null = null;
  if (bagKey !== null) {
    stored = (await ctx.store.listAssociated(logon.mailbox.mailboxId, bagKey)).find((r) => r.counter === id) ?? null;
  } else if (message.contact) {
    const record = await findContact(ctx.store, logon, id);
    // the client's change applies to the contact as the server has it now
    if (record) message.contact = { id: record.id, base: contactOf(logon, node.counter, id, record) };
    stored = record;
  } else {
    const record = await findCalendarItem(ctx.store, logon, node.calendar!.id, id);
    // the client's change applies to the appointment as the server has it now
    const served = record ? appointmentOf(logon, node.counter, id, record, ctx.now()) : null;
    if (record && served) message.appointment = { calendarId: record.calendarId, record, base: snapshotOf(served) };
    stored = served ? record : null;
  }
  if (stored) {
    const verdict = compareVersions(logon.guids, { createdModSeq: stored.changeNumber, pcl: stored.pcl }, pcl);
    ignoreKnown(verdict, sync, logon.guids, stored.changeNumber, associated ? 'fai' : 'seen');
    if (verdict === 'conflict') {
      if (req.importFlag & IMPORT_FAIL_ON_CONFLICT) throw new RopError(Ec.SyncConflict, 'conflicting versions');
      message.imported = { kind: 'dropped' };
    }
    message.counter = id;
    return message;
  }
  // Not here: a server object or a kept client ID that is gone (deleted, moved away) — the deletion wins.
  if (!isLocalReplicaId(id) || (await ctx.store.clientIdOwner(logon.mailbox.mailboxId, id)) !== null) message.imported = { kind: 'dropped' };
  else message.imported = { kind: 'object', clientId: id, pcl, uploadState: sync.state };
  return message;
}

// ── RopSynchronizationImportHierarchyChange ──────────────────────────────────

interface ImportHierarchyReq { inputIndex: number; hierarchy: TaggedValue[]; values: TaggedValue[] }

/** The parent named by PidTagParentSourceKey (empty: the folder the collector was opened on). */
function parentOf(logon: LogonState, sync: SyncUpload, key: Buffer): FolderNode {
  if (key.length === 0) return folderNode(logon, sync.folderCounter);
  const gc = globcntOfSourceKey(logon.guids, key);
  if (gc === null) throw new RopError(Ec.NotFound, 'unknown parent folder');
  return folderNode(logon, gc);
}

export const ropImportHierarchyChange = defineRop<ImportHierarchyReq>({
  id: RopId.SynchronizationImportHierarchyChange,
  name: 'RopSynchronizationImportHierarchyChange',
  parse: (r) => ({ inputIndex: r.u8(), hierarchy: readValues(r), values: readValues(r) }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, sync } = collector(ctx, req.inputIndex, 'hierarchy');
    const view = await refreshView(ctx.store, logon);
    const parent = parentOf(logon, sync, binaryOf(req.hierarchy, Tag.ParentSourceKey));
    const name = (stringProp(new Map(req.hierarchy.map((v) => [v.tag, v.value])), Tag.DisplayName) ?? '').trim();
    if (!name) throw new RopError(Ec.InvalidParameter, 'empty folder name');
    const gc = globcntOfSourceKey(logon.guids, binaryOf(req.hierarchy, Tag.SourceKey));
    const existing = gc !== null ? view.get(gc) : undefined;
    if (existing?.calendar || (parent.special === 'calendar' && parent.calendar)) {
      await importCalendarFolder(ctx, logon, sync, existing, parent, name, gc);
      return okResponse(RopId.SynchronizationImportHierarchyChange, req.inputIndex).u64(0n).toBuffer();
    }
    // An unchanged folder (also a special one outside the IPM subtree) is accepted as it is.
    const unchanged = existing !== undefined && existing.displayName === name && existing.parentCounter === parent.counter;
    // 10.14.0: a new folder named like one the server provides there (Freebusy Data below Root) takes its place (createFolder)
    const twin = !existing && view.children(parent.counter).some((c) => c.displayName.toLowerCase() === name.toLowerCase());
    if (!unchanged && !twin && !parent.record && parent.special !== 'ipmSubtree') {
      throw new RopError(Ec.AccessDenied, 'folders cannot be created or moved here');
    }
    let changed: string | null = null; // the folder row whose new state the client has
    if (existing) {
      await keepFolderPointers(ctx.store, logon, existing, req.values);
      await updateFolder(ctx.store, logon, existing, parent, name);
      changed = existing.record?.id ?? null;
    } else {
      changed = await createFolder(ctx.store, logon, view.children(parent.counter), parent, name, gc);
    }
    const after = await refreshView(ctx.store, logon);
    const node = changed !== null ? after.ofRecord(changed) : undefined;
    if (node) recordChange(sync.state, logon.guids, folderChangeNumber(node));
    return okResponse(RopId.SynchronizationImportHierarchyChange, req.inputIndex).u64(0n).toBuffer();
  },
});

/**
 * 10.11: a calendar folder change: a folder under Calendar is a calendar (created under the
 * client's ID when it may keep it, renamed); the Calendar folder itself stays as it is.
 * 10.17.1: an own calendar moved into Deleted Items (how a client deletes a folder) is deleted.
 */
async function importCalendarFolder(
  ctx: RopContext, logon: LogonState, sync: SyncUpload, existing: FolderNode | undefined, parent: FolderNode, name: string, gc: bigint | null,
): Promise<void> {
  const mailboxId = logon.mailbox.mailboxId;
  let calendarId: string | null = null; // the calendar whose new state the client has
  if (existing) {
    const unchanged = existing.displayName === name && existing.parentCounter === parent.counter;
    if (!unchanged && parent.role === 'trash' && calendarSubfolder(existing)) {
      // deleted with its events; no change is recorded, so the next download reports the folder deleted
      await ctx.store.addDeletedFolderIds(mailboxId, [existing.counter]).catch(() => undefined); // 10.18.0: RopOpenFolder placeholder, best effort
      await deleteCalendarFolder(ctx.store, logon, existing, true);
      await refreshView(ctx.store, logon);
      return;
    }
    if (!unchanged) {
      if (parent.special !== 'calendar' || !existing.calendar) throw new RopError(Ec.AccessDenied, 'calendar folders stay under Calendar');
      await renameCalendarFolder(ctx.store, logon, existing, name);
    }
    calendarId = existing.calendar?.id ?? null;
  } else if (logon.view.children(parent.counter).some((c) => c.displayName.toLowerCase() === name.toLowerCase())) {
    if (gc !== null && isLocalReplicaId(gc)) await replaceFolderId(ctx.store, mailboxId, gc);
  } else {
    const id = await createCalendarFolder(ctx.store, logon, name);
    if (await adoptOrReplace(ctx.store, mailboxId, { calendarId: id }, gc)) calendarId = id;
  }
  const node = calendarId !== null ? (await refreshView(ctx.store, logon)).ofCalendar(calendarId) : undefined;
  if (node) recordChange(sync.state, logon.guids, folderChangeNumber(node));
}

/**
 * A folder the client created: stored under the client's ID when it may keep
 * it; a folder of that name that exists already takes its place (the client's
 * ID is replaced). Returns the row of a folder that kept the client's ID.
 */
async function createFolder(store: MailStore, logon: LogonState, siblings: FolderNode[], parent: FolderNode, name: string, gc: bigint | null): Promise<string | null> {
  const mailboxId = logon.mailbox.mailboxId;
  if (siblings.some((c) => c.displayName.toLowerCase() === name.toLowerCase())) {
    if (gc !== null && isLocalReplicaId(gc)) await replaceFolderId(store, mailboxId, gc);
    return null;
  }
  const result = await store.createFolder(logon.mailbox, parent.record, name);
  if (result === 'invalid-name') throw new RopError(Ec.InvalidParameter, 'reserved folder name');
  if (result === 'exists') throw new RopError(Ec.CollidingNames, 'a folder with this name exists');
  return (await adoptOrReplace(store, mailboxId, { folderId: result.id }, gc)) ? result.id : null;
}

/** A new folder's client ID the server did not keep (a folder of that name exists); 10.18.0: RopOpenFolder opens it as a deleted placeholder. */
async function replaceFolderId(store: MailStore, mailboxId: string, gc: bigint): Promise<void> {
  await store.addReplacedLocalIds(mailboxId, [gc]);
  await store.addDeletedFolderIds(mailboxId, [gc]);
}

/** Rename / move of a stored folder; special and default folders keep their place and name. */
export async function updateFolder(store: MailStore, logon: LogonState, node: FolderNode, parent: FolderNode, name: string): Promise<void> {
  if (node.displayName === name && node.parentCounter === parent.counter) return;
  if (!node.record || node.role) throw new RopError(Ec.AccessDenied, 'this folder cannot be renamed or moved');
  const result = await store.renameFolder(logon.mailbox, node.record.id, parent.record, name);
  if (result === 'exists') throw new RopError(Ec.CollidingNames, 'a folder with this name exists');
  if (result === 'invalid-name') throw new RopError(Ec.InvalidParameter, 'invalid folder name or target');
  if (result === 'not-found') throw new RopError(Ec.NotFound);
}

// ── RopSynchronizationImportDeletes ──────────────────────────────────────────

interface ImportDeletesReq { inputIndex: number; flags: number; values: TaggedValue[] }

function sourceKeysOf(values: readonly TaggedValue[]): Buffer[] {
  const v = values[0]?.value;
  const keys = Array.isArray(v) ? v.filter((x): x is Buffer => Buffer.isBuffer(x)) : [];
  if (!Array.isArray(v) || keys.length !== v.length) throw new RopError(Ec.InvalidParameter, 'PtypMultipleBinary of source keys expected');
  return keys;
}

export const ropImportDeletes = defineRop<ImportDeletesReq>({
  id: RopId.SynchronizationImportDeletes,
  name: 'RopSynchronizationImportDeletes',
  parse: (r) => ({ inputIndex: r.u8(), flags: r.u8(), values: readValues(r) }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const hierarchy = (req.flags & IMPORT_HIERARCHY) !== 0;
    const { logon, sync } = collector(ctx, req.inputIndex, hierarchy ? 'hierarchy' : 'contents');
    const ids = sourceKeysOf(req.values).map((k) => globcntOfSourceKey(logon.guids, k)).filter((x): x is bigint => x !== null);
    if (hierarchy) {
      const view = await refreshView(ctx.store, logon);
      const nodes = ids.map((id) => view.get(id)).filter((n): n is FolderNode => n !== undefined);
      if (nodes.some((n) => !calendarSubfolder(n) && (!n.record || n.role))) throw new RopError(Ec.AccessDenied, 'this folder cannot be deleted');
      for (const n of nodes) {
        if (calendarSubfolder(n)) await deleteCalendarFolder(ctx.store, logon, n, true);
        else await ctx.store.deleteFolder(logon.mailbox, n.record!.id, true);
      }
      await refreshView(ctx.store, logon);
    } else {
      await refreshView(ctx.store, logon);
      // FAI messages, appointments or mail; those already gone are ignored (3.2.5.9.4.5).
      await deleteFolderMessages(ctx.store, logon, folderNode(logon, sync.folderCounter), ids);
    }
    return okResponse(RopId.SynchronizationImportDeletes, req.inputIndex).toBuffer();
  },
});

// ── RopSynchronizationImportReadStateChanges ─────────────────────────────────

interface ReadStateReq { inputIndex: number; states: Array<{ key: Buffer; read: boolean }> }

function readMessageReadStates(r: BufferReader): Array<{ key: Buffer; read: boolean }> {
  const out: Array<{ key: Buffer; read: boolean }> = [];
  while (!r.atEnd) out.push({ key: r.bytes(r.u16()), read: r.u8() !== 0 });
  return out;
}

export const ropImportReadStateChanges = defineRop<ReadStateReq>({
  id: RopId.SynchronizationImportReadStateChanges,
  name: 'RopSynchronizationImportReadStateChanges',
  parse(r) {
    const inputIndex = r.u8();
    return { inputIndex, states: readMessageReadStates(r.slice(r.u16())) };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, sync } = collector(ctx, req.inputIndex, 'contents');
    await refreshView(ctx.store, logon);
    const node = folderNode(logon, sync.folderCounter);
    // 10.11: appointments have no read state (a calendar download sends none): nothing to apply
    if (node.calendar || node.contacts) return okResponse(RopId.SynchronizationImportReadStateChanges, req.inputIndex).toBuffer();
    const folderId = folderRecordId(node);
    const wanted = new Map<bigint, boolean>();
    for (const s of req.states) {
      const gc = globcntOfSourceKey(logon.guids, s.key);
      if (gc !== null) wanted.set(gc, s.read); // other keys: not on the server, nothing to mark
    }
    const stored = await ctx.store.findMessagesByCounters(folderId, [...wanted.keys()]);
    for (const [gc, summary] of stored) {
      const read = wanted.get(gc)!;
      if (summary.flags.includes(SEEN) === read) continue;
      const cn = await ctx.store.setRead(logon.mailbox, summary, read);
      if (cn !== null) recordChange(sync.state, logon.guids, cn, 'read');
    }
    return okResponse(RopId.SynchronizationImportReadStateChanges, req.inputIndex).toBuffer();
  },
});

// ── RopSynchronizationImportMessageMove ──────────────────────────────────────

interface MoveReq { inputIndex: number; sourceFolder: Buffer; sourceMessage: Buffer; destinationMessage: Buffer }

export const ropImportMessageMove = defineRop<MoveReq>({
  id: RopId.SynchronizationImportMessageMove,
  name: 'RopSynchronizationImportMessageMove',
  parse(r) {
    const inputIndex = r.u8();
    const sourceFolder = r.bytes(r.u32());
    const sourceMessage = r.bytes(r.u32());
    r.bytes(r.u32()); // PredecessorChangeList
    const destinationMessage = r.bytes(r.u32());
    r.bytes(r.u32()); // ChangeNumber
    return { inputIndex, sourceFolder, sourceMessage, destinationMessage };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, sync } = collector(ctx, req.inputIndex, 'contents');
    await refreshView(ctx.store, logon);
    const targetNode = folderNode(logon, sync.folderCounter);
    const folder = globcntOfSourceKey(logon.guids, req.sourceFolder);
    const sourceNode = folder !== null ? logon.view.get(folder) : undefined;
    if (targetNode.contacts || sourceNode?.contacts) {
      // 10.16.0: a contact moved to Deleted Items is deleted (rop/ops/contacts.ts moveContacts)
      const id = globcntOfSourceKey(logon.guids, req.sourceMessage);
      if (!sourceNode?.contacts) {
        // moved back into Contacts: the client's copy of a deleted contact is not in Deleted Items either
        const there = sourceNode?.record && id !== null && (await ctx.store.findMessagesByCounters(sourceNode.record.id, [id])).has(id);
        if (!there) throw new RopError(Ec.NotFound, 'source message not found');
      }
      if (id === null || (await moveContacts(ctx.store, logon, sourceNode, targetNode, [id], false)) === 0) throw new RopError(Ec.NotFound, 'source contact not found');
      // nothing takes the destination ID: known as replaced, the next download of Deleted Items removes the client's copy
      const destination = globcntOfSourceKey(logon.guids, req.destinationMessage);
      if (destination !== null && isLocalReplicaId(destination)) await ctx.store.addReplacedLocalIds(logon.mailbox.mailboxId, [destination]);
      return okResponse(RopId.SynchronizationImportMessageMove, req.inputIndex).u64(0n).toBuffer();
    }
    if (targetNode.calendar || sourceNode?.calendar) {
      await importAppointmentMove(ctx, logon, sync, sourceNode, targetNode, req);
      return okResponse(RopId.SynchronizationImportMessageMove, req.inputIndex).u64(0n).toBuffer();
    }
    const targetId = folderRecordId(targetNode);
    const sourceId = sourceNode?.record?.id;
    const id = globcntOfSourceKey(logon.guids, req.sourceMessage);
    const source = sourceId && id !== null ? (await ctx.store.findMessagesByCounters(sourceId, [id])).get(id) : undefined;
    if (!sourceId || !source) throw new RopError(Ec.NotFound, 'source message not found');
    const moved = await ctx.store.moveOrCopy(
      { mailbox: logon.mailbox, folderId: sourceId }, { mailbox: logon.mailbox, folderId: targetId }, [source.uid], false,
    );
    if (moved === 0) throw new RopError(Ec.NotFound, 'source message not found');
    // A move keeps the row: it takes the destination ID the client assigned.
    const destination = globcntOfSourceKey(logon.guids, req.destinationMessage);
    const kept = await adoptOrReplace(ctx.store, logon.mailbox.mailboxId, { messageId: source.id }, destination);
    const after = kept ? await ctx.store.messageByRowId(source.id) : null;
    if (after) recordChange(sync.state, logon.guids, after.modSeq);
    return okResponse(RopId.SynchronizationImportMessageMove, req.inputIndex).u64(0n).toBuffer();
  },
});

/**
 * 10.11: a move with a calendar on either side, as online mode (folder.ts moveAppointments) does
 * it: an appointment moved into the collector's calendar from another calendar takes the client's
 * destination ID. 10.12: one moved to Deleted Items becomes a deleted appointment there (the
 * message takes the destination ID, objects/deleted-appointment.ts); a deleted appointment moved
 * into a calendar becomes an event again. Other mail into a calendar or appointments into another
 * mail folder: ecNotSupported.
 */
async function importAppointmentMove(ctx: RopContext, logon: LogonState, sync: SyncUpload, source: FolderNode | undefined, target: FolderNode, req: MoveReq): Promise<void> {
  const id = globcntOfSourceKey(logon.guids, req.sourceMessage);
  const destination = globcntOfSourceKey(logon.guids, req.destinationMessage);
  const mailboxId = logon.mailbox.mailboxId;
  if (!source?.calendar) {
    const message = source?.record && id !== null ? (await ctx.store.findMessagesByCounters(source.record.id, [id])).get(id) : undefined;
    if (!target.calendar || !message) throw new RopError(message ? Ec.NotSupported : Ec.NotFound, 'only appointments move into a calendar');
    const eventId = await restoreAppointment(ctx.store, logon, message, target.calendar, false);
    if (!(await adoptEventId(ctx.store, logon, target.calendar, eventId, destination))) return;
    const after = (await ctx.store.calendarEvents(logon.mailbox, [eventId]))[0];
    if (after) recordChange(sync.state, logon.guids, after.changeNumber);
    return;
  }
  const toTrash = target.role === 'trash';
  if (!target.calendar && !toTrash) throw new RopError(Ec.NotSupported, 'appointments move only between calendars');
  assertCalendarWritable(logon, source.calendar);
  const [eventId] = id !== null ? await calendarEventIds(ctx.store, logon, source.calendar.id, [id]) : [];
  if (!eventId) throw new RopError(Ec.NotFound, 'source appointment not found');
  if (toTrash) {
    const saved = await trashAppointment(ctx.store, logon, target, eventId);
    if (!saved) throw new RopError(Ec.NotFound, 'source appointment not found');
    const kept = await adoptOrReplace(ctx.store, mailboxId, { messageId: saved.id }, destination);
    const after = kept ? await ctx.store.messageByRowId(saved.id) : null;
    if (after) recordChange(sync.state, logon.guids, after.modSeq);
    return;
  }
  assertCalendarWritable(logon, target.calendar);
  const moved = await ctx.store.moveCalendarEvent(logon.mailbox, eventId, target.calendar.id, false);
  if (!moved.ok) throw new RopError(Ec.NotFound, 'source appointment not found');
  if (!(await adoptEventId(ctx.store, logon, target.calendar, eventId, destination))) return;
  const after = (await ctx.store.calendarEvents(logon.mailbox, [eventId]))[0];
  if (after) recordChange(sync.state, logon.guids, after.changeNumber);
}

// ── RopGetLocalReplicaIds / RopSetLocalReplicaMidsetDeleted ──────────────────

interface LocalIdsReq { inputIndex: number; count: number }

export const ropGetLocalReplicaIds = defineRop<LocalIdsReq>({
  id: RopId.GetLocalReplicaIds,
  name: 'RopGetLocalReplicaIds',
  parse: (r) => ({ inputIndex: r.u8(), count: r.u32() }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon } = objectOf(ctx, req.inputIndex, 'logon');
    if (req.count < 1 || req.count > MAX_LOCAL_IDS_PER_REQUEST) throw new RopError(Ec.InvalidParameter, 'IdCount out of range');
    assertWritable(logon);
    if (ctx.session.localIdsReserved + req.count > MAX_LOCAL_IDS_PER_SESSION) {
      throw new RopError(Ec.QuotaExceeded, 'client IDs of this session used up');
    }
    ctx.session.localIdsReserved += req.count;
    const first = await ctx.store.reserveLocalIds(logon.mailbox.mailboxId, req.count);
    const gc = Buffer.alloc(6);
    gc.writeUIntBE(Number(first), 0, 6);
    return okResponse(RopId.GetLocalReplicaIds, req.inputIndex).bytes(logon.guids.replica).bytes(gc).toBuffer();
  },
});

interface MidsetDeletedReq { inputIndex: number }

export const ropSetLocalReplicaMidsetDeleted = defineRop<MidsetDeletedReq>({
  id: RopId.SetLocalReplicaMidsetDeleted,
  name: 'RopSetLocalReplicaMidsetDeleted',
  parse(r) {
    const inputIndex = r.u8();
    r.bytes(r.u16()); // ranges of unused client IDs: nothing on the server refers to them
    return { inputIndex };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    objectOf(ctx, req.inputIndex, 'folder', 'logon');
    return okResponse(RopId.SetLocalReplicaMidsetDeleted, req.inputIndex).toBuffer();
  },
});

export const syncImportRops: RopDef[] = [
  ropOpenCollector, ropImportMessageChange, ropImportHierarchyChange, ropImportDeletes, ropImportReadStateChanges,
  ropImportMessageMove, ropGetLocalReplicaIds, ropSetLocalReplicaMidsetDeleted,
];
