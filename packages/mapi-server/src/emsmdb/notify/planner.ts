/**
 * Which notifications a mailbox change produces for one logon of a session
 * (MS-OXCNOTIF 3.2.5.1): pure, unit-tested.
 *
 *  - A RopRegisterNotification subscription matches the whole store
 *    (WantWholeStore) or one folder (FolderId, MessageId 0); subscriptions on
 *    a single message get nothing (CoreMail reports no per-message changes).
 *  - NewMail for each message that appeared in a matching folder (the
 *    subscription asked for NewMail).
 *  - ObjectModified with the new total / unread counts for each changed
 *    folder whose counts or (10.16.2) commit values differ (the subscription
 *    asked for ObjectModified).
 *  - TableChanged for every open table that shows the change (the caller
 *    passes only tables opened without NoNotifications): contents tables of a
 *    changed folder, every hierarchy table when the folder list or any
 *    folder's facts changed. 10.16.2: with the folder list unchanged, a
 *    hierarchy table gets TableRowModified with the new row of each changed
 *    folder it shows instead (MS-OXCNOTIF 3.1.4.3: informative notifications
 *    whenever possible): a cached-mode client watches the commit values in its
 *    root hierarchy table to know which folders to synchronize. 10.16.4: a
 *    hierarchy table whose rows the client read gets exactly what changed in
 *    them — TableRowAdded / TableRowDeleted / TableRowModified, also when the
 *    folder list changed (such a client does not read the table again after
 *    TableChanged); TableChanged stays for tables without known rows.
 * Folders are identified by their global counter, messages by their UID
 * (ids.ts); the encoded IDs carry replica ID 1.
 */
import type { MailboxChangeEvent } from '@coremail/core';
import { makeId } from '../../ids.js';
import { folderModifiedData, newMailData, NotificationType, tableChangedData, tableRowData, type TableRowEvent } from './data.js';
import type { QueuedNotification } from './queue.js';
import type { NotificationSubscription, TableSource } from '../../objects/state.js';

/** 10.16.2: `commit` = the folder's PidTagLocalCommitTimeMax / PidTagDeletedCountTotal (bus.ts), absent: not compared. */
export interface FolderFacts { counter: bigint; total: number; unread: number; commit?: string }

/**
 * 10.16.2: the new row of a changed folder in a hierarchy table; `after` = folder ID of the row before it (0n: first).
 * 10.16.4: `kind`: the folder's row changed, appeared or left (deleted: no `after` / `data` on the wire).
 */
export interface RowChange { kind: TableRowEvent; counter: bigint; after: bigint; data: Buffer }

/** Queue key part per row event: a row added and then changed (or deleted) before the client asks keeps both events, in order. */
const ROW_KEY: Readonly<Record<TableRowEvent, string>> = { modified: 'row', added: 'add', deleted: 'del' };

/** A message that appeared; `counter` = its MAPI message counter (ics/keys messageCounter). */
export interface NewMessageFact { folderCounter: bigint; counter: bigint; read: boolean }

export interface PlanInput {
  logonId: number;
  kinds: MailboxChangeEvent['kinds'];
  /** Folder counters the change concerns; null = any folder of the mailbox. */
  changedFolders: ReadonlySet<bigint> | null;
  before: ReadonlyMap<bigint, FolderFacts>;
  after: ReadonlyMap<bigint, FolderFacts>;
  newMessages: readonly NewMessageFact[];
  subscriptions: ReadonlyArray<{ handle: number; subscription: NotificationSubscription }>;
  /**
   * 10.16.2: `rowChanges` (hierarchy tables): what changed in the rows the client read (10.16.4: none: []),
   * null when only TableChanged describes the change (rows not read yet, sorted or restricted).
   */
  tables: ReadonlyArray<{ handle: number; source: TableSource; rowChanges?: () => RowChange[] | null }>;
  /** 10.11: folders whose content changed with the same counts (appointments changed in place): ObjectModified anyway. */
  modified?: ReadonlySet<bigint>;
}

const MSGFLAG_READ = 0x0001;
const NEW_MAIL_CLASS = 'IPM.Note';

function covers(sub: NotificationSubscription, folderCounter: bigint): boolean {
  if (sub.wholeStore) return true;
  return sub.messageId === 0n && sub.folderId === makeId(folderCounter);
}

function factsChanged(before: FolderFacts | undefined, after: FolderFacts): boolean {
  // 10.16.4: no commit value before = the logon's first view (mail folders only, not stamped): nothing to compare
  return !before || before.total !== after.total || before.unread !== after.unread || (before.commit !== undefined && before.commit !== after.commit);
}

export function planNotifications(input: PlanInput): QueuedNotification[] {
  const out: QueuedNotification[] = [];
  const touched = [...input.after.values()].filter((f) => !input.changedFolders || input.changedFolders.has(f.counter));
  const recounted = touched.filter((f) => input.modified?.has(f.counter) || factsChanged(input.before.get(f.counter), f));
  const contentChange = input.kinds.includes('messages') || input.kinds.includes('flags');

  for (const { handle, subscription: sub } of input.subscriptions) {
    if (sub.notificationTypes & NotificationType.NewMail) {
      for (const m of input.newMessages) {
        if (!covers(sub, m.folderCounter)) continue;
        out.push({
          key: `${handle}:new:${m.folderCounter}:${m.counter}`, handle, logonId: input.logonId,
          data: newMailData(makeId(m.folderCounter), makeId(m.counter), m.read ? MSGFLAG_READ : 0, NEW_MAIL_CLASS),
        });
      }
    }
    if (sub.notificationTypes & NotificationType.ObjectModified) {
      for (const f of recounted) {
        if (!covers(sub, f.counter)) continue;
        out.push({
          key: `${handle}:folder:${f.counter}`, handle, logonId: input.logonId,
          data: folderModifiedData(makeId(f.counter), f.total, f.unread),
        });
      }
    }
  }

  const hierarchyChange = input.kinds.includes('folders') || recounted.length > 0;
  const touchedCounters = new Set(touched.map((f) => f.counter));
  for (const { handle, source, rowChanges } of input.tables) {
    const rows = source.kind === 'hierarchy' ? rowChanges?.() ?? null : null;
    if (rows) {
      for (const r of rows) {
        out.push({ key: `${handle}:${ROW_KEY[r.kind]}:${r.counter}`, handle, logonId: input.logonId, data: tableRowData(r.kind, makeId(r.counter), r.after, r.data) });
      }
      continue;
    }
    const shows = source.kind === 'hierarchy'
      ? hierarchyChange
      : source.kind === 'contents' && !source.associated && contentChange && touchedCounters.has(source.folderCounter);
    if (shows) out.push({ key: `${handle}:table`, handle, logonId: input.logonId, data: tableChangedData() });
  }
  return out;
}
