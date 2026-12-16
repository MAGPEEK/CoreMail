import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { buildQuoteHtml } from './composeQuote.ts';

const LABELS = { from: 'Von', sent: 'Gesendet', to: 'An', cc: 'Cc', subject: 'Betreff' };
const STYLE = 'margin:0;padding-left:1em;border-left:2px solid #b5c4df';

let roundTrip: (html: string) => string;
before(async () => {
  const { window } = new JSDOM('<!doctype html><body></body>');
  Object.assign(globalThis, {
    window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement,
    DOMParser: window.DOMParser, MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle,
  });
  const { Editor } = await import('@tiptap/react');
  const { default: StarterKit } = await import('@tiptap/starter-kit');
  const { QuoteMarkerExt } = await import('./quoteMarkerExt.ts');
  roundTrip = (html) => {
    const editor = new Editor({ element: document.createElement('div'), extensions: [StarterKit, QuoteMarkerExt], content: '' });
    editor.commands.setContent(html);
    const out = editor.getHTML();
    editor.destroy();
    return out;
  };
});

test('the editor keeps data-cm-quote value and inline style of every quote style', () => {
  const quote = (style: 'include' | 'indent' | 'prefix') => buildQuoteHtml({ fromAddr: 'x@example.test' }, '<p>alt</p>', LABELS, (d) => d.toISOString(), style);
  // the style attribute may come back normalised by the DOM (0 → 0px): compare the parsed values
  const blockquote = (html: string) => new JSDOM(html).window.document.querySelector('blockquote')!;
  const prefix = roundTrip(`<p>neu</p>${quote('prefix')}`);
  const bq = blockquote(prefix);
  assert.equal(bq.getAttribute('data-cm-quote'), 'prefix');
  assert.equal(bq.style.paddingLeft, '1em');
  assert.match(bq.style.borderLeft, /^2px solid /);
  assert.equal(bq.style.margin, '0px');
  assert.ok(prefix.includes('alt') && prefix.startsWith('<p>neu</p>'));
  const indent = blockquote(roundTrip(quote('indent')));
  assert.equal(indent.getAttribute('data-cm-quote'), 'indent');
  assert.equal(indent.style.marginLeft, '2em');
  const include = roundTrip(quote('include'));
  assert.ok(include.startsWith('<blockquote data-cm-quote="">'));
  // a normal blockquote stays unmarked; the output is stable when loaded again
  assert.ok(roundTrip('<blockquote><p>x</p></blockquote>').startsWith('<blockquote><p>'));
  assert.equal(roundTrip(prefix), prefix);
});
