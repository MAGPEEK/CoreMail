/**
 * 10.23: sharing task lists and notebooks (docs/tasks.md, docs/notes.md) — the one place that
 * decides who may see or change a list / notebook and what is in it, and the only writer of
 * `TaskListShare` / `NotebookShare` rows.
 *
 *  - Shared data stays the owner's: `Task.userId` / `Note.userId` = the list / notebook owner,
 *    also when a grantee writes it. Callers resolve the access here and pass the owner's id
 *    to the existing writers (task-store, task-attachments, note-store).
 *  - Access: `owner` (the row's userId), `write` / `read` (a share of the caller). Unknown and
 *    no access are the same `null` — REST answers both 404, never a hint.
 *  - A share covers exactly that list / notebook (not the child notebooks).
 *  - Grantees never see the owner's note trash: a trashed note resolves to null for them.
 *
 * Realtime announcements and audit stay with the callers (REST); {@link taskListAudience} /
 * {@link notebookAudience} name who hears about a change.
 */
import type { Note, Notebook, SharePermission, Task, TaskList } from '@prisma/client';
import { prisma } from './prisma/index.js';

export type ShareAccess = 'owner' | 'write' | 'read';
export type { SharePermission };

/** Shares per list / notebook (abuse guard; the webmail shows every member). */
export const MAX_SHARES_PER_COLLECTION = 50;

const accessOf = (p: SharePermission): ShareAccess => (p === 'WRITE' ? 'write' : 'read');
/** True for `owner` and `write`. */
export const canWrite = (a: ShareAccess | null | undefined): boolean => a === 'owner' || a === 'write';

// ── task lists ──────────────────────────────────────────────────────────────

/** A list the caller may see, with its access; null when unknown or not shared with the caller. */
export async function resolveTaskList(userId: string, listId: string): Promise<{ list: TaskList; access: ShareAccess } | null> {
  const list = await prisma.taskList.findFirst({ where: { id: listId } });
  if (!list) return null;
  if (list.userId === userId) return { list, access: 'owner' };
  const share = await prisma.taskListShare.findFirst({ where: { listId, granteeId: userId }, select: { permission: true } });
  return share ? { list, access: accessOf(share.permission) } : null;
}

export async function taskListAccess(userId: string, listId: string): Promise<ShareAccess | null> {
  return (await resolveTaskList(userId, listId))?.access ?? null;
}

/**
 * A task the caller may see (through its list), with its access; null otherwise.
 * A private task (`isPrivate`, iCal CLASS PRIVATE / CONFIDENTIAL) and the subtasks of one are
 * the owner's alone: grantees get null (REST 404 for detail, edits, comments, attachments).
 */
export async function resolveTask(userId: string, taskId: string): Promise<{ task: Task; access: ShareAccess } | null> {
  const task = await prisma.task.findFirst({ where: { id: taskId } });
  if (!task) return null;
  if (task.userId === userId) return { task, access: 'owner' };
  if (!task.listId || task.isPrivate) return null; // a task from before 10.19 lives in its owner's default list only
  if (task.parentId && (await prisma.task.count({ where: { id: task.parentId, isPrivate: true } })) > 0) return null;
  const share = await prisma.taskListShare.findFirst({ where: { listId: task.listId, granteeId: userId }, select: { permission: true } });
  return share ? { task, access: accessOf(share.permission) } : null;
}

/** Lists shared with the caller → its access. */
export async function sharedTaskListAccess(userId: string): Promise<Map<string, ShareAccess>> {
  const rows = await prisma.taskListShare.findMany({ where: { granteeId: userId }, select: { listId: true, permission: true } });
  return new Map(rows.map((r) => [r.listId, accessOf(r.permission)]));
}

/** Ids of every list the caller may see (own first, then shared ones). */
export async function accessibleTaskListIds(userId: string): Promise<string[]> {
  const own = await prisma.taskList.findMany({ where: { userId }, select: { id: true } });
  return [...own.map((l) => l.id), ...(await sharedTaskListAccess(userId)).keys()];
}

/** Owners and grantees of the given lists (who hears about a change in them). */
export async function taskListAudience(listIds: Iterable<string>): Promise<string[]> {
  const ids = [...new Set(listIds)];
  if (ids.length === 0) return [];
  const [lists, shares] = await Promise.all([
    prisma.taskList.findMany({ where: { id: { in: ids } }, select: { userId: true } }),
    prisma.taskListShare.findMany({ where: { listId: { in: ids } }, select: { granteeId: true } }),
  ]);
  return [...new Set([...lists.map((l) => l.userId), ...shares.map((s) => s.granteeId)])];
}

/**
 * The tasks of `rows` that `userId` may see: own rows, and other owners' rows that are not
 * private and not a subtask of a private task (same rule as {@link resolveTask}).
 */
