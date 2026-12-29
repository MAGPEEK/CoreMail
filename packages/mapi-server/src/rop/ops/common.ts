/** Helpers shared by the ROP handlers. */
import { Ec, RopError } from '../codes.js';
import { globcntOf, parseEntryId, replidOf, REPLID, storeGuids } from '../../ids.js';
import { MailboxView, type FolderNode } from '../../objects/mailbox-view.js';
import { registerAppointmentNames } from '../../objects/appointment.js';
import { registerContactNames } from '../../objects/contact.js';
import { watchFolders } from '../../objects/folder-watch.js';
import { contentPcl, encodePcl, mergePcl, messageCounter, storeXid } from '../../ics/keys.js';
import type { LogonState } from '../../objects/state.js';
import type { MailStore, MessageSummary } from '../../store/types.js';
import { pointerValues, settingsEntryIds, syncIssueEntryIds } from '../../store/folder-pointers.js';
import { createLogger } from '@coremail/core';

const pointerLog = createLogger('mapi:rop');

/**
 * 10.11.1: views loaded during one Execute, by the Execute's store (rop/engine.ts). A folder
 * switch asks for the view in OpenFolder, GetContentsTable, the table load and the property
 * reads: one load (four queries) serves them all. Any store write drops the memo.
 */
interface ViewMemo { views: Map<LogonState, MailboxView>; generation: number }
const viewMemos = new WeakMap<MailStore, ViewMemo>();

/** Starts the view memo of an Execute's store; the returned function ends it. */
export function memoizeViews(store: MailStore): () => void {
  viewMemos.set(store, { views: new Map(), generation: 0 });
  return () => { viewMemos.delete(store); };
}

/** Drops the memoized views after a store write. */
export function forgetViews(store: MailStore): void {
  const memo = viewMemos.get(store);
  if (memo) { memo.views.clear(); memo.generation++; }
}

/** Reloads the folder tree of a logon (counts, new or deleted folders). */
export async function refreshView(store: MailStore, logon: LogonState): Promise<MailboxView> {
  const memo = viewMemos.get(store);
  const cached = memo?.views.get(logon);
  if (cached && cached === logon.view) return cached;
  const generation = memo?.generation;
  const [folders, pointers, calendars, associated, contacts] = await Promise.all([
    store.listFolders(logon.mailbox.mailboxId),
    store.folderPointers(logon.mailbox.mailboxId).catch((err: unknown) => {
      pointerLog.warn({ err }, 'folder pointers not readable; served without them');
      return new Map();
    }),
    store.listCalendars(logon.mailbox),
    store.associatedCounts(logon.mailbox.mailboxId),
    store.contactBook(logon.mailbox),
  ]);
  logon.view = new MailboxView(folders, pointers, calendars, associated, contacts);
  watchFolders(logon);
  // A write while loading may not be in this view: it is not kept.
  if (memo && memo.generation === generation) memo.views.set(logon, logon.view);
  // A client may resolve the appointment property names without asking to create them.
  if (calendars.length > 0) registerAppointmentNames(logon.named);
  if (contacts) registerContactNames(logon.named);
  await hideHelperFolders(store, logon, logon.view);
  return logon.view;
}

/**
 * 10.23: marks the helper folders (sync issues; 12.6.3: Quick Step and conversation action
 * settings) the owner's client named in its folder pointers
 * (Folder.clientHidden), so the webmail lists them only while they hold mail. Once per folder;
 * a failure only logs, the MAPI session goes on.
 */
async function hideHelperFolders(store: MailStore, logon: LogonState, view: MailboxView): Promise<void> {
  if (logon.mailbox.kind !== 'own') return;
  const g = storeGuids(logon.mailbox.mailboxId);
  const ids = [...syncIssueEntryIds(view.pointers), ...settingsEntryIds(view.pointers)].flatMap((entryId) => {
    const parsed = parseEntryId(g, entryId);
    const node = parsed?.kind === 'folder' ? view.get(parsed.folder) : undefined;
    // A default folder (Inbox, Sent, …) or a server folder is never a helper folder, whatever a client names.
    const record = node && node.role === null && !node.special ? node.record : null;
    return record && !record.clientHidden ? [record.id] : [];
  });
  if (ids.length === 0) return;
  await store.hideClientFolders(logon.mailbox.mailboxId, ids).catch((err: unknown) => {
    pointerLog.warn({ err }, 'helper folders not marked');
  });
}

/**
 * 10.10.18: keeps the folder pointers a client sets on the root folder or the Inbox
 * (store/folder-pointers.ts); other folders and tags are accepted without effect, as before.
 */
export async function keepFolderPointers(store: MailStore, logon: LogonState, node: FolderNode, values: ReadonlyArray<{ tag: number; value: unknown }>): Promise<void> {
  if (node.special !== 'root' && node.role !== 'inbox') return;
  const pointers = pointerValues(values);
  // Only the mailbox owner's client: a delegate's profile must not move the owner's helper folders.
  if (pointers.size === 0 || logon.mailbox.kind !== 'own') return;
  await store.setFolderPointers(logon.mailbox.mailboxId, pointers);
  pointerLog.info({ mailboxId: logon.mailbox.mailboxId, tags: [...pointers.keys()].map((t) => t.toString(16)) }, 'folder pointers stored');
  await refreshView(store, logon);
}

/** The global counter of a folder/message ID of this store. */
export function counterOf(id: bigint): bigint {
  if (replidOf(id) !== REPLID) throw new RopError(Ec.NotFound, 'foreign replica id');
  return globcntOf(id);
}

export function folderNode(logon: LogonState, counter: bigint): FolderNode {
  const node = logon.view.get(counter);
  if (!node) throw new RopError(Ec.NotFound, 'folder not found');
  return node;
}

/** The database row of a folder; special folders have none. */
export function folderRecordId(node: FolderNode): string {
  if (!node.record) throw new RopError(Ec.NotSupported, `no content in special folder ${node.special}`);
  return node.record.id;
}

/**
 * Stored messages of a folder by message ID — a UID, or an ID a client
 * assigned (cached mode); unknown IDs are left out.
 */
export async function messagesByIds(store: MailStore, folderId: string, ids: readonly bigint[]): Promise<MessageSummary[]> {
  const counters = ids.map(counterOf);
  const found = await store.findMessagesByCounters(folderId, counters);
  return counters.map((c) => found.get(c)).filter((s): s is MessageSummary => s !== undefined);
}

/**
 * A message saved again as a new row (a draft) keeps its message ID: the new
 * row is bound to the previous counter (MapiObject), with the PCL of an
 * uploaded version. Saved here, it is a successor of the previous version: a
 * late upload of that one must not count as the version stored now.
 */
export async function keepMessageId(store: MailStore, logon: LogonState, previous: MessageSummary, saved: MessageSummary, uploaded: Buffer | null): Promise<MessageSummary> {
  const clientId = messageCounter(previous);
  const pcl = uploaded ?? encodePcl(mergePcl(contentPcl(logon.guids, previous), [storeXid(logon.guids, saved.createdModSeq)]));
  await store.bindMapiObject(logon.mailbox.mailboxId, { messageId: saved.id }, { clientId, pcl });
  return { ...saved, clientId, pcl };
}
