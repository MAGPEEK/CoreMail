/**
 * 10.20: pure rules of the notes page — which notes a left-pane choice shows, the
 * counts, the notebook tree, plain text → paragraphs for notes written before
 * 10.20, image size maths. No imports of React or the DOM — unit-tested with
 * `node --test`.
 */

export type NoteView = 'all' | 'pinned' | 'recent' | 'trash';
export type NoteSort = 'updated' | 'created' | 'title';
export type NoteSelection =
  | { kind: 'view'; id: NoteView }
  | { kind: 'notebook'; id: string }
  | { kind: 'tag'; name: string };

export interface NoteLike {
  id: string;
  subject: string;
  categories: string[];
  notebookId: string | null;
  pinnedAt: string | null;
  updatedAt: string;
  createdAt?: string;
}

export interface NotebookLike { id: string; name: string; parentId: string | null; sortOrder: number; noteCount: number }

export const RECENT_DAYS = 30;
export const RECENT_MAX = 50;
/** Longest edge of an inserted image (px). */
export const IMAGE_MAX_EDGE = 1600;
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
/** The server caps a note at 2 MB of HTML; one image stays well below it. */
export const IMAGE_MAX_DATA_URL = 1_400_000;

export const isImageType = (type: string): boolean => (IMAGE_TYPES as readonly string[]).includes(type);

/** Fits (w, h) inside max x max, keeps the ratio, never enlarges, at least 1 px. */
export function fitWithin(w: number, h: number, max = IMAGE_MAX_EDGE): { width: number; height: number } {
  if (w <= max && h <= max) return { width: w, height: h };
  const k = max / Math.max(w, h);
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

export type NotesLayout = 'single' | 'two' | 'three';

/** Notes panes: one below 768 px, list + editor to 1023 px, all three from 1024 px. */
export function notesLayout(width: number): NotesLayout {
  return width < 768 ? 'single' : width < 1024 ? 'two' : 'three';
}

/** The server needs a subject; an empty title is saved under this name. */
export const FALLBACK_SUBJECT = 'Ohne Titel';
/** A note still carrying the stored placeholder shows an empty title field. */
export const subjectToShow = (subject: string): string => (subject === FALLBACK_SUBJECT ? '' : subject);
export const subjectToSave = (title: string): string => title.trim() || FALLBACK_SUBJECT;

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

/** A note without HTML opens as paragraphs: one per line, an empty line stays an empty paragraph. */
export function plainTextToHtml(text: string): string {
  if (!text) return '';
  return text.replace(/\r\n?/g, '\n').split('\n').map((line) => `<p>${line.replace(/[&<>"]/g, (c) => ESC[c]!)}</p>`).join('');
}

/** "2 von 4 erledigt" only for a note that has checklist items. */
export function checklistOf(c: { done: number; total: number } | null | undefined): { done: number; total: number } | null {
  return c && c.total > 0 ? c : null;
}

const DAY = 86_400_000;

/** Pinned notes first, the given order otherwise (stable). */
export function pinnedFirst<T extends { pinnedAt: string | null }>(items: readonly T[]): T[] {
  return [...items.filter((n) => n.pinnedAt), ...items.filter((n) => !n.pinnedAt)];
}

export function recentNotes<T extends NoteLike>(items: readonly T[], now: Date): T[] {
  const from = now.getTime() - RECENT_DAYS * DAY;
  return items.filter((n) => Date.parse(n.updatedAt) >= from).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, RECENT_MAX);
}

/** Ids of a notebook and its children (a note in a child belongs to the parent's view too). */
export function notebookIds(notebooks: readonly NotebookLike[], id: string): Set<string> {
  return new Set([id, ...notebooks.filter((n) => n.parentId === id).map((n) => n.id)]);
}

