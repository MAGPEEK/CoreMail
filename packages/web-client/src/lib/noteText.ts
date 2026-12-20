/**
 * 10.22: pure helpers of the note editor — word count, reading time, table of contents,
 * the per-browser view preferences and the keyboard shortcut test. No React, no DOM:
 * unit-tested with `node --test`.
 */

export const WORDS_PER_MINUTE = 200;

/** Words of a text: runs of letters or digits (an apostrophe or hyphen inside a word keeps it one word). */
export function wordCount(text: string): number {
  return text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}

/** Reading time in whole minutes at 200 words per minute, at least 1. */
export const readingMinutes = (words: number): number => Math.max(1, Math.ceil(words / WORDS_PER_MINUTE));

export interface TocEntry { level: 1 | 2 | 3; text: string; pos: number }

interface DocNode { type: { name: string }; attrs: Record<string, unknown>; textContent: string }
interface DocLike { descendants(cb: (node: DocNode, pos: number) => boolean | void): void }

/** h1-h3 of a ProseMirror document in order; empty headings are skipped. Headings keep no ids: the position is the handle. */
export function tocOf(doc: DocLike): TocEntry[] {
  const out: TocEntry[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return false;
    const level = Number(node.attrs['level']);
    const text = node.textContent.trim();
    if (text && (level === 1 || level === 2 || level === 3)) out.push({ level, text, pos });
    return false;
  });
  return out;
}

/** Width the editor column needs next to the ~140 px table of contents. */
export const TOC_MIN_WIDTH = 900;

/** The table of contents shows with two or more headings, when switched on and when the column is wide enough. */
export const tocVisible = (entries: readonly TocEntry[], on: boolean, width: number): boolean => on && entries.length >= 2 && width >= TOC_MIN_WIDTH;

export interface NotesViewPrefs { focus: boolean; notebooks: boolean; toc: boolean }
export const NOTES_PREFS_KEY = 'coremail:notes:';

/** Stored value `"1"` / `"0"`; unknown or missing falls back to the default. */
export const parseFlag = (raw: unknown, fallback: boolean): boolean => (raw === '1' ? true : raw === '0' ? false : fallback);
export const flagToStore = (v: boolean): string => (v ? '1' : '0');

/** Ctrl+. (Cmd+. on a Mac) toggles the focus mode; the key is the full stop on every layout that has one at this position. */
export function isFocusShortcut(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }, mac: boolean): boolean {
  return e.key === '.' && !e.altKey && !e.shiftKey && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
}
