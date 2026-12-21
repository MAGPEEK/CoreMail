/**
 * 9.5: the one task writer with the status rules (task-rules.ts) — shared by the REST
 * task routes (api-gateway), the CalDAV task list (caldav-server) and the ActiveSync Tasks
 * class, so all of them keep status, % complete and completion date consistent, create the
 * next task of a completed recurring task exactly once and never revive the rule of a
 * completed occurrence.
 *
 * 10.19 (docs/tasks.md): lists, one subtask level and manual order — a new task joins the
 * user's default list (or its parent's list) at the end; a subtask's parent is a top-level
 * task of the same user and list, a subtask never repeats; moving a parent to another list
 * moves its subtasks; deleting a task deletes its subtasks, deleting a list its tasks — always
 * with DAV tombstones. The reminder worker's fired marker is written here too.
 * 10.21: `myDayDate` is an ordinary column (REST only); deleting tasks releases their
 * attachment objects (task-attachments.ts).
 *
 * Realtime announcements stay with the callers (REST: announceOnWrite, CalDAV and
 * ActiveSync: announceUserEvent with the saved and the next task) — they know the acting
 * user and the protocol.
 */
import type { Prisma, Task } from '@prisma/client';
import { prisma } from './prisma/index.js';
import {
  applyTaskProgress, nextTaskOccurrence, normTaskStatus, type TaskProgress, type TaskProgressPatch,
} from './task-rules.js';
import { davTaskCollection, deleteWithTombstones } from './dav-tombstones.js';
import { ensureDefaultTaskList, findOwnTaskList, TASK_SORT_STEP, TaskRuleError } from './task-lists.js';
import { releaseTaskAttachmentObjects } from './task-attachments.js';
import { canWrite, isTaskListMember, resolveTask, resolveTaskList } from './share-access.js';
import type { TaskList } from '@prisma/client';

/** A task row (Prisma model Task). */
export type StoredTask = Task;

/**
 * 10.24.8: a conditional write (expected `updatedAt`, CalDAV / CardDAV If-Match) found the row
 * changed or gone since it was read; nothing was written. DAV answers 412 (the client re-syncs).
 */
export class StaleWriteError extends Error {
  constructor() {
    super('The row was changed meanwhile');
    this.name = 'StaleWriteError';
  }
}

/** Task columns a writer may set (absent = keep). Progress columns go through {@link TaskProgressPatch}. */
export interface TaskColumns {
  subject?: string;
  body?: string;
  bodyHtml?: string;
  priority?: string;
  reminderByMail?: boolean;
  isPrivate?: boolean;
  totalWorkMinutes?: number | null;
  actualWorkMinutes?: number | null;
  mileage?: string;
  billingInfo?: string;
  companies?: string;
  dueDate?: Date | null;
  startDate?: Date | null;
  reminder?: Date | null;
  rrule?: string | null;
  /** 9.5 CalDAV: iCal UID (null = the task id) and the VTODO the client stored. */
  uid?: string | null;
  icalData?: string | null;
  /** 10.19: one of the user's lists (absent on create = the default list / the parent's list). */
  listId?: string;
  /** 10.19: parent task (null = top-level). */
  parentId?: string | null;
  /** 10.19: position among its siblings (absent on create / list change = at the end). */
  sortOrder?: number;
  categories?: string[];
  /** 10.21: "Mein Tag" date (YYYY-MM-DD, null = not in My Day); REST only. */
  myDayDate?: string | null;
  /** 10.23: assignee (a member of the task's list; checked by {@link updateTaskAs}); REST only. */
  assigneeId?: string | null;
}

const NEW_TASK: TaskProgress = { status: 'NOT_STARTED', percentComplete: 0, completedAt: null };

const sameTime = (a: Date | null, b: Date | null): boolean => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/** Sort position after the last sibling (same list and parent). */
async function endOfList(userId: string, listId: string, parentId: string | null): Promise<number> {
  const last = await prisma.task.aggregate({ where: { userId, listId, parentId }, _max: { sortOrder: true } });
  return (last._max?.sortOrder ?? 0) + TASK_SORT_STEP;
}

