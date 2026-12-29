/**
 * Conversation view (docs/plans/conversation-view.md, "API-Vertrag"), shared by
 * the own mailbox (routes/mail.ts) and shared / delegated mailboxes
 * (routes/foreign-mailbox.ts). A thread is `Message.threadId` (storage thread.ts);
 * a row still without one (before the backfill) is its own thread: everywhere the
 * thread of a row is COALESCE(threadId, id).
 *
 *  - list: one SQL statement picks the page (newest row per thread in the folder,
 *    sorted like the flat list, pinned threads first), one counts the threads; the
 *    per-thread figures come from plain queries over the page's threads only.
 *    Top-level Trash / Junk are listed flat: every row is its own conversation.
 *  - thread: every live row of the thread outside Trash / Junk, oldest first.
 * Callers do the access checks; `readable` limits the cross-folder parts
 * (totalCount, participants, thread rows) to folders the caller may read.
 * A thread is loaded with its newest {@link THREAD_MESSAGE_CAP} rows at most
 * (totalCount still counts them all).
 */
import { prisma } from '@coremail/storage';
import { withShownAttachments } from './shown-attachments.js';

type Row = Record<string, unknown>;
type FindMany = (args: unknown) => Promise<Row[]>;
const findMessages = (args: unknown): Promise<Row[]> => (prisma.message.findMany as unknown as FindMany)(args);

/** Most rows of one thread loaded (thread view, participants of a list row): the newest ones. */
export const THREAD_MESSAGE_CAP = 200;

/** Top-level folders whose rows are not part of a conversation outside them. */
export const HIDDEN_THREAD_FOLDERS = ['Trash', 'Junk'];

const ROLE_BY_NAME: Record<string, string> = {
  INBOX: 'inbox', Drafts: 'drafts', Sent: 'sent', Trash: 'trash', Junk: 'junk', Archive: 'archive',
};

/** Top-level Trash / Junk: listed flat, every row its own conversation. */
export function isHiddenThreadFolder(f: { name: string; parentId: string | null }): boolean {
  return !f.parentId && HIDDEN_THREAD_FOLDERS.includes(f.name);
}

/** Role of a system folder (as JMAP names it), null for any other folder. */
export function folderRole(f: { name: string; parentId: string | null }): string | null {
  return f.parentId ? null : ROLE_BY_NAME[f.name] ?? null;
}

/** MessageSummary.threadId: a row without a thread is its own thread. */
export function withThreadId<T extends { id: string; threadId?: string | null }>(m: T): T & { threadId: string } {
  return { ...m, threadId: m.threadId ?? m.id };
}

/** A list row (selected with smimeMeta and ATTACHMENT_SELECT) as answered. */
export function summaryOf<T extends { id: string; threadId?: string | null; attachments?: readonly object[]; smimeMeta?: string | null }>(m: T): Omit<T, 'smimeMeta'> & { threadId: string } {
  return { ...withShownAttachments(m), threadId: m.threadId ?? m.id };
}

/** Prisma condition: rows whose COALESCE(threadId, id) is one of `tids`. */
export function inThreads(tids: string[]): Row[] {
  return [{ threadId: { in: tids } }, { id: { in: tids }, threadId: null }];
}

/** Prisma folder condition: the mailbox without top-level Trash / Junk. */
export function threadFolders(mailboxId: string): Row {
  return { mailboxId, NOT: { parentId: null, name: { in: HIDDEN_THREAD_FOLDERS } } };
}

/** Thread rows of the mailbox the caller may read (in the query, so unreadable rows never take a capped slot). */
async function threadRowsWhere(mailboxId: string, readable?: (folderId: string) => boolean): Promise<Row> {
  if (!readable) return { deletedAt: null, folder: threadFolders(mailboxId) };
  const ids = (await prisma.folder.findMany({ where: { mailboxId }, select: { id: true } })).map((f) => f.id).filter(readable);
  return { deletedAt: null, folder: threadFolders(mailboxId), folderId: { in: ids } };
}
const NEWEST_FIRST = [{ date: 'desc' }, { id: 'desc' }];

// Sort columns of the latest row (same fields as lib/message-sort.ts); only these fixed strings reach the SQL.
const SORT_COLUMNS: Record<string, string> = { date: 'l."date"', from: 'l."fromAddr"', subject: 'l."subject"', size: 'l."rawSize"' };
// Snoozed rows are hidden in INBOX (stored as UTC timestamps without zone)
const SNOOZE_SQL = `AND ("snoozeUntil" IS NULL OR "snoozeUntil" <= (now() AT TIME ZONE 'UTC'))`;

/** Grouping key of a row: its thread, or (flat folder, Trash / Junk) the row itself. */
const tidSql = (flat: boolean): string => (flat ? '"id"' : 'COALESCE("threadId", "id")');

