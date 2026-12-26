/**
 * Tasks restore: the task lists, tasks and task attachments of a ZIP mailbox backup
 * (`tasks/lists.json`, `tasks/<id>.json`, `tasks/files/<sha256>`, written by export/zip.ts) go
 * back to the target user through the storage task writers only (task-lists.ts for lists,
 * task-store.ts `createTaskWithRules` for tasks, task-attachments.ts for files), so the list,
 * subtask and status rules and the per-user limits apply.
 *
 *  - Lists are matched by name: an existing one is reused, the archive's default list is the
 *    target's default list; ids are always fresh. Shares come back like notebook shares
 *    (notes.ts `restoreShares`), only on lists this run creates. Only lists the backed-up user
 *    owned are in the archive.
 *  - Tasks keep every column of the task form, their list, subtask relation, order, categories,
 *    progress and My Day date. A task whose list is missing lands in the default list; a
 *    subtask whose parent could not be restored becomes a top-level task.
 *  - Idempotent: unlike notes (subject + creation time — the task writer sets no creation
 *    time), a task is identified by its iCal UID (`uid`, or the task id when it has none),
 *    which the restored task keeps; a task with that UID in the target is a duplicate (its
 *    attachments are skipped too).
 *  - Not restored: comments and assignees (both refer to other people of a shared list).
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  prisma, announceUserEvent, createTaskWithRules, createTaskList, ensureDefaultTaskList, addTaskAttachment,
  normTaskRrule, TASK_RRULE_PATTERN, TASK_STATUSES, type TaskColumns, type TaskProgressPatch,
} from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { openZip, type ZipFile, type ZipEntry } from './zip-reader.js';
import { restoreShares } from './notes.js';

const log = createLogger('backup:restore-tasks');

export const TASK_LISTS_ENTRY = 'tasks/lists.json';
export const TASK_FILES_PREFIX = 'tasks/files/';
/** Max. size of one task entry (body + rich text, same caps as the REST route, plus the JSON around them). */
const MAX_TASK_ENTRY_BYTES = 1024 * 1024;
const MAX_LISTS_ENTRY_BYTES = 1024 * 1024;

export interface TasksCounts {
  tasksImported: number;
  tasksDuplicates: number;
  /** Unreadable / invalid task or list entries, attachments that could not be restored. */
  tasksFailed: number;
}

export function emptyTasksCounts(): TasksCounts {
  return { tasksImported: 0, tasksDuplicates: 0, tasksFailed: 0 };
}

/** True for a tasks entry (JSON or attachment bytes) of a CoreMail ZIP backup. */
export function isTasksEntry(name: string): boolean {
  return name.startsWith('tasks/');
}

// the caps of the REST task routes (api-gateway routes/tasks.ts, routes/task-lists.ts)
const dateStr = z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s))).transform((s) => new Date(s));
const nDate = dateStr.nullable().optional();
const minutes = z.number().int().min(0).max(1_000_000).nullable().optional();
const TaskEntry = z.object({
  id: z.string().min(1).max(64),
  uid: z.string().min(1).max(500).nullable().optional(),
  subject: z.string().trim().min(1).max(500).catch('Aufgabe'),
  body: z.string().max(100_000).optional(),
  bodyHtml: z.string().max(200_000).optional(),
  status: z.enum(TASK_STATUSES).optional(),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH']).optional(),
  percentComplete: z.number().int().min(0).max(100).optional(),
  dueDate: nDate, startDate: nDate, completedAt: nDate, reminder: nDate,
  reminderByMail: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
  rrule: z.string().max(500).regex(TASK_RRULE_PATTERN).nullable().optional(),
  totalWorkMinutes: minutes, actualWorkMinutes: minutes,
  mileage: z.string().max(500).optional(), billingInfo: z.string().max(500).optional(), companies: z.string().max(500).optional(),
  listId: z.string().max(64).nullable().optional(),
  parentId: z.string().max(64).nullable().optional(),
  sortOrder: z.number().int().min(-1_000_000_000).max(1_000_000_000).optional(),
  categories: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  myDayDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  attachments: z.array(z.object({
    filename: z.string().min(1).max(255), mimeType: z.string().min(1).max(255), sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })).max(100).optional(),
});
type TaskEntry = z.infer<typeof TaskEntry>;
const ListEntry = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(100),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional().catch(undefined),
  icon: z.string().trim().min(1).max(50).nullable().optional().catch(undefined),
  isDefault: z.boolean().optional(),
  shares: z.unknown().optional(),
});

