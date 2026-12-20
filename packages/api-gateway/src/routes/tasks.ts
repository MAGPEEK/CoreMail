import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { patchSchema } from '../lib/zod-compat.js';
import {
  prisma, createTaskWithRules, deleteTasks, ensureDefaultTaskList, moveTask, normTaskRrule, reorderTasks, updateTaskWithRules,
  TaskRuleError, TASK_RRULE_PATTERN, TASK_STATUSES,
  type TaskColumns, type TaskProgressPatch,
} from '@coremail/storage';
import { requireAuth } from '../middleware/auth.js';
import { announceOnWrite } from '../lib/realtime.js';

export const tasksRouter: RouterType = Router();
tasksRouter.use(requireAuth);
// 9.4: task writes (incl. reminders) reach the user's other tabs and devices
tasksRouter.use(announceOnWrite({ type: 'tasks' }));

const isoDate = z.string().refine((s) => !isNaN(new Date(s).getTime()), 'invalid date');
const nullableDate = isoDate.nullable().optional();
const text = (max: number) => z.string().max(max);
const id = z.string().min(1).max(64);
const sortOrder = z.number().int().min(-1_000_000_000).max(1_000_000_000);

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

/** 10.19: a broken list / subtask rule is the client's mistake: 400 `{ error, code }`. */
function sendRuleError(res: Response, err: unknown): void {
  if (!(err instanceof TaskRuleError)) throw err;
  res.status(400).json({ error: err.message, code: err.code });
}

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
  res.json(tasks);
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
  res.json(task);
});

// POST /api/v1/tasks
tasksRouter.post('/', async (req: Request, res: Response) => {
  const parsed = TaskSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }

  try {
    const task = await createTaskWithRules(req.apiUser!.userId, parsed.data.subject, optionalColumns(parsed.data), progressPatch(parsed.data));
    res.status(201).json(task);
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
    res.json(moved);
  } catch (err) { sendRuleError(res, err); }
});

// PUT /api/v1/tasks/:id
// 9.4: status / % / completion date stay consistent (task-rules.ts); completing a
// recurring task closes this occurrence and creates the next one (returned as `next`).
// 9.5: the write itself is storage task-store.ts, shared with the CalDAV task list and ActiveSync.
tasksRouter.put('/:id', async (req: Request, res: Response) => {
  const { id: taskId } = req.params as { id: string };
  const parsed = patchSchema(TaskSchema).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  const task = await prisma.task.findFirst({ where: { id: taskId, userId: req.apiUser!.userId } });
  if (!task) { res.status(404).json({ error: 'Task not found' }); return; }

  try {
    const { updated, created } = await updateTaskWithRules(task, optionalColumns(parsed.data), progressPatch(parsed.data));
    if (!updated) { res.status(404).json({ error: 'Task not found' }); return; }
    res.json(created ? { ...updated, next: created } : updated);
  } catch (err) { sendRuleError(res, err); }
});

// DELETE /api/v1/tasks/:id — 10.19: its subtasks go with it (`deleted` = all removed ids)
tasksRouter.delete('/:id', async (req: Request, res: Response) => {
  const { id: taskId } = req.params as { id: string };
  const deleted = await deleteTasks(req.apiUser!.userId, [taskId]);
  if (deleted.length === 0) { res.status(404).json({ error: 'Task not found' }); return; }
  res.json({ ok: true, deleted });
});
