/**
 * Notes restore (10.20): the notebooks and notes of a ZIP mailbox backup
 * (`notes/notebooks.json`, `notes/<id>.json`, written by export/zip.ts) go back to the
 * target user through the storage note-store (the single writer: the HTML is sanitized
 * again, the per-user limits apply).
 *
 *  - Notebooks are matched by name and parent: an existing one is reused, the archive's
 *    default notebook is the target's default notebook; ids are always fresh.
 *  - Notes keep subject, text / rich text, colour, categories, pin, trash state and their
 *    creation time. A note whose notebook is missing lands in the default notebook.
 *  - Idempotent: a note with the same subject and creation time is a duplicate.
 *  - Picked items (`ItemRestore`, restore/pim-items.ts) follow the same rules, but only the
 *    notebooks they need are created, and a note that lies in the target's trash does not
 *    keep the backed-up one out.
 */
import {
  prisma, announceUserEvent, createNote, createNotebook, ensureDefaultNotebook, normalizeCategories,
  upsertShare, MAX_SHARES_PER_COLLECTION, resolvableGrantees, webmailGranteeDirectory, type GranteeDb,
  MAX_NOTE_HTML_BYTES, type ShareKind,
} from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { openZip, SourceReadError, type ZipEntry, type ZipFile } from './zip-reader.js';

const log = createLogger('backup:restore-notes');

export const NOTEBOOKS_ENTRY = 'notes/notebooks.json';
/** Max. size of one note entry (rich text plus the JSON around it). */
export const MAX_NOTE_ENTRY_BYTES = MAX_NOTE_HTML_BYTES + 512 * 1024;
const MAX_NOTEBOOKS_ENTRY_BYTES = 1024 * 1024;

export interface NotesCounts {
  notesImported: number;
  notesDuplicates: number;
  /** Unreadable / invalid note or notebook entries, notes over the limit. */
  notesFailed: number;
}

export function emptyNotesCounts(): NotesCounts {
  return { notesImported: 0, notesDuplicates: 0, notesFailed: 0 };
}

/** True for a notes entry of a CoreMail ZIP backup. */
export function isNotesEntry(name: string): boolean {
  return name.startsWith('notes/') && name.toLowerCase().endsWith('.json');
}

/** Restore of picked items instead of a whole archive. */
export interface ItemRestore {
  /** Entry names; null = all of the kind. */
  only: ReadonlySet<string> | null;
  /** Give the people of the backup their access to a notebook or list created again. */
  shares: boolean;
}

/** A note itself, not the list of notebooks. */
export const isNoteEntry = (name: string): boolean => isNotesEntry(name) && name !== NOTEBOOKS_ENTRY;

