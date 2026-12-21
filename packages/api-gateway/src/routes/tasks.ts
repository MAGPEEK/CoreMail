/**
 * Tasks of the signed-in user (docs/tasks.md).
 *
 * 10.23 sharing: every route resolves the caller's access through storage share-access.ts
 * (owner, or a grantee of the task's list). Unknown, not shared and — for writes — read-only
 * all answer 404. Tasks written by a grantee stay the list owner's (`userId`). A private task
 * (`isPrivate`) and its subtasks are invisible to grantees: left out of lists, 404 everywhere.
 *
 *   GET    /tasks?listId=&parentId=&status=&dueFrom=&dueTo=&assigned=me
 *            without listId / parentId: the caller's own tasks plus the tasks assigned to it in
 *            lists shared with it; with listId: the tasks of that list (own or shared)
 *   PATCH  /tasks/:id { …, assigneeId: string | null }   assignee = owner or grantee of the list
 *            (400 ASSIGNEE_INVALID); a new assignee other than the caller gets a mail
 *   GET    /tasks/:id/comments        → [{ id, body, createdAt, author: { id, name, email } | null, canDelete }]
 *   POST   /tasks/:id/comments        { body } → 201 comment (owner / WRITE; 400 COMMENT_INVALID)
 *   DELETE /tasks/:id/comments/:cid   own comment, or any as the list owner → { ok }
 * Task JSON carries `assigneeId` and `assignee: { id, name, email } | null`.
 * Moving a task to another owner's list → 400 CROSS_OWNER_MOVE. Changes reach the owner and
 * every grantee of the affected lists (`tasks` event).
 */
import { Router, type Router as RouterType, type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { patchSchema } from '../lib/zod-compat.js';
import {
  prisma, createTaskAs, deleteTaskAs, ensureDefaultTaskList, moveTaskAs, normTaskRrule, reorderTasksAs, updateTaskAs,
  addTaskAttachment, deleteTaskAttachment, findTaskAttachment, taskAttachmentsByTask, taskAttachmentView,
  effectiveWebmailPolicy, getObjectStore, getProductName,
  resolveTask, resolveTaskList, sharedTaskListAccess, sharePeople, taskListAudience, canWrite, visibleTasks,
  listTaskComments, addTaskComment, deleteTaskComment,
  TaskRuleError, TASK_RRULE_PATTERN, TASK_STATUSES,
  type StoredTask, type TaskAttachmentView, type TaskColumns, type TaskProgressPatch, type SharePerson,
} from '@coremail/storage';
import { SNIFF_BYTES } from '@coremail/storage/file-types';
import { createLogger } from '@coremail/core';
import { protocolSubject, requireAuth } from '../middleware/auth.js';
import { announceOnWrite, announceToOthers } from '../lib/realtime.js';
import { withBodyLimit } from '../lib/send-limits.js';
import { enforceUploadPolicy } from '../lib/upload-policy.js';
import { attachmentVerdict, createAttachmentDownloadHandler, safeContentType } from '../lib/attachment-download.js';
import { audit, auditContext } from '../lib/audit.js';
import { notifyUserInbox } from '../lib/internal-notify.js';
import { firstNotice } from '../lib/notify-throttle.js';

const log = createLogger('tasks');

export const tasksRouter: RouterType = Router();
tasksRouter.use(requireAuth);
// 9.4: task writes (incl. reminders) reach the user's other tabs and devices
tasksRouter.use(announceOnWrite({ type: 'tasks' }));

const isoDate = z.string().refine((s) => !isNaN(new Date(s).getTime()), 'invalid date');
const nullableDate = isoDate.nullable().optional();
const text = (max: number) => z.string().max(max);
const id = z.string().min(1).max(64);
const sortOrder = z.number().int().min(-1_000_000_000).max(1_000_000_000);
// 10.21: a calendar date "YYYY-MM-DD" that exists (2026-02-30 does not)
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => {
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}, 'invalid date');

