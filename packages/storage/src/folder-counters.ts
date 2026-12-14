/**
 * Folder counters (totalCount / unreadCount) — 10.9.10.
 *
 * The counters are a cache of the live message rows, read by the webmail folder
 * list, JMAP and MAPI. Until 10.9.9 every writer adjusted them by a delta, and the
 * writers that forgot (webmail read/move/delete, ActiveSync, mail rules …) left
 * them wrong for good. Now they are recounted from the rows: after every commit
 * that can move them, for the folders it touched (change-scope.ts), and once at start.
 *
 * One transaction per recount: the folder rows are locked first, in id order (no
 * deadlock between two recounts of overlapping folders), and the counting UPDATE
 * runs after the lock with a fresh snapshot (READ COMMITTED) — so it sees every
 * write committed before it, and the recount that runs last writes the newest counts.
 */
type Statement = Promise<unknown>;
type Db = {
  $queryRawUnsafe: (sql: string, ...values: unknown[]) => Statement;
  $executeRawUnsafe: (sql: string, ...values: unknown[]) => Statement;
  $transaction: (statements: Statement[]) => Promise<unknown[]>;
};

const LOCK = `SELECT id FROM "folders" WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`;
const RECOUNT = `
  UPDATE "folders" AS f
     SET "totalCount" = COALESCE(s.total, 0), "unreadCount" = COALESCE(s.unread, 0)
    FROM (SELECT id FROM "folders" WHERE id = ANY($1::text[])) AS t
    LEFT JOIN (
      SELECT m."folderId" AS folder_id,
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE NOT ('\\Seen' = ANY(m."flags")))::int AS unread
        FROM "messages" m
       WHERE m."deletedAt" IS NULL AND m."folderId" = ANY($1::text[])
       GROUP BY m."folderId"
    ) AS s ON s.folder_id = t.id
   WHERE f.id = t.id
     AND (f."totalCount" <> COALESCE(s.total, 0) OR f."unreadCount" <> COALESCE(s.unread, 0))`;

/** Recounts the given folders (a folder without live messages gets 0 / 0). */
export async function recountFolders(db: Db, folderIds: Iterable<string>): Promise<void> {
  const ids = [...new Set(folderIds)];
  if (ids.length === 0) return;
  await db.$transaction([db.$queryRawUnsafe(LOCK, ids), db.$executeRawUnsafe(RECOUNT, ids)]);
}

const MISMATCHED = `
  SELECT f.id FROM "folders" f
    LEFT JOIN (
      SELECT m."folderId" AS folder_id, COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE NOT ('\\Seen' = ANY(m."flags")))::int AS unread
        FROM "messages" m WHERE m."deletedAt" IS NULL GROUP BY m."folderId"
    ) s ON s.folder_id = f.id
   WHERE f."totalCount" <> COALESCE(s.total, 0) OR f."unreadCount" <> COALESCE(s.unread, 0)`;

/**
 * Startup repair (idempotent): finds the folders whose counters differ from their
 * rows, then recounts them like a write does (locked, in chunks). Returns their number.
 */
/**
 * 10.10.4: folders from before the per-folder UIDNEXT start at the mailbox counter
 * (the value IMAP reported so far, so no client resyncs). Idempotent.
 */
export async function seedFolderUidNext(db: Db): Promise<number> {
  return Number(await db.$executeRawUnsafe(
    `UPDATE "folders" AS f SET "uidNext" = m."uidNext" FROM "mailboxes" AS m WHERE f."mailboxId" = m.id AND f."uidNext" = 0`));
}

export async function repairFolderCounters(db: Db): Promise<number> {
  const ids = ((await db.$queryRawUnsafe(MISMATCHED)) as Array<{ id: string }>).map((r) => r.id);
  for (let i = 0; i < ids.length; i += 500) await recountFolders(db, ids.slice(i, i + 500));
  return ids.length;
}
