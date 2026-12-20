/**
 * 10.20: notes and notebooks (note-store.ts, note-html.ts) on an in-memory Prisma fake that
 * interleaves calls (every call yields once) and enforces the unique default notebook like
 * PostgreSQL — trash, restore, purge, notebook rules (one nesting level), default notebook +
 * legacy backfill, body / bodyHtml rules and the HTML allow-list.
 * Run: node --import tsx --import ./src/test-support/realtime-off.ts --test src/note-store.test.ts
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

type Row = Record<string, unknown>;
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
let seq = 0;
let clock = Date.parse('2026-12-20T08:00:00Z');
const num = (v: unknown): number | null => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : null);

function field(v: unknown, c: unknown): boolean {
  if (c instanceof Date) return num(v) === c.getTime();
  if (c !== null && typeof c === 'object') {
    const o = c as Row;
    if ('in' in o) return (o['in'] as unknown[]).includes(v ?? null);
    if ('not' in o) return (v ?? null) !== o['not'];
    if ('lt' in o) return num(v) !== null && num(v)! < num(o['lt'])!;
    return false;
  }
  return (v ?? null) === c;
}
const matches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, c]) => field(row[k], c));

function table(name: string, defaults: () => Row, unique: string[] = []) {
  const rows: Row[] = [];
  const copy = (r: Row) => ({ ...r });
  return {
    rows,
    findUnique: async (a: { where: Row }) => { await tick(); const r = rows.find((x) => matches(x, a.where)); return r ? copy(r) : null; },
    findFirst: async (a: { where: Row }) => { await tick(); const r = rows.find((x) => matches(x, a.where)); return r ? copy(r) : null; },
    findMany: async (a: { where?: Row; take?: number } = {}) => {
      await tick();
      const out = rows.filter((x) => matches(x, a.where)).map(copy);
      return a.take !== undefined ? out.slice(0, a.take) : out;
    },
    count: async (a: { where?: Row } = {}) => { await tick(); return rows.filter((x) => matches(x, a.where)).length; },
    aggregate: async (a: { where?: Row }) => {
      await tick();
      const vals = rows.filter((x) => matches(x, a.where)).map((x) => x['sortOrder'] as number);
      return { _max: { sortOrder: vals.length ? Math.max(...vals) : null } };
    },
    groupBy: async (a: { by: string[]; where?: Row }) => {
      await tick();
      const counts = new Map<unknown, number>();
      for (const x of rows.filter((r) => matches(r, a.where))) counts.set(x[a.by[0]!] ?? null, (counts.get(x[a.by[0]!] ?? null) ?? 0) + 1);
      return [...counts].map(([k, n]) => ({ [a.by[0]!]: k, _count: { _all: n } }));
    },
    create: async (a: { data: Row }) => {
      await tick();
      const row: Row = { id: `${name}${++seq}`, ...defaults(), createdAt: new Date(++clock), updatedAt: new Date(clock), ...a.data };
      for (const k of unique) {
        if (row[k] != null && rows.some((x) => x[k] === row[k])) throw Object.assign(new Error(`unique ${k}`), { code: 'P2002' });
      }
      rows.push(row);
      return copy(row);
    },
    update: async (a: { where: Row; data: Row }) => {
      await tick();
      const row = rows.find((x) => matches(x, a.where));
      if (!row) throw new Error(`${name} not found`);
      Object.assign(row, { updatedAt: new Date(++clock) }, a.data);
      return copy(row);
    },
    updateMany: async (a: { where: Row; data: Row }) => {
      await tick();
      const hit = rows.filter((x) => matches(x, a.where));
      for (const row of hit) Object.assign(row, { updatedAt: new Date(++clock) }, a.data);
      return { count: hit.length };
    },
    delete: async (a: { where: Row }) => {
      await tick();
      const i = rows.findIndex((x) => matches(x, a.where));
      if (i < 0) throw new Error(`${name} not found`);
      return rows.splice(i, 1)[0];
    },
    deleteMany: async (a: { where: Row }) => {
      await tick();
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i]!, a.where)) rows.splice(i, 1);
      return { count: before - rows.length };
    },
  };
}

const note = table('n', () => ({
  subject: 'Notiz', body: '', color: 'YELLOW', categories: [], changeKey: '', notebookId: null, bodyHtml: null,
  pinnedAt: null, deletedAt: null, sortOrder: 0, snippet: null, checklistDone: null, checklistTotal: null, hasImage: null,
}));
const notebook = table('b', () => ({ color: null, parentId: null, sortOrder: 0, isDefault: false, defaultFor: null }), ['defaultFor']);
const db: Row = { $on: () => undefined, note, notebook };
db['$transaction'] = async (fn: (tx: unknown) => unknown) => fn(db);
(globalThis as Record<string, unknown>)['__prisma'] = db;

const store = await import('./note-store.js');
const html = await import('./note-html.js');
const { NoteRuleError } = store;

beforeEach(() => { note.rows.length = 0; notebook.rows.length = 0; });

const rule = (code: string) => (err: unknown) => err instanceof NoteRuleError && err.code === code;
const row = (id: string): Row => note.rows.find((n) => n['id'] === id)!;

test('default notebook: one row under parallel calls; legacy notes join it with updatedAt kept, trash and other users untouched', async () => {
  const old = new Date('2025-03-01T00:00:00Z');
  note.rows.push({ id: 'legacy', userId: 'u1', notebookId: null, deletedAt: null, updatedAt: old, body: 'x' });
  note.rows.push({ id: 'other', userId: 'u2', notebookId: null, deletedAt: null, updatedAt: old });
  note.rows.push({ id: 'binned', userId: 'u1', notebookId: null, deletedAt: old, updatedAt: old });
  const results = await Promise.all(Array.from({ length: 8 }, () => store.ensureDefaultNotebook('u1')));
  assert.equal(notebook.rows.filter((b) => b['userId'] === 'u1').length, 1);
  assert.equal(new Set(results.map((b) => b.id)).size, 1);
  const def = results[0]!;
  assert.deepEqual([def.name, def.isDefault, def.defaultFor], ['Notizen', true, 'u1']);
  assert.equal(row('legacy')['notebookId'], def.id);
  assert.equal((row('legacy')['updatedAt'] as Date).getTime(), old.getTime(), 'updatedAt kept (no new ActiveSync version)');
  assert.equal(row('other')['notebookId'], null);
  assert.equal(row('binned')['notebookId'], null, 'a trashed note without notebook stays as it is');
});

test('notebooks: one nesting level, own parents only, default notebook rules, counts without trash', async () => {
  const work = await store.createNotebook('u1', { name: 'Arbeit' });
  const sub = await store.createNotebook('u1', { name: 'Projekt', parentId: work.id });
  assert.equal(sub.parentId, work.id);
  await assert.rejects(store.createNotebook('u1', { name: 'Zu tief', parentId: sub.id }), rule('NOTEBOOK_NESTING'));
  const foreign = await store.createNotebook('u2', { name: 'Fremd' });
  await assert.rejects(store.createNotebook('u1', { name: 'x', parentId: foreign.id }), rule('NOTEBOOK_NOT_FOUND'));
  // a notebook with children cannot get a parent; nobody becomes its own parent
  const other = await store.createNotebook('u1', { name: 'Privat' });
  await assert.rejects(store.updateNotebook('u1', work.id, { parentId: other.id }), rule('NOTEBOOK_NESTING'));
  await assert.rejects(store.updateNotebook('u1', other.id, { parentId: other.id }), rule('NOTEBOOK_NOT_FOUND'));
  const def = await store.ensureDefaultNotebook('u1');
  await assert.rejects(store.updateNotebook('u1', def.id, { parentId: work.id }), rule('NOTEBOOK_DEFAULT'));
  await assert.rejects(store.deleteNotebook('u1', def.id), rule('NOTEBOOK_DEFAULT'));
  // back to the top level, rename
  const moved = await store.updateNotebook('u1', sub.id, { parentId: null, name: 'Projekt A' });
  assert.deepEqual([moved!.parentId, moved!.name], [null, 'Projekt A']);
  assert.equal(await store.updateNotebook('u2', work.id, { name: 'x' }), null, 'another user’s notebook is unknown');

  const n1 = await store.createNote('u1', { subject: 'a', notebookId: work.id });
  await store.createNote('u1', { subject: 'b', notebookId: work.id });
  await store.deleteNote('u1', n1.id);
  const list = await store.listNotebooks('u1');
  assert.equal(list.find((b) => b.id === work.id)!.noteCount, 1, 'trashed notes are not counted');
  assert.equal(list[0]!.isDefault, true, 'default notebook first');
  await assert.rejects(store.createNote('u1', { subject: 'x', notebookId: foreign.id }), rule('NOTEBOOK_NOT_FOUND'));
});

test('deleting a notebook trashes its notes and those of its children, drops the notebooks; restore lands in the default', async () => {
  const work = await store.createNotebook('u1', { name: 'Arbeit' });
  const sub = await store.createNotebook('u1', { name: 'Projekt', parentId: work.id });
  const a = await store.createNote('u1', { subject: 'a', notebookId: work.id });
  const b = await store.createNote('u1', { subject: 'b', notebookId: sub.id });
  const old = await store.createNote('u1', { subject: 'old', notebookId: sub.id });
  await store.deleteNote('u1', old.id);
  const trashed = await store.deleteNotebook('u1', work.id);
  assert.deepEqual(trashed!.sort(), [a.id, b.id].sort());
  assert.equal(notebook.rows.some((n) => n['id'] === work.id || n['id'] === sub.id), false);
  for (const id of [a.id, b.id, old.id]) {
    assert.ok(row(id)['deletedAt'], `${id} in the trash`);
    assert.equal(row(id)['notebookId'], null, 'no reference to a deleted notebook (foreign key)');
  }
  const back = await store.restoreNote('u1', a.id);
  const def = await store.ensureDefaultNotebook('u1');
  assert.deepEqual([back!.deletedAt, back!.notebookId], [null, def.id]);
  assert.equal(await store.deleteNotebook('u1', 'missing'), null);
});

test('trash: delete is idempotent, restore returns to the notebook, purge only from the trash, empty trash', async () => {
  const work = await store.createNotebook('u1', { name: 'Arbeit' });
  const n = await store.createNote('u1', { subject: 'n', notebookId: work.id });
  const t1 = await store.deleteNote('u1', n.id);
  assert.ok(t1!.deletedAt);
  const t2 = await store.deleteNote('u1', n.id);
  assert.equal(t2!.deletedAt!.getTime(), t1!.deletedAt!.getTime(), 'a second delete keeps the trash date');
  const r = await store.restoreNote('u1', n.id);
  assert.deepEqual([r!.deletedAt, r!.notebookId], [null, work.id]);
  await assert.rejects(store.purgeNote('u1', n.id), rule('NOTE_NOT_TRASHED'));
  await store.deleteNote('u1', n.id);
  assert.equal(await store.purgeNote('u2', n.id), false, 'another user’s note is unknown');
  assert.equal(await store.purgeNote('u1', n.id), true);
  assert.equal(note.rows.length, 0);
  const x = await store.createNote('u1', { subject: 'x' });
  const y = await store.createNote('u1', { subject: 'y' });
  await store.createNote('u1', { subject: 'z' });
  const foreign = await store.createNote('u2', { subject: 'f' });
  await store.deleteNote('u1', x.id);
  await store.deleteNote('u1', y.id);
  await store.deleteNote('u2', foreign.id);
  assert.equal(await store.emptyNoteTrash('u1'), 2);
  assert.deepEqual(note.rows.map((n) => n['subject']).sort(), ['f', 'z']);
});

test('purge after 30 days: only notes trashed before the cutoff, in batches', async () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const day = 86_400_000;
  note.rows.push(
    { id: 'old1', userId: 'u1', deletedAt: new Date(now.getTime() - 31 * day) },
    { id: 'old2', userId: 'u2', deletedAt: new Date(now.getTime() - 40 * day) },
    { id: 'recent', userId: 'u1', deletedAt: new Date(now.getTime() - 29 * day) },
    { id: 'live', userId: 'u1', deletedAt: null },
  );
  assert.equal(await store.purgeExpiredNoteTrash({ now, batchSize: 1 }), 2);
  assert.deepEqual(note.rows.map((n) => n['id']).sort(), ['live', 'recent']);
  let calls = 0;
  const redis = { set: async () => (++calls === 1 ? 'OK' as const : null) };
  assert.equal(await store.runLockedNoteTrashPurge(redis, { now }), 0);
  assert.equal(await store.runLockedNoteTrashPurge(redis, { now }), null, 'another process holds the lock');
});

test('limits: 10,000 notes per user (trash counts), 200 notebooks', async () => {
  for (let i = 0; i < store.MAX_NOTES_PER_USER; i++) note.rows.push({ id: `f${i}`, userId: 'u1', deletedAt: i % 2 ? new Date() : null });
  await assert.rejects(store.createNote('u1', { subject: 'x' }), rule('NOTE_LIMIT'));
  note.rows.length = 0;
  for (let i = 0; i < store.MAX_NOTEBOOKS - 1; i++) await store.createNotebook('u1', { name: `b${i}` });
  await assert.rejects(store.createNotebook('u1', { name: 'one too many' }), rule('TOO_MANY_NOTEBOOKS'));
  await assert.rejects(store.createNote('u1', { subject: 'x', bodyHtml: `<p>${'x'.repeat(html.MAX_NOTE_HTML_BYTES)}</p>` }), rule('NOTE_TOO_LARGE'));
});

test('body rules: HTML gives the text copy; text only clears the HTML only when it changed; pin keeps its date', async () => {
  const n = await store.createNote('u1', { subject: 's', bodyHtml: '<h1>Liste</h1><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Brot</p></li></ul>' });
  assert.equal(n.body, 'Liste\nBrot');
  assert.ok(n.bodyHtml?.includes('data-checked="true"'));
  const same = await store.updateNote('u1', n.id, { body: 'Liste\nBrot' });
  assert.equal(same!.bodyHtml, n.bodyHtml, 'unchanged text (e.g. from a device) keeps the rich text');
  const crlf = await store.updateNote('u1', n.id, { body: 'Liste\r\nBrot\r\n' });
  assert.deepEqual([crlf!.body, crlf!.bodyHtml], ['Liste\nBrot', n.bodyHtml], 'CRLF line ends from a device are the same text');
  const changed = await store.updateNote('u1', n.id, { body: 'Neu' });
  assert.deepEqual([changed!.body, changed!.bodyHtml], ['Neu', null]);
  const pinned = await store.updateNote('u1', n.id, { pinned: true });
  assert.ok(pinned!.pinnedAt);
  const again = await store.updateNote('u1', n.id, { pinned: true, subject: 't' });
  assert.equal(again!.pinnedAt!.getTime(), pinned!.pinnedAt!.getTime());
  assert.equal((await store.updateNote('u1', n.id, { pinned: false }))!.pinnedAt, null);
  assert.equal(await store.updateNote('u2', n.id, { subject: 'x' }), null);
  const plain = await store.createNote('u1', { subject: 'p', body: 'nur Text' });
  assert.deepEqual([plain.body, plain.bodyHtml], ['nur Text', null]);
});

test('list columns: set on every body write, kept on other writes; backfill keeps updatedAt', async () => {
  const cols = (n: Row | null) => [n!['snippet'], n!['checklistDone'], n!['checklistTotal'], n!['hasImage']];
  const n = await store.createNote('u1', { subject: 's', bodyHtml: '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Brot</p></li></ul><p><img src="data:image/png;base64,AA=="></p>' });
  assert.deepEqual(cols(n), ['Brot', 1, 1, true]);
  assert.deepEqual(cols(await store.updateNote('u1', n.id, { subject: 't' })), ['Brot', 1, 1, true], 'no body change, columns stay');
  assert.deepEqual(cols(await store.updateNote('u1', n.id, { body: 'Neu' })), ['Neu', null, null, false]);
  assert.deepEqual(cols(await store.updateNote('u1', n.id, { bodyHtml: '<p>Html</p>' })), ['Html', null, null, false]);
  assert.deepEqual(cols(await store.updateNote('u1', n.id, { bodyHtml: null })), ['Html', null, null, false], 'HTML removed, text kept');
  assert.deepEqual(cols(await store.createNote('u1', { subject: 'leer' })), ['', null, null, false]);

  const old = new Date('2025-01-01T00:00:00Z');
  note.rows.push({ ...note.rows[0], id: 'old', userId: 'u1', body: 'alter  Text', bodyHtml: null, snippet: null, checklistDone: null, checklistTotal: null, hasImage: null, updatedAt: old });
  const filled = await store.backfillNoteListColumns('u1', ['old', 'missing']);
  assert.deepEqual([...filled.keys()], ['old']);
  assert.deepEqual(filled.get('old'), { snippet: 'alter Text', checklistDone: null, checklistTotal: null, hasImage: false });
  const row = note.rows.find((r) => r['id'] === 'old')!;
  assert.equal(row['snippet'], 'alter Text');
  assert.equal((row['updatedAt'] as Date).getTime(), old.getTime(), 'no new version');
  assert.equal((await store.backfillNoteListColumns('u2', ['old'])).size, 0, "another user's note is not touched");
});

test('sanitizer 10.22: callouts, toggles, code language and note links keep only their allowed form', () => {
  const s = html.sanitizeNoteHtml;
  assert.equal(s('<div data-callout="warning" class="x" onclick="y()"><p>a</p></div>'), '<div data-callout="warning"><p>a</p></div>');
  assert.equal(s('<div data-callout="evil"><p>a</p></div>'), '<p>a</p>', 'unknown kind: unwrapped');
  assert.equal(s('<details data-toggle="true" open ontoggle="x()"><summary>T</summary><p>b</p></details>'), '<details data-toggle="true" open><summary>T</summary><p>b</p></details>');
  assert.equal(s('<pre><code class="language-ts evil">c</code></pre>'), '<pre><code class="language-ts">c</code></pre>');
  assert.equal(s('<pre><code class="language-\"x">c</code></pre>'), '<pre><code>c</code></pre>');
  assert.equal(s('<span data-note-id="clx1234abcd">N</span>'), '<span data-note-id="clx1234abcd">N</span>');
  assert.equal(s('<span data-note-id="../x" style="color:red">N</span>'), '<span style="color:red">N</span>');
  assert.equal(html.noteChecklist(s('<details data-toggle="true"><summary>T</summary><ul data-type="taskList"><li data-type="taskItem" data-checked="true">a</li></ul></details>'))?.total, 1);
});

test('sanitizer: scripts, handlers, javascript: links, external and non-raster images go; allowed markup stays', () => {
  const s = html.sanitizeNoteHtml;
  assert.equal(s('<p>a<script>alert(1)</script>b</p>'), '<p>ab</p>');
  assert.equal(s('<p onclick="x()">t</p>'), '<p>t</p>');
  assert.equal(s('<img src="x" onerror="alert(1)">'), '');
  assert.equal(s('<p><img src="https://tracker.example/p.png">t</p>'), '<p>t</p>', 'no external image URLs');
  assert.equal(s('<img src="data:image/svg+xml;base64,PHN2Zz4=">'), '', 'SVG is not a raster image');
  assert.equal(s('<img src="data:text/html;base64,PHA+">'), '');
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal(s(`<img src="${png}" alt="Bild" width="9">`), `<img src="${png}" alt="Bild" />`);
  assert.equal(s(`<img src="data:image/png;base64,${'A'.repeat(html.MAX_NOTE_IMAGE_CHARS)}">`), '', 'oversized image dropped');
  assert.equal(s('<a href="javascript:alert(1)">x</a>'), '<a rel="noopener noreferrer nofollow" target="_blank">x</a>');
  assert.equal(s('<a href="//evil.example/">x</a>'), '<a rel="noopener noreferrer nofollow" target="_blank">x</a>', 'no protocol-relative URLs');
  assert.equal(s('<a href="https://example.com/" target="_top" rel="opener">x</a>'), '<a href="https://example.com/" rel="noopener noreferrer nofollow" target="_blank">x</a>');
  assert.equal(s('<a href="mailto:a@example.com">m</a>'), '<a href="mailto:a@example.com" rel="noopener noreferrer nofollow" target="_blank">m</a>');
  assert.equal(s('<span style="color: #ff0000; position: fixed">r</span>'), '<span style="color:#ff0000">r</span>');
  assert.equal(s('<mark style="background-color: url(javascript:x)">m</mark>'), '<mark>m</mark>');
  assert.equal(s('<style>p{}</style><iframe src="x"></iframe><div><p class="c" id="i">x</p></div>'), '<p>x</p>');
  assert.equal(
    s('<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>Milch</p></div></li></ul>'),
    '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><span></span><p>Milch</p></li></ul>',
  );
  // a value outside the list leaves the bare attribute (harmless, read as no checklist)
  assert.equal(s('<ul data-type="evil"><li data-checked="maybe">x</li></ul>'), '<ul data-type><li data-checked>x</li></ul>');
  assert.equal(s('<table><tbody><tr><td colspan="2" style="x">a</td></tr></tbody></table>'), '<table><tbody><tr><td colspan="2">a</td></tr></tbody></table>');
  assert.equal(s('<h1>a</h1><h4>b</h4><pre><code>c</code></pre><hr><blockquote>d</blockquote>'), '<h1>a</h1>b<pre><code>c</code></pre><hr /><blockquote>d</blockquote>');
});

test('list helpers: checklist counts, image flag, snippet', () => {
  const body = html.sanitizeNoteHtml('<ul data-type="taskList"><li data-type="taskItem" data-checked="true">a</li><li data-type="taskItem" data-checked="false">b</li></ul>');
  assert.deepEqual(html.noteChecklist(body), { done: 1, total: 2 });
  // the order the webmail editor writes: data-checked before data-type
  assert.deepEqual(html.noteChecklist(html.sanitizeNoteHtml('<ul data-type="taskList"><li data-checked="false" data-type="taskItem"><p>c</p></li></ul>')), { done: 0, total: 1 });
  assert.equal(html.noteChecklist('<p>x</p>'), null);
  assert.equal(html.noteChecklist(null), null);
  assert.equal(html.noteHasImage('<p><img src="data:image/png;base64,AA==" /></p>'), true);
  assert.equal(html.noteHasImage(null), false);
  assert.equal(html.noteSnippet('  a\n\n b '), 'a b');
  assert.equal(html.noteSnippet('x'.repeat(200)).length, 160);
});
