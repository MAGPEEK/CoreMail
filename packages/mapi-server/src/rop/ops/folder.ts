/**
 * Folder ROPs (MS-OXCFOLD 2.2.1): RopOpenFolder, RopCreateFolder,
 * RopDeleteFolder, RopGetHierarchyTable, RopGetContentsTable,
 * RopDeleteMessages, RopMoveCopyMessages, RopMoveFolder (RopCopyFolder: ecNotSupported).
 *
 * Deleting messages tombstones them (recoverable like an IMAP EXPUNGE);
 * deleting a folder moves its mail into Deleted Items (storage
 * deleteFolderMovingMail). Special folders and the default folders (Inbox,
 * Drafts, Sent Items, Deleted Items, Junk Email, Archive) cannot be deleted.
 * 10.11: calendar folders (rop/ops/calendar.ts) — subfolders of Calendar are
 * calendars (create / rename / delete); appointments are deleted, moved and copied
 * between calendars; moving one to Deleted Items deletes it (calendar events have no
 * Deleted Items).
 * 10.16.0: contacts (rop/ops/contacts.ts) are deleted; moving one to Deleted Items deletes it.
 */
import { Ec, RopError, RopId } from '../codes.js';
import {
  assertWritable, defineRop, objectAt, objectOf, okResponse, putObject, type RopContext, type RopDef,
} from '../context.js';
import { HANDLE_UNUSED } from '../handles.js';
import { FREEBUSY_ITEMS_KEY, makeId } from '../../ids.js';
import { BufferWriter } from '../../wire/writer.js';
import { counterOf, folderNode, folderRecordId, messagesByIds, refreshView } from './common.js';
import { loadTableRows } from './table.js';
import { updateFolder } from './sync-import.js';
import { restoreAppointment, trashAppointment } from './appointment-trash.js';
import { outboxRows } from './message.js';
import { assertContactsWritable, deleteContactCounters, moveContacts } from './contacts.js';
import {
  assertCalendarWritable, assertEventWritable, calendarEventIds, calendarSubfolder, createCalendarFolder, deleteCalendarFolder, renameCalendarFolder,
} from './calendar.js';
import { MailboxFullError, type CalendarRecord, type MailStore } from '../../store/types.js';
import type { LogonState, TableSource, TableState } from '../../objects/state.js';
import type { FolderNode } from '../../objects/mailbox-view.js';
import { BufferReader } from '../../wire/reader.js';
import { parseRestriction } from '../../props/restriction.js';

// ── RopOpenFolder ────────────────────────────────────────────────────────────

interface OpenReq { inputIndex: number; outputIndex: number; folderId: bigint; mode: number }

export const ropOpenFolder = defineRop<OpenReq>({
  id: RopId.OpenFolder,
  name: 'RopOpenFolder',
  parse: (r) => ({ inputIndex: r.u8(), outputIndex: r.u8(), folderId: r.u64(), mode: r.u8() }),
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon } = objectOf(ctx, req.inputIndex, 'logon', 'folder');
    await refreshView(ctx.store, logon);
    const counter = counterOf(req.folderId);
    if (!logon.view.get(counter) && (await ctx.store.isDeletedFolder(logon.mailbox.mailboxId, counter).catch(() => false))) {
      // 10.18.0: a folder this server deleted for a client upload: the client may sync its contents before
      // it learns from a hierarchy download that it is gone — an empty placeholder (only a contents download works)
      putObject(ctx, req.outputIndex, { kind: 'deletedFolder', logon, counter });
      return okResponse(RopId.OpenFolder, req.outputIndex).u8(0).u8(0).toBuffer();
    }
    const node = folderNode(logon, counter);
    putObject(ctx, req.outputIndex, { kind: 'folder', logon, counter: node.counter });
    return okResponse(RopId.OpenFolder, req.outputIndex).u8(0).u8(0).toBuffer();
  },
});

// ── RopCreateFolder ──────────────────────────────────────────────────────────

const FOLDER_GENERIC = 1;

interface CreateReq {
  inputIndex: number; outputIndex: number; folderType: number; openExisting: boolean; displayName: string;
}

