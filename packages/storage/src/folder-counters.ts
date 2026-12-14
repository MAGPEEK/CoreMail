/**
 * Folder counters (totalCount / unreadCount) — 10.9.10.
 *
 * The counters are a cache of the live message rows, read by the webmail folder
 * list, JMAP and MAPI. Until 10.9.9 every writer adjusted them by a delta, and the
 * writers that forgot (webmail read/move/delete, ActiveSync, mail rules …) left
 * them wrong for good. Now they are recounted from the rows: after every commit
 * for the folders it touched (change-scope.ts), and once for all folders at start.
 *
 * One statement per call: the counts are taken from the statement's snapshot and
 * the folder rows are locked while written, so a later recount always wins.
 */
type Db = { $executeRawUnsafe: (sql: string, ...values: unknown[]) => Promise<number> };

const COUNTS = `
  SELECT m."folderId" AS folder_id,
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE NOT ('\\Seen' = ANY(m."flags")))::int AS unread
    FROM "messages" m
   WHERE m."deletedAt" IS NULL`;

/** Recounts the given folders (a folder without live messages gets 0 / 0). */
export async function recountFolders(db: Db, folderIds: Iterable<string>): Promise<void> {
  const ids = [...new Set(folderIds)];
  if (ids.length === 0) return;
  await db.$executeRawUnsafe(`
    UPDATE "folders" AS f
       SET "totalCount" = COALESCE(s.total, 0), "unreadCount" = COALESCE(s.unread, 0)
      FROM (SELECT id FROM "folders" WHERE id = ANY($1::text[])) AS t
      LEFT JOIN (${COUNTS} AND m."folderId" = ANY($1::text[]) GROUP BY m."folderId") AS s ON s.folder_id = t.id
     WHERE f.id = t.id
       AND (f."totalCount" <> COALESCE(s.total, 0) OR f."unreadCount" <> COALESCE(s.unread, 0))`, ids);
}

/** Startup repair (idempotent): every folder whose counters differ from its rows. Returns the folders fixed. */
export async function repairFolderCounters(db: Db): Promise<number> {
  return db.$executeRawUnsafe(`
    UPDATE "folders" AS f
       SET "totalCount" = COALESCE(s.total, 0), "unreadCount" = COALESCE(s.unread, 0)
      FROM "folders" AS t
      LEFT JOIN (${COUNTS} GROUP BY m."folderId") AS s ON s.folder_id = t.id
     WHERE f.id = t.id
       AND (f."totalCount" <> COALESCE(s.total, 0) OR f."unreadCount" <> COALESCE(s.unread, 0))`);
}