interface Placement { listId?: string; parentId?: string | null; sortOrder?: number }

/**
 * List / parent / position of a new task (`task` null) or of an update, after the 10.19
 * rules; throws {@link TaskRuleError}. Only the fields to write are returned.
 */
async function placement(userId: string, task: Task | null, columns: TaskColumns, rrule: string | null): Promise<Placement> {
  const parentId = columns.parentId !== undefined ? columns.parentId : task?.parentId ?? null;
  const parentChanged = columns.parentId !== undefined && columns.parentId !== (task?.parentId ?? null);
  // an update that touches neither list, parent nor (on a subtask) the rule needs no lookup
  if (task && !parentChanged && columns.listId === undefined && !(parentId && rrule)) return {};

  let listId = columns.listId;
  if (parentId) {
    if (rrule) throw new TaskRuleError('SUBTASK_RRULE', 'A subtask cannot repeat');
    const parent = await prisma.task.findFirst({ where: { id: parentId, userId }, select: { id: true, parentId: true, listId: true } });
    if (!parent || parent.id === task?.id) throw new TaskRuleError('PARENT_NOT_FOUND', 'Unknown parent task');
    if (parent.parentId) throw new TaskRuleError('NESTED_SUBTASK', 'A subtask cannot have subtasks');
    if (task && parentChanged && await prisma.task.count({ where: { parentId: task.id } }) > 0) {
      throw new TaskRuleError('NESTED_SUBTASK', 'A task with subtasks cannot become a subtask');
    }
    const parentList = parent.listId ?? (await ensureDefaultTaskList(userId)).id;
    if (listId !== undefined && listId !== parentList) {
      throw new TaskRuleError(task && !parentChanged ? 'SUBTASK_MOVE' : 'PARENT_OTHER_LIST', 'A subtask stays in the list of its parent');
    }
    listId = parentList;
  } else if (listId !== undefined) {
    if (!(await findOwnTaskList(userId, listId))) throw new TaskRuleError('LIST_NOT_FOUND', 'Unknown task list');
  } else if (!task) {
    listId = (await ensureDefaultTaskList(userId)).id;
  }

  const moved = listId !== undefined && listId !== (task?.listId ?? null);
  const out: Placement = {
    ...(moved ? { listId } : {}),
    ...(columns.parentId !== undefined ? { parentId: columns.parentId } : {}),
  };
  // a new task, or one that changed list or parent, goes to the end unless a position was given
  const target = listId ?? task?.listId;
  if (columns.sortOrder === undefined && target && (!task || moved || parentChanged)) {
    out.sortOrder = await endOfList(userId, target, parentId);
  }
  return out;
}

/** Create a task; `id` is the CalDAV resource name (absent = generated). */
export async function createTaskWithRules(
  userId: string,
  subject: string,
  columns: TaskColumns,
  patch: TaskProgressPatch,
  now = new Date(),
  id?: string,
): Promise<Task> {
  const progress = applyTaskProgress(NEW_TASK, patch, now);
  const placed = await placement(userId, null, columns, columns.rrule ?? null);
  return prisma.task.create({
    data: { ...columns, ...placed, ...(id !== undefined ? { id } : {}), userId, subject, ...progress },
  });
}

export interface TaskUpdateResult {
  /** The task after the write; null when it vanished meanwhile. */
  updated: Task | null;
  /** The next task of a completed recurring task. */
  created: Task | null;
}

/**
 * A task that is completed and stays completed keeps its stored rule: completing a recurring
 * task handed the rule to the next task, so a client sending the completed occurrence again
 * (a retry, a stale local copy with its RRULE / Recurrence) must not revive the series on it
 * — reopened later, it would create a second next task. Reopening it with a rule is the
 * client's explicit choice.
 */
function withKeptRule(task: Task, columns: TaskColumns, status: TaskProgress['status']): TaskColumns {
  if (normTaskStatus(task.status) !== 'COMPLETED' || status !== 'COMPLETED' || columns.rrule === undefined) return columns;
  const kept = { ...columns };
  delete kept.rrule;
  return kept;
}