export const ropCreateFolder = defineRop<CreateReq>({
  id: RopId.CreateFolder,
  name: 'RopCreateFolder',
  parse(r) {
    const inputIndex = r.u8();
    const outputIndex = r.u8();
    const folderType = r.u8();
    const unicode = r.u8() !== 0;
    const openExisting = r.u8() !== 0;
    r.u8(); // Reserved
    const displayName = unicode ? r.utf16Z() : r.asciiZ();
    if (unicode) r.utf16Z(); else r.asciiZ(); // Comment (not stored)
    return { inputIndex, outputIndex, folderType, openExisting, displayName };
  },
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon, counter } = objectOf(ctx, req.inputIndex, 'folder');
    assertWritable(logon);
    if (req.folderType !== FOLDER_GENERIC) throw new RopError(Ec.NotSupported, 'only generic folders can be created');
    const name = req.displayName.trim();
    if (!name) throw new RopError(Ec.InvalidParameter, 'empty folder name');
    const view = await refreshView(ctx.store, logon);
    const parent = folderNode(logon, counter);
    // 10.11: a folder under Calendar is a calendar
    const inCalendar = parent.special === 'calendar' && parent.calendar !== undefined;
    const existing = view.children(parent.counter).find((c) => c.displayName.toLowerCase() === name.toLowerCase());
    // 10.14.0: a folder the server provides (Freebusy Data below Root, MS-OXODLGT 3.1.4.1) is opened (OpenExisting)
    // or a duplicate like any other; nothing new is created outside the IPM subtree.
    if (!existing && !parent.record && parent.special !== 'ipmSubtree' && !inCalendar) throw new RopError(Ec.AccessDenied, 'folders cannot be created here');
    let created = false;
    let target = existing;
    if (!target && inCalendar) {
      const id = await createCalendarFolder(ctx.store, logon, name);
      target = (await refreshView(ctx.store, logon)).ofCalendar(id);
      created = true;
    } else if (!target) {
      const result = await ctx.store.createFolder(logon.mailbox, parent.record, name);
      if (result === 'invalid-name') throw new RopError(Ec.InvalidParameter, 'reserved folder name');
      if (result === 'exists') throw new RopError(Ec.CollidingNames, 'a folder with this name exists');
      target = (await refreshView(ctx.store, logon)).ofRecord(result.id);
      created = true;
    } else if (!req.openExisting) {
      throw new RopError(Ec.CollidingNames, 'a folder with this name exists');
    }
    if (!target) throw new RopError(Ec.GeneralFailure, 'created folder not visible');
    putObject(ctx, req.outputIndex, { kind: 'folder', logon, counter: target.counter });
    const w = okResponse(RopId.CreateFolder, req.outputIndex).u64(makeId(target.counter)).u8(created ? 0 : 1);
    if (!created) w.u8(0).u8(0); // HasRules, IsGhosted
    return w.toBuffer();
  },
});

// ── RopDeleteFolder ──────────────────────────────────────────────────────────

const DEL_MESSAGES = 0x01;
const DEL_FOLDERS = 0x04;

interface DeleteFolderReq { inputIndex: number; flags: number; folderId: bigint }

export const ropDeleteFolder = defineRop<DeleteFolderReq>({
  id: RopId.DeleteFolder,
  name: 'RopDeleteFolder',
  parse: (r) => ({ inputIndex: r.u8(), flags: r.u8(), folderId: r.u64() }),
  responseIndex: (req) => req.inputIndex,
  failureTail: [0],
  async execute(ctx, req) {
    const { logon } = objectOf(ctx, req.inputIndex, 'folder');
    assertWritable(logon);
    const view = await refreshView(ctx.store, logon);
    const node = folderNode(logon, counterOf(req.folderId));
    if (node.calendar) {
      await deleteCalendarFolder(ctx.store, logon, node, (req.flags & DEL_MESSAGES) !== 0);
      await refreshView(ctx.store, logon);
      return okResponse(RopId.DeleteFolder, req.inputIndex).u8(0).toBuffer();
    }
    if (!node.record || node.role) throw new RopError(Ec.AccessDenied, 'this folder cannot be deleted');
    const recursive = (req.flags & DEL_FOLDERS) !== 0;
    if (!recursive && view.children(node.counter).length > 0) throw new RopError(Ec.HasFolders);
    if ((req.flags & DEL_MESSAGES) === 0 && node.record.totalCount > 0) throw new RopError(Ec.HasMessages);
    const result = await ctx.store.deleteFolder(logon.mailbox, node.record.id, recursive);
    if (result === 'not-found') throw new RopError(Ec.NotFound);
    if (result === 'no-trash') throw new RopError(Ec.HasMessages, 'no Deleted Items folder to move the mail to');
    await refreshView(ctx.store, logon);
    return okResponse(RopId.DeleteFolder, req.inputIndex).u8(0).toBuffer();
  },
});

