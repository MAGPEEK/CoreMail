/**
 * 10.19: the user's task lists (docs/tasks.md) — behind the `tasks` webmail module like
 * /api/v1/tasks (lib/webmail-features.ts).
 *
 *   GET    /api/v1/task-lists            lists in display order with `openCount` (creates the default list)
 *   POST   /api/v1/task-lists            { name, color?, icon? }            → 201 list
 *   PATCH  /api/v1/task-lists/:id        { name?, color?, icon? }           → list
 *   DELETE /api/v1/task-lists/:id        the list with all its tasks; the default list → 400 DEFAULT_LIST
 *   POST   /api/v1/task-lists/reorder    { ids }                            → { ok } (own lists only)
 *   …      /api/v1/task-lists/:id/shares 10.23: sharing (lib/sharing.ts)
 *
 * 10.23: GET returns the own lists, then the lists shared with the user (by owner name, then
 * list name; with the owner's name, colour and icon). Every entry carries `access`
 * ('owner' | 'write' | 'read'), `owner` ({ id, name, email }, null on own lists) and `members`
 * (owner first with permission 'OWNER', then the grantees with READ / WRITE; empty while the
 * list is not shared). Rename, colour, delete, reorder and sharing stay with the owner
 * (others: 404). Changes of a shared list reach its owner and all grantees.
 *
 * Writes go through storage task-lists.ts / task-store.ts; every write announces `tasks`.
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  prisma, createTaskList, deleteTaskList, listTaskLists, listSharedTaskLists, reorderTaskLists, updateTaskList,
  shareMembers, sharePeople, taskListAudience, TaskRuleError,
} from '@coremail/storage';
import { requireAuth } from '../middleware/auth.js';
import { announceOnWrite, announceToOthers } from '../lib/realtime.js';
import { mountShareRoutes } from '../lib/sharing.js';

export const taskListsRouter: RouterType = Router();
taskListsRouter.use(requireAuth);
taskListsRouter.use(announceOnWrite({ type: 'tasks' }));

const id = z.string().min(1).max(64);
const ListSchema = z.object({
  name: z.string().trim().min(1).max(100),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'Colour as #RRGGBB').optional(),
  icon: z.string().trim().min(1).max(50).nullable().optional(),
});
const PatchSchema = ListSchema.partial();

const optional = <T extends Record<string, unknown>>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };

function sendRuleError(res: Response, err: unknown): void {
  if (!(err instanceof TaskRuleError)) throw err;
  res.status(400).json({ error: err.message, code: err.code });
}

taskListsRouter.get('/', async (req: Request, res: Response) => {
  const userId = req.apiUser!.userId;
  const [own, shared] = await Promise.all([listTaskLists(userId), listSharedTaskLists(userId)]);
  const members = await shareMembers('taskList', [
    ...own.map((l) => ({ id: l.id, userId })), ...shared.map((l) => ({ id: l.id, userId: l.ownerId })),
  ]);
  const owners = await sharePeople(shared.map((l) => l.ownerId));
  const sharedRows = shared
    .map(({ ownerId, ...l }) => ({ ...l, owner: owners.get(ownerId) ?? null, members: members.get(l.id) ?? [] }))
    .sort((a, b) => (a.owner?.name ?? '').localeCompare(b.owner?.name ?? '', 'de') || a.name.localeCompare(b.name, 'de'));
  res.json([
    ...own.map((l) => ({ ...l, access: 'owner' as const, owner: null, members: members.get(l.id) ?? [] })),
    ...sharedRows,
  ]);
});

mountShareRoutes(taskListsRouter, {
  kind: 'taskList',
  find: (listId) => prisma.taskList.findFirst({ where: { id: listId }, select: { id: true, name: true, userId: true } }),
  event: 'tasks', auditPrefix: 'tasks.list.share', targetType: 'task-list',
  noun: 'die Liste', place: 'Aufgaben',
});

taskListsRouter.post('/reorder', async (req: Request, res: Response) => {
  const parsed = z.object({ ids: z.array(id).min(1).max(500) }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
  try {
    await reorderTaskLists(req.apiUser!.userId, parsed.data.ids);
  } catch (err) { sendRuleError(res, err); return; }
  res.json({ ok: true });
});

taskListsRouter.post('/', async (req: Request, res: Response) => {
  const parsed = ListSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
  try {
    res.status(201).json(await createTaskList(req.apiUser!.userId, { ...optional(parsed.data), name: parsed.data.name }));
  } catch (err) { sendRuleError(res, err); }
});

taskListsRouter.patch('/:id', async (req: Request, res: Response) => {
  const parsed = PatchSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
  const list = await updateTaskList(req.apiUser!.userId, (req.params as { id: string }).id, optional(parsed.data));
  if (!list) { res.status(404).json({ error: 'Task list not found' }); return; }
  announceToOthers(req.apiUser!.userId, await taskListAudience([list.id]), { type: 'tasks', action: 'update' });
  const { defaultFor: _internal, ...shown } = list;
  res.json(shown);
});

taskListsRouter.delete('/:id', async (req: Request, res: Response) => {
  const listId = (req.params as { id: string }).id;
  try {
    const audience = await taskListAudience([listId]); // the shares go with the list
    const deleted = await deleteTaskList(req.apiUser!.userId, listId);
    if (!deleted) { res.status(404).json({ error: 'Task list not found' }); return; }
    announceToOthers(req.apiUser!.userId, audience, { type: 'tasks', action: 'delete' });
    res.json({ ok: true, deleted });
  } catch (err) { sendRuleError(res, err); }
});
