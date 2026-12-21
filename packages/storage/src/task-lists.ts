/**
 * 10.19: a user's task lists (docs/tasks.md). Every user has exactly one default list
 * ("Aufgaben"), created on first use; tasks written before 10.19 (listId null) belong to it
 * and are moved into it by {@link ensureDefaultTaskList}. List rows are written here; task
 * rows only by task-store.ts — which also deletes a list together with its tasks (DAV
 * tombstones).
 *
 * Realtime announcements stay with the callers (REST: announceOnWrite `tasks`).
 */
import type { TaskList } from '@prisma/client';
import { getProperties, getProperty, parseIcal, unescapeText } from '@coremail/core/calendar';
import { prisma } from './prisma/index.js';
import { sharedTaskListAccess, type ShareAccess } from './share-access.js';

export type StoredTaskList = TaskList;

export const DEFAULT_TASK_LIST_NAME = 'Aufgaben';
/** Upper bound of lists per user (abuse guard; the webmail shows them all in one column). */
export const MAX_TASK_LISTS = 200;
/** Gap between sort positions: a task or list inserted between two gets a free value without renumbering. */
export const TASK_SORT_STEP = 1000;

export type TaskRuleCode =
  | 'LIST_NOT_FOUND' | 'PARENT_NOT_FOUND' | 'NESTED_SUBTASK' | 'PARENT_OTHER_LIST' | 'SUBTASK_RRULE'
  | 'SUBTASK_MOVE' | 'DEFAULT_LIST' | 'TOO_MANY_LISTS' | 'TASK_NOT_IN_LIST'
  // 10.21 (task-attachments.ts; REST 409)
  | 'TASK_ATTACHMENT_LIMIT'
  // 10.23 sharing (task-store.ts *As writers, task-comments.ts)
  | 'CROSS_OWNER_MOVE' | 'ASSIGNEE_INVALID' | 'COMMENT_INVALID';

/** A request that breaks a list or subtask rule (REST: 400 `{ error, code }`). */
export class TaskRuleError extends Error {
  constructor(readonly code: TaskRuleCode, message: string) {
    super(message);
    this.name = 'TaskRuleError';
  }
}

const isUniqueViolation = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'P2002';

/**
 * The user's default list, created when missing. Idempotent and safe under concurrency: the
 * unique `defaultFor` column lets exactly one create win, the others read the winner. Tasks
 * without a list (written before 10.19) are moved into it — a no-op once done.
 */
