import test from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATE_IDS, noteTemplates } from './noteTemplates.ts';

/** Tags the server keeps (storage note-html.ts) — a template may use nothing else. */
const ALLOWED = new Set(['p', 'br', 'h1', 'h2', 'h3', 'strong', 'em', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'table', 'tbody', 'tr', 'th', 'td', 'span', 'div', 'details', 'summary', 'mark']);

test('four templates in the interface language, the daily note carries the date', () => {
  const de = noteTemplates('de', '20.12.2026');
  assert.deepEqual(de.map((t) => t.id), [...TEMPLATE_IDS]);
  assert.equal(de[0]!.title, 'Besprechungsnotiz');
  assert.equal(de[3]!.title, 'Tagesnotiz 20.12.2026');
  assert.match(de[0]!.html, /20\.12\.2026/);
  assert.equal(noteTemplates('en', 'x')[0]!.title, 'Meeting notes');
  assert.equal(noteTemplates('es', 'x')[2]!.title, 'Checklist');
});

test('templates use only tags and attributes the server keeps', () => {
  for (const lang of ['de', 'en']) {
    for (const tpl of noteTemplates(lang, '20.12.2026')) {
      for (const m of tpl.html.matchAll(/<\/?([a-z0-9]+)([^>]*)>/g)) {
        assert.ok(ALLOWED.has(m[1]!), `${tpl.id}: <${m[1]}> is not kept`);
        for (const a of m[2]!.matchAll(/\s([a-z-]+)=/g)) assert.ok(['data-type', 'data-checked'].includes(a[1]!), `${tpl.id}: ${a[1]}`);
      }
    }
  }
});

test('the checklist template is a task list of open items', () => {
  const html = noteTemplates('de', 'x').find((t) => t.id === 'checklist')!.html;
  assert.equal((html.match(/data-type="taskItem" data-checked="false"/g) ?? []).length, 5);
});
