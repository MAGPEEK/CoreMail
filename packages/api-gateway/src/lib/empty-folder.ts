/**
 * Empties one folder of a mailbox through the message store: every live message
 * becomes a tombstone (recoverable for the retention period), or — with `trash` —
 * moves to the Trash. Used by the webmail and foreign-mailbox "empty folder"
 * routes, DELETE /user/folders/:id/empty and (9.4) "empty Deleted Items on logout".
 */
import { prisma, expunge, moveMessages, refreshFolderCounters, deferMailboxChanges } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { loadPreferences } from './preferences-store.js';

const log = createLogger('api:empty-folder');
export const TRASH_FOLDER = 'Trash';

/** 10.9.6: one short transaction per batch — a single one would hit the interactive timeout. */
export const EMPTY_FOLDER_BATCH = 500;

/**
 * Returns the number of messages found live at the start. Messages arriving
 * meanwhile stay; the counters are recounted at the end, not reset to 0. The live
 * event (9.4 realtime) goes out once the counters are refreshed as well.
 */
export function emptyFolder(
  mailboxId: string,
  folderId: string,
  trash?: { id: string; mailboxId: string },
): Promise<number> {
  return deferMailboxChanges(async () => {
    const where = { folderId, deletedAt: null };
    const live = await prisma.message.findMany({ where, select: { id: true } });
    for (let i = 0; i < live.length; i += EMPTY_FOLDER_BATCH) {
      const ids = live.slice(i, i + EMPTY_FOLDER_BATCH).map((m) => m.id);
      await prisma.$transaction(async (tx) => {
        if (trash) await moveMessages(tx, ids, trash.id, { targetMailboxId: trash.mailboxId, sourceMailboxId: mailboxId, where });
        else await expunge(tx, ids, { mailboxId, where });
      });
    }
    await refreshFolderCounters(trash ? [folderId, trash.id] : [folderId]);
    return live.length;
  });
}

/**
 * 9.4: after a web logout — empties the own Deleted Items folder when the user
 * enabled it (Settings → Lesen). Never throws: logout must not fail on it.
 */
export async function emptyTrashAfterLogout(userId: string): Promise<void> {
  try {
    if (!(await loadPreferences(userId)).reading.emptyTrashOnLogout) return;
    const trash = await prisma.folder.findFirst({
      where: { name: TRASH_FOLDER, mailbox: { userId } },
      select: { id: true, mailboxId: true },
    });
    if (!trash) return;
    const n = await emptyFolder(trash.mailboxId, trash.id);
    log.info({ userId, messages: n }, 'Deleted Items emptied on logout');
  } catch (err) {
    log.warn({ err, userId }, 'Emptying Deleted Items on logout failed');
  }
}