/** Page statement ($1 folderId, $2 limit, $3 offset): the newest row of every thread of the page. */
export function conversationPageSql(query: Record<string, unknown>, snoozeFilter: boolean, flat = false): string {
  const raw = String(query['sort'] ?? 'date');
  const field = raw in SORT_COLUMNS ? raw : 'date';
  const dir = query['dir'] === 'asc' ? 'ASC' : 'DESC';
  // shortcut: groups the whole folder per page (fine to ~50k rows per folder); for bigger folders add an expression index on (folderId, COALESCE(threadId,id), date)
  return `/* conversations:page */
WITH v AS (
  SELECT "id", ${tidSql(flat)} AS tid, "date", "fromAddr", "subject", "rawSize", "pinnedAt"
    FROM "messages"
   WHERE "folderId" = $1 AND "deletedAt" IS NULL ${snoozeFilter ? SNOOZE_SQL : ''}
), l AS (
  SELECT DISTINCT ON (tid) tid, "id", "date", "fromAddr", "subject", "rawSize"
    FROM v ORDER BY tid, "date" DESC, "id" DESC
), p AS (
  SELECT tid, MAX("pinnedAt") AS pinned FROM v GROUP BY tid
)
SELECT l.tid, l."id" FROM l JOIN p USING (tid)
 ORDER BY p.pinned DESC NULLS LAST, ${SORT_COLUMNS[field]} ${dir}${field !== 'date' ? ', l."date" DESC' : ''}, l."id" ASC
 LIMIT $2::int OFFSET $3::int`;
}

/** Thread count statement ($1 folderId). */
export function conversationTotalSql(snoozeFilter: boolean, flat = false): string {
  return `/* conversations:total */
SELECT COUNT(DISTINCT ${tidSql(flat)})::int AS total
  FROM "messages"
 WHERE "folderId" = $1 AND "deletedAt" IS NULL ${snoozeFilter ? SNOOZE_SQL : ''}`;
}

export interface ConversationListOptions {
  mailboxId: string;
  folderId: string;
  /** INBOX: snoozed rows are hidden (like the flat list). */
  snoozeFilter: boolean;
  /** ?sort=&dir= of the request. */
  query: Record<string, unknown>;
  limit: number;
  offset: number;
  /** MessageSummary select of the caller (own mailbox: with categories). */
  select: Row;
  /** Folders whose rows count for totalCount / participants (default: all). */
  readable?: (folderId: string) => boolean;
  /** Trash / Junk ({@link isHiddenThreadFolder}): every row is its own conversation. */
  flat?: boolean;
}

const tidOf = (m: Row): string => (m['threadId'] as string | null) ?? (m['id'] as string);
const byDate = (a: Row, b: Row): number =>
  new Date(a['date'] as Date).getTime() - new Date(b['date'] as Date).getTime() || String(a['id']).localeCompare(String(b['id']));