/**
 * Update a task: only the given columns change; the progress patch goes through the
 * status rules. Completing a recurring occurrence removes its rule and creates the next
 * task — as a conditional update (only while the task is still open) in one transaction
 * with the creation, so a concurrent or repeated completion creates nothing.
 * 10.19: list / parent rules ({@link TaskRuleError}); a parent that changes list takes its
 * subtasks along; a new reminder time clears the fired marker (the same time sent again —
 * every CalDAV PUT / EAS Sync does — keeps it).
 * 10.24.8: `expectedUpdatedAt` (CalDAV) writes only while the row still carries that version —
 * {@link StaleWriteError} otherwise, nothing written.
 */
export async function updateTaskWithRules(
  task: Task,
  columns: TaskColumns,
  patch: TaskProgressPatch,
  now = new Date(),
  expectedUpdatedAt?: Date,
): Promise<TaskUpdateResult> {
  const current: TaskProgress = { status: normTaskStatus(task.status), percentComplete: task.percentComplete, completedAt: task.completedAt };
  const progressTouched = Object.keys(patch).length > 0;
  const progress = progressTouched ? applyTaskProgress(current, patch, now) : current;
  const written = withKeptRule(task, columns, progress.status);
  const rrule = written.rrule !== undefined ? written.rrule : task.rrule;
  const placed = await placement(task.userId, task, written, rrule);
  const justCompleted = progress.status === 'COMPLETED' && current.status !== 'COMPLETED';
  const next = justCompleted && rrule
    ? nextTaskOccurrence({
        rrule,
        dueDate: columns.dueDate !== undefined ? columns.dueDate : task.dueDate,
        startDate: columns.startDate !== undefined ? columns.startDate : task.startDate,
        reminder: columns.reminder !== undefined ? columns.reminder : task.reminder,
      })
    : null;

  // only the fields that were sent (a one-field update must not rewrite the others)
  const data = {
    ...written,
    ...placed,
    ...(progressTouched ? progress : {}),
    ...(justCompleted && rrule ? { rrule: null } : {}),
    ...(written.reminder !== undefined && !sameTime(written.reminder, task.reminder) ? { reminderFiredAt: null } : {}),
  };
  // a top-level task that changed list takes its subtasks along (same transaction)
  const parentAfter = placed.parentId !== undefined ? placed.parentId : task.parentId;
  const childList = placed.listId !== undefined && !parentAfter ? placed.listId : null;
  const moveChildren = async (tx: Prisma.TransactionClient): Promise<void> => {
    if (!childList) return;
    await tx.task.updateMany({ where: { parentId: task.id, userId: task.userId }, data: { listId: childList } });
    // 10.23: a subtask's assignee who is no member of the new list loses the assignment
    const kids = await tx.task.findMany({ where: { parentId: task.id, userId: task.userId }, select: { id: true, assigneeId: true } });
    const assigned = kids.filter((k) => k.assigneeId && k.assigneeId !== task.userId);
    if (assigned.length === 0) return;
    const members = new Set((await tx.taskListShare.findMany({ where: { listId: childList }, select: { granteeId: true } })).map((m) => m.granteeId));
    const strays = assigned.filter((k) => !members.has(k.assigneeId!)).map((k) => k.id);
    if (strays.length > 0) await tx.task.updateMany({ where: { id: { in: strays }, userId: task.userId }, data: { assigneeId: null } });
  };

  const guard = expectedUpdatedAt ? { updatedAt: expectedUpdatedAt } : {};
  if (!next) {
    if (!childList && !expectedUpdatedAt) return { updated: await prisma.task.update({ where: { id: task.id }, data }), created: null };
    return prisma.$transaction(async (tx) => {
      let updated: Task;
      if (expectedUpdatedAt) {
        const won = await tx.task.updateMany({ where: { id: task.id, userId: task.userId, ...guard }, data });
        const row = won.count === 0 ? null : await tx.task.findFirst({ where: { id: task.id, userId: task.userId } });
        if (!row) throw new StaleWriteError();
        updated = row;
      } else {
        updated = await tx.task.update({ where: { id: task.id }, data });
      }
      await moveChildren(tx);
      return { updated, created: null };
    });
  }
  return prisma.$transaction(async (tx) => {
    const won = await tx.task.updateMany({ where: { id: task.id, userId: task.userId, status: { not: 'COMPLETED' }, ...guard }, data });
    if (won.count === 0 && expectedUpdatedAt) throw new StaleWriteError();
    const row = await tx.task.findFirst({ where: { id: task.id, userId: task.userId } });
    if (won.count === 0 || !row) return { updated: row, created: null };
    await moveChildren(tx);
    const created = await tx.task.create({
      data: {
        userId: task.userId, subject: row.subject, body: row.body, bodyHtml: row.bodyHtml,
        priority: row.priority, reminderByMail: row.reminderByMail, isPrivate: row.isPrivate,
        totalWorkMinutes: row.totalWorkMinutes, mileage: row.mileage, billingInfo: row.billingInfo,
        companies: row.companies, status: 'NOT_STARTED', percentComplete: 0,
        rrule: next.rrule, dueDate: next.dueDate, startDate: next.startDate, reminder: next.reminder,
        // 10.19: the next task stays in the list, at the place of this one, with its categories
        ...(row.listId !== null ? { listId: row.listId } : {}),
        sortOrder: row.sortOrder, categories: row.categories,
        // the next task is a new CalDAV resource (own UID = its id); the client's other
        // properties (CATEGORIES …) carry over through the stored VTODO
        ...(row.icalData !== null ? { icalData: row.icalData } : {}),
      },
    });
    return { updated: row, created };
  });
}