// 9.4: the full task form (Start, Fällig, Abschluss, Status, % erledigt, privat, Serie,
// Aufwand, Kilometer, Abrechnung, Firmen, Notiz als Rich Text)
const TaskSchema = z.object({
  subject:           z.string().min(1).max(500),
  body:              text(100_000).optional().default(''),
  bodyHtml:          text(200_000).optional(),
  dueDate:           nullableDate,
  startDate:         nullableDate,
  completedAt:       nullableDate,
  priority:          z.enum(['LOW', 'NORMAL', 'HIGH']).default('NORMAL'),
  status:            z.enum(TASK_STATUSES).optional(),
  percentComplete:   z.number().int().min(0).max(100).optional(),
  reminder:          nullableDate,
  reminderByMail:    z.boolean().optional().default(false),
  isPrivate:         z.boolean().optional(),
  // a task repeats at most daily (the next task is created on completion)
  rrule:             z.string().max(500).regex(TASK_RRULE_PATTERN, 'Invalid RRULE').nullable().optional(),
  totalWorkMinutes:  z.number().int().min(0).max(1_000_000).nullable().optional(),
  actualWorkMinutes: z.number().int().min(0).max(1_000_000).nullable().optional(),
  mileage:           text(500).optional(),
  billingInfo:       text(500).optional(),
  companies:         text(500).optional(),
  // 10.19: list, one subtask level, manual order, categories (rules: storage task-store.ts)
  listId:            id.optional(),
  parentId:          id.nullable().optional(),
  sortOrder:         sortOrder.optional(),
  categories:        z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  // 10.21: "Mein Tag" — the user's local date the task was added (null removes it)
  myDayDate:         localDate.nullable().optional(),
});
type TaskInput = z.infer<typeof TaskSchema>;
// 10.23: assignment is an update
const TaskPatchSchema = patchSchema(TaskSchema).extend({ assigneeId: id.nullable().optional() });

const toDate = (v: string | null | undefined): Date | null | undefined => (v === undefined ? undefined : v === null ? null : new Date(v));
const normRrule = (v: string | null | undefined): string | null | undefined => (v === undefined ? undefined : v ? normTaskRrule(v) : null);

/** Columns of the form fields that were sent (absent = keep). */
function optionalColumns(d: { [K in keyof TaskInput]?: TaskInput[K] | undefined } & { assigneeId?: string | null | undefined }): TaskColumns {
  const dueDate = toDate(d.dueDate);
  const startDate = toDate(d.startDate);
  const reminder = toDate(d.reminder);
  const rrule = normRrule(d.rrule);
  return {
    ...(d.subject !== undefined ? { subject: d.subject } : {}),
    ...(d.body !== undefined ? { body: d.body } : {}),
    ...(d.bodyHtml !== undefined ? { bodyHtml: d.bodyHtml } : {}),
    ...(d.priority !== undefined ? { priority: d.priority } : {}),
    ...(d.reminderByMail !== undefined ? { reminderByMail: d.reminderByMail } : {}),
    ...(d.isPrivate !== undefined ? { isPrivate: d.isPrivate } : {}),
    ...(d.totalWorkMinutes !== undefined ? { totalWorkMinutes: d.totalWorkMinutes } : {}),
    ...(d.actualWorkMinutes !== undefined ? { actualWorkMinutes: d.actualWorkMinutes } : {}),
    ...(d.mileage !== undefined ? { mileage: d.mileage } : {}),
    ...(d.billingInfo !== undefined ? { billingInfo: d.billingInfo } : {}),
    ...(d.companies !== undefined ? { companies: d.companies } : {}),
    ...(dueDate !== undefined ? { dueDate } : {}),
    ...(startDate !== undefined ? { startDate } : {}),
    ...(reminder !== undefined ? { reminder } : {}),
    ...(rrule !== undefined ? { rrule } : {}),
    ...(d.listId !== undefined ? { listId: d.listId } : {}),
    ...(d.parentId !== undefined ? { parentId: d.parentId } : {}),
    ...(d.sortOrder !== undefined ? { sortOrder: d.sortOrder } : {}),
    ...(d.categories !== undefined ? { categories: [...new Set(d.categories)] } : {}),
    ...(d.myDayDate !== undefined ? { myDayDate: d.myDayDate } : {}),
    ...(d.assigneeId !== undefined ? { assigneeId: d.assigneeId } : {}),
  };
}

