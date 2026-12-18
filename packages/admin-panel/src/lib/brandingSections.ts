/**
 * 10.13.1: the three sections of BCP → Branding (one page, an in-page section
 * nav) and the preview that belongs to each. No React — node:test loads it.
 * `brand` = "Logo & Farben": product name, logos, favicon, then the colours.
 */

export const BRANDING_SECTIONS = ['brand', 'login', 'webmail'] as const;
export type BrandingSection = (typeof BRANDING_SECTIONS)[number];

/** `brand` shows the browser tab and the logos above the webmail preview. */
export type PreviewApp = 'brand' | 'webmail' | 'login';

/** DOM id of a section (anchor target of the section nav). */
export const sectionDomId = (s: BrandingSection): string => `branding-${s}`;

/** The preview shown while a section is active. */
export function previewForSection(s: BrandingSection): PreviewApp {
  return s;
}

/**
 * Index of the active section while scrolling: the last section whose top has
 * passed `line` (px below the top of the scroll container). The last section is
 * short and may never reach that line, so it is active once the container is
 * scrolled to the bottom.
 */
export function activeSectionAt(tops: readonly number[], line: number, atBottom: boolean): number {
  if (tops.length === 0) return 0;
  if (atBottom) return tops.length - 1;
  let active = 0;
  tops.forEach((top, i) => { if (top <= line) active = i; });
  return active;
}