// ── Hierarchy / contents tables ──────────────────────────────────────────────

const TABLE_ASSOCIATED = 0x02;
const TABLE_DEPTH = 0x04;
/** MS-OXCFOLD 2.2.1.13/14 TableFlags NoNotifications: no TableModified notifications. */
const TABLE_NO_NOTIFICATIONS = 0x10;

interface TableReq { inputIndex: number; outputIndex: number; tableFlags: number }

function openTable(kind: 'hierarchy' | 'contents'): RopDef {
  return defineRop<TableReq>({
    id: kind === 'hierarchy' ? RopId.GetHierarchyTable : RopId.GetContentsTable,
    name: kind === 'hierarchy' ? 'RopGetHierarchyTable' : 'RopGetContentsTable',
    parse: (r) => ({ inputIndex: r.u8(), outputIndex: r.u8(), tableFlags: r.u8() }),
    responseIndex: (req) => req.outputIndex,
    async execute(ctx, req) {
      const { logon, counter } = objectOf(ctx, req.inputIndex, 'folder');
      await refreshView(ctx.store, logon);
      folderNode(logon, counter);
      const source: TableSource = kind === 'hierarchy'
        ? { kind, folderCounter: counter, depth: (req.tableFlags & TABLE_DEPTH) !== 0 }
        : { kind, folderCounter: counter, associated: (req.tableFlags & TABLE_ASSOCIATED) !== 0 };
      const table: TableState = {
        source, columns: [], sort: [], restriction: null, position: 0, rows: null,
        notify: (req.tableFlags & TABLE_NO_NOTIFICATIONS) === 0,
      };
      const rows = await loadTableRows(ctx, logon, table);
      putObject(ctx, req.outputIndex, { kind: 'table', logon, table });
      return okResponse(kind === 'hierarchy' ? RopId.GetHierarchyTable : RopId.GetContentsTable, req.outputIndex)
        .u32(rows.length).toBuffer();
    },
  });
}

export const ropGetHierarchyTable = openTable('hierarchy');

/** A table of a folder that has no rows (request: indexes and TableFlags; response: ReturnValue only). */
function emptyFolderTable(id: number, name: string, kind: 'permissions' | 'rules'): RopDef {
  return defineRop<TableReq>({
    id,
    name,
    parse: (r) => ({ inputIndex: r.u8(), outputIndex: r.u8(), tableFlags: r.u8() }),
    responseIndex: (req) => req.outputIndex,
    async execute(ctx, req) {
      const { logon } = objectOf(ctx, req.inputIndex, 'folder');
      const table: TableState = { source: { kind }, columns: [], sort: [], restriction: null, position: 0, rows: null, notify: false };
      putObject(ctx, req.outputIndex, { kind: 'table', logon, table });
      return okResponse(id, req.outputIndex).toBuffer();
    },
  });
}

/**
 * RopGetPermissionsTable (MS-OXCPERM): the reserved default and anonymous entries without
 * rights (10.15.0; rows in table.ts), so a desktop client's permissions dialog opens. shortcut: permissions are not mapped to MAPI rows; map FolderPermission when MAPI should manage them.
 */
export const ropGetPermissionsTable = emptyFolderTable(RopId.GetPermissionsTable, 'RopGetPermissionsTable', 'permissions');

/**
 * 10.14.0: RopGetRulesTable (MS-OXORULE 2.2.2, 3.2.5.2): an empty rules table, so a desktop client
 * that looks for its rules (e.g. the delegate rule, MS-OXODLGT 2.2.3) reads zero rows instead of failing.
 * CoreMail's inbox rules stay managed in webmail; RopModifyRules is still ecNotSupported.
 */
export const ropGetRulesTable = emptyFolderTable(RopId.GetRulesTable, 'RopGetRulesTable', 'rules');
export const ropGetContentsTable = openTable('contents');