function progressPatch(d: { status?: TaskInput['status'] | undefined; percentComplete?: number | undefined; completedAt?: string | null | undefined }): TaskProgressPatch {
  const completedAt = toDate(d.completedAt);
  return {
    ...(d.status !== undefined ? { status: d.status } : {}),
    ...(d.percentComplete !== undefined ? { percentComplete: d.percentComplete } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
  };
}

/** 10.19: a broken list / subtask rule is the client's mistake: 400 `{ error, code }` (10.21: the attachment cap 409). */
function sendRuleError(res: Response, err: unknown): void {
  if (!(err instanceof TaskRuleError)) throw err;
  res.status(err.code === 'TASK_ATTACHMENT_LIMIT' ? 409 : 400).json({ error: err.message, code: err.code });
}

const notFound = (res: Response): void => { res.status(404).json({ error: 'Task not found' }); };

type TaskJson = StoredTask & { attachments: TaskAttachmentView[]; assignee: SharePerson | null };

/** 10.21: task JSON carries `attachments`; 10.23: and `assignee`. */
async function toJson(tasks: StoredTask[]): Promise<TaskJson[]> {
  const byOwner = new Map<string, string[]>();
  for (const t of tasks) byOwner.set(t.userId, [...(byOwner.get(t.userId) ?? []), t.id]);
  const files = new Map<string, TaskAttachmentView[]>();
  for (const [owner, ids] of byOwner) for (const [k, v] of await taskAttachmentsByTask(owner, ids)) files.set(k, v);
  const people = await sharePeople(tasks.flatMap((t) => (t.assigneeId ? [t.assigneeId] : [])));
  return tasks.map((t) => ({ ...t, attachments: files.get(t.id) ?? [], assignee: t.assigneeId ? people.get(t.assigneeId) ?? null : null }));
}
const oneJson = async (task: StoredTask): Promise<TaskJson> => (await toJson([task]))[0]!;

/** 10.23: owner and grantees of the lists hear about the write (the caller through announceOnWrite). */
async function announceLists(req: Request, listIds: Array<string | null | undefined>): Promise<void> {
  const ids = listIds.filter((x): x is string => !!x);
  if (ids.length > 0) announceToOthers(req.apiUser!.userId, await taskListAudience(ids), { type: 'tasks', action: 'update' });
}

// GET /api/v1/tasks — see the header
tasksRouter.get('/', async (req: Request, res: Response) => {
  const userId = req.apiUser!.userId;
  const status = req.query['status'] as string | undefined;
  const filters: Record<string, string> = {};
  for (const key of ['listId', 'parentId'] as const) {
    const v = req.query[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !id.safeParse(v).success) { res.status(400).json({ error: `Invalid ${key}` }); return; }
    filters[key] = v;
  }
  const assigned = req.query['assigned'];
  if (assigned !== undefined && assigned !== 'me') { res.status(400).json({ error: 'Invalid assigned' }); return; }

  // 10.19: tasks written before the lists existed join the default list first, so every row has a listId
  await ensureDefaultTaskList(userId);
  const where: Record<string, unknown> = {};
  if (filters['listId'] || filters['parentId']) {
    // one list or parent (own or shared): the owner's tasks in it; nothing for others
    const scope = filters['listId']
      ? (await resolveTaskList(userId, filters['listId']))?.list.userId
      : (await resolveTask(userId, filters['parentId']!))?.task.userId;
    if (!scope) { res.json([]); return; }
    Object.assign(where, filters, { userId: scope });
  } else {
    const shared = [...(await sharedTaskListAccess(userId)).keys()];
    where['OR'] = [{ userId }, ...(shared.length > 0 ? [{ assigneeId: userId, listId: { in: shared } }] : [])];
  }
  if (assigned === 'me') where['assigneeId'] = userId;
  if (status) where['status'] = status;
  // optional due-date window [dueFrom, dueTo) — the calendar asks only for its visible range
  const dueFrom = req.query['dueFrom'], dueTo = req.query['dueTo'];
  if (dueFrom !== undefined || dueTo !== undefined) {
    const from = typeof dueFrom === 'string' ? new Date(dueFrom) : null;
    const to = typeof dueTo === 'string' ? new Date(dueTo) : null;
    const bad = (v: unknown, d: Date | null): boolean => v !== undefined && Number.isNaN(d?.getTime() ?? NaN);
    if (bad(dueFrom, from) || bad(dueTo, to)) {
      res.status(400).json({ error: 'Invalid due date range' }); return;
    }
    where['dueDate'] = { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) };
  }
  const tasks = await prisma.task.findMany({
    where,
    orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }],
  });
  // private tasks of a shared list (and their subtasks) stay the owner's
  res.json(await toJson(await visibleTasks(userId, tasks)));
});

