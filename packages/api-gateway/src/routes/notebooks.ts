/**
 * 10.20: the user's notebooks (docs/notes.md) — behind the `notes` webmail module like
 * /api/v1/notes (lib/webmail-features.ts). Writes go through storage note-store.ts; every
 * write announces `notes`.
 *
 *   GET    /api/v1/notebooks        [{ id, name, color, parentId, sortOrder, isDefault, noteCount,
 *                                     access, owner, members }]
 *                                   (creates the default notebook; noteCount without the trash)
 *   POST   /api/v1/notebooks        { name, parentId?, color? }                    → 201 notebook
 *   PATCH  /api/v1/notebooks/:id    { name?, parentId? (null = top level), color?, sortOrder? } → notebook
 *   DELETE /api/v1/notebooks/:id    its notes (and those of its children) to the trash, the
 *                                   children and itself deleted → { ok, trashed }; default → 409 NOTEBOOK_DEFAULT
 *   …      /api/v1/notebooks/:id/shares  10.23: sharing (lib/sharing.ts)
 *
 * 10.23: own notebooks first, then the ones shared with the user (by owner name, then name;
 * shown at the top level). `access` / `owner` / `members` as in /task-lists. Only the owner
 * changes, deletes or shares a notebook (others: 404); a share covers that notebook only.
 *
 * Rule errors: 400 NOTEBOOK_NOT_FOUND (parent) / NOTEBOOK_NESTING, 409 NOTEBOOK_DEFAULT /
 * TOO_MANY_NOTEBOOKS.
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  prisma, createNotebook, deleteNotebook, listNotebooks, listSharedNotebooks, updateNotebook,
  notebookAudience, shareMembers, sharePeople,
} from '@coremail/storage';
import { requireAuth } from '../middleware/auth.js';
import { announceOnWrite, announceToOthers } from '../lib/realtime.js';
import { firstIssue } from '../lib/contact-input.js';
import { mountShareRoutes } from '../lib/sharing.js';
import { sendNoteRuleError } from './notes.js';

export const notebooksRouter: RouterType = Router();
notebooksRouter.use(requireAuth);
notebooksRouter.use(announceOnWrite({ type: 'notes' }));

const NotebookSchema = z.object({
  name: z.string().trim().min(1).max(100),
  parentId: z.string().min(1).max(64).nullable().optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'Colour as #RRGGBB').nullable().optional(),
  sortOrder: z.number().int().min(0).max(1_000_000_000).optional(),
});
const PatchSchema = NotebookSchema.partial();

const optional = <T extends Record<string, unknown>>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };

notebooksRouter.get('/', async (req: Request, res: Response) => {
  const userId = req.apiUser!.userId;
  const [own, shared] = await Promise.all([listNotebooks(userId), listSharedNotebooks(userId)]);
  const members = await shareMembers('notebook', [
    ...own.map((b) => ({ id: b.id, userId })), ...shared.map((b) => ({ id: b.id, userId: b.ownerId })),
  ]);
  const owners = await sharePeople(shared.map((b) => b.ownerId));
  const sharedRows = shared
    .map(({ ownerId, ...b }) => ({ ...b, owner: owners.get(ownerId) ?? null, members: members.get(b.id) ?? [] }))
    .sort((a, b) => (a.owner?.name ?? '').localeCompare(b.owner?.name ?? '', 'de') || a.name.localeCompare(b.name, 'de'));
  res.json([
    ...own.map((b) => ({ ...b, access: 'owner' as const, owner: null, members: members.get(b.id) ?? [] })),
    ...sharedRows,
  ]);
});

mountShareRoutes(notebooksRouter, {
  kind: 'notebook',
  find: (notebookId) => prisma.notebook.findFirst({ where: { id: notebookId }, select: { id: true, name: true, userId: true } }),
  event: 'notes', auditPrefix: 'notes.notebook.share', targetType: 'notebook',
  noun: 'das Notizbuch', place: 'Notizen',
});

notebooksRouter.post('/', async (req: Request, res: Response) => {
  const parsed = NotebookSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', ...firstIssue(parsed.error) }); return; }
  try {
    res.status(201).json(await createNotebook(req.apiUser!.userId, { ...optional(parsed.data), name: parsed.data.name }));
  } catch (err) { sendNoteRuleError(res, err); }
});

notebooksRouter.patch('/:id', async (req: Request, res: Response) => {
  const parsed = PatchSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', ...firstIssue(parsed.error) }); return; }
  try {
    const nb = await updateNotebook(req.apiUser!.userId, (req.params as { id: string }).id, optional(parsed.data));
    if (!nb) { res.status(404).json({ error: 'Notebook not found' }); return; }
    announceToOthers(req.apiUser!.userId, await notebookAudience([nb.id]), { type: 'notes', action: 'update' });
    res.json(nb);
  } catch (err) { sendNoteRuleError(res, err); }
});

notebooksRouter.delete('/:id', async (req: Request, res: Response) => {
  const notebookId = (req.params as { id: string }).id;
  try {
    // the shares of it and of its child notebooks go with them
    const children = await prisma.notebook.findMany({ where: { userId: req.apiUser!.userId, parentId: notebookId }, select: { id: true } });
    const audience = await notebookAudience([notebookId, ...children.map((c) => c.id)]);
    const trashed = await deleteNotebook(req.apiUser!.userId, notebookId);
    if (!trashed) { res.status(404).json({ error: 'Notebook not found' }); return; }
    announceToOthers(req.apiUser!.userId, audience, { type: 'notes', action: 'delete' });
    res.json({ ok: true, trashed });
  } catch (err) { sendNoteRuleError(res, err); }
});
