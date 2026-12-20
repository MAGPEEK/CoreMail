/**
 * 10.22: links between notes. A link is `<span data-note-id="ID">title</span>` — the server keeps
 * only that attribute (note-html.ts), so the title in the text is a copy taken when the link is made.
 */
import { matchesQuery } from './noteItems.ts';

/** Same shape the server accepts for `data-note-id`. */
export const NOTE_ID = /^[a-z0-9]{8,40}$/i;

export const isNoteId = (id: unknown): id is string => typeof id === 'string' && NOTE_ID.test(id);

/** The text typed after an open `[[` in the text before the cursor, or null when no picker is open. */
export function wikiQuery(before: string): string | null {
  const m = /\[\[([^[\]]{0,60})$/.exec(before);
  return m ? m[1]! : null;
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

/** The HTML of a note link as the editor writes it. */
export const noteLinkHtml = (id: string, title: string): string =>
  `<span data-note-id="${id}">${title.replace(/[&<>"]/g, (c) => ESC[c]!)}</span>`;

interface Linkable { id: string; subject: string; deletedAt?: string | null }

/** Picker hits: notes outside the trash whose title matches, the note itself left out, at most `max`. */
export function linkTargets<T extends Linkable>(notes: readonly T[], query: string, selfId: string, max = 8): T[] {
  return notes.filter((n) => !n.deletedAt && n.id !== selfId && matchesQuery(n.subject, query)).slice(0, max);
}