const ReorderSchema = z.object({ listId: id, ids: z.array(id).min(1).max(1000) });

// POST /api/v1/tasks/reorder { listId, ids } — 10.19: new order of tasks of one list (first = top)
tasksRouter.post('/reorder', async (req: Request, res: Response) => {
  const parsed = ReorderSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
  try {
    await reorderTasksAs(req.apiUser!.userId, parsed.data.listId, parsed.data.ids);
  } catch (err) { sendRuleError(res, err); return; }
  await announceLists(req, [parsed.data.listId]);
  res.json({ ok: true });
});

// GET /api/v1/tasks/:id
tasksRouter.get('/:id', async (req: Request, res: Response) => {
  const r = await resolveTask(req.apiUser!.userId, (req.params as { id: string }).id);
  if (!r) { notFound(res); return; }
  res.json(await oneJson(r.task));
});

// POST /api/v1/tasks
tasksRouter.post('/', async (req: Request, res: Response) => {
  const parsed = TaskSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }

  try {
    const task = await createTaskAs(req.apiUser!.userId, parsed.data.subject, optionalColumns(parsed.data), progressPatch(parsed.data));
    await announceLists(req, [task.listId]);
    res.status(201).json({ ...task, attachments: [], assignee: null });
  } catch (err) { sendRuleError(res, err); }
});

const MoveSchema = z.object({ listId: id, sortOrder: sortOrder.optional() });

// POST /api/v1/tasks/:id/move { listId, sortOrder? } — 10.19: to another list (subtasks follow), at the end by default
tasksRouter.post('/:id/move', async (req: Request, res: Response) => {
  const { id: taskId } = req.params as { id: string };
  const parsed = MoveSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
  try {
    const before = await resolveTask(req.apiUser!.userId, taskId);
    const moved = await moveTaskAs(req.apiUser!.userId, taskId, parsed.data.listId, parsed.data.sortOrder);
    if (!moved) { notFound(res); return; }
    await announceLists(req, [before?.task.listId, moved.listId]);
    res.json(await oneJson(moved));
  } catch (err) { sendRuleError(res, err); }
});

/**
 * 10.23: the assignment is audited; a new assignee other than the actor gets a mail — at most one
 * per (task, assignee) in 10 minutes (lib/notify-throttle.ts), sent after the answer.
 */
async function onAssigned(req: Request, task: StoredTask): Promise<void> {
  const actorId = req.apiUser!.userId;
  audit({
    actorId, actorEmail: req.apiUser!.email, action: 'tasks.assign', targetType: 'task', targetId: task.id,
    targetName: task.subject, changes: { assigneeId: task.assigneeId, listId: task.listId }, ...auditContext(req),
  });
  if (!task.assigneeId || task.assigneeId === actorId) return;
  // a private task stays hidden from grantees (404), so its subject must not reach them by mail
  if (task.isPrivate && task.assigneeId !== task.userId) return;
  void mailAssignee(req, task, task.assigneeId).catch((err: unknown) => log.warn({ err }, 'Assignment mail failed'));
}

