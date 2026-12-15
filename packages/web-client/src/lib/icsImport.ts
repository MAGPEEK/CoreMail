/** .ics import (calendar drop, "In Kalender übernehmen" on a mail attachment): pure helpers. */

/** Answer of POST /calendar/import. */
export interface IcsImportResult { imported: number; skipped: number; errors: string[] }

/** An iCalendar file: name ends in .ics or type text/calendar. */
export function isIcsFile(f: { name?: string | null | undefined; type?: string | null | undefined }): boolean {
  return /\.ics$/i.test(f.name?.trim() ?? '') || /^text\/calendar\b/i.test(f.type?.trim() ?? '');
}

/** Short German toast text; `ok` false when an event could not be imported. */
export function icsImportMessage(r: IcsImportResult): { text: string; ok: boolean } {
  const parts = [r.imported === 1 ? '1 Termin importiert' : `${r.imported} Termine importiert`];
  if (r.skipped > 0) parts.push(`${r.skipped} schon vorhanden`);
  if (r.errors.length > 0) {
    const shown = r.errors.slice(0, 3).join('; ');
    parts.push(`${r.errors.length} fehlerhaft: ${shown}${r.errors.length > 3 ? ' …' : ''}`);
  }
  return { text: parts.join(', '), ok: r.errors.length === 0 };
}

/** Sum of several imports (several files dropped at once). */
export function sumIcsImports(results: readonly IcsImportResult[]): IcsImportResult {
  return results.reduce<IcsImportResult>(
    (a, r) => ({ imported: a.imported + r.imported, skipped: a.skipped + r.skipped, errors: [...a.errors, ...r.errors] }),
    { imported: 0, skipped: 0, errors: [] },
  );
}
