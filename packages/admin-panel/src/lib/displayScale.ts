/**
 * 10.13: BCP display size per admin (TopBar profile menu → Ansichtsgröße).
 *
 * Scales the root font size; Tailwind sizes are rem, so text, spacing and the
 * sidebar follow. Lucide icons and chart heights are px and stay as they are.
 * Small = the size before 10.13 (14 px) and the default.
 *
 * Persistence: the roaming preference `appearance.bcpScale`
 * (GET/PATCH /api/v1/user/preferences). That route is the webmail surface, so
 * it answers 403 for an admin whose Webmail is off — then the per-user
 * localStorage value is the only copy. An unkeyed "last used" mirror is
 * applied in main.tsx before the first render (the user id is not known yet).
 * No React, no stores — node:test loads it.
 */

export type DisplayScale = 'small' | 'medium' | 'large';

export const DISPLAY_SCALES: readonly DisplayScale[] = ['small', 'medium', 'large'];
export const DEFAULT_DISPLAY_SCALE: DisplayScale = 'small';

/** Root font size in px per step (14 px = 100 %, 112.5 %, 125 %). */
export const SCALE_ROOT_PX: Record<DisplayScale, number> = { small: 14, medium: 15.75, large: 17.5 };

const LAST_KEY = 'coremail-bcp-scale';
const userKey = (userId: string) => `${LAST_KEY}:${userId}`;

export function parseScale(v: unknown): DisplayScale | null {
  return typeof v === 'string' && (DISPLAY_SCALES as readonly string[]).includes(v) ? (v as DisplayScale) : null;
}

type KV = Pick<Storage, 'getItem' | 'setItem'>;

function safeStorage(): KV | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** The stored scale: the user's own value when known, else the last one used in this browser. */
export function storedScale(userId: string | null, store: KV | null = safeStorage()): DisplayScale {
  if (!store) return DEFAULT_DISPLAY_SCALE;
  try {
    return (userId ? parseScale(store.getItem(userKey(userId))) : null)
      ?? parseScale(store.getItem(LAST_KEY))
      ?? DEFAULT_DISPLAY_SCALE;
  } catch {
    return DEFAULT_DISPLAY_SCALE;
  }
}

/** Remembers the scale for the user and as the browser's last used value. */
export function rememberScale(scale: DisplayScale, userId: string | null, store: KV | null = safeStorage()): void {
  if (!store) return;
  try {
    store.setItem(LAST_KEY, scale);
    if (userId) store.setItem(userKey(userId), scale);
  } catch { /* storage full or blocked: the scale still applies for this page */ }
}

/** Sets the root font size (index.css keeps body/#root at 1rem so everything follows). */
export function applyScale(scale: DisplayScale): void {
  if (typeof document === 'undefined') return;
  // a share of the browser default (16 px), so the browser text-size setting still applies
  document.documentElement.style.fontSize = `${(SCALE_ROOT_PX[scale] / 16) * 100}%`;
}
