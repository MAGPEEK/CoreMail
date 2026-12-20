import Highlight from '@tiptap/extension-highlight';
import type { TranslationKey } from '../../../i18n/translations.js';

/**
 * Text colours of the bubble menu. No single tone keeps 4.5:1 on both the light and the dark
 * surfaces, so a note stores the colour's name (`color: var(--nt-c-red)`) and index.css gives
 * each name a light and a dark value (>= 4.5:1 on surface, surface-2 and surface-3 of its theme).
 * The server accepts exactly these names (storage note-html.ts).
 */
export const TEXT_COLORS = [
  { value: 'var(--nt-c-red)', label: 'nt_c_red' }, { value: 'var(--nt-c-orange)', label: 'nt_c_orange' }, { value: 'var(--nt-c-green)', label: 'nt_c_green' },
  { value: 'var(--nt-c-blue)', label: 'nt_c_blue' }, { value: 'var(--nt-c-violet)', label: 'nt_c_violet' }, { value: 'var(--nt-c-grey)', label: 'nt_c_grey' },
] as const satisfies readonly { value: string; label: TranslationKey }[];
/** Highlight colours: soft backgrounds that keep the (theme) text readable in both themes. */
export const HIGHLIGHT_COLORS = [
  { value: '#fde68a', label: 'nt_c_yellow' }, { value: '#a7f3d0', label: 'nt_c_green' },
  { value: '#bfdbfe', label: 'nt_c_blue' }, { value: '#fbcfe8', label: 'nt_c_pink' },
] as const satisfies readonly { value: string; label: TranslationKey }[];

/** Highlight writing only `style="background-color: …"` — the one thing the server keeps on `mark`. */
export const NoteHighlight = Highlight.extend({
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-color') || el.style.backgroundColor || null,
        renderHTML: (attrs) => (attrs['color'] ? { style: `background-color: ${attrs['color'] as string}` } : {}),
      },
    };
  },
}).configure({ multicolor: true });