async function mailAssignee(req: Request, task: StoredTask, assigneeId: string): Promise<void> {
  if (!(await firstNotice(`assign:${task.id}:${assigneeId}`))) return;
  const actorId = req.apiUser!.userId;
  const [actor, list, product] = await Promise.all([
    sharePeople([actorId]).then((p) => p.get(actorId)?.name ?? req.apiUser!.email),
    task.listId ? prisma.taskList.findFirst({ where: { id: task.listId }, select: { name: true } }) : null,
    getProductName(),
  ]);
  await notifyUserInbox({
    recipientUserId: assigneeId,
    fromName: actor,
    fromAddr: req.apiUser!.email,
    subject: `Ihnen wurde die Aufgabe „${task.subject}“ zugewiesen`,
    bodyText: `Hallo,\n\n${actor} hat Ihnen die Aufgabe „${task.subject}“${list ? ` in der Liste „${list.name}“` : ''} zugewiesen.\n\n`
      + `Sie finden sie in ${product} unter Aufgaben.\n\n— ${product}`,
  });
}

// PUT /api/v1/tasks/:id
// 9.4: status / % / completion date stay consistent (task-rules.ts); completing a
// recurring task closes this occurrence and creates the next one (returned as `next`).
// 9.5: the write itself is storage task-store.ts, shared with the CalDAV task list and ActiveSync.
// 10.21: PATCH is the same partial update; 10.23: as the owner or a WRITE grantee, with `assigneeId`
async function updateTask(req: Request, res: Response): Promise<void> {
  const { id: taskId } = req.params as { id: string };
  const parsed = TaskPatchSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  try {
    const before = await resolveTask(req.apiUser!.userId, taskId);
    const result = await updateTaskAs(req.apiUser!.userId, taskId, optionalColumns(parsed.data), progressPatch(parsed.data));
    if (!before || !result?.updated) { notFound(res); return; }
    const { updated, created } = result;
    if (updated.assigneeId !== before.task.assigneeId && parsed.data.assigneeId !== undefined) await onAssigned(req, updated);
    await announceLists(req, [before.task.listId, updated.listId]);
    const json = await oneJson(updated);
    res.json(created ? { ...json, next: { ...created, attachments: [], assignee: null } } : json);
  } catch (err) { sendRuleError(res, err); }
}
tasksRouter.put('/:id', updateTask);
tasksRouter.patch('/:id', updateTask);

// DELETE /api/v1/tasks/:id — 10.19: its subtasks go with it (`deleted` = all removed ids)
tasksRouter.delete('/:id', async (req: Request, res: Response) => {
  const { id: taskId } = req.params as { id: string };
  const before = await resolveTask(req.apiUser!.userId, taskId);
  const deleted = await deleteTaskAs(req.apiUser!.userId, taskId);
  if (deleted.length === 0) { notFound(res); return; }
  await announceLists(req, [before?.task.listId]);
  res.json({ ok: true, deleted });
});

// ── 10.23: comments ──────────────────────────────────────────────────────────

tasksRouter.get('/:id/comments', async (req: Request, res: Response) => {
  const list = await listTaskComments(req.apiUser!.userId, (req.params as { id: string }).id);
  if (!list) { notFound(res); return; }
  res.json(list);
});

tasksRouter.post('/:id/comments', async (req: Request, res: Response) => {
  const parsed = z.object({ body: z.string().max(10_000) }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', code: 'COMMENT_INVALID' }); return; }
  try {
    const added = await addTaskComment(req.apiUser!.userId, (req.params as { id: string }).id, parsed.data.body);
    if (!added) { notFound(res); return; }
    await announceLists(req, [added.listId]);
    res.status(201).json(added.comment);
  } catch (err) { sendRuleError(res, err); }
});

tasksRouter.delete('/:id/comments/:commentId', async (req: Request, res: Response) => {
  const { id: taskId, commentId } = req.params as { id: string; commentId: string };
  const removed = await deleteTaskComment(req.apiUser!.userId, taskId, commentId);
  if (!removed) { res.status(404).json({ error: 'Comment not found' }); return; }
  await announceLists(req, [removed.listId]);
  res.json({ ok: true });
});

// ── 10.21: attachments ───────────────────────────────────────────────────────
// Upload: one multipart field `file`; the request is capped at the max. message size and the
// file at the webmail policy's max. upload (same limits as compose, 413), types on the policy's
// block list are refused (403 ATTACHMENT_BLOCKED, also on download). Browsers send UTF-8 names.
// 10.23: rows belong to the task's owner; reading needs access to the task, changes write access.
const attachmentUpload = withBodyLimit((limit) => multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8',
  limits: { fileSize: limit, files: 1, fields: 5, fieldSize: 1024, parts: 6 },
}).array('file', 1));