export async function ensureDefaultTaskList(userId: string): Promise<TaskList> {
  let list = await prisma.taskList.findUnique({ where: { defaultFor: userId } });
  if (!list) {
    try {
      list = await prisma.taskList.create({
        data: { userId, name: DEFAULT_TASK_LIST_NAME, isDefault: true, defaultFor: userId, sortOrder: 0 },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      list = await prisma.taskList.findUnique({ where: { defaultFor: userId } });
      if (!list) throw err;
    }
  }
  await backfillLegacyTasks(userId, list.id);
  return list;
}

/** Caps of the REST task route (api-gateway routes/tasks.ts): 20 names of at most 50 characters. */
const MAX_CATEGORIES = 20;
const MAX_CATEGORY_LENGTH = 50;

// Same reading as caldav-server vtodo.ts (storage must not import it): CATEGORIES = every
// property, comma lists of escaped texts; RELATED-TO without RELTYPE means PARENT (RFC 5545).
function legacyVtodoFields(icalData: string): { categories: string[]; parentUid: string | null } {
  const root = parseIcal(icalData);
  const todo = root?.name === 'VTODO' ? root
    : root?.components.find((c) => c.name === 'VTODO' && !getProperty(c, 'RECURRENCE-ID'));
  if (!todo) return { categories: [], parentUid: null };
  const categories: string[] = [];
  for (const raw of getProperties(todo, 'CATEGORIES').flatMap((p) => p.value.split(/(?<!\\),/).map(unescapeText))) {
    const name = raw.trim().slice(0, MAX_CATEGORY_LENGTH);
    if (name && !categories.includes(name)) categories.push(name);
  }
  const rel = getProperties(todo, 'RELATED-TO').find((p) => (p.params['RELTYPE'] ?? 'PARENT').toUpperCase() === 'PARENT');
  return { categories: categories.slice(0, MAX_CATEGORIES), parentUid: rel ? unescapeText(rel.value).trim() || null : null };
}

/**
 * Move tasks written before 10.19 (`listId` null — the migration marker) into the default list
 * and restore what they had only in their stored VTODO: CATEGORIES and the parent relation
 * (resolved by UID among the user's tasks, kept only when the one-subtask-level rules hold).
 * Each row is written once, guarded by `listId: null`, with its `updatedAt` written back
 * unchanged (no new ETag / EAS version); parallel callers compute the same result.
 */
async function backfillLegacyTasks(userId: string, defaultListId: string): Promise<void> {
  const legacy = await prisma.task.findMany({
    where: { userId, listId: null }, select: { id: true, updatedAt: true, icalData: true, rrule: true },
  });
  if (legacy.length === 0) return;

  const parsed = new Map(legacy.map((t) => [t.id, t.icalData ? legacyVtodoFields(t.icalData) : null]));
  const wanted = new Map<string, { id: string; parentId: string | null; listId: string | null }>(); // child id → parent
  if ([...parsed.values()].some((f) => f?.parentUid)) {
    const all = await prisma.task.findMany({ where: { userId }, select: { id: true, uid: true, parentId: true, listId: true } });
    const byUid = new Map<string, typeof all[number] | null>();
    for (const t of all) {
      const uid = t.uid ?? t.id;
      byUid.set(uid, byUid.has(uid) ? null : t); // an ambiguous UID resolves to nothing
    }
    for (const t of legacy) {
      const parentUid = parsed.get(t.id)?.parentUid;
      const parent = parentUid ? byUid.get(parentUid) : null;
      if (parent && parent.id !== t.id && !parent.parentId && !t.rrule) wanted.set(t.id, parent);
    }
    // one level: a task that is (or would become) a parent stays top-level itself
    const parents = new Set([...all.filter((t) => t.parentId).map((t) => t.parentId!), ...[...wanted.values()].map((p) => p.id)]);
    for (const id of [...wanted.keys()]) if (parents.has(id)) wanted.delete(id);
  }

  for (const t of legacy) {
    const categories = parsed.get(t.id)?.categories ?? [];
    const parent = wanted.get(t.id);
    await prisma.task.updateMany({
      where: { id: t.id, listId: null },
      data: {
        // a subtask lives in its parent's list
        listId: parent?.listId ?? defaultListId,
        updatedAt: t.updatedAt,
        ...(categories.length > 0 ? { categories } : {}),
        ...(parent ? { parentId: parent.id } : {}),
      },
    });
  }
}

/** One of the user's lists, or null (another user's list counts as unknown). */
export function findOwnTaskList(userId: string, id: string): Promise<TaskList | null> {
  return prisma.taskList.findFirst({ where: { id, userId } });
}

export interface TaskListView {
  id: string;
  name: string;
  color: string;
  icon: string | null;
  sortOrder: number;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
  /** Open (not completed) top-level tasks of the list; subtasks are not counted. */
  openCount: number;
}

const view = (l: TaskList, openCount: number): TaskListView => ({
  id: l.id, name: l.name, color: l.color, icon: l.icon, sortOrder: l.sortOrder, isDefault: l.isDefault,
  createdAt: l.createdAt, updatedAt: l.updatedAt, openCount,
});

/** The user's lists in display order, with their open counts (creates the default list). */
export async function listTaskLists(userId: string): Promise<TaskListView[]> {
  await ensureDefaultTaskList(userId);
  const [lists, open] = await Promise.all([
    prisma.taskList.findMany({ where: { userId }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
    prisma.task.groupBy({
      by: ['listId'],
      where: { userId, parentId: null, status: { not: 'COMPLETED' } },
      _count: { _all: true },
    }),
  ]);
  const counts = new Map(open.map((g) => [g.listId, g._count._all]));
  return lists.map((l) => view(l, counts.get(l.id) ?? 0));
}

export interface TaskListInput {
  name?: string;
  color?: string;
  icon?: string | null;
}

/** A new list at the end of the user's lists. */
export async function createTaskList(userId: string, input: TaskListInput & { name: string }): Promise<TaskListView> {
  await ensureDefaultTaskList(userId);
  if (await prisma.taskList.count({ where: { userId } }) >= MAX_TASK_LISTS) {
    throw new TaskRuleError('TOO_MANY_LISTS', `At most ${MAX_TASK_LISTS} task lists`);
  }
  const last = await prisma.taskList.aggregate({ where: { userId }, _max: { sortOrder: true } });
  const list = await prisma.taskList.create({
    data: {
      userId, name: input.name, sortOrder: (last._max?.sortOrder ?? 0) + TASK_SORT_STEP,
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.icon !== undefined ? { icon: input.icon } : {}),
    },
  });
  return view(list, 0);
}

/** Rename / recolour / change the icon of a list (the default list too); null when unknown. */
export async function updateTaskList(userId: string, id: string, input: TaskListInput): Promise<TaskList | null> {
  const data = {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.icon !== undefined ? { icon: input.icon } : {}),
  };
  const { count } = await prisma.taskList.updateMany({ where: { id, userId }, data });
  return count === 0 ? null : findOwnTaskList(userId, id);
}

/** New order of the given lists (first = top); lists left out keep their position value. */
export async function reorderTaskLists(userId: string, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  const own = await prisma.taskList.count({ where: { userId, id: { in: unique } } });
  if (own !== unique.length) throw new TaskRuleError('LIST_NOT_FOUND', 'Unknown task list');
  await prisma.$transaction(async (tx) => {
    for (const [i, id] of unique.entries()) {
      await tx.taskList.updateMany({ where: { id, userId }, data: { sortOrder: (i + 1) * TASK_SORT_STEP } });
    }
  });
}

/** 10.23: a list shared with the user, with its access and owner. */
export interface SharedTaskListView extends TaskListView { access: ShareAccess; ownerId: string }

/** 10.23: the lists shared with the user (the owner's name, colour, icon) with their open counts. */
export async function listSharedTaskLists(userId: string): Promise<SharedTaskListView[]> {
  const access = await sharedTaskListAccess(userId);
  if (access.size === 0) return [];
  const ids = [...access.keys()];
  const [lists, open] = await Promise.all([
    prisma.taskList.findMany({ where: { id: { in: ids } }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
    prisma.task.groupBy({
      by: ['listId'],
      where: { listId: { in: ids }, parentId: null, status: { not: 'COMPLETED' }, isPrivate: false }, // grantees never see private tasks
      _count: { _all: true },
    }),
  ]);
  const counts = new Map(open.map((g) => [g.listId, g._count._all]));
  return lists.map((l) => ({ ...view(l, counts.get(l.id) ?? 0), access: access.get(l.id)!, ownerId: l.userId }));
}
