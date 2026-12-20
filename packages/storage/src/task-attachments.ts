/**
 * 10.21: files attached to tasks (docs/tasks.md) — the only writer of `TaskAttachment` rows
 * and their objects.
 *
 * Storage: the object store under the content-addressed key `task-attachments/<aa>/<sha256>`
 * (never the user's file name); rows with the same bytes share one object. An object is deleted
 * with the last row that uses it — after a row delete here, and after task-store.ts
 * `deleteTasks()` (task and list deletes from REST, CalDAV and ActiveSync).
 *
 * Concurrency follows user-image-store.ts: an add writes the object, creates the row and writes
 * the object again (a concurrent release may have deleted it in between); a release reads the
 * bytes, deletes the object and puts it back when a reference showed up meanwhile.
 *
 * Realtime announcements stay with the callers (REST: announceOnWrite `tasks`).
 */
import { createHash } from 'node:crypto';
import type { TaskAttachment } from '@prisma/client';
import { createLogger } from '@coremail/core/logger';
import { prisma } from './prisma/index.js';
import { getObjectStore, isNotFound } from './object-store/index.js';
import { TaskRuleError } from './task-lists.js';

const log = createLogger('task-attachments');

export type StoredTaskAttachment = TaskAttachment;

/** Object-store prefix of task attachments. */
export const TASK_ATTACHMENT_PREFIX = 'task-attachments/';
/** Attachments per task (abuse guard). */
export const MAX_TASK_ATTACHMENTS = 20;

const KEY_RE = /^task-attachments\/([0-9a-f]{2})\/([0-9a-f]{64})$/;

/** Content-addressed key of the bytes (pure). */
export function taskAttachmentKey(sha256: string): string {
  return `${TASK_ATTACHMENT_PREFIX}${sha256.slice(0, 2)}/${sha256}`;
}

/** True for keys written by {@link taskAttachmentKey} (pure). */
export function isTaskAttachmentKey(key: string | null | undefined): key is string {
  const m = KEY_RE.exec(key ?? '');
  return !!m && m[2]!.startsWith(m[1]!);
}

/** The public shape of an attachment in task JSON (no key, hash or owner). */
export interface TaskAttachmentView {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: Date;
}

export const taskAttachmentView = (a: TaskAttachment): TaskAttachmentView => ({
  id: a.id, filename: a.filename, mimeType: a.mimeType, size: a.size, createdAt: a.createdAt,
});

/** Attachments of the user's tasks, by task id (oldest first; tasks without any are absent). */
export async function taskAttachmentsByTask(userId: string, taskIds: string[]): Promise<Map<string, TaskAttachmentView[]>> {
  const out = new Map<string, TaskAttachmentView[]>();
  if (taskIds.length === 0) return out;
  const rows = await prisma.taskAttachment.findMany({
    where: { userId, taskId: { in: [...new Set(taskIds)] } },
    orderBy: [{ createdAt: 'asc' }],
  });
  for (const r of rows) {
    const list = out.get(r.taskId) ?? [];
    list.push(taskAttachmentView(r));
    out.set(r.taskId, list);
  }
  return out;
}

/** One attachment of one of the user's tasks, or null (another user's counts as unknown). */
export function findTaskAttachment(userId: string, taskId: string, id: string): Promise<TaskAttachment | null> {
  return prisma.taskAttachment.findFirst({ where: { id, taskId, userId } });
}

const isReferenced = async (key: string): Promise<boolean> => (await prisma.taskAttachment.count({ where: { storageKey: key } })) > 0;

/** Deletes the object of `key` unless a row still uses it. */
export async function releaseTaskAttachmentObject(key: string): Promise<void> {
  if (!isTaskAttachmentKey(key) || (await isReferenced(key))) return;
  const store = getObjectStore();
  let bytes: Buffer;
  try {
    bytes = await store.get(key);
  } catch (err) {
    if (isNotFound(err)) return;
    throw err;
  }
  await store.delete(key);
  if (await isReferenced(key)) await store.put(key, bytes);
}

/** {@link releaseTaskAttachmentObject} for each key, logging instead of throwing (an orphan is only wasted space). */
export async function releaseTaskAttachmentObjects(keys: Iterable<string>): Promise<void> {
  for (const key of new Set(keys)) {
    try {
      await releaseTaskAttachmentObject(key);
    } catch (err) {
      log.warn({ err, key }, 'Task attachment object could not be removed');
    }
  }
}

export interface NewTaskAttachment {
  filename: string;
  mimeType: string;
  data: Buffer;
}

/**
 * Attach a file to one of the user's tasks. Null when the task is unknown (or another
 * user's); {@link TaskRuleError} `TASK_ATTACHMENT_LIMIT` beyond {@link MAX_TASK_ATTACHMENTS}.
 */
export async function addTaskAttachment(userId: string, taskId: string, file: NewTaskAttachment): Promise<TaskAttachment | null> {
  const task = await prisma.task.findFirst({ where: { id: taskId, userId }, select: { id: true } });
  if (!task) return null;
  // shortcut: count-then-create, so parallel uploads can pass the cap by a few; lock the task row if that matters
  if (await prisma.taskAttachment.count({ where: { taskId } }) >= MAX_TASK_ATTACHMENTS) {
    throw new TaskRuleError('TASK_ATTACHMENT_LIMIT', `At most ${MAX_TASK_ATTACHMENTS} attachments per task`);
  }
  const sha256 = createHash('sha256').update(file.data).digest('hex');
  const storageKey = taskAttachmentKey(sha256);
  const store = getObjectStore();
  await store.put(storageKey, file.data, { contentType: 'application/octet-stream' });
  let row: TaskAttachment;
  try {
    row = await prisma.taskAttachment.create({
      data: { taskId, userId, filename: file.filename, mimeType: file.mimeType, size: file.data.length, sha256, storageKey },
    });
  } catch (err) {
    await releaseTaskAttachmentObjects([storageKey]); // the task vanished meanwhile (foreign key)
    if ((err as { code?: string } | null)?.code === 'P2003') return null;
    throw err;
  }
  // a concurrent release of the same bytes may have deleted the object between put and create
  await store.put(storageKey, file.data, { contentType: 'application/octet-stream' });
  return row;
}

/** Remove one attachment of one of the user's tasks; false when unknown. */
export async function deleteTaskAttachment(userId: string, taskId: string, id: string): Promise<boolean> {
  const row = await findTaskAttachment(userId, taskId, id);
  if (!row) return false;
  const { count } = await prisma.taskAttachment.deleteMany({ where: { id, taskId, userId } });
  if (count === 0) return false;
  await releaseTaskAttachmentObjects([row.storageKey]);
  return true;
}
