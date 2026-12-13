import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { emptyCounts, mboxItems, restoreItems, DEFAULT_MAX_MESSAGE_BYTES } from './engine.js';

const log = createLogger('backup:restore');

/**
 * Imports an MBOX file into a target folder (9.3: through the restore engine —
 * byte-exact mboxrd reader, raw originals, idempotent: messages already in the
 * folder are skipped and counted as `duplicates`).
 */
export async function importMbox(
  userId: string,
  folderId: string,
  mboxPath: string
): Promise<{ imported: number; errors: number; duplicates: number }> {
  const folder = await prisma.folder.findFirst({
    where: { id: folderId, mailbox: { userId } },
  });
  if (!folder) throw new Error('Folder not found or access denied');

  const counts = await restoreItems(
    mboxItems(mboxPath, { maxMessageBytes: DEFAULT_MAX_MESSAGE_BYTES }),
    { mailboxId: folder.mailboxId, mode: 'folder', folderId, rootName: '' },
    emptyCounts(),
  );
  log.info({ userId, folderId, ...counts }, 'MBOX import complete');
  return { imported: counts.imported, errors: counts.failed, duplicates: counts.duplicates };
}
