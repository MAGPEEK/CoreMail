/**
 * 10.20: the single writer of notes and notebooks (docs/notes.md). REST (api-gateway
 * routes/notes.ts + routes/notebooks.ts), ActiveSync (pim/notes.ts) and the backup restore
 * write `Note` / `Notebook` rows only through this module.
 *
 *  - Every user has one default notebook ("Notizen", unique `defaultFor`), created on first
 *    use; notes written before 10.20 (`notebookId` null) are moved into it with their
 *    `updatedAt` kept (no new ActiveSync version).
 *  - One nesting level: a notebook may have a parent, the parent may not have one.
 *  - `bodyHtml` is sanitized here (note-html.ts) and `body` derived from it; writing only
 *    `body` (ActiveSync, old clients) clears `bodyHtml` only when the text changed. Every
 *    body write also sets the list columns (snippet, checklist counts, image flag).
 *  - Delete moves a note to the trash (`deletedAt`); the trash is purged after
 *    NOTE_TRASH_RETENTION_DAYS by the api-gateway (startNoteTrashPurger). ActiveSync does
 *    not list trashed notes.
 *
 * Realtime announcements stay with the callers (REST: announceOnWrite `notes`), except the
 * purge worker, which has no caller.
 */
import { randomUUID } from 'node:crypto';
import type { Note, Notebook } from '@prisma/client';
import { createLogger } from '@coremail/core';
import { prisma } from './prisma/index.js';
import { announceUserEvent } from './realtime/announce.js';
import { noteChecklist, noteHasImage, noteHtmlToText, noteSnippet, sanitizeNoteHtml } from './note-html.js';
import { canWrite, resolveNote, resolveNotebook, sharedNotebookAccess, type ShareAccess } from './share-access.js';

const log = createLogger('storage:notes');

export type StoredNote = Note;
export type StoredNotebook = Notebook;

export const DEFAULT_NOTEBOOK_NAME = 'Notizen';
export const MAX_NOTEBOOKS = 200;
/** Notes per user, the trash included. */
export const MAX_NOTES_PER_USER = 10_000;
export const NOTE_TRASH_RETENTION_DAYS = 30;
/** Gap between notebook sort positions (insert between two without renumbering). */
export const NOTEBOOK_SORT_STEP = 1000;

export type NoteRuleCode =
  | 'NOTEBOOK_NOT_FOUND' | 'NOTEBOOK_NESTING' | 'NOTEBOOK_DEFAULT' | 'TOO_MANY_NOTEBOOKS'
  | 'NOTE_LIMIT' | 'NOTE_NOT_TRASHED' | 'NOTE_TOO_LARGE'
  // 10.23: sharing (the *As writers) and edit conflicts (`baseUpdatedAt`)
  | 'CROSS_OWNER_MOVE' | 'NOTE_CONFLICT';

/** 10.23: the note changed since `baseUpdatedAt`; `current` is the stored note. */
export class NoteConflictError extends Error {
  readonly code = 'NOTE_CONFLICT' as const;
  constructor(readonly current: Note) {
    super('The note was changed meanwhile');
    this.name = 'NoteConflictError';
  }
}

/** A request that breaks a notebook or note rule (REST maps the code to 400 / 409). */
export class NoteRuleError extends Error {
  constructor(readonly code: NoteRuleCode, message: string) {
    super(message);
    this.name = 'NoteRuleError';
  }
}

const isUniqueViolation = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'P2002';

// ── notebooks ───────────────────────────────────────────────────────────────

/**
 * The user's default notebook, created when missing (the unique `defaultFor` lets exactly one
 * concurrent create win). Notes without a notebook that are not in the trash (written before
 * 10.20) are moved into it, each with its `updatedAt` written back unchanged.
 */
