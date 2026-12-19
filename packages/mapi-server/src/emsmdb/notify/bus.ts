/**
 * Change bus of the MAPI server: Redis `mailbox:changes` (every message and
 * folder writer publishes it, docs/realtime.md) → the mailbox sessions that
 * have a logon on that mailbox → planned notifications (planner.ts) on the
 * session's queue, which wakes a waiting NotificationWait.
 *
 * Per logon with a notification subscription or an open notifying table, a
 * change re-reads the folder list (new counts) and, for NewMail, the messages
 * that appeared since the last announcement (by the mailbox modSeq). Changes
 * are handled one after the other per session. Tables that get a
 * TableChanged drop their row snapshot, so the client's re-read is current.
 * 10.16.4: a hierarchy table whose rows the client read is told what changed
 * in them (hierarchyRows) and keeps a current snapshot.
 * Sessions ended by a credential change or the protocol switch are gone from
 * the registry and get nothing.
 *
 * 10.11: calendar changes (`user:<id>:events`, type calendar) reach the own
 * logons of that user as a content change of the calendar folders concerned
 * (ObjectModified with the new appointment count, TableChanged); changes of
 * calendars the logon does not show are ignored.
 * 10.16.0: so do contact changes (type contacts) for the Contacts folder of a logon that shows
 * the user's address book (own or delegated logon).
 */
import {
  CHANNEL_MAILBOX_CHANGES, USER_EVENTS_PATTERN, createLogger, getRedisClient, parseMailboxChange, parseUserEvent, userIdOfChannel,
  type MailboxChangeEvent, type UserEvent,
} from '@coremail/core';
import { refreshView } from '../../rop/ops/common.js';
import { encodeTableRow, hierarchyBags } from '../../rop/ops/table.js';
import { MAX_TABLE_ROW_SIZE, NotificationType } from './data.js';
import { planNotifications, type FolderFacts, type NewMessageFact, type RowChange } from './planner.js';
import { messageCounter } from '../../ics/keys.js';
import { folderCommit } from '../../objects/props.js';
import { globcntOf } from '../../ids.js';
import { Tag } from '../../props/tags.js';
import type { PropertyBag } from '../../props/bag.js';
import type { MailboxView } from '../../objects/mailbox-view.js';
import type { LogonState, NotificationSubscription, TableSource, TableState } from '../../objects/state.js';
import type { MapiSession } from '../../session/session.js';
import type { SessionRegistry } from '../../session/registry.js';
import type { MailStore } from '../../store/types.js';

const log = createLogger('mapi:notify');

/** NewMail notifications per change and logon (a bulk import must not flood the client). */
export const MAX_NEW_MAIL_PER_CHANGE = 50;

export interface NotifyBusDeps {
  sessions: SessionRegistry;
  store: MailStore;
}

const chains = new WeakMap<MapiSession, Promise<void>>();

function folderFacts(view: MailboxView): Map<bigint, FolderFacts> {
  const out = new Map<bigint, FolderFacts>();
  for (const { node } of view.descendants(view.special('root').counter)) {
    const c = folderCommit(node);
    const commit = c ? { commit: `${c.at.getTime()}:${c.deleted}` } : {}; // 10.16.2: a change in place moves the commit values only (10.16.4: of mail folders too)
    if (node.record) out.set(node.counter, { counter: node.counter, total: node.record.totalCount, unread: node.record.unreadCount, ...commit });
    else if (node.calendar) out.set(node.counter, { counter: node.counter, total: node.calendar.eventCount, unread: 0, ...commit });
    else if (node.contacts) out.set(node.counter, { counter: node.counter, total: node.contacts.count, unread: 0, ...commit });
  }
  return out;
}

/**
 * 10.16.2 / 10.16.4: what changed in a hierarchy table since the rows the client last read or was told
 * (the table's snapshot), in the table's columns: TableRowDeleted for a folder that left, then
 * TableRowAdded / TableRowModified in row order (MS-OXCNOTIF 3.1.4.3: informative notifications whenever
 * possible). A cached-mode client keeps its root hierarchy table without reading it again after
 * TableChanged: it learns from these rows — the commit values of any folder, a new, renamed or deleted
 * folder — what to synchronize. The snapshot follows (`fresh`: it is current, the bus keeps it).
 * null when only TableChanged describes the change: rows not read yet, no columns, sorted or
 * restricted, a row too large for a notification.
 */
