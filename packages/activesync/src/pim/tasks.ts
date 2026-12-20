/**
 * Tasks class module ([MS-ASTASK]): since 10.19 one folder per task list of the user — the
 * default list as `tasks:default` (FolderSync type 7, the 9.5 ServerId), every other list as
 * `tasks:<listId>` (type 15, user-created task folder, parent 0, the list name). FolderSync
 * announces new, renamed and deleted lists as Add / Update / Delete (folder snapshot).
 * Subtasks are synced as plain tasks (ActiveSync has no task hierarchy); a device change
 * never touches the parent, list or order of a task. MoveItems between task folders moves
 * the task to the other list (its subtasks follow; a subtask alone cannot move).
 * Writes go through the storage task writer (task-store.ts) shared with REST and CalDAV (status rules,
 * the next occurrence of a completed recurring task, list rules) and are announced to the
 * user's other clients (realtime `tasks` events).
 */
import { prisma } from '@coremail/storage/prisma';
import {
  announceUserEvent, createTaskWithRules, deleteTasks, ensureDefaultTaskList, findOwnTaskList, moveTask, updateTaskWithRules,
  TaskRuleError,
} from '@coremail/storage';
import type { UserEventAction } from '@coremail/core';
import { NO_SUBJECT, parseTask, renderTask, taskChange, type TaskRow } from './tasks-codec.js';
import { PIM_STATUS, versionOf, type PimClassModule, type PimCollection } from './types.js';

const PREFIX = 'tasks:';
export const TASKS_COLLECTION_ID = `${PREFIX}default`;
/** [MS-ASCMD] 2.2.3.186.3 FolderSync Type: 7 default tasks folder, 15 user-created tasks folder. */
const DEFAULT_TASKS_TYPE = '7';
const USER_TASKS_TYPE = '15';
/** [MS-ASCMD] 2.2.3.68.2 FilterType of the Tasks class: 8 = incomplete tasks only. */
export const INCOMPLETE_TASKS = 8;

const TASK_SELECT = {
  id: true, userId: true, subject: true, body: true, bodyHtml: true, status: true, priority: true, startDate: true,
  dueDate: true, completedAt: true, reminder: true, isPrivate: true, rrule: true, categories: true, updatedAt: true,
} as const;

function announce(userId: string, action: UserEventAction, ids: string[]): void {
  announceUserEvent(userId, { type: 'tasks', action, ids });
}

/** The tasks of a collection: the user's tasks of its list (col.key = list id). */
const inList = (col: PimCollection) => ({ userId: col.userId, listId: col.key });

async function findTask(col: PimCollection, id: string) {
  return prisma.task.findFirst({ where: { id, ...inList(col) } });
}

export const tasksModule: PimClassModule<TaskRow> = {
  className: 'Tasks',
  idPrefix: PREFIX,
  feature: 'tasks',

  async folders(userId) {
    // also moves tasks written before 10.19 (no list) into the default list
    await ensureDefaultTaskList(userId);
    const lists = await prisma.taskList.findMany({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, name: true, isDefault: true },
    });
    return lists.map((l) => l.isDefault
      ? { serverId: TASKS_COLLECTION_ID, displayName: l.name, type: DEFAULT_TASKS_TYPE }
      : { serverId: PREFIX + l.id, displayName: l.name, type: USER_TASKS_TYPE });
  },

  async collection(userId, collectionId) {
    if (!collectionId.startsWith(PREFIX)) return null;
    const def = await ensureDefaultTaskList(userId);
    if (collectionId === TASKS_COLLECTION_ID) return { id: collectionId, userId, key: def.id };
    const id = collectionId.slice(PREFIX.length);
    // the default list only under its 9.5 ServerId
    const list = id === def.id ? null : await findOwnTaskList(userId, id);
    return list ? { id: collectionId, userId, key: list.id } : null;
  },

  async states(col, filterType) {
    const rows = await prisma.task.findMany({ where: inList(col), select: { id: true, updatedAt: true, status: true } });
    return rows.map((r) => ({
      serverId: r.id,
      version: versionOf(r.updatedAt),
      inFilter: filterType !== INCOMPLETE_TASKS || r.status !== 'COMPLETED',
    }));
  },

  async load(col, ids) {
    if (ids.length === 0) return [];
    return prisma.task.findMany({ where: { ...inList(col), id: { in: ids } }, select: TASK_SELECT });
  },

  rowId: (row) => row.id,
  rowVersion: (row) => versionOf(row.updatedAt),
  render: (row, ctx) => renderTask(row, ctx),

  async create(col, data, ctx) {
    const { columns, patch } = taskChange(parseTask(data), null, ctx);
    const task = await createTaskWithRules(col.userId, columns.subject ?? NO_SUBJECT, { ...columns, listId: col.key }, patch, ctx.now);
    announce(col.userId, 'create', [task.id]);
    return { ok: true, serverId: task.id, version: versionOf(task.updatedAt) };
  },

  async update(col, serverId, data, ctx) {
    const task = await findTask(col, serverId);
    if (!task) return { ok: false, status: PIM_STATUS.OBJECT_NOT_FOUND };
    // the columns never carry list, parent or order: a device edit keeps the task where it is
    const { columns, patch } = taskChange(parseTask(data), task, ctx);
    let result;
    try {
      result = await updateTaskWithRules(task, columns, patch, ctx.now);
    } catch (err) {
      // 10.19: e.g. a Recurrence on a task that is a subtask in the webmail (subtasks never repeat)
      if (err instanceof TaskRuleError) return { ok: false, status: PIM_STATUS.CONVERSION_ERROR };
      throw err;
    }
    const { updated, created: next } = result;
    if (!updated) return { ok: false, status: PIM_STATUS.OBJECT_NOT_FOUND };
    announce(col.userId, 'update', [updated.id]);
    if (next) announce(col.userId, 'create', [next.id]);
    // a completed recurring task lost its rule to the next one: the device gets the change
    return { ok: true, serverId: updated.id, version: versionOf(updated.updatedAt), ...(next ? { normalized: true } : {}) };
  },

  async remove(col, serverId) {
    const task = await findTask(col, serverId);
    if (!task) return false;
    // 10.19: its subtasks go with it (each with a DAV tombstone)
    announce(col.userId, 'delete', await deleteTasks(task.userId, [task.id]));
    return true;
  },

  async fingerprint(col) {
    const [count, newest] = await Promise.all([
      prisma.task.count({ where: inList(col) }),
      prisma.task.aggregate({ where: inList(col), _max: { updatedAt: true } }),
    ]);
    return `${count}:${newest._max.updatedAt?.getTime() ?? 0}`;
  },

  async move(src, dst, serverId) {
    if (!(await findTask(src, serverId))) return { ok: false, status: PIM_STATUS.OBJECT_NOT_FOUND };
    let moved;
    try {
      // its subtasks follow (they leave the source folder on the next Sync); a subtask alone cannot move
      moved = await moveTask(src.userId, serverId, dst.key);
    } catch (err) {
      if (err instanceof TaskRuleError) return { ok: false, status: PIM_STATUS.CONVERSION_ERROR };
      throw err;
    }
    if (!moved) return { ok: false, status: PIM_STATUS.OBJECT_NOT_FOUND };
    announce(src.userId, 'update', [moved.id]);
    return { ok: true, serverId: moved.id, version: versionOf(moved.updatedAt) };
  },
};