export async function visibleTasks<T extends Pick<Task, 'userId' | 'isPrivate' | 'parentId'>>(userId: string, rows: T[]): Promise<T[]> {
  const parentIds = [...new Set(rows.flatMap((t) => (t.userId !== userId && !t.isPrivate && t.parentId ? [t.parentId] : [])))];
  const privateParents = parentIds.length === 0 ? new Set<string>()
    : new Set((await prisma.task.findMany({ where: { id: { in: parentIds }, isPrivate: true }, select: { id: true } })).map((p) => p.id));
  return rows.filter((t) => t.userId === userId || (!t.isPrivate && !(t.parentId && privateParents.has(t.parentId))));
}

/** True when `userId` may be the assignee of a task of the list: its owner or a grantee. */
export async function isTaskListMember(list: Pick<TaskList, 'id' | 'userId'>, userId: string): Promise<boolean> {
  if (list.userId === userId) return true;
  return (await prisma.taskListShare.count({ where: { listId: list.id, granteeId: userId } })) > 0;
}

// ── notebooks ───────────────────────────────────────────────────────────────

export async function resolveNotebook(userId: string, notebookId: string): Promise<{ notebook: Notebook; access: ShareAccess } | null> {
  const notebook = await prisma.notebook.findFirst({ where: { id: notebookId } });
  if (!notebook) return null;
  if (notebook.userId === userId) return { notebook, access: 'owner' };
  const share = await prisma.notebookShare.findFirst({ where: { notebookId, granteeId: userId }, select: { permission: true } });
  return share ? { notebook, access: accessOf(share.permission) } : null;
}

export async function notebookAccess(userId: string, notebookId: string): Promise<ShareAccess | null> {
  return (await resolveNotebook(userId, notebookId))?.access ?? null;
}

/** A note the caller may see, with its access; grantees never see trashed notes. */
export async function resolveNote(userId: string, noteId: string): Promise<{ note: Note; access: ShareAccess } | null> {
  const note = await prisma.note.findFirst({ where: { id: noteId } });
  if (!note) return null;
  if (note.userId === userId) return { note, access: 'owner' };
  if (!note.notebookId || note.deletedAt) return null;
  const share = await prisma.notebookShare.findFirst({ where: { notebookId: note.notebookId, granteeId: userId }, select: { permission: true } });
  return share ? { note, access: accessOf(share.permission) } : null;
}

export async function sharedNotebookAccess(userId: string): Promise<Map<string, ShareAccess>> {
  const rows = await prisma.notebookShare.findMany({ where: { granteeId: userId }, select: { notebookId: true, permission: true } });
  return new Map(rows.map((r) => [r.notebookId, accessOf(r.permission)]));
}

export async function accessibleNotebookIds(userId: string): Promise<string[]> {
  const own = await prisma.notebook.findMany({ where: { userId }, select: { id: true } });
  return [...own.map((n) => n.id), ...(await sharedNotebookAccess(userId)).keys()];
}

export async function notebookAudience(notebookIds: Iterable<string>): Promise<string[]> {
  const ids = [...new Set(notebookIds)];
  if (ids.length === 0) return [];
  const [books, shares] = await Promise.all([
    prisma.notebook.findMany({ where: { id: { in: ids } }, select: { userId: true } }),
    prisma.notebookShare.findMany({ where: { notebookId: { in: ids } }, select: { granteeId: true } }),
  ]);
  return [...new Set([...books.map((b) => b.userId), ...shares.map((s) => s.granteeId)])];
}

// ── share rows (owner-only operations; the caller checked ownership) ─────────

export type ShareKind = 'taskList' | 'notebook';

export interface SharePerson { id: string; name: string; email: string }

export interface ShareRow { id: string; granteeId: string; permission: SharePermission; createdAt: Date }

export interface ShareView { id: string; user: SharePerson; permission: SharePermission; createdAt: Date }

/** A member of a shared list / notebook: owner first, then the grantees. */
export interface ShareMember extends SharePerson { permission: SharePermission | 'OWNER' }

/** Codes of {@link ShareRuleError} (REST 400 / 409). */
export type ShareRuleCode = 'SHARE_GRANTEE_INVALID' | 'TOO_MANY_SHARES';

export class ShareRuleError extends Error {
  constructor(readonly code: ShareRuleCode, message: string) {
    super(message);
    this.name = 'ShareRuleError';
  }
}

// The two share tables have the same columns except the collection key.
interface ShareTable {
  findMany(a: unknown): Promise<ShareRow[]>;
  findFirst(a: unknown): Promise<ShareRow | null>;
  count(a: unknown): Promise<number>;
  create(a: unknown): Promise<ShareRow>;
  update(a: unknown): Promise<ShareRow>;
  deleteMany(a: unknown): Promise<{ count: number }>;
}
function table(kind: ShareKind, db: typeof prisma = prisma): { model: ShareTable; key: 'listId' | 'notebookId' } {
  return kind === 'taskList'
    ? { model: db.taskListShare as unknown as ShareTable, key: 'listId' }
    : { model: db.notebookShare as unknown as ShareTable, key: 'notebookId' };
}