/** ConversationSummary page of a folder: `{ conversations, total }` (latest = raw summary row). */
export async function listConversations(o: ConversationListOptions): Promise<{ conversations: Row[]; total: number }> {
  const [page, totals] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ tid: string; id: string }>>(conversationPageSql(o.query, o.snoozeFilter, o.flat), o.folderId, o.limit, o.offset),
    prisma.$queryRawUnsafe<Array<{ total: number }>>(conversationTotalSql(o.snoozeFilter, o.flat), o.folderId),
  ]);
  const total = Number(totals[0]?.total ?? 0);
  if (page.length === 0) return { conversations: [], total };
  if (o.flat) return { conversations: flatConversations(page, await findMessages({ where: { id: { in: page.map((r) => r.id) } }, select: o.select })), total };
  const tids = page.map((r) => r.tid);
  const snooze = o.snoozeFilter ? { OR: [{ snoozeUntil: null }, { snoozeUntil: { lte: new Date() } }] } : {};
  const where = await threadRowsWhere(o.mailboxId, o.readable);
  const [latest, inFolder, perThread] = await Promise.all([
    findMessages({ where: { id: { in: page.map((r) => r.id) } }, select: o.select }),
    findMessages({
      where: { folderId: o.folderId, deletedAt: null, AND: [snooze, { OR: inThreads(tids) }] },
      select: { id: true, threadId: true, flags: true, smimeMeta: true, attachments: { select: { sha256: true } } },
    }),
    // one capped query per thread of the page (a cap over all of them would let one big thread crowd out the rest)
    Promise.all(tids.map(async (tid) => {
      const t = { ...where, OR: inThreads([tid]) };
      const rows = await findMessages({ where: t, select: { id: true, threadId: true, folderId: true, fromAddr: true, date: true }, orderBy: NEWEST_FIRST, take: THREAD_MESSAGE_CAP });
      return { tid, rows, totalCount: rows.length < THREAD_MESSAGE_CAP ? rows.length : await prisma.message.count({ where: t as never }) };
    })),
  ]);
  const here = new Map<string, { count: number; unread: number; hasAttachments: boolean; flagged: boolean }>();
  for (const m of inFolder) {
    const s = here.get(tidOf(m)) ?? { count: 0, unread: 0, hasAttachments: false, flagged: false };
    const flags = (m['flags'] as string[] | undefined) ?? [];
    s.count++;
    if (!flags.includes('\\Seen')) s.unread++;
    s.flagged ||= flags.includes('\\Flagged');
    s.hasAttachments ||= attachmentsOf(m).length > 0;
    here.set(tidOf(m), s);
  }
  const across = new Map<string, { totalCount: number; participants: string[] }>();
  for (const { tid, rows, totalCount } of perThread) {
    const participants: string[] = [];
    for (const m of [...rows].sort(byDate)) {
      const from = String(m['fromAddr'] ?? '').trim().toLowerCase();
      if (from && !participants.includes(from)) participants.push(from);
    }
    across.set(tid, { totalCount, participants });
  }
  const byId = new Map(latest.map((m) => [m['id'] as string, withShownAttachments(m)]));
  const conversations = page.flatMap(({ tid, id }) => {
    const row = byId.get(id);
    if (!row) return []; // expunged between the two statements
    const s = here.get(tid) ?? { count: 1, unread: 0, hasAttachments: false, flagged: false };
    const a = across.get(tid) ?? { totalCount: 0, participants: [] };
    return [{
      threadId: tid, latest: { ...row, threadId: tid }, count: s.count, totalCount: a.totalCount,
      unread: s.unread, participants: a.participants, hasAttachments: s.hasAttachments, flagged: s.flagged,
    }];
  });
  return { conversations, total };
}

const attachmentsOf = (m: Row): readonly object[] => withShownAttachments(m as { attachments?: readonly object[]; smimeMeta?: string | null }).attachments ?? [];

/** Trash / Junk: one conversation per row, its threadId as stored (null → own id), figures of the row alone. */
function flatConversations(page: Array<{ id: string }>, rows: Row[]): Row[] {
  const byId = new Map(rows.map((m) => [m['id'] as string, withShownAttachments(m)]));
  return page.flatMap(({ id }) => {
    const row = byId.get(id);
    if (!row) return []; // expunged between the two statements
    const flags = (row['flags'] as string[] | undefined) ?? [];
    const from = String(row['fromAddr'] ?? '').trim().toLowerCase();
    return [{
      threadId: tidOf(row), latest: { ...row, threadId: tidOf(row) }, count: 1, totalCount: 1,
      unread: flags.includes('\\Seen') ? 0 : 1, participants: from ? [from] : [],
      hasAttachments: attachmentsOf(row).length > 0, flagged: flags.includes('\\Flagged'),
    }];
  });
}

/**
 * ThreadMessage rows of a thread (summary + folderId / folderName / folderRole):
 * live rows outside Trash / Junk in folders the caller may read, oldest first —
 * the newest {@link THREAD_MESSAGE_CAP} of them. Empty = not found (404 for the caller).
 */
export async function loadThread(mailboxId: string, threadId: string, select: Row, readable?: (folderId: string) => boolean): Promise<Row[]> {
  const rows = await findMessages({
    where: { ...(await threadRowsWhere(mailboxId, readable)), OR: inThreads([threadId]) },
    select: { ...select, threadId: true, folderId: true, date: true },
    orderBy: NEWEST_FIRST,
    take: THREAD_MESSAGE_CAP,
  });
  if (rows.length === 0) return [];
  const folders = await prisma.folder.findMany({
    where: { id: { in: [...new Set(rows.map((m) => m['folderId'] as string))] }, mailboxId },
    select: { id: true, name: true, displayName: true, parentId: true },
  });
  const byId = new Map(folders.map((f) => [f.id, f]));
  return [...rows].sort(byDate).flatMap((m) => {
    const f = byId.get(m['folderId'] as string);
    return f ? [{ ...withShownAttachments(m), threadId: threadId, folderName: f.displayName || f.name, folderRole: folderRole(f) }] : [];
  });
}

/** Ids of the live rows of a thread in one folder (thread actions). */
export async function threadIdsInFolder(folderId: string, threadId: string): Promise<string[]> {
  return (await findMessages({
    where: { folderId, deletedAt: null, OR: inThreads([threadId]) },
    select: { id: true },
  })).map((m) => m['id'] as string);
}