// ── RopDeleteMessages / RopMoveCopyMessages ──────────────────────────────────

function readIds(r: BufferReader): bigint[] {
  const n = r.u16();
  const ids: bigint[] = [];
  for (let i = 0; i < n; i++) ids.push(r.u64());
  return ids;
}

interface DeleteMessagesReq { inputIndex: number; messageIds: bigint[] }

export const ropDeleteMessages = defineRop<DeleteMessagesReq>({
  id: RopId.DeleteMessages,
  name: 'RopDeleteMessages',
  parse(r) {
    const inputIndex = r.u8();
    r.u8(); // WantAsynchronous
    r.u8(); // NotifyNonRead
    return { inputIndex, messageIds: readIds(r) };
  },
  responseIndex: (req) => req.inputIndex,
  failureTail: [0],
  async execute(ctx, req) {
    const { logon, counter } = objectOf(ctx, req.inputIndex, 'folder');
    assertWritable(logon);
    await refreshView(ctx.store, logon);
    const deleted = await deleteFolderMessages(ctx.store, logon, folderNode(logon, counter), req.messageIds.map(counterOf));
    return okResponse(RopId.DeleteMessages, req.inputIndex).u8(deleted < req.messageIds.length ? 1 : 0).toBuffer();
  },
});

/**
 * Deletes messages of a folder by counter (RopDeleteMessages, RopSynchronizationImportDeletes):
 * 10.11: folder-associated messages first (any folder); the rest are appointments or stored
 * mail. Unknown counters are ignored; returns how many were deleted.
 */
export async function deleteFolderMessages(store: MailStore, logon: LogonState, node: FolderNode, counters: readonly bigint[]): Promise<number> {
  const fai = new Set((await store.listAssociated(logon.mailbox.mailboxId, node.counter)).map((r) => r.counter));
  const faiIds = counters.filter((c) => fai.has(c));
  const rest = counters.filter((c) => !fai.has(c));
  // refused before anything is deleted (MS-OXCFXICS 3.2.5.9.4.5); 10.12: a read-only calendar or a masked event
  const eventIds = rest.length > 0 && node.calendar ? await calendarEventIds(store, logon, node.calendar.id, rest) : [];
  if (eventIds.length > 0) {
    assertCalendarWritable(logon, node.calendar);
    for (const r of await store.calendarEvents(logon.mailbox, eventIds)) assertEventWritable(r);
  }
  if (rest.length > 0 && node.contacts) assertContactsWritable(logon, node.contacts); // 10.16.0
  let deleted = await store.deleteAssociated(logon.mailbox, node.counter, faiIds);
  const outbox = outboxRows(logon, node);
  if (rest.length > 0 && node.calendar) {
    deleted += await store.deleteCalendarEvents(logon.mailbox, eventIds);
  } else if (rest.length > 0 && node.contacts) {
    deleted += await deleteContactCounters(store, logon, node, rest);
  } else if (rest.length > 0 && (node.record ?? outbox)) {
    // 10.16.0: the Outbox deletes only the Drafts rows it lists (rop/ops/message.ts outboxRows)
    const record = node.record ?? outbox!.folder;
    const ids = outbox ? rest.filter((c) => outbox.counters.has(c)) : rest;
    const uids = [...(await store.findMessagesByCounters(record.id, ids)).values()].map((m) => m.uid);
    deleted += await store.deleteMessages(logon.mailbox, record.id, uids);
    if (outbox) for (const c of ids) outbox.counters.delete(c);
  } else if (rest.length > 0 && node.special === 'freebusy') {
    deleted += await store.deleteAssociated(logon.mailbox, FREEBUSY_ITEMS_KEY, rest); // 10.14.0: the Delegate Information object
  }
  return deleted;
}

interface MoveCopyReq { sourceIndex: number; destIndex: number; messageIds: bigint[]; copy: boolean }

