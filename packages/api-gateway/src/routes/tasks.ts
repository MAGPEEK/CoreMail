import { Router, type Router as RouterType, type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { patchSchema } from '../lib/zod-compat.js';
import {
  prisma, createTaskWithRules, deleteTasks, ensureDefaultTaskList, moveTask, normTaskRrule, reorderTasks, updateTaskWithRules,
  addTaskAttachment, deleteTaskAttachment, findTaskAttachment, taskAttachmentsByTask, taskAttachmentView,
  effectiveWebmailPolicy, getObjectStore,
  TaskRuleError, TASK_RRULE_PATTERN, TASK_STATUSES,
  type StoredTask, type TaskAttachmentView, type TaskColumns, type TaskProgressPatch,
} from '@coremail/storage';
import { SNIFF_BYTES } from '@coremail/storage/file-types';
import { createLogger } from '@coremail/core';
import { protocolSubject, requireAuth } from '../middleware/auth.js';
import { announceOnWrite } from '../lib/realtime.js';
import { withBodyLimit } from '../lib/send-limits.js';
import { enforceUploadPolicy } from '../lib/upload-policy.js';
import { attachmentVerdict, createAttachmentDownloadHandler, safeContentType } from '../lib/attachment-download.js';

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

const toDate = (v: string | null | undefined): Date | null | undefined => (v === undefined ? undefined : v === null ? null : new Date(v));
const normRrule = (v: string | null | undefined): string | null | undefined => (v === undefined ? undefined : v ? normTaskRrule(v) : null);

/** Columns of the form fields that were sent (absent = keep). */
function optionalColumns(d: { [K in keyof TaskInput]?: TaskInput[K] | undefined }): TaskColumns {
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

type TaskJson = StoredTask & { attachments: TaskAttachmentView[] };

/** 10.21: task JSON carries `attachments` (id, filename, mimeType, size, createdAt) on every answer. */
async function withAttachments(userId: string, tasks: StoredTask[]): Promise<TaskJson[]> {
  const byTask = await taskAttachmentsByTask(userId, tasks.map((t) => t.id));
  return tasks.map((t) => ({ ...t, attachments: byTask.get(t.id) ?? [] }));
}
const oneWithAttachments = async (userId: string, task: StoredTask): Promise<TaskJson> => (await withAttachments(userId, [task]))[0]!;

// GET /api/v1/tasks — every task (subtasks too: `parentId`); optional ?status, ?listId, ?parentId, due window
tasksRouter.get('/', async (req: Request, res: Response) => {
  const userId = req.apiUser!.userId;
  const status = req.query['status'] as string | undefined;
  const where: Record<string, unknown> = { userId };
  if (status) where['status'] = status;
  for (const key of ['listId', 'parentId'] as const) {
    const v = req.query[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !id.safeParse(v).success) { res.status(400).json({ error: `Invalid ${key}` }); return; }
    where[key] = v;
  }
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

  // 10.19: tasks written before the lists existed join the default list first, so every row has a listId
  await ensureDefaultTaskList(userId);
  const tasks = await prisma.task.findMany({
    where,
    orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }],
  });
  res.json(await withAttachments(userId, tasks));
});

const ReorderSchema = z.object({ listId: id, ids: z.array(id).min(1).max(1000) });

// POST /api/v1/tasks/reorder { listId, ids } — 10.19: new order of tasks of one list (first = top)
tasksRouter.post('/reorder', async (req: Request, res: Response) => {
  const parsed = ReorderSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
  try {
    await reorderTasks(req.apiUser!.userId, parsed.data.listId, parsed.data.ids);
  } catch (err) { sendRuleError(res, err); return; }
  res.json({ ok: true });
});

// GET /api/v1/tasks/:id
tasksRouter.get('/:id', async (req: Request, res: Response) => {
  const { id: taskId } = req.params as { id: string };
  const task = await prisma.task.findFirst({ where: { id: taskId, userId: req.apiUser!.userId } });
  if (!task) { res.status(404).json({ error: 'Task not found' }); return; }
  res.json(await oneWithAttachments(req.apiUser!.userId, task));
});

// POST /api/v1/tasks
tasksRouter.post('/', async (req: Request, res: Response) => {
  const parsed = TaskSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }

  try {
    const task = await createTaskWithRules(req.apiUser!.userId, parsed.data.subject, optionalColumns(parsed.data), progressPatch(parsed.data));
    res.status(201).json({ ...task, attachments: [] });
  } catch (err) { sendRuleError(res, err); }
});

const MoveSchema = z.object({ listId: id, sortOrder: sortOrder.optional() });

// POST /api/v1/tasks/:id/move { listId, sortOrder? } — 10.19: to another list (subtasks follow), at the end by default
tasksRouter.post('/:id/move', async (req: Request, res: Response) => {
  const { id: taskId } = req.params as { id: string };
  const parsed = MoveSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
  try {
    const moved = await moveTask(req.apiUser!.userId, taskId, parsed.data.listId, parsed.data.sortOrder);
    if (!moved) { res.status(404).json({ error: 'Task not found' }); return; }
    res.json(await oneWithAttachments(req.apiUser!.userId, moved));
  } catch (err) { sendRuleError(res, err); }
});

// PUT /api/v1/tasks/:id
// 9.4: status / % / completion date stay consistent (task-rules.ts); completing a
// recurring task closes this occurrence and creates the next one (returned as `next`).
// 9.5: the write itself is storage task-store.ts, shared with the CalDAV task list and ActiveSync.
// 10.21: PATCH is the same partial update
async function updateTask(req: Request, res: Response): Promise<void> {
  const { id: taskId } = req.params as { id: string };
  const parsed = patchSchema(TaskSchema).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  const task = await prisma.task.findFirst({ where: { id: taskId, userId: req.apiUser!.userId } });
  if (!task) { res.status(404).json({ error: 'Task not found' }); return; }

  try {
    const { updated, created } = await updateTaskWithRules(task, optionalColumns(parsed.data), progressPatch(parsed.data));
    if (!updated) { res.status(404).json({ error: 'Task not found' }); return; }
    const json = await oneWithAttachments(req.apiUser!.userId, updated);
    res.json(created ? { ...json, next: { ...created, attachments: [] } } : json);
  } catch (err) { sendRuleError(res, err); }
}
tasksRouter.put('/:id', updateTask);
tasksRouter.patch('/:id', updateTask);

// DELETE /api/v1/tasks/:id — 10.19: its subtasks go with it (`deleted` = all removed ids)
tasksRouter.delete('/:id', async (req: Request, res: Response) => {
  const { id: taskId } = req.params as { id: string };
  const deleted = await deleteTasks(req.apiUser!.userId, [taskId]);
  if (deleted.length === 0) { res.status(404).json({ error: 'Task not found' }); return; }
  res.json({ ok: true, deleted });
});

// ── 10.21: attachments ───────────────────────────────────────────────────────
// Upload: one multipart field `file`; the request is capped at the max. message size and the
// file at the webmail policy's max. upload (same limits as compose, 413), types on the policy's
// block list are refused (403 ATTACHMENT_BLOCKED, also on download). Browsers send UTF-8 names.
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
  try {
    const row = await addTaskAttachment(req.apiUser!.userId, taskId, { filename, mimeType, data: file.buffer });
    if (!row) { res.status(404).json({ error: 'Task not found' }); return; }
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
      const a = await findTaskAttachment(userId, taskId, attId);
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
  if (!(await deleteTaskAttachment(req.apiUser!.userId, taskId, attId))) { res.status(404).json({ error: 'Attachment not found' }); return; }
  res.json({ ok: true });
});
