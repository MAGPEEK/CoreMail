/**
 * 10.20: the user's notebooks (docs/notes.md) — behind the `notes` webmail module like
 * /api/v1/notes (lib/webmail-features.ts). Writes go through storage note-store.ts; every
 * write announces `notes`.
 *
 *   GET    /api/v1/notebooks        [{ id, name, color, parentId, sortOrder, isDefault, noteCount }]
 *                                   (creates the default notebook; noteCount without the trash)
 *   POST   /api/v1/notebooks        { name, parentId?, color? }                    → 201 notebook
 *   PATCH  /api/v1/notebooks/:id    { name?, parentId? (null = top level), color?, sortOrder? } → notebook
 *   DELETE /api/v1/notebooks/:id    its notes (and those of its children) to the trash, the
 *                                   children and itself deleted → { ok, trashed }; default → 409 NOTEBOOK_DEFAULT
 *
 * Rule errors: 400 NOTEBOOK_NOT_FOUND (parent) / NOTEBOOK_NESTING, 409 NOTEBOOK_DEFAULT /
 * TOO_MANY_NOTEBOOKS.
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { createNotebook, deleteNotebook, listNotebooks, updateNotebook } from '@coremail/storage';
import { requireAuth } from '../middleware/auth.js';
import { announceOnWrite } from '../lib/realtime.js';
import { firstIssue } from '../lib/contact-input.js';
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
  res.json(await listNotebooks(req.apiUser!.userId));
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
    res.json(nb);
  } catch (err) { sendNoteRuleError(res, err); }
});

notebooksRouter.delete('/:id', async (req: Request, res: Response) => {
  try {
    const trashed = await deleteNotebook(req.apiUser!.userId, (req.params as { id: string }).id);
    if (!trashed) { res.status(404).json({ error: 'Notebook not found' }); return; }
    res.json({ ok: true, trashed });
  } catch (err) { sendNoteRuleError(res, err); }
});
