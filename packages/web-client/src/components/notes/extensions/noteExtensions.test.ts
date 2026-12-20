import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { Editor as TiptapEditor } from '@tiptap/react';

/**
 * The editor must write exactly the shapes the server keeps (storage note-html.ts) — anything else
 * is dropped on save. The same strings are fed to the sanitizer in storage note-editor-html.test.ts.
 */
let make: (html: string) => TiptapEditor;
before(async () => {
  const { window } = new JSDOM('<!doctype html><body></body>');
  Object.assign(globalThis, {
    window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement,
    DOMParser: window.DOMParser, MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle,
  });
  const { Editor } = await import('@tiptap/react');
  const { default: StarterKit } = await import('@tiptap/starter-kit');
  const { default: Underline } = await import('@tiptap/extension-underline');
  const { default: Link } = await import('@tiptap/extension-link');
  const { TextStyle } = await import('@tiptap/extension-text-style');
  const { Color } = await import('@tiptap/extension-color');
  const { NoteHighlight } = await import('./colors.ts');
  const { Callout } = await import('./callout.ts');
  const { Toggle, ToggleSummary } = await import('./toggle.ts');
  const { NoteCodeBlock } = await import('./codeBlock.ts');
  const { NoteLink } = await import('./noteLink.ts');
  make = (html) => new Editor({
    element: document.createElement('div'),
    extensions: [StarterKit.configure({ codeBlock: false }), Underline, Link, TextStyle, Color, NoteHighlight, NoteCodeBlock, Callout, Toggle, ToggleSummary, NoteLink],
    content: html,
  });
});

const html = (input: string): string => { const e = make(input); const out = e.getHTML(); e.destroy(); return out; };

test('callout writes div[data-callout] only and keeps its kind', () => {
  assert.equal(html('<div data-callout="warning"><p>Achtung</p></div>'), '<div data-callout="warning"><p>Achtung</p></div>');
  assert.equal(html('<div data-callout="bogus"><p>x</p></div>'), '<div data-callout="info"><p>x</p></div>');
});

test('toggle writes details[data-toggle] with open only when open', () => {
  assert.equal(html('<details data-toggle="true"><summary>Titel</summary><p>Inhalt</p></details>'), '<details data-toggle="true"><summary>Titel</summary><p>Inhalt</p></details>');
  assert.equal(html('<details data-toggle="true" open=""><summary>Titel</summary><p>Inhalt</p></details>'), '<details open="" data-toggle="true"><summary>Titel</summary><p>Inhalt</p></details>');
});

test('code block keeps its language class, none without a language', () => {
  assert.equal(html('<pre><code class="language-typescript">let a = 1;</code></pre>'), '<pre><code class="language-typescript">let a = 1;</code></pre>');
  assert.equal(html('<pre><code>plain</code></pre>'), '<pre><code>plain</code></pre>');
});

test('note link is a span with its id and nothing else', () => {
  assert.equal(html('<p>siehe <span data-note-id="cm0abc123def">Plan</span></p>'), '<p>siehe <span data-note-id="cm0abc123def">Plan</span></p>');
  // a malformed id is not a link
  assert.equal(html('<p><span data-note-id="x y">Plan</span></p>'), '<p>Plan</p>');
});

test('text colour and highlight write a style and no other attribute', () => {
  assert.equal(html('<p><span style="color: #e5484d">rot</span></p>'), '<p><span style="color: rgb(229, 72, 77);">rot</span></p>');
  assert.equal(html('<p><mark style="background-color: #fde68a">gelb</mark></p>'), '<p><mark style="background-color: rgb(253, 230, 138);">gelb</mark></p>');
  // the server drops data-color; the editor still reads the colour from the style
  assert.equal(html('<p><mark data-color="#a7f3d0" style="background-color: #a7f3d0; color: inherit">grün</mark></p>'), '<p><mark style="background-color: rgb(167, 243, 208);">grün</mark></p>');
});

test('nested blocks: a callout in a toggle and a list in a callout round-trip', () => {
  const nested = '<details open="" data-toggle="true"><summary>A</summary><div data-callout="success"><ul><li><p>x</p></li></ul></div></details>';
  assert.equal(html(nested), nested);
});

test('commands: setCallout wraps, insertToggle replaces an empty paragraph, setColor writes hex', async () => {
  const { moveTopLevelBlock } = await import('../../../lib/noteBlocks.ts');
  const a = make('<p>eins</p>');
  a.chain().setTextSelection(2).setCallout('warning').run();
  assert.equal(a.getHTML(), '<div data-callout="warning"><p>eins</p></div>');
  a.destroy();

  const b = make('<p>eins</p><p></p>');
  b.chain().setTextSelection(b.state.doc.content.size - 1).insertToggle().run();
  assert.equal(b.getHTML(), '<p>eins</p><details open="" data-toggle="true"><summary></summary><p></p></details>');
  assert.equal(b.state.selection.$from.parent.type.name, 'toggleSummary');
  b.destroy();

  const c = make('<p>wort</p>');
  c.chain().selectAll().setColor('var(--nt-c-red)').run();
  assert.match(c.getHTML(), /^<p><span style="color: var\(--nt-c-red\);?">wort<\/span><\/p>$/);
  c.destroy();

  const d = make('<p>a</p><h2>b</h2><p>c</p>');
  d.commands.setTextSelection(4); // inside the heading
  d.view.dispatch(moveTopLevelBlock(d.state, -1)!);
  assert.equal(d.getHTML(), '<h2>b</h2><p>a</p><p>c</p>');
  assert.equal(d.state.selection.$from.parent.type.name, 'heading');
  assert.equal(moveTopLevelBlock(d.state, -1), null);
  d.view.dispatch(moveTopLevelBlock(d.state, 1)!);
  assert.equal(d.getHTML(), '<p>a</p><h2>b</h2><p>c</p>');
  d.destroy();
});

test('markdown input rules: ">! " starts a callout, ">> " a toggle', () => {
  const type = (e: TiptapEditor, text: string) => {
    for (const ch of text) {
      const { from, to } = e.state.selection;
      const handled = e.view.someProp('handleTextInput', (f) => f(e.view, from, to, ch));
      if (!handled) e.view.dispatch(e.state.tr.insertText(ch, from, to));
    }
  };
  const a = make('<p></p>');
  type(a, '>! ');
  assert.equal(a.getHTML(), '<div data-callout="info"><p></p></div>');
  a.destroy();
  const b = make('<p></p>');
  type(b, '>> ');
  assert.equal(b.getHTML(), '<details open="" data-toggle="true"><summary></summary><p></p></details>');
  assert.equal(b.state.selection.$from.parent.type.name, 'toggleSummary');
  b.destroy();
});
