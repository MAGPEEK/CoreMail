import { Extension } from '@tiptap/react';
import { QUOTE_ATTR, QUOTE_STYLE_CSS, quoteStyleOf } from './composeQuote.ts';

/**
 * 9.4: marks the quoted original of a reply / forward (`<blockquote data-cm-quote>`,
 * lib/composeQuote.ts) so it survives editing and reopened drafts — the compose
 * area folds a long quote by this marker.
 */
export const QuoteMarkerExt = Extension.create({
  name: 'quoteMarker',
  addGlobalAttributes() {
    return [{
      types: ['blockquote'],
      attributes: {
        quote: {
          default: null,
          // '' = plain quote; 'indent' / 'prefix' (10.10.12) keep their value and inline style
          parseHTML: (el: HTMLElement) => {
            if (!el.hasAttribute(QUOTE_ATTR)) return null;
            const style = quoteStyleOf(el.getAttribute(QUOTE_ATTR));
            return style === 'include' ? '' : style;
          },
          renderHTML: (attrs: Record<string, unknown>) => {
            const q = attrs['quote'];
            if (q === 'indent' || q === 'prefix') return { [QUOTE_ATTR]: q, style: QUOTE_STYLE_CSS[q] };
            return q === '' ? { [QUOTE_ATTR]: '' } : {};
          },
        },
      },
    }];
  },
});
