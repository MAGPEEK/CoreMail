/**
 * Notes of the signed-in user (docs/notes.md) — behind the `notes` webmail module
 * (lib/webmail-features.ts). Writes go through storage note-store.ts; every write announces
 * `notes`.
 *
 *   GET    /api/v1/notes?view=all|pinned|recent|trash&notebookId=&q=&category=&sort=updated|created|title
 *                                         list items (no body), pinned first in `all`
 *   GET    /api/v1/notes/:id              the list item + body, bodyHtml (trashed notes too);
 *                                         POST / PUT / PATCH / restore answer the same shape
 *   POST   /api/v1/notes                  { subject, body?, bodyHtml?, notebookId?, color?, categories? } → 201 note
 *   PUT|PATCH /api/v1/notes/:id           the same fields + pinned → note
 *   DELETE /api/v1/notes/:id              → trash; ?permanent=true deletes a trashed note for good
 *   POST   /api/v1/notes/:id/restore      out of the trash → note
 *   POST   /api/v1/notes/trash/empty      → { purged }
 *
 * 10.23 sharing (storage share-access.ts): `?notebookId=` of a notebook shared with the caller
 * lists its notes (never the owner's trash, `view` is ignored); the other views stay the
 * caller's own notes. GET / PATCH / DELETE of a note work for the owner and — writes only with
 * WRITE — for grantees of its notebook; pin, restore, permanent delete and the trash are the
 * owner's (others: 404). A grantee's delete moves the note into the owner's trash. Moving a note
 * to another owner's notebook → 400 CROSS_OWNER_MOVE. PUT / PATCH take `baseUpdatedAt` (ISO):
 * when the stored note is newer → 409 { error, code: 'NOTE_CONFLICT', note } (the current note).
 * Changes reach the notebook's owner and every grantee (`notes` event).
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { patchSchema } from '../lib/zod-compat.js';
import {
  prisma, normalizeCategories, createNote, updateNote, deleteNote, restoreNote, purgeNote, emptyNoteTrash,
  findOwnNote, ensureDefaultNotebook, noteListColumns, backfillNoteListColumns, NoteRuleError, MAX_NOTE_HTML_BYTES, type StoredNote,
  createNoteAs, updateNoteAs, deleteNoteAs, resolveNote, resolveNotebook, notebookAudience, canWrite, NoteConflictError,
} from '@coremail/storage';
import { requireAuth } from '../middleware/auth.js';
import { announceOnWrite, announceToOthers } from '../lib/realtime.js';
import { categoryList, firstIssue } from '../lib/contact-input.js';

export const notesRouter: RouterType = Router();
notesRouter.use(requireAuth);
// 9.4: note writes reach the user's other tabs and devices
notesRouter.use(announceOnWrite({ type: 'notes' }));

/** Note colours the webmail offers (9.5: validated; stored values outside the list stay readable). */
export const NOTE_COLORS = ['YELLOW', 'BLUE', 'GREEN', 'PINK', 'PURPLE'] as const;

/** A known colour in its canonical spelling (case-insensitive), else null. */
export function canonicalNoteColor(value: string): string | null {
  const v = value.trim().toUpperCase();
  return (NOTE_COLORS as readonly string[]).includes(v) ? v : null;
}

/**
 * The colour to store, or null when it is refused. Known colours are accepted
 * in any case; a value the note already has (stored before 9.5, when any
 * string was accepted) is kept as it is, so saving such a note never fails.
 */
export function noteColorToStore(value: string, stored: string | null): string | null {
  if (stored !== null && value.trim() === stored) return stored;
  return canonicalNoteColor(value);
}

const NoteSchema = z.object({
  subject: z.string().min(1).max(1000),
  body: z.string().max(200_000).optional().default(''),
  // 10.20: rich text, sanitized by storage (byte limit checked there)
  bodyHtml: z.string().max(MAX_NOTE_HTML_BYTES).nullable().optional(),
  notebookId: z.string().min(1).max(64).optional(),
  // Checked against the known colours in the handlers (noteColorToStore)
  color: z.string().max(40).optional().default('YELLOW'),
  // 9.5: category names (the user's category list, as for mail)
  categories: categoryList.optional().default([]),
});
const NotePatchSchema = patchSchema(NoteSchema).extend({
  pinned: z.boolean().optional(),
  // 10.23: the updatedAt the client edited (conflict check)
  baseUpdatedAt: z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'ISO date').optional(),
});

/** 10.23: owner and grantees of the notebooks hear about the write (the caller through announceOnWrite). */
async function announceNotebooks(req: Request, ids: Array<string | null | undefined>): Promise<void> {
  const books = ids.filter((x): x is string => !!x);
  if (books.length > 0) announceToOthers(req.apiUser!.userId, await notebookAudience(books), { type: 'notes', action: 'update' });
}

