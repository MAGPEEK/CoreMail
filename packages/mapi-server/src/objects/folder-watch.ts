/**
 * 10.16.4: when the contents and the subfolder list of each folder last changed —
 * PidTagLocalCommitTimeMax, PidTagDeletedCountTotal (MS-OXCFOLD 2.2.2.2.1.14 / .15) and PidTagHierRev
 * (2.2.2.2.1.9) of the folders whose items have no change time of their own (mail and special
 * folders; calendars and the Contacts folder keep theirs, objects/props.ts folderCommit).
 *
 * A folder's change number does not move when its messages change (MS-OXCFXICS 3.1.5.3): a
 * cached-mode client watches these values, in its root hierarchy table and on the folder, to know
 * which folders to synchronize and when to synchronize the hierarchy.
 *
 * shortcut: the store keeps no change time per message or folder, so the time is when this process
 * first loaded the folder in its present state (newest modSeq of its messages, its counts, its
 * subfolders by ID and name), and the deleted count is what it saw leave. The values are kept per
 * mailbox for the life of the process (a few values per folder; a deleted folder's stay), so every
 * session of a mailbox reads the same ones; a restart starts over (each folder looks changed once:
 * a client synchronizes it, as it did while the values were not served). Upgrade when storage
 * records a change time and a deletion count per folder.
 */
import type { LogonState } from './state.js';
import type { FolderNode } from './mailbox-view.js';

interface Seen { content: string; children: string; total: number; at: Date; deleted: number; hierRev: Date }

const seenByMailbox = new Map<string, Map<bigint, Seen>>();

/** Tests: another store behind the same mailbox IDs starts without the values of the last one. */
export function forgetFolderWatch(): void {
  seenByMailbox.clear();
}

/** A time after `previous`: two changes within one clock tick must not look like one. */
const after = (previous: Date | undefined, now: Date): Date =>
  previous && previous.getTime() >= now.getTime() ? new Date(previous.getTime() + 1) : now;

/**
 * Stamps the folders of the logon's freshly loaded view (every load; an unchanged folder keeps its
 * values). Only complete views (refreshView): the first view of a logon lacks the calendar and
 * Contacts folders, and would look like a changed subfolder list at every logon.
 */
export function watchFolders(logon: LogonState, now: Date = new Date()): void {
  // per kind of logon too: the owner's view shows calendars shared with the owner, a delegate's does not
  const key = `${logon.mailbox.mailboxId}:${logon.mailbox.kind}`;
  let seen = seenByMailbox.get(key);
  if (!seen) seenByMailbox.set(key, seen = new Map());
  const view = logon.view;
  const root = view.special('root');
  const nodes: FolderNode[] = [root, ...view.descendants(root.counter).map((d) => d.node)];
  for (const node of nodes) {
    const children = view.children(node.counter).map((c) => `${c.counter}:${c.displayName}`).sort().join('\n');
    const total = node.record?.totalCount ?? 0;
    const content = node.record ? `${node.record.modSeq ?? ''}:${total}:${node.record.unreadCount}` : '';
    const was = seen.get(node.counter);
    const hierRev = was && was.children === children ? was.hierRev : after(was?.hierRev, now);
    // subfolders are top-level objects of the folder too (MS-OXCFOLD 2.2.2.2.1.14)
    const at = was && was.content === content && was.children === children ? was.at : after(was?.at, now);
    const deleted = (was?.deleted ?? 0) + Math.max(0, (was?.total ?? 0) - total);
    seen.set(node.counter, { content, children, total, at, deleted, hierRev });
    node.watch = { at, deleted, hierRev };
  }
}