export async function ensureDefaultNotebook(userId: string): Promise<Notebook> {
  let nb = await prisma.notebook.findUnique({ where: { defaultFor: userId } });
  if (!nb) {
    try {
      nb = await prisma.notebook.create({
        data: { userId, name: DEFAULT_NOTEBOOK_NAME, isDefault: true, defaultFor: userId, sortOrder: 0 },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      nb = await prisma.notebook.findUnique({ where: { defaultFor: userId } });
      if (!nb) throw err;
    }
  }
  const legacy = await prisma.note.findMany({ where: { userId, notebookId: null, deletedAt: null }, select: { id: true, updatedAt: true } });
  for (const n of legacy) {
    await prisma.note.updateMany({ where: { id: n.id, notebookId: null }, data: { notebookId: nb.id, updatedAt: n.updatedAt } });
  }
  return nb;
}

/** One of the user's notebooks, or null (another user's notebook counts as unknown). */
export function findOwnNotebook(userId: string, id: string): Promise<Notebook | null> {
  return prisma.notebook.findFirst({ where: { id, userId } });
}

export interface NotebookView {
  id: string;
  name: string;
  color: string | null;
  parentId: string | null;
  sortOrder: number;
  isDefault: boolean;
  /** Notes of this notebook outside the trash (child notebooks not included). */
  noteCount: number;
}

const notebookView = (n: Notebook, noteCount: number): NotebookView => ({
  id: n.id, name: n.name, color: n.color, parentId: n.parentId, sortOrder: n.sortOrder, isDefault: n.isDefault, noteCount,
});

/** The user's notebooks in display order with their note counts (creates the default notebook). */
export async function listNotebooks(userId: string): Promise<NotebookView[]> {
  await ensureDefaultNotebook(userId);
  const [books, counts] = await Promise.all([
    prisma.notebook.findMany({ where: { userId }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
    prisma.note.groupBy({ by: ['notebookId'], where: { userId, deletedAt: null }, _count: { _all: true } }),
  ]);
  const byBook = new Map(counts.map((c) => [c.notebookId, c._count._all]));
  return books.map((b) => notebookView(b, byBook.get(b.id) ?? 0));
}

/** A parent must be the user's own top-level notebook other than `selfId`. */
async function checkParent(userId: string, parentId: string, selfId?: string): Promise<void> {
  const parent = parentId === selfId ? null : await findOwnNotebook(userId, parentId);
  if (!parent) throw new NoteRuleError('NOTEBOOK_NOT_FOUND', 'Unknown parent notebook');
  if (parent.parentId) throw new NoteRuleError('NOTEBOOK_NESTING', 'Notebooks nest one level only');
}

export interface NotebookInput {
  name?: string;
  color?: string | null;
  parentId?: string | null;
  sortOrder?: number;
}

/** A new notebook at the end of the user's notebooks. */
export async function createNotebook(userId: string, input: NotebookInput & { name: string }): Promise<NotebookView> {
  await ensureDefaultNotebook(userId);
  if (await prisma.notebook.count({ where: { userId } }) >= MAX_NOTEBOOKS) {
    throw new NoteRuleError('TOO_MANY_NOTEBOOKS', `At most ${MAX_NOTEBOOKS} notebooks`);
  }
  if (input.parentId) await checkParent(userId, input.parentId);
  const last = await prisma.notebook.aggregate({ where: { userId }, _max: { sortOrder: true } });
  const nb = await prisma.notebook.create({
    data: {
      userId, name: input.name,
      sortOrder: input.sortOrder ?? (last._max?.sortOrder ?? 0) + NOTEBOOK_SORT_STEP,
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
    },
  });
  return notebookView(nb, 0);
}

/** Rename / recolour / move / reorder a notebook; null when unknown. */
export async function updateNotebook(userId: string, id: string, input: NotebookInput): Promise<NotebookView | null> {
  const nb = await findOwnNotebook(userId, id);
  if (!nb) return null;
  if (input.parentId) {
    if (nb.isDefault) throw new NoteRuleError('NOTEBOOK_DEFAULT', 'The default notebook stays at the top level');
    await checkParent(userId, input.parentId, id);
    if (await prisma.notebook.count({ where: { userId, parentId: id } }) > 0) {
      throw new NoteRuleError('NOTEBOOK_NESTING', 'A notebook with notebooks inside cannot get a parent');
    }
  }
  const saved = await prisma.notebook.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
    },
  });
  const noteCount = await prisma.note.count({ where: { userId, notebookId: id, deletedAt: null } });
  return notebookView(saved, noteCount);
}

/**
 * Deletes a notebook with its child notebooks; their notes go to the trash (without a notebook:
 * a restore puts them into the default notebook). Returns the ids of the notes trashed now,
 * null when the notebook is unknown; the default notebook throws NOTEBOOK_DEFAULT.
 */
export async function deleteNotebook(userId: string, id: string): Promise<string[] | null> {
  const nb = await findOwnNotebook(userId, id);
  if (!nb) return null;
  if (nb.isDefault) throw new NoteRuleError('NOTEBOOK_DEFAULT', 'The default notebook cannot be deleted');
  return prisma.$transaction(async (tx) => {
    const children = await tx.notebook.findMany({ where: { userId, parentId: id }, select: { id: true } });
    const ids = [id, ...children.map((c) => c.id)];
    const live = await tx.note.findMany({ where: { userId, notebookId: { in: ids }, deletedAt: null }, select: { id: true } });
    const now = new Date();
    await tx.note.updateMany({ where: { userId, notebookId: { in: ids }, deletedAt: null }, data: { deletedAt: now, notebookId: null } });
    // notes already in the trash keep no reference either (the foreign key restricts the delete)
    await tx.note.updateMany({ where: { userId, notebookId: { in: ids } }, data: { notebookId: null } });
    if (children.length) await tx.notebook.deleteMany({ where: { userId, id: { in: children.map((c) => c.id) } } });
    await tx.notebook.delete({ where: { id } });
    return live.map((n) => n.id);
  });
}

// ── notes ───────────────────────────────────────────────────────────────────

export interface NoteInput {
  subject?: string;
  /** Plain text; ignored when `bodyHtml` is a string (the text is derived from it). */
  body?: string;
  /** Rich text (sanitized here); null removes it. */
  bodyHtml?: string | null;
  /** Unknown / another user's notebook → NOTEBOOK_NOT_FOUND; absent on create → default notebook. */
  notebookId?: string;
  color?: string;
  categories?: string[];
  pinned?: boolean;
  sortOrder?: number;
  /** 10.23 (update only): the `updatedAt` the client edited; another stored one → {@link NoteConflictError}. */
  baseUpdatedAt?: Date;
}

function sanitized(html: string): string {
  try {
    return sanitizeNoteHtml(html);
  } catch (err) {
    throw new NoteRuleError('NOTE_TOO_LARGE', (err as Error).message);
  }
}

/** The list columns (snippet, checklist counts, image flag) of a body and its sanitized HTML. */
export function noteListColumns(body: string, bodyHtml: string | null): Pick<Note, 'snippet' | 'checklistDone' | 'checklistTotal' | 'hasImage'> {
  const checklist = noteChecklist(bodyHtml);
  return { snippet: noteSnippet(body), checklistDone: checklist?.done ?? null, checklistTotal: checklist?.total ?? null, hasImage: noteHasImage(bodyHtml) };
}

/**
 * Writes the list columns of notes stored before they existed and returns them by id (notes
 * not found are left out). `updatedAt` is kept (no new ActiveSync version); a note written
 * meanwhile already has its own columns and is skipped.
 */
export async function backfillNoteListColumns(userId: string, ids: string[]): Promise<Map<string, ReturnType<typeof noteListColumns>>> {
  const out = new Map<string, ReturnType<typeof noteListColumns>>();
  if (ids.length === 0) return out;
  const rows = await prisma.note.findMany({ where: { userId, id: { in: ids } }, select: { id: true, body: true, bodyHtml: true, updatedAt: true } });
  for (const n of rows) {
    const cols = noteListColumns(n.body, n.bodyHtml);
    out.set(n.id, cols);
    try {
      await prisma.note.updateMany({ where: { id: n.id, snippet: null, updatedAt: n.updatedAt }, data: { ...cols, updatedAt: n.updatedAt } });
    } catch (err) {
      log.warn({ err, noteId: n.id }, 'Note list columns backfill failed');
    }
  }
  return out;
}

/** `body` / `bodyHtml` columns of a write plus the list columns derived from them. */
function bodyColumns(input: NoteInput, stored: Pick<Note, 'body' | 'bodyHtml'> | null): { body?: string; bodyHtml?: string | null } & Partial<ReturnType<typeof noteListColumns>> {
  const cols = bodyChange(input, stored);
  if (stored && cols.body === undefined && cols.bodyHtml === undefined) return cols;
  return {
    ...cols,
    ...noteListColumns(cols.body ?? stored?.body ?? '', cols.bodyHtml !== undefined ? cols.bodyHtml : (stored?.bodyHtml ?? null)),
  };
}

function bodyChange(input: NoteInput, stored: Pick<Note, 'body'> | null): { body?: string; bodyHtml?: string | null } {
  if (typeof input.bodyHtml === 'string') {
    const html = sanitized(input.bodyHtml);
    return { bodyHtml: html, body: noteHtmlToText(html) };
  }
  if (input.bodyHtml === null) return { bodyHtml: null, ...(input.body !== undefined ? { body: input.body } : {}) };
  if (input.body === undefined) return {};
  // the same text (a device may send other line ends or trailing blanks) keeps the rich text
  if (stored && sameText(input.body, stored.body)) return {};
  return { body: input.body, bodyHtml: null };
}

const sameText = (a: string, b: string): boolean =>
  a.replace(/\r\n?/g, '\n').trimEnd() === b.replace(/\r\n?/g, '\n').trimEnd();

async function ownNotebookId(userId: string, notebookId: string): Promise<string> {
  if (!(await findOwnNotebook(userId, notebookId))) throw new NoteRuleError('NOTEBOOK_NOT_FOUND', 'Unknown notebook');
  return notebookId;
}

/** Extra columns a backup restore keeps (never set by clients). */
export interface NoteRestoreColumns {
  createdAt?: Date;
  deletedAt?: Date | null;
  pinnedAt?: Date | null;
}

/** A new note (default notebook when none is given); NOTE_LIMIT above MAX_NOTES_PER_USER. */
export async function createNote(userId: string, input: NoteInput, restore: NoteRestoreColumns = {}): Promise<Note> {
  if (await prisma.note.count({ where: { userId } }) >= MAX_NOTES_PER_USER) {
    throw new NoteRuleError('NOTE_LIMIT', `Note limit reached (${MAX_NOTES_PER_USER}) — delete notes before adding new ones`);
  }
  const notebookId = input.notebookId !== undefined
    ? await ownNotebookId(userId, input.notebookId)
    : (await ensureDefaultNotebook(userId)).id;
  return prisma.note.create({
    data: {
      userId, notebookId,
      ...bodyColumns(input, null),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      ...(input.categories !== undefined ? { categories: input.categories } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      ...(input.pinned ? { pinnedAt: new Date() } : {}),
      ...(restore.createdAt ? { createdAt: restore.createdAt } : {}),
      ...(restore.deletedAt ? { deletedAt: restore.deletedAt } : {}),
      ...(restore.pinnedAt ? { pinnedAt: restore.pinnedAt } : {}),
    },
  });
}

/** One of the user's notes (trashed ones too), or null. */
export function findOwnNote(userId: string, id: string): Promise<Note | null> {
  return prisma.note.findFirst({ where: { id, userId } });
}

/** Changes the given fields of a note; null when unknown. */
export async function updateNote(userId: string, id: string, input: NoteInput): Promise<Note | null> {
  const note = await findOwnNote(userId, id);
  if (!note) return null;
  const notebookId = input.notebookId !== undefined ? await ownNotebookId(userId, input.notebookId) : undefined;
  const data = {
    ...bodyColumns(input, note),
    ...(input.subject !== undefined ? { subject: input.subject } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.categories !== undefined ? { categories: input.categories } : {}),
    ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(input.pinned !== undefined ? { pinnedAt: input.pinned ? (note.pinnedAt ?? new Date()) : null } : {}),
  };
  if (!input.baseUpdatedAt) return prisma.note.update({ where: { id }, data });
  // 10.23: written only while it is still the version the client edited (atomic)
  const { count } = await prisma.note.updateMany({ where: { id, userId, updatedAt: input.baseUpdatedAt }, data });
  const current = await findOwnNote(userId, id);
  if (!current) return null;
  if (count === 0) throw new NoteConflictError(current);
  return current;
}

/** Moves a note to the trash (idempotent); null when unknown. */
export async function deleteNote(userId: string, id: string): Promise<Note | null> {
  const note = await findOwnNote(userId, id);
  if (!note) return null;
  if (note.deletedAt) return note;
  return prisma.note.update({ where: { id }, data: { deletedAt: new Date() } });
}

/** Takes a note out of the trash into its notebook (the default one when that is gone); null when unknown. */
export async function restoreNote(userId: string, id: string): Promise<Note | null> {
  const note = await findOwnNote(userId, id);
  if (!note) return null;
  if (!note.deletedAt) return note;
  const notebookId = note.notebookId && (await findOwnNotebook(userId, note.notebookId))
    ? note.notebookId
    : (await ensureDefaultNotebook(userId)).id;
  return prisma.note.update({ where: { id }, data: { deletedAt: null, notebookId } });
}

/** Deletes a trashed note for good (NOTE_NOT_TRASHED for a note outside the trash); false when unknown. */
export async function purgeNote(userId: string, id: string): Promise<boolean> {
  const note = await findOwnNote(userId, id);
  if (!note) return false;
  if (!note.deletedAt) throw new NoteRuleError('NOTE_NOT_TRASHED', 'Only a note in the trash can be deleted permanently');
  await prisma.note.deleteMany({ where: { id, userId, deletedAt: { not: null } } });
  return true;
}

/** Deletes every note in the user's trash; the number deleted. */
export async function emptyNoteTrash(userId: string): Promise<number> {
  const { count } = await prisma.note.deleteMany({ where: { userId, deletedAt: { not: null } } });
  return count;
}

// ── trash purge (api-gateway worker) ────────────────────────────────────────

/** Deletes notes trashed more than `days` ago, in batches; the number deleted. */
export async function purgeExpiredNoteTrash(opts: { now?: Date; days?: number; batchSize?: number; maxBatches?: number } = {}): Promise<number> {
  const cutoff = new Date((opts.now ?? new Date()).getTime() - (opts.days ?? NOTE_TRASH_RETENTION_DAYS) * 86_400_000);
  const batchSize = opts.batchSize ?? 500;
  let total = 0;
  for (let i = 0; i < (opts.maxBatches ?? 100); i++) {
    const batch = await prisma.note.findMany({ where: { deletedAt: { lt: cutoff } }, select: { id: true, userId: true }, take: batchSize });
    if (batch.length === 0) break;
    const { count } = await prisma.note.deleteMany({ where: { id: { in: batch.map((n) => n.id) }, deletedAt: { lt: cutoff } } });
    total += count;
    const byUser = new Map<string, string[]>();
    for (const n of batch) byUser.set(n.userId, [...(byUser.get(n.userId) ?? []), n.id]);
    for (const [userId, ids] of byUser) announceUserEvent(userId, { type: 'notes', action: 'delete', ids });
    if (batch.length < batchSize) break;
  }
  if (total > 0) log.info({ purged: total }, 'Expired notes in the trash purged');
  return total;
}

export const NOTE_TRASH_PURGE_LOCK_KEY = 'storage:note-trash-purge:lock';
export const NOTE_TRASH_PURGE_INTERVAL_MS = 60 * 60 * 1000;

/** Minimal Redis surface (ioredis-compatible). */
export interface NotePurgeRedis {
  set(key: string, value: string, px: 'PX', ttl: number, nx: 'NX'): Promise<'OK' | null>;
}

/** One locked run across all processes: null when another process ran in this interval. */
export async function runLockedNoteTrashPurge(redis: NotePurgeRedis, opts: { now?: Date; lockTtlMs?: number } = {}): Promise<number | null> {
  const got = await redis.set(NOTE_TRASH_PURGE_LOCK_KEY, randomUUID(), 'PX', opts.lockTtlMs ?? NOTE_TRASH_PURGE_INTERVAL_MS - 60_000, 'NX');
  if (got !== 'OK') return null;
  return purgeExpiredNoteTrash(opts.now ? { now: opts.now } : {});
}

/** Starts the hourly trash purge (first run after a few minutes). */
export function startNoteTrashPurger(redis: NotePurgeRedis, opts: { intervalMs?: number; initialDelayMs?: number } = {}): { stop(): void } {
  const interval = opts.intervalMs ?? NOTE_TRASH_PURGE_INTERVAL_MS;
  const tick = async (): Promise<void> => {
    try {
      await runLockedNoteTrashPurge(redis, { lockTtlMs: Math.max(60_000, interval - 60_000) });
    } catch (err) {
      log.warn({ err }, 'Note trash purge failed');
    }
  };
  const first = setTimeout(() => void tick(), opts.initialDelayMs ?? 5 * 60_000);
  const timer = setInterval(() => void tick(), interval);
  first.unref?.();
  timer.unref?.();
  return { stop: () => { clearTimeout(first); clearInterval(timer); } };
}

// ── 10.23: shared notebooks ─────────────────────────────────────────────────
// Notes stay the notebook owner's (`userId`, MAX_NOTES_PER_USER, trash). These functions check
// the actor's access (share-access.ts) and call the writers above with the owner's id.
// Pin, restore, permanent delete and the trash are owner-only (grantees: null = 404).

/** 10.23: a notebook shared with the user, with its access and owner. */
export interface SharedNotebookView extends NotebookView { access: ShareAccess; ownerId: string }

/** The notebooks shared with the user (the owner's name and colour) with their note counts. */
export async function listSharedNotebooks(userId: string): Promise<SharedNotebookView[]> {
  const access = await sharedNotebookAccess(userId);
  if (access.size === 0) return [];
  const ids = [...access.keys()];
  const [books, counts] = await Promise.all([
    prisma.notebook.findMany({ where: { id: { in: ids } }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
    prisma.note.groupBy({ by: ['notebookId'], where: { notebookId: { in: ids }, deletedAt: null }, _count: { _all: true } }),
  ]);
  const byBook = new Map(counts.map((c) => [c.notebookId, c._count._all]));
  // a shared child notebook shows at the top level for the grantee (its parent is not shared)
  return books.map((b) => ({ ...notebookView(b, byBook.get(b.id) ?? 0), parentId: null, access: access.get(b.id)!, ownerId: b.userId }));
}

async function writableNotebook(actorId: string, notebookId: string, ownerId?: string): Promise<Notebook> {
  const r = await resolveNotebook(actorId, notebookId);
  if (!r || !canWrite(r.access)) throw new NoteRuleError('NOTEBOOK_NOT_FOUND', 'Unknown notebook');
  if (ownerId !== undefined && r.notebook.userId !== ownerId) {
    throw new NoteRuleError('CROSS_OWNER_MOVE', 'A note stays with the owner of its notebook');
  }
  return r.notebook;
}

/** A new note as `actorId`: in its own default notebook or in a notebook it may write to. */
export async function createNoteAs(actorId: string, input: NoteInput): Promise<Note> {
  const ownerId = input.notebookId !== undefined ? (await writableNotebook(actorId, input.notebookId)).userId : actorId;
  const { pinned, ...rest } = input;
  return createNote(ownerId, ownerId === actorId && pinned !== undefined ? { ...rest, pinned } : rest);
}

/** Updates a note as `actorId` (owner or WRITE grantee); null when not allowed (a grantee sending `pinned` too). */
export async function updateNoteAs(actorId: string, id: string, input: NoteInput): Promise<Note | null> {
  const r = await resolveNote(actorId, id);
  if (!r || !canWrite(r.access)) return null;
  if (r.access !== 'owner' && input.pinned !== undefined) return null;
  if (input.notebookId !== undefined && input.notebookId !== r.note.notebookId) {
    await writableNotebook(actorId, input.notebookId, r.note.userId);
  }
  return updateNote(r.note.userId, id, input);
}

/** Moves a note to its owner's trash as `actorId`; null when not allowed. */
export async function deleteNoteAs(actorId: string, id: string): Promise<Note | null> {
  const r = await resolveNote(actorId, id);
  if (!r || !canWrite(r.access)) return null;
  return deleteNote(r.note.userId, id);
}
