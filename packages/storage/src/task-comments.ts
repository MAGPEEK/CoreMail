/**
 * 10.23: comments on tasks (docs/tasks.md) — the only writer of `TaskComment` rows.
 * Everyone who may see the task reads them; the owner and WRITE grantees of its list write.
 * Plain text, trimmed, 1..{@link MAX_TASK_COMMENT_LENGTH} characters (clients render it as
 * text, never HTML). The author deletes its own comment, the list owner any; no editing.
 * Comments go with their task (foreign key cascade).
 *
 * Realtime announcements stay with the callers (REST).
 */
import type { TaskComment } from '@prisma/client';
import { prisma } from './prisma/index.js';
import { canWrite, resolveTask, sharePeople, type SharePerson } from './share-access.js';
import { TaskRuleError } from './task-lists.js';

export const MAX_TASK_COMMENT_LENGTH = 4000;
/** Comments per task (abuse guard). */
export const MAX_TASK_COMMENTS = 500;

export interface TaskCommentView {
  id: string;
  body: string;
  createdAt: Date;
  author: SharePerson | null;
  canDelete: boolean;
}

const viewOf = (c: TaskComment, people: Map<string, SharePerson>, actorId: string, ownerId: string, canWriteNow = true): TaskCommentView => ({
  id: c.id, body: c.body, createdAt: c.createdAt, author: people.get(c.authorId) ?? null,
  canDelete: canWriteNow && (c.authorId === actorId || ownerId === actorId),
});

/** The comments of a task the actor may see (oldest first); null when it may not. */
export async function listTaskComments(actorId: string, taskId: string): Promise<TaskCommentView[] | null> {
  const r = await resolveTask(actorId, taskId);
  if (!r) return null;
  const rows = await prisma.taskComment.findMany({ where: { taskId }, orderBy: { createdAt: 'asc' } });
  const people = await sharePeople(rows.map((c) => c.authorId));
  return rows.map((c) => viewOf(c, people, actorId, r.task.userId, canWrite(r.access)));
}

/**
 * Adds a comment as `actorId`; null when the task is unknown, not shared or read-only.
 * COMMENT_INVALID for an empty / too long body or beyond {@link MAX_TASK_COMMENTS}.
 */
export async function addTaskComment(actorId: string, taskId: string, body: string): Promise<{ comment: TaskCommentView; ownerId: string; listId: string | null } | null> {
  const r = await resolveTask(actorId, taskId);
  if (!r || !canWrite(r.access)) return null;
  const text = body.trim();
  if (text.length < 1 || text.length > MAX_TASK_COMMENT_LENGTH) {
    throw new TaskRuleError('COMMENT_INVALID', `A comment has 1 to ${MAX_TASK_COMMENT_LENGTH} characters`);
  }
  if (await prisma.taskComment.count({ where: { taskId } }) >= MAX_TASK_COMMENTS) {
    throw new TaskRuleError('COMMENT_INVALID', `At most ${MAX_TASK_COMMENTS} comments per task`);
  }
  const row = await prisma.taskComment.create({ data: { taskId, authorId: actorId, body: text } });
  return { comment: viewOf(row, await sharePeople([actorId]), actorId, r.task.userId), ownerId: r.task.userId, listId: r.task.listId };
}

/** Deletes a comment (its author or the list owner); false when unknown or not allowed. */
export async function deleteTaskComment(actorId: string, taskId: string, commentId: string): Promise<{ ownerId: string; listId: string | null } | null> {
  const r = await resolveTask(actorId, taskId);
  if (!r || !canWrite(r.access)) return null; // READ members write nothing, deletes included
  const c = await prisma.taskComment.findFirst({ where: { id: commentId, taskId } });
  if (!c || (c.authorId !== actorId && r.task.userId !== actorId)) return null;
  await prisma.taskComment.deleteMany({ where: { id: commentId, taskId } });
  return { ownerId: r.task.userId, listId: r.task.listId };
}
