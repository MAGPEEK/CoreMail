/**
 * 10.22: the HTML the webmail editor writes (getHTML of its callout, toggle, code, note link, colour
 * and highlight nodes — the literals of packages/web-client .../extensions/noteExtensions.test.ts)
 * has to pass the allow-list unchanged, or the content is lost on save.
 * Run: node --import tsx --import ./src/test-support/realtime-off.ts --test src/note-editor-html.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeNoteHtml } from './note-html.js';

const EDITOR_OUTPUT = [
  '<div data-callout="warning"><p>Achtung</p></div>',
  '<div data-callout="info"><p>x</p></div>',
  '<div data-callout="success"><p>x</p></div>',
  '<div data-callout="note"><p>x</p></div>',
  '<details data-toggle="true"><summary>Titel</summary><p>Inhalt</p></details>',
  '<details open="" data-toggle="true"><summary>Titel</summary><p>Inhalt</p></details>',
  '<details open="" data-toggle="true"><summary>A</summary><div data-callout="success"><ul><li><p>x</p></li></ul></div></details>',
  '<pre><code class="language-typescript">let a = 1;</code></pre>',
  '<pre><code class="language-c++">int a;</code></pre>',
  '<pre><code>plain</code></pre>',
  '<p>siehe <span data-note-id="cm0abc123def">Plan</span></p>',
  '<p><span style="color: rgb(229, 72, 77);">rot</span></p>',
  '<p><mark style="background-color: rgb(253, 230, 138);">gelb</mark></p>',
  // the editor also writes the hex form straight after a colour was picked
  '<p><span style="color: #e5484d">rot</span> <mark style="background-color: #fde68a">gelb</mark></p>',
  // 10.22 named colours (light and dark value from the webmail theme)
  '<p><span style="color: var(--nt-c-red)">rot</span> <span style="color: var(--nt-c-grey)">grau</span></p>',
  // a note link inside a coloured run
  '<p><span style="color: #2f7fe0"><span data-note-id="cm0abc123def">Plan</span></span></p>',
];

// sanitize-html writes a style value as `prop:value` and a bare `open`; those are the only differences allowed
const norm = (s: string): string => s.replace(/ open=""/g, ' open').replace(/(style="[^"]*)"/g, (_m, a: string) => `${a.replace(/:\s+/g, ':').replace(/;$/, '')}"`);

test('everything the editor writes for the 10.22 blocks survives the sanitizer', () => {
  for (const html of EDITOR_OUTPUT) assert.equal(norm(sanitizeNoteHtml(html)), norm(html), html);
});

test('only the named note colours pass as custom properties', () => {
  assert.equal(sanitizeNoteHtml('<p><span style="color: var(--nt-c-pink)">x</span></p>'), '<p><span>x</span></p>');
  assert.equal(sanitizeNoteHtml('<p><span style="color: var(--nt-c-red, url(x))">x</span></p>'), '<p><span>x</span></p>');
});

test('the built-in templates survive: checklists, tables, headings', () => {
  const tpl = '<h2>Ziel</h2><ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p></p></li></ul>'
    + '<table><tbody><tr><th><p>A</p></th></tr><tr><td><p></p></td></tr></tbody></table><ul><li><p></p></li></ul>';
  assert.equal(sanitizeNoteHtml(tpl), tpl);
});
