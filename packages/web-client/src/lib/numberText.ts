/** Pure helpers for NumberInput: the field keeps the typed text, the number is derived from it. */

/** Number for a typed text, or null while it is empty / not a finite number. */
export function parseNumberText(text: string): number | null {
  if (text.trim() === '') return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** Text to show after the field loses focus: the number in canonical form ("0365" → "365"), or the current value. */
export function normalizeNumberText(text: string, value: number): string {
  const n = parseNumberText(text);
  return String(n ?? value);
}

/** Pull a number into [min, max]; a missing bound is open. Applied on blur, never while typing. */
export function clampToRange(n: number, min?: number, max?: number): number {
  const lo = min !== undefined && Number.isFinite(min) ? Math.max(min, n) : n;
  return max !== undefined && Number.isFinite(max) ? Math.min(max, lo) : lo;
}

/** Text to show when `value` changed from outside: keep the typed text if it still means `value`. */
export function syncNumberText(text: string, value: number): string {
  return parseNumberText(text) === value ? text : String(value);
}