/** Users by id as {@link SharePerson} (missing ids are left out). */
export async function sharePeople(ids: Iterable<string>): Promise<Map<string, SharePerson>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const users = await prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, email: true, displayName: true } });
  return new Map(users.map((u) => [u.id, { id: u.id, name: u.displayName || u.email, email: u.email }]));
}

/** The shares of a list / notebook, oldest first. */
export async function listShares(kind: ShareKind, targetId: string): Promise<ShareView[]> {
  const { model, key } = table(kind);
  const rows = await model.findMany({ where: { [key]: targetId }, orderBy: { createdAt: 'asc' } });
  const people = await sharePeople(rows.map((r) => r.granteeId));
  return rows.flatMap((r) => {
    const user = people.get(r.granteeId);
    return user ? [{ id: r.id, user, permission: r.permission, createdAt: r.createdAt }] : [];
  });
}

/** Members of each given collection (owner first) — empty for a collection without shares. */
export async function shareMembers(kind: ShareKind, targets: Array<{ id: string; userId: string }>): Promise<Map<string, ShareMember[]>> {
  const out = new Map<string, ShareMember[]>();
  if (targets.length === 0) return out;
  const { model, key } = table(kind);
  const rows = await model.findMany({
    where: { [key]: { in: targets.map((t) => t.id) } }, orderBy: { createdAt: 'asc' },
  }) as Array<ShareRow & Record<string, string>>;
  const people = await sharePeople([...targets.map((t) => t.userId), ...rows.map((r) => r.granteeId)]);
  for (const t of targets) {
    const grants = rows.filter((r) => r[key] === t.id).slice(0, MAX_SHARES_PER_COLLECTION);
    const owner = people.get(t.userId);
    if (grants.length === 0 || !owner) { out.set(t.id, []); continue; }
    out.set(t.id, [
      { ...owner, permission: 'OWNER' },
      ...grants.flatMap((g) => { const p = people.get(g.granteeId); return p ? [{ ...p, permission: g.permission }] : []; }),
    ]);
  }
  return out;
}

/**
 * Shares a collection with `granteeId` (upsert: an existing grantee gets the new permission).
 * `created` tells a new share from a changed one (the REST route mails only new ones).
 */
export async function upsertShare(
  kind: ShareKind, ownerId: string, targetId: string, granteeId: string, permission: SharePermission,
): Promise<{ share: ShareRow; created: boolean }> {
  if (granteeId === ownerId) throw new ShareRuleError('SHARE_GRANTEE_INVALID', 'Unknown person');
  const { model, key } = table(kind);
  const existing = await model.findFirst({ where: { [key]: targetId, granteeId } });
  if (existing) return { share: await model.update({ where: { id: existing.id }, data: { permission } }), created: false };
  if (await model.count({ where: { [key]: targetId } }) >= MAX_SHARES_PER_COLLECTION) {
    throw new ShareRuleError('TOO_MANY_SHARES', `At most ${MAX_SHARES_PER_COLLECTION} shares`);
  }
  try {
    return { share: await model.create({ data: { [key]: targetId, ownerId, granteeId, permission } }), created: true };
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== 'P2002') throw err;
    const raced = await model.findFirst({ where: { [key]: targetId, granteeId } });
    if (!raced) throw err;
    return { share: await model.update({ where: { id: raced.id }, data: { permission } }), created: false };
  }
}

/** One share of a collection, or null. */
export async function findShare(kind: ShareKind, targetId: string, shareId: string): Promise<ShareRow | null> {
  const { model, key } = table(kind);
  return model.findFirst({ where: { id: shareId, [key]: targetId } });
}

/** The caller's own share of a collection (to leave it), or null. */
export async function findOwnShare(kind: ShareKind, targetId: string, granteeId: string): Promise<ShareRow | null> {
  const { model, key } = table(kind);
  return model.findFirst({ where: { [key]: targetId, granteeId } });
}

export async function updateSharePermission(kind: ShareKind, targetId: string, shareId: string, permission: SharePermission): Promise<ShareRow | null> {
  const share = await findShare(kind, targetId, shareId);
  if (!share) return null;
  return table(kind).model.update({ where: { id: share.id }, data: { permission } });
}

/**
 * Removes a share. For a task list the grantee's assignments in that list end in the same
 * transaction (an assignee is always a member). False when unknown.
 */
export async function removeShare(kind: ShareKind, targetId: string, shareId: string): Promise<ShareRow | null> {
  const share = await findShare(kind, targetId, shareId);
  if (!share) return null;
  await prisma.$transaction(async (tx) => {
    const { model, key } = table(kind, tx as unknown as typeof prisma);
    await model.deleteMany({ where: { id: share.id, [key]: targetId } });
    if (kind === 'taskList') {
      await tx.task.updateMany({ where: { listId: targetId, assigneeId: share.granteeId }, data: { assigneeId: null } });
    }
  });
  return share;
}
