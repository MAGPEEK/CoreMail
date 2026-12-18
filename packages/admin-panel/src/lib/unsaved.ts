/**
 * 10.12: one save pattern for the BCP (components/SaveBar.tsx). Pages keep a draft
 * next to the saved values; the SaveBar shows "N ungespeicherte Änderungen" with
 * Verwerfen / Speichern while the draft differs. Pure helpers + a tiny registry of
 * pages with unsaved changes (sidebar navigation guard, beforeunload). No React.
 */

/** Keys whose values differ between the saved values and the draft (deep compare by JSON). */
export function changedKeys<T extends object>(saved: T, draft: T): Array<keyof T & string> {
  const keys = new Set<string>([...Object.keys(saved), ...Object.keys(draft)]);
  const a = saved as Record<string, unknown>;
  const b = draft as Record<string, unknown>;
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])) as Array<keyof T & string>;
}

/** Number of changed fields (0 = nothing to save). */
export function changeCount<T extends object>(saved: T | null | undefined, draft: T | null | undefined): number {
  if (!saved || !draft) return 0;
  return changedKeys(saved, draft).length;
}

/** Status text of the SaveBar from the two translated templates ("{n}" = count). */
export function unsavedText(count: number, one: string, many: string): string {
  return count === 1 ? one : many.replace('{n}', String(count));
}

// ── Registry: which mounted editors hold unsaved changes ────────────────────────

const dirty = new Set<string>();
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };

/** Marks (or clears) one editor as holding unsaved changes. */
export function setUnsaved(id: string, on: boolean): void {
  const had = dirty.has(id);
  if (on) dirty.add(id); else dirty.delete(id);
  if (had !== on) notify();
}

/** Some mounted editor holds unsaved changes. */
export function hasUnsaved(): boolean {
  return dirty.size > 0;
}

/** Forgets every mark (the user chose to leave without saving). */
export function clearUnsaved(): void {
  if (dirty.size === 0) return;
  dirty.clear();
  notify();
}

export function subscribeUnsaved(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