function hierarchyRows(logon: LogonState, table: TableState, fresh: Set<TableState>): () => RowChange[] | null {
  return () => {
    const src = table.source;
    const kept = table.rows;
    if (!kept || table.columns.length === 0 || table.sort.length > 0 || table.restriction || src.kind !== 'hierarchy') return null;
    if (!logon.view.get(src.folderCounter)) return null;
    const current = hierarchyBags(logon, src);
    // the snapshot follows even when an oversized row falls back to TableChanged: the client does not re-read
    table.rows = current;
    table.position = Math.min(table.position, current.length);
    fresh.add(table);
    const fid = (r: PropertyBag): bigint => r.get(Tag.FolderId) as bigint;
    const told = new Map(kept.map((r) => [fid(r), r]));
    const shown = new Map(current.map((r) => [fid(r), r]));
    // a folder under another parent took another place in the table: its row left and came back
    const gone = (id: bigint): boolean => shown.get(id)?.get(Tag.ParentFolderId) !== told.get(id)?.get(Tag.ParentFolderId);
    const empty = Buffer.alloc(0);
    const out: RowChange[] = [...told.keys()].filter(gone).map((id) => ({ kind: 'deleted', counter: globcntOf(id), after: 0n, data: empty }));
    for (const [i, row] of current.entries()) {
      const id = fid(row);
      const data = encodeTableRow(table, row);
      const was = gone(id) ? undefined : told.get(id);
      if (was && encodeTableRow(table, was).equals(data)) continue;
      if (data.length > MAX_TABLE_ROW_SIZE) return null;
      out.push({ kind: was ? 'modified' : 'added', counter: globcntOf(id), after: i > 0 ? fid(current[i - 1]!) : 0n, data });
    }
    return out;
  };
}

interface LogonTargets {
  subscriptions: Array<{ handle: number; subscription: NotificationSubscription }>;
  tables: Array<{ handle: number; source: TableSource; table: TableState }>;
}

function targetsOf(session: MapiSession, logon: LogonState): LogonTargets {
  const out: LogonTargets = { subscriptions: [], tables: [] };
  for (const { handle, object } of session.objects.withHandles()) {
    if (object.kind === 'notification' && object.logon === logon) out.subscriptions.push({ handle, subscription: object.subscription });
    if (object.kind === 'table' && object.logon === logon && object.table.notify && object.table.source.kind !== 'attachments') {
      out.tables.push({ handle, source: object.table.source, table: object.table });
    }
  }
  return out;
}

/** Messages that appeared since the last announcement (folders that can receive mail). */
async function newMessages(store: MailStore, logon: LogonState, view: MailboxView, change: MailboxChangeEvent): Promise<NewMessageFact[]> {
  if (logon.notifiedModSeq === null) return [];
  const excluded = new Set([view.role('sent')?.counter, view.role('drafts')?.counter]);
  const folderIds = (change.folderIds ?? [...folderFacts(view).keys()].flatMap((c) => view.get(c)?.record?.id ?? []))
    .filter((id) => { const node = view.ofRecord(id); return node !== undefined && !excluded.has(node.counter); });
  const rows = await store.messagesCreatedSince(folderIds, logon.notifiedModSeq, MAX_NEW_MAIL_PER_CHANGE);
  const last = rows.at(-1)?.createdModSeq ?? logon.notifiedModSeq;
  const announced = change.modSeq !== undefined && rows.length < MAX_NEW_MAIL_PER_CHANGE ? BigInt(change.modSeq) : last;
  logon.notifiedModSeq = announced > logon.notifiedModSeq ? announced : logon.notifiedModSeq;
  return rows.map((r) => ({ folderCounter: view.ofRecord(r.folderId)!.counter, counter: messageCounter(r), read: r.read }));
}