export const ropMoveCopyMessages = defineRop<MoveCopyReq>({
  id: RopId.MoveCopyMessages,
  name: 'RopMoveCopyMessages',
  parse(r) {
    const sourceIndex = r.u8();
    const destIndex = r.u8();
    const messageIds = readIds(r);
    r.u8(); // WantAsynchronous
    return { sourceIndex, destIndex, messageIds, copy: r.u8() !== 0 };
  },
  responseIndex: (req) => req.sourceIndex,
  failureTail: [0],
  async execute(ctx, req) {
    const source = objectOf(ctx, req.sourceIndex, 'folder');
    const destHandle = ctx.handles[req.destIndex];
    if (destHandle === undefined || destHandle === HANDLE_UNUSED) {
      // Null destination failure response (MS-OXCROPS 2.2.4.6.3).
      return new BufferWriter(11).u8(RopId.MoveCopyMessages).u8(req.sourceIndex).u32(Ec.NullDestinationObject)
        .u32(req.destIndex).u8(0).toBuffer();
    }
    const dest = objectAt(ctx, req.destIndex);
    if (dest.kind !== 'folder') throw new RopError(Ec.NotSupported, 'destination is not a folder');
    if (!req.copy) assertWritable(source.logon);
    assertWritable(dest.logon);
    await refreshView(ctx.store, source.logon);
    if (dest.logon !== source.logon) await refreshView(ctx.store, dest.logon);
    const sourceNode = folderNode(source.logon, source.counter);
    const destNode = folderNode(dest.logon, dest.counter);
    if (sourceNode.contacts || destNode.contacts) {
      // 10.16.0: contacts only move to Deleted Items, which deletes them (rop/ops/contacts.ts)
      const done = await moveContacts(ctx.store, source.logon, sourceNode, dest.logon === source.logon ? destNode : null, req.messageIds.map(counterOf), req.copy);
      return okResponse(RopId.MoveCopyMessages, req.sourceIndex).u8(done < req.messageIds.length ? 1 : 0).toBuffer();
    }
    if (sourceNode.calendar || destNode.calendar) {
      const same = dest.logon === source.logon;
      const done = sourceNode.calendar
        ? await moveAppointments(ctx, source.logon, sourceNode.calendar, same ? destNode : null, req)
        : await restoreAppointments(ctx, source.logon, sourceNode, same ? destNode : null, req);
      return okResponse(RopId.MoveCopyMessages, req.sourceIndex).u8(done < req.messageIds.length ? 1 : 0).toBuffer();
    }
    const from = { mailbox: source.logon.mailbox, folderId: folderRecordId(folderNode(source.logon, source.counter)) };
    const to = { mailbox: dest.logon.mailbox, folderId: folderRecordId(folderNode(dest.logon, dest.counter)) };
    const uids = (await messagesByIds(ctx.store, from.folderId, req.messageIds)).map((m) => m.uid);
    const done = await ctx.store.moveOrCopy(from, to, uids, req.copy).catch((err: unknown) => {
      throw err instanceof MailboxFullError ? new RopError(Ec.QuotaExceeded, err.message) : err;
    });
    return okResponse(RopId.MoveCopyMessages, req.sourceIndex).u8(done < req.messageIds.length ? 1 : 0).toBuffer();
  },
});

/**
 * 10.11: appointments moved or copied to another calendar of the same owner, or moved to
 * Deleted Items (10.12: kept there as a deleted appointment). `dest` null: another logon (refused).
 */
async function moveAppointments(ctx: RopContext, logon: LogonState, calendar: CalendarRecord, dest: FolderNode | null, req: MoveCopyReq): Promise<number> {
  const toTrash = dest?.role === 'trash' && !req.copy;
  if (!dest || (!dest.calendar && !toTrash)) throw new RopError(Ec.NotSupported, 'appointments move only between calendars');
  if (!req.copy) assertCalendarWritable(logon, calendar);
  const ids = await calendarEventIds(ctx.store, logon, calendar.id, req.messageIds.map(counterOf));
  let done = 0;
  if (toTrash) {
    for (const id of ids) if (await trashAppointment(ctx.store, logon, dest, id)) done++;
    return done;
  }
  assertCalendarWritable(logon, dest.calendar);
  for (const id of ids) {
    const result = await ctx.store.moveCalendarEvent(logon.mailbox, id, dest.calendar.id, req.copy);
    if (result.ok) done++;
  }
  return done;
}