const ListQuery = z.object({
  view: z.enum(['all', 'pinned', 'recent', 'trash']).optional().default('all'),
  notebookId: z.string().max(64).optional(),
  q: z.string().max(200).optional(),
  category: z.string().max(200).optional(),
  sort: z.enum(['updated', 'created', 'title']).optional().default('updated'),
});

const UNKNOWN_COLOR = { error: 'Invalid request', field: 'color', message: `Farbe: ${NOTE_COLORS.join(', ')}` } as const;
const RECENT_DAYS = 30;
const RECENT_MAX = 50;

const RULE_STATUS: Record<string, number> = {
  NOTE_LIMIT: 409, NOTE_NOT_TRASHED: 409, NOTEBOOK_DEFAULT: 409, TOO_MANY_NOTEBOOKS: 409,
};

/** A NoteRuleError as `{ error, code }` (400, conflicts 409); anything else is rethrown. */
export function sendNoteRuleError(res: Response, err: unknown): void {
  if (!(err instanceof NoteRuleError)) throw err;
  res.status(RULE_STATUS[err.code] ?? 400).json({ error: err.message, code: err.code });
}

type ListRow = Pick<StoredNote, 'id' | 'subject' | 'color' | 'categories' | 'notebookId' | 'pinnedAt' | 'deletedAt' | 'createdAt' | 'updatedAt'
  | 'snippet' | 'checklistDone' | 'checklistTotal' | 'hasImage'>;
const listItem = (n: ListRow) => ({
  id: n.id, subject: n.subject, color: n.color, categories: n.categories, notebookId: n.notebookId,
  pinnedAt: n.pinnedAt, deletedAt: n.deletedAt, createdAt: n.createdAt, updatedAt: n.updatedAt,
  snippet: n.snippet ?? '',
  checklist: n.checklistTotal !== null ? { done: n.checklistDone ?? 0, total: n.checklistTotal } : null,
  hasImage: n.hasImage ?? false,
});
/** GET /notes/:id and the answer of every note write: the list item plus body and bodyHtml. */
const noteDetail = (n: StoredNote) => ({
  ...listItem(n.snippet !== null ? n : { ...n, ...noteListColumns(n.body, n.bodyHtml) }), body: n.body, bodyHtml: n.bodyHtml,
});

// GET /api/v1/notes
notesRouter.get('/', async (req: Request, res: Response) => {
  const parsed = ListQuery.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', ...firstIssue(parsed.error) }); return; }
  const { view, notebookId, sort } = parsed.data;
  const q = (parsed.data.q ?? '').trim();
  const category = (parsed.data.category ?? '').trim();

  // notes from before 10.20 get their notebook first (a no-op once done)
  await ensureDefaultNotebook(req.apiUser!.userId);
  let ownerId = req.apiUser!.userId;
  let sharedView = false;
  if (notebookId) {
    const book = await resolveNotebook(ownerId, notebookId);
    if (!book) { res.json([]); return; }
    sharedView = book.access !== 'owner';
    ownerId = book.notebook.userId;
  }
  // 10.23: a shared notebook shows its live notes only (no trash, no owner pins)
  const where: Record<string, unknown> = { userId: ownerId, deletedAt: view === 'trash' && !sharedView ? { not: null } : null };
  if (view === 'pinned' && !sharedView) where['pinnedAt'] = { not: null };
  if (view === 'recent' && !sharedView) where['updatedAt'] = { gte: new Date(Date.now() - RECENT_DAYS * 86_400_000) };
  if (notebookId) where['notebookId'] = notebookId;
  if (q.length >= 2) {
    where['OR'] = [
      { subject: { contains: q, mode: 'insensitive' } },
      { body: { contains: q, mode: 'insensitive' } },
      { categories: { has: q } },
    ];
  }
  if (category) where['categories'] = { has: category };

  const orderBy = view === 'recent' || sort === 'updated' ? { updatedAt: 'desc' as const }
    : sort === 'created' ? { createdAt: 'desc' as const } : { subject: 'asc' as const };
  // the list columns stand in for the bodies (up to 2 MB each); only notes stored before
  // those columns existed have their bodies read, once (backfill)
  const rows = await prisma.note.findMany({
    where,
    orderBy,
    ...(view === 'recent' ? { take: RECENT_MAX } : {}),
    select: {
      id: true, subject: true, color: true, categories: true, notebookId: true, pinnedAt: true, deletedAt: true,
      createdAt: true, updatedAt: true, snippet: true, checklistDone: true, checklistTotal: true, hasImage: true,
    },
  });
  const legacy = rows.filter((n) => n.snippet === null).map((n) => n.id);
  const filled = await backfillNoteListColumns(ownerId, legacy);
  const items = rows.map((n) => listItem({ ...n, ...filled.get(n.id) }));
  const ordered = view === 'all' ? [...items.filter((n) => n.pinnedAt), ...items.filter((n) => !n.pinnedAt)] : items;
  res.json(ordered);
});