/**
 * 10.19: delete tasks of the user together with their subtasks, with one DAV tombstone each
 * (CalDAV sync-collection), in one transaction; `then` runs inside it (the list delete).
 * Returns the deleted ids (requested + subtasks); ids of other users are ignored.
 * 10.24.8: `expectedUpdatedAt` (CalDAV) deletes only while every requested task still carries
 * that version — {@link StaleWriteError} otherwise, nothing deleted.
 */
export async function deleteTasks(
  userId: string,
  ids: string[],
  then?: (tx: Prisma.TransactionClient) => Promise<unknown>,
  expectedUpdatedAt?: Date,
): Promise<string[]> {
  const rows = ids.length === 0 ? [] : await prisma.task.findMany({
    where: { userId, OR: [{ id: { in: ids } }, { parentId: { in: ids } }] },
    select: { id: true },
  });
  const all = rows.map((r) => r.id);
  if (all.length === 0 && expectedUpdatedAt && ids.length > 0) throw new StaleWriteError();
  if (all.length === 0 && !then) return [];
  // 10.21: their attachment objects go after the commit, unless other rows share them
  const keys = all.length === 0 ? [] : (await prisma.taskAttachment.findMany({
    where: { taskId: { in: all } }, select: { storageKey: true },
  })).map((a) => a.storageKey);
  await deleteWithTombstones(davTaskCollection(userId), all, false, async (tx) => {
    if (expectedUpdatedAt) {
      const gone = await tx.task.deleteMany({ where: { userId, id: { in: ids }, updatedAt: expectedUpdatedAt } });
      if (gone.count !== new Set(ids).size) throw new StaleWriteError(); // rolls the transaction back
    }
    if (all.length > 0) {
      await tx.taskAttachment.deleteMany({ where: { taskId: { in: all } } }); // the FK cascades too; explicit for clarity
      await tx.task.deleteMany({ where: { userId, id: { in: all } } });
    }
    if (then) await then(tx);
  });
  if (keys.length > 0) await releaseTaskAttachmentObjects(keys);
  return all;
}

/**
 * 10.19: delete a list with all its tasks (tombstones through {@link deleteTasks}). The
 * default list cannot be deleted. Returns the deleted task ids, null when the list is unknown.
 */
export async function deleteTaskList(userId: string, listId: string): Promise<string[] | null> {
  const list = await findOwnTaskList(userId, listId);
  if (!list) return null;
  if (list.isDefault) throw new TaskRuleError('DEFAULT_LIST', 'The default list cannot be deleted');
  const ids = (await prisma.task.findMany({ where: { userId, listId }, select: { id: true } })).map((r) => r.id);
  return deleteTasks(userId, ids, (tx) => tx.taskList.delete({ where: { id: listId } }));
}