/** 10.12: deleted appointments moved or copied from a mail folder back into a calendar (others: ecNotSupported). */
async function restoreAppointments(ctx: RopContext, logon: LogonState, source: FolderNode, dest: FolderNode | null, req: MoveCopyReq): Promise<number> {
  if (!dest?.calendar) throw new RopError(Ec.NotSupported, 'only appointments move into a calendar of this logon');
  let done = 0;
  let failure: unknown = null;
  for (const m of await messagesByIds(ctx.store, folderRecordId(source), req.messageIds)) {
    try {
      await restoreAppointment(ctx.store, logon, m, dest.calendar, req.copy);
      done++;
    } catch (err) {
      if (!(err instanceof RopError)) throw err;
      failure = err; // the others still move: PartialCompletion
    }
  }
  if (done === 0 && failure) throw failure;
  return done;
}

// ── RopMoveFolder / RopCopyFolder ────────────────────────────────────────────

interface MoveFolderReq { sourceIndex: number; destIndex: number; folderId: bigint; name: string }

/** MS-OXCROPS 2.2.4.7.1 / 2.2.4.8.1; WantRecursive exists in RopCopyFolder only. */
function parseMoveCopyFolder(r: BufferReader, copy: boolean): MoveFolderReq {
  const sourceIndex = r.u8();
  const destIndex = r.u8();
  r.u8(); // WantAsynchronous
  if (copy) r.u8(); // WantRecursive
  const unicode = r.u8() !== 0;
  const folderId = r.u64();
  return { sourceIndex, destIndex, folderId, name: unicode ? r.utf16Z() : r.asciiZ() };
}

/**
 * A desktop client deletes a folder by moving it into Deleted Items. Source = the
 * folder's parent, destination = the new parent (same logon). Default and special
 * folders never move (updateFolder); a folder cannot move under itself.
 */
export const ropMoveFolder = defineRop<MoveFolderReq>({
  id: RopId.MoveFolder,
  name: 'RopMoveFolder',
  parse: (r) => parseMoveCopyFolder(r, false),
  responseIndex: (req) => req.sourceIndex,
  failureTail: [0],
  async execute(ctx, req) {
    const source = objectOf(ctx, req.sourceIndex, 'folder');
    const destHandle = ctx.handles[req.destIndex];
    if (destHandle === undefined || destHandle === HANDLE_UNUSED) {
      // Null destination failure response (MS-OXCROPS 2.2.4.7.3).
      return new BufferWriter(11).u8(RopId.MoveFolder).u8(req.sourceIndex).u32(Ec.NullDestinationObject)
        .u32(req.destIndex).u8(0).toBuffer();
    }
    const dest = objectAt(ctx, req.destIndex);
    if (dest.kind !== 'folder' || dest.logon !== source.logon) throw new RopError(Ec.NotSupported, 'destination is not a folder of this logon');
    const logon = source.logon;
    assertWritable(logon);
    const view = await refreshView(ctx.store, logon);
    const node = folderNode(logon, counterOf(req.folderId));
    if (node.parentCounter !== source.counter) throw new RopError(Ec.NotFound, 'folder is not in the source folder');
    const parent = folderNode(logon, dest.counter);
    if (node.calendar) {
      // 10.17.1: an own calendar moved into Deleted Items is deleted with its events
      if (parent.role === 'trash' && calendarSubfolder(node)) {
        // 10.18.0: first, so a failed delete leaves only a harmless entry; best effort (Redis down: plain ecNotFound later)
        await ctx.store.addDeletedFolderIds(logon.mailbox.mailboxId, [node.counter]).catch(() => undefined);
        await deleteCalendarFolder(ctx.store, logon, node, true);
        await refreshView(ctx.store, logon);
        return okResponse(RopId.MoveFolder, req.sourceIndex).u8(0).toBuffer();
      }
      // otherwise calendars stay under Calendar: a move there is a rename
      if (parent.counter !== node.parentCounter || !calendarSubfolder(node)) throw new RopError(Ec.AccessDenied, 'calendar folders stay under Calendar');
      await renameCalendarFolder(ctx.store, logon, node, req.name.trim() || node.displayName);
      await refreshView(ctx.store, logon);
      return okResponse(RopId.MoveFolder, req.sourceIndex).u8(0).toBuffer();
    }
    if (!parent.record && parent.special !== 'ipmSubtree') throw new RopError(Ec.AccessDenied, 'folders cannot be moved here');
    if (parent.counter === node.counter || view.descendants(node.counter).some((d) => d.node.counter === parent.counter)) {
      throw new RopError(Ec.FolderCycle, 'a folder cannot move under itself');
    }
    await updateFolder(ctx.store, logon, node, parent, req.name.trim() || node.displayName);
    await refreshView(ctx.store, logon);
    return okResponse(RopId.MoveFolder, req.sourceIndex).u8(0).toBuffer();
  },
});

