/**
 * Folder ROPs (MS-OXCFOLD 2.2.1): RopOpenFolder, RopCreateFolder,
 * RopDeleteFolder, RopGetHierarchyTable, RopGetContentsTable,
 * RopDeleteMessages, RopMoveCopyMessages, RopMoveFolder (RopCopyFolder: ecNotSupported).
 *
 * Deleting messages tombstones them (recoverable like an IMAP EXPUNGE);
 * deleting a folder moves its mail into Deleted Items (storage
 * deleteFolderMovingMail). Special folders and the default folders (Inbox,
 * Drafts, Sent Items, Deleted Items, Junk Email, Archive) cannot be deleted.
 */
import { Ec, RopError, RopId } from '../codes.js';
import {
  assertWritable, defineRop, objectAt, objectOf, okResponse, putObject, type RopContext, type RopDef,
} from '../context.js';
import { HANDLE_UNUSED } from '../handles.js';
import { makeId } from '../../ids.js';
import { BufferWriter } from '../../wire/writer.js';
import { counterOf, folderNode, folderRecordId, messagesByIds, refreshView } from './common.js';
import { loadTableRows } from './table.js';
import { updateFolder } from './sync-import.js';
import { MailboxFullError } from '../../store/types.js';
import type { LogonState, TableSource, TableState } from '../../objects/state.js';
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
    const node = folderNode(logon, counterOf(req.folderId));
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
    if (!parent.record && parent.special !== 'ipmSubtree') throw new RopError(Ec.AccessDenied, 'folders cannot be created here');

    const existing = view.children(parent.counter).find((c) => c.displayName.toLowerCase() === name.toLowerCase());
    let created = false;
    let target = existing;
    if (!target) {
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

/**
 * RopGetPermissionsTable (MS-OXCPERM): an empty table, so a desktop client's permissions
 * dialog opens. shortcut: permissions are not mapped to MAPI rows; map FolderPermission when MAPI should manage them.
 */
export const ropGetPermissionsTable = defineRop<TableReq>({
  id: RopId.GetPermissionsTable,
  name: 'RopGetPermissionsTable',
  parse: (r) => ({ inputIndex: r.u8(), outputIndex: r.u8(), tableFlags: r.u8() }),
  responseIndex: (req) => req.outputIndex,
  async execute(ctx, req) {
    const { logon } = objectOf(ctx, req.inputIndex, 'folder');
    const table: TableState = {
      source: { kind: 'permissions' }, columns: [], sort: [], restriction: null, position: 0, rows: null, notify: false,
    };
    putObject(ctx, req.outputIndex, { kind: 'table', logon, table });
    return okResponse(RopId.GetPermissionsTable, req.outputIndex).toBuffer();
  },
});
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
    const folderId = folderRecordId(folderNode(logon, counter));
    const uids = (await messagesByIds(ctx.store, folderId, req.messageIds)).map((m) => m.uid);
    const deleted = await ctx.store.deleteMessages(logon.mailbox, folderId, uids);
    return okResponse(RopId.DeleteMessages, req.inputIndex).u8(deleted < req.messageIds.length ? 1 : 0).toBuffer();
  },
});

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
    const from = { mailbox: source.logon.mailbox, folderId: folderRecordId(folderNode(source.logon, source.counter)) };
    const to = { mailbox: dest.logon.mailbox, folderId: folderRecordId(folderNode(dest.logon, dest.counter)) };
    const uids = (await messagesByIds(ctx.store, from.folderId, req.messageIds)).map((m) => m.uid);
    const done = await ctx.store.moveOrCopy(from, to, uids, req.copy).catch((err: unknown) => {
      throw err instanceof MailboxFullError ? new RopError(Ec.QuotaExceeded, err.message) : err;
    });
    return okResponse(RopId.MoveCopyMessages, req.sourceIndex).u8(done < req.messageIds.length ? 1 : 0).toBuffer();
  },
});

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
];