/**
 * 10.19: move a task to a list (its subtasks follow), at `sortOrder` or the end. A subtask
 * moves only with its parent ({@link TaskRuleError} SUBTASK_MOVE). Null when unknown.
 */
export async function moveTask(userId: string, taskId: string, listId: string, sortOrder?: number): Promise<Task | null> {
  const task = await prisma.task.findFirst({ where: { id: taskId, userId } });
  if (!task) return null;
  const { updated } = await updateTaskWithRules(task, { listId, ...(sortOrder !== undefined ? { sortOrder } : {}) }, {});
  return updated;
}

/**
 * 10.19: new order of tasks of one list (first = top): positions 1000, 2000, … in the given
 * order; tasks left out keep theirs. Every id must be a task of the user in that list.
 */
export async function reorderTasks(userId: string, listId: string, ids: string[]): Promise<void> {
  const list = await findOwnTaskList(userId, listId);
  if (!list) throw new TaskRuleError('LIST_NOT_FOUND', 'Unknown task list');
  if (list.isDefault) await ensureDefaultTaskList(userId); // old tasks join the default list first
  const unique = [...new Set(ids)];
  const inList = await prisma.task.count({ where: { userId, listId, id: { in: unique } } });
  if (inList !== unique.length) throw new TaskRuleError('TASK_NOT_IN_LIST', 'Every task must belong to the list');
  await prisma.$transaction(async (tx) => {
    for (const [i, id] of unique.entries()) {
      await tx.task.updateMany({ where: { id, userId }, data: { sortOrder: (i + 1) * TASK_SORT_STEP } });
    }
  });
}

/**
 * 10.19 reminder worker: claim a due reminder — true for exactly one caller. Only while it is
 * still due, unfired, open and unchanged since `task` was read (a concurrent edit is picked up
 * by the next run). The marker is server bookkeeping: `updatedAt` (CalDAV ETag, EAS version)
 * is written back unchanged, so firing never makes clients re-sync the task.
 */
export async function claimTaskReminder(task: Pick<Task, 'id' | 'updatedAt'>, now: Date): Promise<boolean> {
  const { count } = await prisma.task.updateMany({
    where: { id: task.id, updatedAt: task.updatedAt, reminderFiredAt: null, reminder: { lte: now }, status: { not: 'COMPLETED' } },
    data: { reminderFiredAt: now, updatedAt: task.updatedAt },
  });
  return count === 1;
}

/** 10.23: columns only the owner writes (they are the owner's reminder and My Day). */
const OWNER_ONLY_COLUMNS = ['reminder', 'reminderByMail', 'myDayDate'] as const;

// ── 10.23: writes by an actor (the owner or a grantee of a shared list) ─────────
// The task rows stay the list owner's (`userId`); these functions check the actor's access
// (share-access.ts) and then call the writers above with the owner's id. Unknown, not
// shared and read-only give the same answer (null / LIST_NOT_FOUND / PARENT_NOT_FOUND).

/**
 * A list the actor may write to; LIST_NOT_FOUND when unknown, not shared with it or read-only,
 * CROSS_OWNER_MOVE when it belongs to another owner than `ownerId`.
 */
export async function writableTaskList(actorId: string, listId: string, ownerId?: string): Promise<TaskList> {
  const r = await resolveTaskList(actorId, listId);
  if (!r || !canWrite(r.access)) throw new TaskRuleError('LIST_NOT_FOUND', 'Unknown task list');
  if (ownerId !== undefined && r.list.userId !== ownerId) {
    throw new TaskRuleError('CROSS_OWNER_MOVE', 'A task stays with the owner of its list');
  }
  return r.list;
}

async function writableParent(actorId: string, parentId: string): Promise<Task> {
  const p = await resolveTask(actorId, parentId);
  if (!p || !canWrite(p.access)) throw new TaskRuleError('PARENT_NOT_FOUND', 'Unknown parent task');
  return p.task;
}