/** shortcut: folder copies are refused (ecNotSupported); implement when a client needs them. */
export const ropCopyFolder = defineRop<MoveFolderReq>({
  id: RopId.CopyFolder,
  name: 'RopCopyFolder',
  parse: (r) => parseMoveCopyFolder(r, true),
  responseIndex: (req) => req.sourceIndex,
  failureTail: [0],
  async execute() { throw new RopError(Ec.NotSupported, 'RopCopyFolder not supported'); },
});

// ── RopSetSearchCriteria / RopGetSearchCriteria ─────────────────────────────

const MAX_SEARCH_FOLDERS = 64;
/** MS-OXCFOLD 2.2.1.5.2: the search is complete (nothing runs: the server's search folders are empty for now). */
const SEARCH_COMPLETE = 0x00001000;

interface SearchCriteria { restriction: Buffer; folderIds: bigint[]; flags: number }
/** Criteria of the session's search folders (kept with the logon; the folders themselves hold no items yet). */
const criteriaOf = new WeakMap<LogonState, Map<bigint, SearchCriteria>>();

function searchFolder(ctx: RopContext, index: number): { logon: LogonState; counter: bigint } {
  const { logon, counter } = objectOf(ctx, index, 'folder');
  if (folderNode(logon, counter).special !== 'reminders') throw new RopError(Ec.NotSearchFolder, 'not a search folder');
  return { logon, counter };
}

interface SetSearchReq { inputIndex: number; criteria: SearchCriteria }

export const ropSetSearchCriteria = defineRop<SetSearchReq>({
  id: RopId.SetSearchCriteria,
  name: 'RopSetSearchCriteria',
  parse(r) {
    const inputIndex = r.u8();
    const restriction = r.bytes(r.u16());
    if (restriction.length > 0) parseRestriction(new BufferReader(restriction)); // validated at parse time
    const n = r.u16();
    if (n > MAX_SEARCH_FOLDERS) throw new RopError(Ec.TooComplex, 'too many search folders');
    const folderIds: bigint[] = [];
    for (let i = 0; i < n; i++) folderIds.push(r.u64());
    return { inputIndex, criteria: { restriction, folderIds, flags: r.u32() } };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, counter } = searchFolder(ctx, req.inputIndex);
    const map = criteriaOf.get(logon) ?? new Map<bigint, SearchCriteria>();
    map.set(counter, req.criteria);
    criteriaOf.set(logon, map);
    return okResponse(RopId.SetSearchCriteria, req.inputIndex).toBuffer();
  },
});

interface GetSearchReq { inputIndex: number; includeRestriction: boolean; includeFolders: boolean }

export const ropGetSearchCriteria = defineRop<GetSearchReq>({
  id: RopId.GetSearchCriteria,
  name: 'RopGetSearchCriteria',
  parse(r) {
    const inputIndex = r.u8();
    r.u8(); // UseUnicode: the restriction is returned as the client set it
    return { inputIndex, includeRestriction: r.u8() !== 0, includeFolders: r.u8() !== 0 };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, counter } = searchFolder(ctx, req.inputIndex);
    const c = criteriaOf.get(logon)?.get(counter);
    const restriction = req.includeRestriction && c ? c.restriction : Buffer.alloc(0);
    const folders = req.includeFolders && c ? c.folderIds : [];
    const w = okResponse(RopId.GetSearchCriteria, req.inputIndex).u16(restriction.length).bytes(restriction)
      .u8(req.logonId).u16(folders.length);
    for (const id of folders) w.u64(id);
    return w.u32(SEARCH_COMPLETE).toBuffer();
  },
});

export const folderRops: RopDef[] = [
  ropOpenFolder, ropCreateFolder, ropDeleteFolder, ropGetHierarchyTable, ropGetContentsTable,
  ropDeleteMessages, ropMoveCopyMessages, ropMoveFolder, ropCopyFolder, ropSetSearchCriteria, ropGetSearchCriteria, ropGetPermissionsTable,
  ropGetRulesTable,
];