type Json = Record<string, unknown>;
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const date = (v: unknown): Date | null => {
  const d = typeof v === 'string' ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

async function readJson(zip: ZipFile, name: string, max: number): Promise<unknown> {
  const entry = zip.entries.find((e) => e.name === name);
  return entry ? JSON.parse((await zip.read(entry, max)).toString('utf8')) : null;
}

/**
 * 10.23: the archive's shares of a notebook (`[{ email, permission }]`), restored only for a person
 * the owner could share with in the webmail (storage folder-grantees.ts: active, own domain,
 * shown in the address list — like api-gateway lib/sharing.ts); anything else is skipped silently.
 * Shared with the task-list restore (tasks.ts, `kind` 'taskList').
 */
export async function restoreShares(userId: string, notebookId: string, raw: unknown, kind: ShareKind = 'notebook'): Promise<void> {
  if (!Array.isArray(raw)) return;
  const wanted = new Map<string, 'READ' | 'WRITE'>();
  for (const sh of raw.slice(0, MAX_SHARES_PER_COLLECTION) as Json[]) {
    const email = str(sh?.['email'], 320)?.trim().toLowerCase();
    const permission = sh?.['permission'] === 'WRITE' ? 'WRITE' : sh?.['permission'] === 'READ' ? 'READ' : null;
    if (email && permission) wanted.set(email, permission);
  }
  if (wanted.size === 0) return;
  const db = prisma as unknown as GranteeDb;
  const found = await resolvableGrantees(db, { emails: [...wanted.keys()], ids: [] }, await webmailGranteeDirectory(db, userId), []);
  for (const [email, permission] of wanted) {
    const granteeId = found.byEmail.get(email);
    if (!granteeId || granteeId === userId) continue;
    try {
      await upsertShare(kind, userId, notebookId, granteeId, permission);
    } catch (err) {
      log.warn({ err, notebookId, kind }, 'Restore: share skipped');
    }
  }
}

/** The notebooks of the archive; rejects when their entry is unreadable. */
export async function readNotebooks(zip: ZipFile): Promise<Json[]> {
  const raw = await readJson(zip, NOTEBOOKS_ENTRY, MAX_NOTEBOOKS_ENTRY_BYTES);
  return Array.isArray(raw) ? raw.filter((b): b is Json => !!b && typeof b === 'object') : [];
}

/** The columns of an archived note, checked; rejects when the entry is unreadable. */
export async function readNote(zip: ZipFile, entry: ZipEntry) {
  const n = JSON.parse((await zip.read(entry, MAX_NOTE_ENTRY_BYTES)).toString('utf8')) as Json;
  return {
    subject: str(n['subject'], 1000)?.trim() || 'Notiz',
    bodyHtml: str(n['bodyHtml'], MAX_NOTE_HTML_BYTES),
    body: str(n['body'], MAX_NOTE_HTML_BYTES) ?? '',
    createdAt: date(n['createdAt']),
    updatedAt: date(n['updatedAt']),
    categories: Array.isArray(n['categories']) ? n['categories'].filter((c): c is string => typeof c === 'string' && c.length <= 50).slice(0, 20) : [],
    color: str(n['color'], 40),
    notebookId: str(n['notebookId'], 64) ?? '',
    trashed: date(n['deletedAt']) !== null,
    pinnedAt: date(n['pinnedAt']),
  };
}

/** Notebook `id` and the one it lies in. */
const withParent = (books: readonly Json[], id: string): Json[] => {
  const parentId = books.find((b) => b['id'] === id)?.['parentId'];
  return books.filter((b) => b['id'] === id || (typeof parentId === 'string' && b['id'] === parentId));
};

/** Adds archive notebook id → target notebook id to `map` (parents before children). */
async function restoreNotebooks(books: readonly Json[], map: Map<string, string>, userId: string, counts: NotesCounts, shares = true): Promise<void> {
  const def = await ensureDefaultNotebook(userId);
  for (const top of [true, false]) {
    for (const b of books) {
      const id = str(b['id'], 64);
      const name = str(b['name'], 100)?.trim();
      const parentArchiveId = str(b['parentId'], 64);
      if (!id || map.has(id) || (parentArchiveId === null) !== top) continue;
      // shares only onto notebooks this run creates: the target's default notebook and an existing
      // one matched by name are the target user's own and never get the archive's grants
      if (b['isDefault'] === true) { map.set(id, def.id); continue; }
      if (!name) { counts.notesFailed++; continue; }
      const parentId = parentArchiveId ? map.get(parentArchiveId) ?? null : null;
      if (parentArchiveId && !parentId) { counts.notesFailed++; continue; }
      try {
        const same = await prisma.notebook.findFirst({ where: { userId, name, parentId }, select: { id: true } });
        const color = str(b['color'], 7);
        if (same) { map.set(id, same.id); continue; }
        const target = await createNotebook(userId, {
          name, ...(parentId ? { parentId } : {}), ...(color && /^#[0-9A-Fa-f]{6}$/.test(color) ? { color } : {}),
        });
        map.set(id, target.id);
        if (shares) await restoreShares(userId, target.id, b['shares']);
      } catch (err) {
        counts.notesFailed++;
        log.warn({ err, notebook: id }, 'Restore: notebook could not be restored');
      }
    }
  }
}

/**
 * Restores the notebooks and notes of a ZIP (its path, or an opened one, which is closed
 * here) for `userId`. Never throws for a single bad entry (counted as failed).
 */
export async function restoreNotes(
  source: string | ZipFile,
  userId: string,
  counts: NotesCounts,
  isAborted: () => boolean = () => false,
  items?: ItemRestore,
): Promise<void> {
  const zip = typeof source === 'string' ? await openZip(source) : source;
  const created: string[] = [];
  try {
    const entries = zip.entries.filter((e) => isNoteEntry(e.name) && (!items?.only || items.only.has(e.name)));
    if (!entries.length && !zip.entries.some((e) => e.name === NOTEBOOKS_ENTRY)) return;
    const books = new Map<string, string>();
    let archived: Json[] = [];
    try {
      archived = await readNotebooks(zip);
    } catch (err) {
      if (err instanceof SourceReadError) throw err; // the next try would find the notes in the wrong notebook
      counts.notesFailed++;
      log.warn({ err }, 'Restore: notebooks entry unreadable — notes go to the default notebook');
    }
    if (!items?.only) await restoreNotebooks(archived, books, userId, counts, items?.shares);
    const asked = new Set<string>(); // notebooks picked notes needed so far
    for (const entry of entries) {
      if (isAborted()) return;
      try {
        const n = await readNote(zip, entry);
        const { subject, bodyHtml, body, createdAt, categories, color, pinnedAt } = n;
        const live = items && !n.trashed ? { deletedAt: null } : {};
        if (createdAt && await prisma.note.findFirst({ where: { userId, subject, createdAt, ...live }, select: { id: true } })) {
          counts.notesDuplicates++;
          continue;
        }
        if (items?.only && n.notebookId && !asked.has(n.notebookId)) {
          asked.add(n.notebookId);
          await restoreNotebooks(withParent(archived, n.notebookId), books, userId, counts, items.shares);
        }
        const notebookId = books.get(n.notebookId);
        // a trashed note restarts its 30-day trash time, or the hourly purger would delete it right away
        const deletedAt = n.trashed ? new Date() : undefined;
        const note = await createNote(userId, {
          subject, categories: normalizeCategories(categories),
          ...(bodyHtml ? { bodyHtml } : { body }),
          ...(color ? { color } : {}),
          ...(notebookId ? { notebookId } : {}),
        }, { ...(createdAt ? { createdAt } : {}), ...(deletedAt ? { deletedAt } : {}), ...(pinnedAt ? { pinnedAt } : {}) });
        counts.notesImported++;
        created.push(note.id);
      } catch (err) {
        counts.notesFailed++;
        log.warn({ err, ref: entry.name }, 'Restore: note entry could not be restored');
      }
    }
  } finally {
    await zip.close();
    if (created.length) announceUserEvent(userId, { type: 'notes', action: 'create', ids: created });
  }
}