// POST /api/v1/notes/trash/empty
notesRouter.post('/trash/empty', async (req: Request, res: Response) => {
  res.json({ purged: await emptyNoteTrash(req.apiUser!.userId) });
});

// GET /api/v1/notes/:id
notesRouter.get('/:id', async (req: Request, res: Response) => {
  const r = await resolveNote(req.apiUser!.userId, (req.params as { id: string }).id);
  if (!r) { res.status(404).json({ error: 'Note not found' }); return; }
  res.json(noteDetail(r.note));
});

// POST /api/v1/notes
notesRouter.post('/', async (req: Request, res: Response) => {
  const parsed = NoteSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', ...firstIssue(parsed.error) }); return; }
  const color = noteColorToStore(parsed.data.color, null);
  if (!color) { res.status(400).json(UNKNOWN_COLOR); return; }
  const { bodyHtml, notebookId, ...rest } = parsed.data;
  try {
    const note = await createNoteAs(req.apiUser!.userId, {
      ...rest, color, categories: normalizeCategories(rest.categories),
      ...(bodyHtml !== undefined ? { bodyHtml } : {}),
      ...(notebookId !== undefined ? { notebookId } : {}),
    });
    await announceNotebooks(req, [note.notebookId]);
    res.status(201).json(noteDetail(note));
  } catch (err) { sendNoteRuleError(res, err); }
});

// PUT|PATCH /api/v1/notes/:id — only the fields sent change
async function patchNote(req: Request, res: Response): Promise<void> {
  const { id } = req.params as { id: string };
  const parsed = NotePatchSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', ...firstIssue(parsed.error) }); return; }
  const userId = req.apiUser!.userId;
  const found = await resolveNote(userId, id);
  if (!found || !canWrite(found.access)) { res.status(404).json({ error: 'Note not found' }); return; }
  const stored = found.note;
  const d = parsed.data;
  const color = d.color !== undefined ? noteColorToStore(d.color, stored.color) : undefined;
  if (color === null) { res.status(400).json(UNKNOWN_COLOR); return; }
  try {
    const note = await updateNoteAs(userId, id, {
      ...(d.subject !== undefined ? { subject: d.subject } : {}),
      ...(d.body !== undefined ? { body: d.body } : {}),
      ...(d.bodyHtml !== undefined ? { bodyHtml: d.bodyHtml } : {}),
      ...(d.notebookId !== undefined ? { notebookId: d.notebookId } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(d.categories !== undefined ? { categories: normalizeCategories(d.categories) } : {}),
      ...(d.pinned !== undefined ? { pinned: d.pinned } : {}),
      ...(d.baseUpdatedAt !== undefined ? { baseUpdatedAt: new Date(d.baseUpdatedAt) } : {}),
    });
    if (!note) { res.status(404).json({ error: 'Note not found' }); return; }
    await announceNotebooks(req, [stored.notebookId, note.notebookId]);
    res.json(noteDetail(note));
  } catch (err) {
    if (err instanceof NoteConflictError) {
      res.status(409).json({ error: err.message, code: err.code, note: noteDetail(err.current) });
      return;
    }
    sendNoteRuleError(res, err);
  }
}
notesRouter.put('/:id', patchNote);
notesRouter.patch('/:id', patchNote);

// POST /api/v1/notes/:id/restore
notesRouter.post('/:id/restore', async (req: Request, res: Response) => {
  const note = await restoreNote(req.apiUser!.userId, (req.params as { id: string }).id);
  if (!note) { res.status(404).json({ error: 'Note not found' }); return; }
  res.json(noteDetail(note));
});

// DELETE /api/v1/notes/:id[?permanent=true]
notesRouter.delete('/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const userId = req.apiUser!.userId;
  if (req.query['permanent'] === 'true') {
    try {
      if (!(await purgeNote(userId, id))) { res.status(404).json({ error: 'Note not found' }); return; }
    } catch (err) { sendNoteRuleError(res, err); return; }
    res.json({ ok: true });
    return;
  }
  const trashed = await deleteNoteAs(userId, id);
  if (!trashed) { res.status(404).json({ error: 'Note not found' }); return; }
  await announceNotebooks(req, [trashed.notebookId]);
  res.json({ ok: true });
});