/** Archive list id → target list id. */
async function restoreLists(zip: ZipFile, userId: string, counts: TasksCounts): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const entry = zip.entries.find((e) => e.name === TASK_LISTS_ENTRY);
  if (!entry) return map;
  let raw: unknown[] = [];
  try {
    const parsed = JSON.parse((await zip.read(entry, MAX_LISTS_ENTRY_BYTES)).toString('utf8')) as unknown;
    if (Array.isArray(parsed)) raw = parsed;
  } catch (err) {
    counts.tasksFailed++;
    log.warn({ err }, 'Restore: task lists entry unreadable — tasks go to the default list');
    return map;
  }
  const def = await ensureDefaultTaskList(userId);
  for (const item of raw) {
    const l = ListEntry.safeParse(item);
    if (!l.success) { counts.tasksFailed++; continue; }
    try {
      // shares only onto lists this run creates: the target's default list and an existing list
      // matched by name are the target user's own and never get the archive's grants
      if (l.data.isDefault === true) { map.set(l.data.id, def.id); continue; }
      const same = await prisma.taskList.findFirst({ where: { userId, name: l.data.name }, select: { id: true } });
      if (same) { map.set(l.data.id, same.id); continue; }
      const created = await createTaskList(userId, {
        name: l.data.name,
        ...(l.data.color ? { color: l.data.color } : {}),
        ...(l.data.icon !== undefined ? { icon: l.data.icon } : {}),
      });
      map.set(l.data.id, created.id);
      await restoreShares(userId, created.id, l.data.shares, 'taskList');
    } catch (err) {
      counts.tasksFailed++;
      log.warn({ err, list: l.data.id }, 'Restore: task list could not be restored');
    }
  }
  return map;
}

/** Task columns + progress patch of an archived task (list / parent resolved by the caller). */
function columnsOf(t: TaskEntry): { columns: TaskColumns; patch: TaskProgressPatch } {
  const columns: TaskColumns = {
    uid: t.uid ?? t.id,
    ...(t.body !== undefined ? { body: t.body } : {}),
    ...(t.bodyHtml !== undefined ? { bodyHtml: t.bodyHtml } : {}),
    ...(t.priority ? { priority: t.priority } : {}),
    ...(t.reminderByMail !== undefined ? { reminderByMail: t.reminderByMail } : {}),
    ...(t.isPrivate !== undefined ? { isPrivate: t.isPrivate } : {}),
    ...(t.totalWorkMinutes !== undefined ? { totalWorkMinutes: t.totalWorkMinutes } : {}),
    ...(t.actualWorkMinutes !== undefined ? { actualWorkMinutes: t.actualWorkMinutes } : {}),
    ...(t.mileage !== undefined ? { mileage: t.mileage } : {}),
    ...(t.billingInfo !== undefined ? { billingInfo: t.billingInfo } : {}),
    ...(t.companies !== undefined ? { companies: t.companies } : {}),
    ...(t.dueDate !== undefined ? { dueDate: t.dueDate } : {}),
    ...(t.startDate !== undefined ? { startDate: t.startDate } : {}),
    ...(t.reminder !== undefined ? { reminder: t.reminder } : {}),
    ...(t.sortOrder !== undefined ? { sortOrder: t.sortOrder } : {}),
    ...(t.categories ? { categories: [...new Set(t.categories)] } : {}),
    ...(t.myDayDate !== undefined ? { myDayDate: t.myDayDate } : {}),
  };
  const patch: TaskProgressPatch = {
    ...(t.status ? { status: t.status } : {}),
    ...(t.percentComplete !== undefined ? { percentComplete: t.percentComplete } : {}),
    ...(t.status === 'COMPLETED' && t.completedAt ? { completedAt: t.completedAt } : {}),
  };
  return { columns, patch };
}