/** Notes shown for a choice of the left pane; `all` holds the untrashed notes, `trash` the trashed ones. */
export function notesForSelection<T extends NoteLike>(
  all: readonly T[], trash: readonly T[], sel: NoteSelection, notebooks: readonly NotebookLike[], now: Date,
): T[] {
  if (sel.kind === 'view') {
    if (sel.id === 'trash') return [...trash];
    if (sel.id === 'pinned') return all.filter((n) => n.pinnedAt);
    if (sel.id === 'recent') return recentNotes(all, now);
    return pinnedFirst(all);
  }
  if (sel.kind === 'notebook') {
    const ids = notebookIds(notebooks, sel.id);
    return pinnedFirst(all.filter((n) => n.notebookId && ids.has(n.notebookId)));
  }
  const k = sel.name.toLowerCase();
  return pinnedFirst(all.filter((n) => n.categories.some((c) => c.toLowerCase() === k)));
}

export function viewCounts(all: readonly NoteLike[], trash: readonly NoteLike[], now: Date): Record<NoteView, number> {
  return { all: all.length, pinned: all.filter((n) => n.pinnedAt).length, recent: recentNotes(all, now).length, trash: trash.length };
}

/** Notes of a notebook including its children, from the server counts. */
export function notebookTotal(notebooks: readonly NotebookLike[], id: string): number {
  return notebooks.filter((n) => n.id === id || n.parentId === id).reduce((sum, n) => sum + n.noteCount, 0);
}

export interface TagCount { name: string; count: number }

/** Categories in use, alphabetical (first spelling wins), with their note counts. */
export function tagCounts(all: readonly NoteLike[]): TagCount[] {
  const map = new Map<string, TagCount>();
  for (const n of all) for (const c of n.categories) {
    const k = c.toLowerCase();
    const hit = map.get(k);
    if (hit) hit.count += 1; else map.set(k, { name: c, count: 1 });
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'de'));
}

export interface NotebookNode<T extends NotebookLike> { notebook: T; children: T[] }

const bySort = (a: NotebookLike, b: NotebookLike): number => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'de');

/** Top-level notebooks with their children (one level). A child whose parent is missing counts as top level. */
export function notebookTree<T extends NotebookLike>(notebooks: readonly T[]): Array<NotebookNode<T>> {
  const ids = new Set(notebooks.map((n) => n.id));
  const top = notebooks.filter((n) => !n.parentId || !ids.has(n.parentId)).sort(bySort);
  return top.map((notebook) => ({ notebook, children: notebooks.filter((n) => n.parentId === notebook.id).sort(bySort) }));
}

/** Flat list for "Verschieben nach": every notebook in tree order with its depth. */
export function moveTargets<T extends NotebookLike>(notebooks: readonly T[]): Array<{ notebook: T; depth: 0 | 1 }> {
  return notebookTree(notebooks).flatMap((node) => [
    { notebook: node.notebook, depth: 0 as const },
    ...node.children.map((c) => ({ notebook: c, depth: 1 as const })),
  ]);
}

/** "Parent / Child" for the breadcrumb; empty for an unknown notebook. */
export function notebookPath(notebooks: readonly NotebookLike[], id: string | null | undefined): string[] {
  const nb = notebooks.find((n) => n.id === id);
  if (!nb) return [];
  const parent = nb.parentId ? notebooks.find((n) => n.id === nb.parentId) : undefined;
  return parent ? [parent.name, nb.name] : [nb.name];
}

/** Substring match (case-insensitive) used by the `/` menu. */
export const matchesQuery = (label: string, query: string): boolean => label.toLowerCase().includes(query.trim().toLowerCase());

/**
 * The `/` command trigger: text before the cursor ends in "/" at the start of the block
 * or after a space, followed by letters only. Returns the typed query or null.
 */
export function slashQuery(textBeforeCursor: string): string | null {
  const m = /(?:^|\s)\/([^\s/]{0,20})$/.exec(textBeforeCursor);
  return m ? m[1]! : null;
}

/** Link target the editor accepts: http(s) or mailto; a bare host gets https://. Null = refuse. */
export function normalizeLink(input: string): string | null {
  const v = input.trim();
  if (!v) return null;
  if (/^(https?:|mailto:)/i.test(v)) return v;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return null;
  return `https://${v}`;
}