type UploadedFile = { originalname: string; mimetype: string; buffer: Buffer; size: number };
// eslint-disable-next-line no-control-regex
const cleanFilename = (name: string): string => name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255) || 'Datei';

const policyOf = async (req: Request) => (await effectiveWebmailPolicy(protocolSubject(req.apiUser!))).content;

// POST /api/v1/tasks/:id/attachments (multipart `file`) → 201 { id, filename, mimeType, size, createdAt }
tasksRouter.post('/:id/attachments', (req: Request, res: Response, next: NextFunction) => {
  attachmentUpload(req, res, (err?: unknown) => { if (err) next(err); else enforceUploadPolicy(req, res, next); });
}, async (req: Request, res: Response) => {
  const { id: taskId } = req.params as { id: string };
  const file = ((req as Request & { files?: UploadedFile[] }).files ?? [])[0];
  if (!file) { res.status(400).json({ error: 'Keine Datei', code: 'NO_FILE' }); return; }
  const filename = cleanFilename(file.originalname);
  const mimeType = safeContentType(file.mimetype);
  const verdict = attachmentVerdict({ filename, mimeType }, file.buffer.subarray(0, SNIFF_BYTES), await policyOf(req));
  if (verdict.kind === 'blocked') {
    res.status(403).json({ error: 'Dieser Dateityp ist gesperrt', code: 'ATTACHMENT_BLOCKED', extension: verdict.extension });
    return;
  }
  const r = await resolveTask(req.apiUser!.userId, taskId);
  if (!r || !canWrite(r.access)) { notFound(res); return; }
  try {
    const row = await addTaskAttachment(r.task.userId, taskId, { filename, mimeType, data: file.buffer });
    if (!row) { notFound(res); return; }
    await announceLists(req, [r.task.listId]);
    res.status(201).json(taskAttachmentView(row));
  } catch (err) { sendRuleError(res, err); }
});

// GET /api/v1/tasks/:id/attachments/:attId — always a download (never inline), nosniff, RFC 5987 name
tasksRouter.get('/:id/attachments/:attId', (req: Request, res: Response) => {
  const { id: taskId, attId } = req.params as { id: string; attId: string };
  delete (req.query as Record<string, unknown>)['inline']; // the shared handler would show raster images inline
  delete (req.query as Record<string, unknown>)['disposition'];
  void createAttachmentDownloadHandler({
    findAttachment: async (_id, userId) => {
      const r = await resolveTask(userId, taskId);
      const a = r ? await findTaskAttachment(r.task.userId, taskId, attId) : null;
      return a ? { id: a.id, filename: a.filename, mimeType: a.mimeType, size: a.size, storagePath: a.storageKey } : null;
    },
    openStream: (key) => getObjectStore().getStream(key),
    policyFor: policyOf,
    warn: (msg, err) => log.warn({ err }, msg),
  })(req, res);
});

// DELETE /api/v1/tasks/:id/attachments/:attId → { ok: true }
tasksRouter.delete('/:id/attachments/:attId', async (req: Request, res: Response) => {
  const { id: taskId, attId } = req.params as { id: string; attId: string };
  const r = await resolveTask(req.apiUser!.userId, taskId);
  if (!r || !canWrite(r.access) || !(await deleteTaskAttachment(r.task.userId, taskId, attId))) {
    res.status(404).json({ error: 'Attachment not found' }); return;
  }
  await announceLists(req, [r.task.listId]);
  res.json({ ok: true });
});
