import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checklistOf, fitWithin, notesLayout, subjectToShow, matchesQuery, moveTargets, normalizeLink, notebookPath, notebookTotal, notebookTree, notesForSelection,
  pinnedFirst, plainTextToHtml, slashQuery, subjectToSave, tagCounts, viewCounts, type NoteLike, type NotebookLike,
} from './noteItems.ts';

const now = new Date('2026-12-20T12:00:00Z');
const day = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();
const note = (id: string, o: Partial<NoteLike> = {}): NoteLike => ({ id, subject: id, categories: [], notebookId: 'nb1', pinnedAt: null, updatedAt: day(1), ...o });
const nbs: NotebookLike[] = [
  { id: 'nb1', name: 'Notizen', parentId: null, sortOrder: 1, noteCount: 3 },
  { id: 'nb2', name: 'Arbeit', parentId: null, sortOrder: 2, noteCount: 2 },
  { id: 'nb3', name: 'Projekt', parentId: 'nb2', sortOrder: 1, noteCount: 4 },
];

test('plain text opens as paragraphs and is escaped', () => {
  assert.equal(plainTextToHtml('a\nb'), '<p>a</p><p>b</p>');
  assert.equal(plainTextToHtml('x\r\n\r\ny'), '<p>x</p><p></p><p>y</p>');
  assert.equal(plainTextToHtml('<b>&"'), '<p>&lt;b&gt;&amp;&quot;</p>');
  assert.equal(plainTextToHtml(''), '');
});

test('checklist meta only for a note with items', () => {
  assert.deepEqual(checklistOf({ done: 2, total: 4 }), { done: 2, total: 4 });
  assert.equal(checklistOf({ done: 0, total: 0 }), null);
  assert.equal(checklistOf(null), null);
});

test('image size maths: fit inside 1600, keep ratio, never enlarge', () => {
  assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 });
  assert.deepEqual(fitWithin(3200, 1600), { width: 1600, height: 800 });
  assert.deepEqual(fitWithin(1000, 4000), { width: 400, height: 1600 });
  assert.deepEqual(fitWithin(10000, 1), { width: 1600, height: 1 });
});

test('views: all pins first, pinned, recent (30 days, newest first), trash', () => {
  const all = [note('a'), note('b', { pinnedAt: day(2) }), note('old', { updatedAt: day(40) }), note('c', { updatedAt: day(3) })];
  const trash = [note('t')];
  assert.deepEqual(notesForSelection(all, trash, { kind: 'view', id: 'all' }, nbs, now).map((n) => n.id), ['b', 'a', 'old', 'c']);
  assert.deepEqual(notesForSelection(all, trash, { kind: 'view', id: 'pinned' }, nbs, now).map((n) => n.id), ['b']);
  assert.deepEqual(notesForSelection(all, trash, { kind: 'view', id: 'recent' }, nbs, now).map((n) => n.id), ['a', 'b', 'c']);
  assert.deepEqual(notesForSelection(all, trash, { kind: 'view', id: 'trash' }, nbs, now).map((n) => n.id), ['t']);
  assert.deepEqual(viewCounts(all, trash, now), { all: 4, pinned: 1, recent: 3, trash: 1 });
});

test('a notebook shows its children notes; a tag matches case-insensitively', () => {
  const all = [note('a', { notebookId: 'nb2' }), note('b', { notebookId: 'nb3', categories: ['Idee'] }), note('c', { notebookId: 'nb1', categories: ['idee'] })];
  assert.deepEqual(notesForSelection(all, [], { kind: 'notebook', id: 'nb2' }, nbs, now).map((n) => n.id), ['a', 'b']);
  assert.deepEqual(notesForSelection(all, [], { kind: 'notebook', id: 'nb3' }, nbs, now).map((n) => n.id), ['b']);
  assert.deepEqual(notesForSelection(all, [], { kind: 'tag', name: 'IDEE' }, nbs, now).map((n) => n.id), ['b', 'c']);
  assert.deepEqual(tagCounts(all), [{ name: 'Idee', count: 2 }]);
  assert.equal(notebookTotal(nbs, 'nb2'), 6);
  assert.equal(notebookTotal(nbs, 'nb3'), 4);
});

test('notebook tree has one level, in order; move targets are indented once', () => {
  const tree = notebookTree(nbs);
  assert.deepEqual(tree.map((n) => [n.notebook.id, n.children.map((c) => c.id)]), [['nb1', []], ['nb2', ['nb3']]]);
  assert.deepEqual(moveTargets(nbs).map((m) => `${m.depth}:${m.notebook.id}`), ['0:nb1', '0:nb2', '1:nb3']);
  assert.deepEqual(notebookPath(nbs, 'nb3'), ['Arbeit', 'Projekt']);
  assert.deepEqual(notebookPath(nbs, 'zz'), []);
  assert.deepEqual(pinnedFirst([{ pinnedAt: null, x: 1 }, { pinnedAt: 'p', x: 2 }]).map((n) => n.x), [2, 1]);
});

test('slash trigger and link rules', () => {
  assert.equal(slashQuery('/'), '');
  assert.equal(slashQuery('text /ta'), 'ta');
  assert.equal(slashQuery('http://x'), null);
  assert.equal(slashQuery('a/b'), null);
  assert.equal(slashQuery('/a b'), null);
  assert.ok(matchesQuery('Überschrift 1', 'übers'));
  assert.equal(normalizeLink('example.org'), 'https://example.org');
  assert.equal(normalizeLink('mailto:a@b.de'), 'mailto:a@b.de');
  assert.equal(normalizeLink('javascript:alert(1)'), null);
  assert.equal(normalizeLink('  '), null);
  assert.equal(subjectToSave('  '), 'Ohne Titel');
  assert.equal(subjectToSave(' Plan '), 'Plan');
});

test('notes layout: three panes from 1024 px, two from 768, one below', () => {
  assert.equal(notesLayout(767), 'single');
  assert.equal(notesLayout(768), 'two');
  assert.equal(notesLayout(1023), 'two');
  assert.equal(notesLayout(1024), 'three');
  assert.equal(notesLayout(1211), 'three');
  assert.equal(subjectToShow('Ohne Titel'), '');
  assert.equal(subjectToShow('Plan'), 'Plan');
});

test('notes page (10.20): three panes in the page shell, no modal', () => {
  const src = join(import.meta.dirname, '..');
  const page = readFileSync(join(src, 'pages/NotesPage.tsx'), 'utf8');
  assert.match(page, /<PageShell\b/);
  assert.doesNotMatch(page, /Modal/);
  for (const c of ['NotebooksPane', 'NoteListPane', 'NoteEditorPane']) assert.match(page, new RegExp(`<${c}\\b`), c);
});