/**
 * Restores the task lists, tasks and attachments of the ZIP at `path` for `userId`. Never
 * throws for a single bad entry (counted as failed). `maxFileBytes` caps one attachment.
 */
export async function restoreTasks(
  path: string,
  userId: string,
  counts: TasksCounts,
  maxFileBytes: number,
  isAborted: () => boolean = () => false,
  /** Attachment bytes that are not in the archive (snapshot: they lie in the deduplicated store). */
  loadFile?: (sha256: string) => Promise<Buffer>,
): Promise<void> {
  const zip = await openZip(path);
  const created: string[] = [];
  try {
    const entries = zip.entries.filter((e) => e.name.startsWith('tasks/') && e.name.toLowerCase().endsWith('.json') && e.name !== TASK_LISTS_ENTRY);
    if (!entries.length && !zip.entries.some((e) => e.name === TASK_LISTS_ENTRY)) return;
    const lists = await restoreLists(zip, userId, counts);
    const files = new Map(zip.entries.filter((e) => e.name.startsWith(TASK_FILES_PREFIX)).map((e) => [e.name.slice(TASK_FILES_PREFIX.length), e]));
    const tasks = new Map<string, string>(); // archive task id → target task id (restored or duplicate)

    const restoreOne = async (entry: ZipEntry, subtasks: boolean): Promise<void> => {
      let t: TaskEntry;
      try {
        const parsed = TaskEntry.safeParse(JSON.parse((await zip.read(entry, MAX_TASK_ENTRY_BYTES)).toString('utf8')));
        if (!parsed.success) throw new Error('invalid task entry');
        t = parsed.data;
      } catch (err) {
        if (!subtasks) { counts.tasksFailed++; log.warn({ err, ref: entry.name }, 'Restore: task entry unreadable'); }
        return;
      }
      if (!!t.parentId !== subtasks) return; // parents first, subtasks in the second pass
      try {
        const { columns, patch } = columnsOf(t);
        const same = await prisma.task.findFirst({ where: { userId, OR: [{ uid: columns.uid! }, { id: columns.uid!, uid: null }] }, select: { id: true } });
        if (same) {
          tasks.set(t.id, same.id);
          counts.tasksDuplicates++;
          return;
        }
        const parentId = t.parentId ? tasks.get(t.parentId) : undefined;
        const listId = lists.get(t.listId ?? '');
        const task = await createTaskWithRules(userId, t.subject, {
          ...columns,
          // a subtask lives in its parent's list and never repeats
          ...(parentId ? { parentId } : listId ? { listId } : {}),
          ...(!parentId && t.rrule ? { rrule: normTaskRrule(t.rrule) } : {}),
        }, patch);
        tasks.set(t.id, task.id);
        created.push(task.id);
        counts.tasksImported++;
        for (const a of t.attachments ?? []) {
          const file = files.get(a.sha256);
          try {
            if (!file && !loadFile) throw new Error('attachment bytes missing in the archive');
            const data = file ? await zip.read(file, maxFileBytes) : await loadFile!(a.sha256);
            if (createHash('sha256').update(data).digest('hex') !== a.sha256) throw new Error('attachment hash mismatch');
            if (!(await addTaskAttachment(userId, task.id, { filename: a.filename, mimeType: a.mimeType, data }))) throw new Error('task vanished');
          } catch (err) {
            counts.tasksFailed++;
            log.warn({ err, ref: entry.name }, 'Restore: task attachment could not be restored');
          }
        }
      } catch (err) {
        counts.tasksFailed++;
        log.warn({ err, ref: entry.name }, 'Restore: task entry could not be restored');
      }
    };

    for (const subtasks of [false, true]) {
      for (const entry of entries) {
        if (isAborted()) return;
        await restoreOne(entry, subtasks);
      }
    }
  } finally {
    await zip.close();
    if (created.length) announceUserEvent(userId, { type: 'tasks', action: 'create', ids: created });
  }
}