async function notifyLogon(session: MapiSession, logon: LogonState, change: MailboxChangeEvent | UserEvent, store: MailStore): Promise<void> {
  const targets = targetsOf(session, logon);
  if (targets.subscriptions.length === 0 && targets.tables.length === 0) return;
  const before = folderFacts(logon.view);
  const view = await refreshView(store, logon);
  let kinds: MailboxChangeEvent['kinds'];
  let changedFolders: Set<bigint> | null;
  let arrived: NewMessageFact[] = [];
  let modified: ReadonlySet<bigint> | undefined;
  if ('kinds' in change) {
    kinds = change.kinds;
    const wantsNewMail = targets.subscriptions.some((s) => s.subscription.notificationTypes & NotificationType.NewMail);
    if (change.kinds.includes('messages') && wantsNewMail) arrived = await newMessages(store, logon, view, change);
    changedFolders = change.folderIds
      ? new Set(change.folderIds.map((id) => view.ofRecord(id)?.counter).filter((c): c is bigint => c !== undefined))
      : null;
  } else {
    // a calendar change: the folders of the calendars named (an event changed in place keeps the counts, so always ObjectModified)
    // 10.16.0: a contacts change: the Contacts folder, when the logon shows the address book
    const contacts = view.special('contacts');
    changedFolders = change.type === 'contacts'
      ? new Set(contacts.contacts ? [contacts.counter] : [])
      : new Set((change.calendarIds ?? []).map((id) => view.ofCalendar(id)?.counter).filter((c): c is bigint => c !== undefined));
    const after = folderFacts(view);
    const folderSetChanged = before.size !== after.size || [...after.keys()].some((c) => !before.has(c));
    if (changedFolders.size === 0 && !folderSetChanged) return; // a calendar this logon does not show
    kinds = folderSetChanged ? ['messages', 'folders'] : ['messages'];
    modified = changedFolders;
  }
  const fresh = new Set<TableState>();
  const planned = planNotifications({
    logonId: logon.logonId, kinds, changedFolders, before, after: folderFacts(view),
    newMessages: arrived, subscriptions: targets.subscriptions, ...(modified ? { modified } : {}),
    tables: targets.tables.map((t) => (t.source.kind === 'hierarchy' ? { ...t, rowChanges: hierarchyRows(logon, t.table, fresh) } : t)),
  });
  const changedTables = new Set(planned.filter((n) => n.key.endsWith(':table')).map((n) => n.handle));
  for (const t of targets.tables) if (changedTables.has(t.handle) && !fresh.has(t.table)) t.table.rows = null;
  if (!session.closed) session.notifications.push(planned);
  // 10.15.0 (debug): what a change queued, as `<handle>:table` / `:row:<folder>` (10.16.4: `:add:` / `:del:`) / `:folder:<counter>` / `:new:<folder>:<message>`
  // 10.16.3: with the session (digest prefix, as on 'MAPI Execute')
  if (log.isLevelEnabled('debug')) log.debug({ session: session.id.slice(0, 8), logonId: logon.logonId, queued: planned.map((n) => n.key) }, 'MAPI notifications queued');
}

/** Routes one change to every mailbox session with a logon on that mailbox. Returns the sessions notified. */
export async function dispatchMailboxChange(change: MailboxChangeEvent, deps: NotifyBusDeps): Promise<number> {
  const runs: Array<Promise<void>> = [];
  for (const session of deps.sessions.sessionsOf('emsmdb')) {
    const logons = [...session.logons.values()].filter((l) => l.mailbox.mailboxId === change.mailboxId);
    if (logons.length === 0) continue;
    const run = (chains.get(session) ?? Promise.resolve()).then(async () => {
      for (const logon of logons) await notifyLogon(session, logon, change, deps.store);
    }).catch((err: unknown) => log.warn({ err, userId: session.user.userId }, 'MAPI notifications not built'));
    chains.set(session, run);
    runs.push(run);
  }
  await Promise.all(runs);
  return runs.length;
}

/**
 * 10.11: routes a calendar change (10.16.0: or a contacts change) of a user to the sessions with an own logon of that user (10.12: or
 * a delegated logon to that user's mailbox; a grantee of a shared calendar hears it as its own event).
 * Returns the sessions notified.
 */
export async function dispatchUserEvent(userId: string, event: UserEvent, deps: NotifyBusDeps): Promise<number> {
  if (event.type !== 'contacts' && (event.type !== 'calendar' || !event.calendarIds?.length)) return 0;
  const runs: Array<Promise<void>> = [];
  for (const session of deps.sessions.sessionsOf('emsmdb')) {
    const logons = [...session.logons.values()].filter((l) => l.mailbox.kind !== 'shared' && l.mailbox.directoryId === userId);
    if (logons.length === 0) continue;
    const run = (chains.get(session) ?? Promise.resolve()).then(async () => {
      for (const logon of logons) await notifyLogon(session, logon, event, deps.store);
    }).catch((err: unknown) => log.warn({ err, userId: session.user.userId }, 'MAPI notifications not built'));
    chains.set(session, run);
    runs.push(run);
  }
  await Promise.all(runs);
  return runs.length;
}

/** Subscribes to `mailbox:changes` and `user:*:events` (a duplicated Redis connection). */
export function startNotificationBus(deps: NotifyBusDeps): void {
  const sub = getRedisClient().duplicate();
  const failed = (err: unknown): void => log.error({ err }, 'MAPI notification bus subscription failed — NotificationWait only ends by its timer');
  void sub.subscribe(CHANNEL_MAILBOX_CHANGES).catch(failed);
  void sub.psubscribe(USER_EVENTS_PATTERN).catch(failed);
  sub.on('message', (channel: string, message: string) => {
    if (channel !== CHANNEL_MAILBOX_CHANGES) return;
    const change = parseMailboxChange(message);
    if (!change) { log.warn('Malformed mailbox change ignored'); return; }
    void dispatchMailboxChange(change, deps);
  });
  sub.on('pmessage', (_pattern: string, channel: string, message: string) => {
    const userId = userIdOfChannel(channel);
    const event = userId ? parseUserEvent(message) : null;
    if (userId && event) void dispatchUserEvent(userId, event, deps);
  });
  log.info('MAPI notification bus started (mailbox:changes, user:*:events)');
}