/** Create a task as `actorId`: in its own default list, or in a list / under a parent it may write to. */
export async function createTaskAs(actorId: string, subject: string, columns: TaskColumns, patch: TaskProgressPatch, now = new Date()): Promise<Task> {
  let ownerId = actorId;
  if (columns.parentId) ownerId = (await writableParent(actorId, columns.parentId)).userId;
  if (columns.listId !== undefined) {
    ownerId = (await writableTaskList(actorId, columns.listId, columns.parentId ? ownerId : undefined)).userId;
  }
  const { assigneeId: _ignored, ...rest } = columns; // assignment is an update (PATCH)
  // 10.23: reminder and My Day are the owner's (one row for everybody); grantees cannot set them
  if (ownerId !== actorId) for (const k of OWNER_ONLY_COLUMNS) delete rest[k];
  return createTaskWithRules(ownerId, subject, rest, patch, now);
}

/**
 * Update a task as `actorId` (owner or WRITE grantee of its list); null when unknown, not shared
 * or read-only. A move needs write access on the target list of the same owner
 * (CROSS_OWNER_MOVE otherwise). `assigneeId` must be a member of the (target) list
 * (ASSIGNEE_INVALID); an existing assignee who is no member of the target list is cleared.
 */
export async function updateTaskAs(actorId: string, taskId: string, columns: TaskColumns, patch: TaskProgressPatch, now = new Date()): Promise<TaskUpdateResult | null> {
  const r = await resolveTask(actorId, taskId);
  if (!r || !canWrite(r.access)) return null;
  const { task } = r;
  const cols: TaskColumns = { ...columns };
  if (r.access !== 'owner') for (const k of OWNER_ONLY_COLUMNS) delete cols[k];
  let targetList = task.listId;
  if (cols.parentId) {
    const parent = await writableParent(actorId, cols.parentId);
    if (parent.userId !== task.userId) throw new TaskRuleError('CROSS_OWNER_MOVE', 'A task stays with the owner of its list');
    targetList = parent.listId;
  }
  if (cols.listId !== undefined && cols.listId !== task.listId) {
    await writableTaskList(actorId, cols.listId, task.userId);
    targetList = cols.listId;
  }
  const assignee = cols.assigneeId !== undefined ? cols.assigneeId : task.assigneeId;
  if (assignee && (cols.assigneeId !== undefined || targetList !== task.listId)) {
    const member = targetList ? await isTaskListMember({ id: targetList, userId: task.userId }, assignee) : assignee === task.userId;
    if (!member) {
      if (cols.assigneeId !== undefined) throw new TaskRuleError('ASSIGNEE_INVALID', 'The assignee must be a member of the list');
      cols.assigneeId = null;
    }
  }
  const result = await updateTaskWithRules(task, cols, patch, now);
  // a share removed between the membership check and the write: clear the assignment again
  const after = result.updated;
  if (after?.assigneeId && cols.assigneeId !== undefined && after.listId
    && !(await isTaskListMember({ id: after.listId, userId: after.userId }, after.assigneeId))) {
    await prisma.task.updateMany({ where: { id: after.id, assigneeId: after.assigneeId }, data: { assigneeId: null } });
    return { ...result, updated: { ...after, assigneeId: null } };
  }
  return result;
}

/** Delete a task (with its subtasks) as `actorId`; the deleted ids, empty when not allowed. */
export async function deleteTaskAs(actorId: string, taskId: string): Promise<string[]> {
  const r = await resolveTask(actorId, taskId);
  if (!r || !canWrite(r.access)) return [];
  return deleteTasks(r.task.userId, [taskId]);
}

/** {@link moveTask} as `actorId`. */
export async function moveTaskAs(actorId: string, taskId: string, listId: string, sortOrder?: number): Promise<Task | null> {
  const result = await updateTaskAs(actorId, taskId, { listId, ...(sortOrder !== undefined ? { sortOrder } : {}) }, {});
  return result?.updated ?? null;
}

/** {@link reorderTasks} as `actorId` (write access on the list). */
export async function reorderTasksAs(actorId: string, listId: string, ids: string[]): Promise<void> {
  const list = await writableTaskList(actorId, listId);
  await reorderTasks(list.userId, listId, ids);
}
