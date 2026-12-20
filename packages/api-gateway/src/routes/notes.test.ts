/**
 * Notes REST (/api/v1/notes, 10.20 /api/v1/notebooks): 9.5 colours + categories, 10.20
 * notebooks (one nesting level, default notebook, delete into the trash), list views and
 * list items, rich text (sanitized, text copy), pin, trash / restore / permanent delete /
 * empty trash, rule errors, realtime announcements. Express app on a loopback port,
 * in-memory Prisma (test-support/memory-table.ts).
 * Run: node --import tsx --test --test-force-exit src/routes/notes.test.ts  (in packages/api-gateway)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';
import { memoryTable, NOTE_DEFAULTS, NOTEBOOK_DEFAULTS } from '../test-support/memory-table.js';

setTestEnv();
const published: Array<{ channel: string; event: Record<string, unknown> }> = [];
globalThis.__realtimeRedis = { publish: async (channel, message) => { published.push({ channel, event: JSON.parse(message) }); return 1; } };

const note = memoryTable('n', NOTE_DEFAULTS);
const notebook = memoryTable('b', NOTEBOOK_DEFAULTS, ['defaultFor']);
// a note written before 10.20 (no notebook)
const OLD = new Date('2025-01-02T00:00:00Z');
note.rows.push({ ...NOTE_DEFAULTS(), id: 'legacy', userId: 'alice', subject: 'Alt', body: 'alter Text', createdAt: OLD, updatedAt: OLD });
installFakePrisma({ note, notebook } as never);

const express = (await import('express')).default;
const { signAccessToken } = await import('@coremail/core');
const { notesRouter } = await import('./notes.js');
const { notebooksRouter } = await import('./notebooks.js');

const tokenOf = (sub: string) => signAccessToken({ sub, email: `${sub}@example.com`, role: 'USER', domainId: 'd1', sessionId: `s-${sub}`, mfaVerified: false });
let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json({ limit: '10mb' })); // the gateway's signed-in JSON limit (lib/json-body.ts)
  app.use('/api/v1/notes', notesRouter);
  app.use('/api/v1/notebooks', notebooksRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
after(() => { server.close(); });

async function call(method: string, path: string, body?: unknown, user = 'alice'): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method, headers: { Authorization: `Bearer ${tokenOf(user)}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const row = (id: string) => note.rows.find((n) => n['id'] === id)!;

let defaultId = '';
let work = '';

test('GET /notebooks creates the default notebook and moves old notes into it (updatedAt kept)', async () => {
  const r = await call('GET', '/notebooks');
  assert.equal(r.status, 200);
  defaultId = r.json[0].id;
  assert.deepEqual(r.json, [{ id: defaultId, name: 'Notizen', color: null, parentId: null, sortOrder: 0, isDefault: true, noteCount: 1, access: 'owner', owner: null, members: [] }]);
  assert.equal(row('legacy')['notebookId'], defaultId);
  assert.equal((row('legacy')['updatedAt'] as Date).getTime(), OLD.getTime());
  assert.equal((await call('GET', '/notebooks', undefined, 'bob')).json[0].noteCount, 0, 'other users have their own');
});

test('notebooks: create, one nesting level, rename / move, rule errors', async () => {
  const w = await call('POST', '/notebooks', { name: ' Arbeit ', color: '#006d77' });
  assert.equal(w.status, 201);
  assert.deepEqual([w.json.name, w.json.color, w.json.parentId, w.json.noteCount], ['Arbeit', '#006d77', null, 0]);
  work = w.json.id;
  const sub = await call('POST', '/notebooks', { name: 'Projekt', parentId: work });
  assert.equal(sub.json.parentId, work);
  const deep = await call('POST', '/notebooks', { name: 'Tief', parentId: sub.json.id });
  assert.deepEqual([deep.status, deep.json.code], [400, 'NOTEBOOK_NESTING']);
  assert.deepEqual((await call('POST', '/notebooks', { name: 'x', parentId: 'nope' })).json.code, 'NOTEBOOK_NOT_FOUND');
  assert.equal((await call('POST', '/notebooks', { name: '' })).status, 400);
  assert.equal((await call('POST', '/notebooks', { name: 'x', color: 'red' })).status, 400);
  const renamed = await call('PATCH', `/notebooks/${sub.json.id}`, { name: 'Projekt A', parentId: null, sortOrder: 5 });
  assert.deepEqual([renamed.json.name, renamed.json.parentId, renamed.json.sortOrder], ['Projekt A', null, 5]);
  assert.deepEqual((await call('PATCH', `/notebooks/${defaultId}`, { parentId: work })).status, 409);
  assert.equal((await call('PATCH', `/notebooks/${work}`, { name: 'x' }, 'bob')).status, 404, 'another user’s notebook is unknown');
  assert.deepEqual((await call('DELETE', `/notebooks/${defaultId}`)).json.code, 'NOTEBOOK_DEFAULT');
});

test('notes: create in the default or a given notebook; colours and categories as in 9.5', async () => {
  const r = await call('POST', '/notes', { subject: 'Einkauf', color: 'green', categories: [' Privat ', 'privat', 'Haushalt'] });
  assert.equal(r.status, 201);
  assert.deepEqual([r.json.notebookId, r.json.color, r.json.categories, r.json.bodyHtml, r.json.deletedAt], [defaultId, 'GREEN', ['Privat', 'Haushalt'], null, null]);
  const inWork = await call('POST', '/notes', { subject: 'Plan', notebookId: work });
  assert.equal(inWork.json.notebookId, work);
  assert.deepEqual((await call('POST', '/notes', { subject: 'x', notebookId: 'nope' })).json.code, 'NOTEBOOK_NOT_FOUND');
  assert.equal((await call('POST', '/notes', { subject: 'x', color: 'ORANGE' })).json.field, 'color');
  assert.equal((await call('POST', '/notes', { subject: 'x', categories: ['a\nb'] })).status, 400);
  assert.equal((await call('POST', '/notes', { subject: 'x'.repeat(1001) })).status, 400);
  assert.equal((await call('POST', '/notes', { subject: 's', body: 'x'.repeat(200_001) })).status, 400);
});

test('rich text: sanitized, plain-text copy derived; list items carry snippet, checklist and image flag', async () => {
  const bodyHtml = '<h2>Woche</h2><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Brot</p></li>'
    + '<li data-type="taskItem" data-checked="false"><p>Milch</p></li></ul><img src="https://t.example/p.gif"><script>x()</script>'
    + '<p><img src="data:image/png;base64,iVBORw0KGgo="></p>';
  const r = await call('POST', '/notes', { subject: 'Liste', bodyHtml, notebookId: work });
  assert.equal(r.status, 201);
  assert.ok(!r.json.bodyHtml.includes('script') && !r.json.bodyHtml.includes('t.example'));
  assert.equal(r.json.body, 'Woche\nBrot\nMilch');
  const list = await call('GET', `/notes?notebookId=${work}`);
  const item = list.json.find((n: any) => n.id === r.json.id);
  assert.deepEqual(Object.keys(item).sort(), ['categories', 'checklist', 'color', 'createdAt', 'deletedAt', 'hasImage', 'id', 'notebookId', 'pinnedAt', 'snippet', 'subject', 'updatedAt']);
  assert.deepEqual([item.snippet, item.checklist, item.hasImage], ['Woche Brot Milch', { done: 1, total: 2 }, true]);
  const full = await call('GET', `/notes/${r.json.id}`);
  assert.deepEqual(full.json, { ...item, body: r.json.body, bodyHtml: r.json.bodyHtml }, 'detail = list item + body + bodyHtml');
  // text from an old client: an unchanged text keeps the rich text, a changed one drops it
  assert.equal((await call('PUT', `/notes/${r.json.id}`, { body: 'Woche\nBrot\nMilch' })).json.bodyHtml, r.json.bodyHtml);
  const plain = await call('PATCH', `/notes/${r.json.id}`, { body: 'nur Text' });
  assert.deepEqual([plain.json.body, plain.json.bodyHtml], ['nur Text', null]);
  // the list answers from the stored list columns, not from the bodies
  Object.assign(row(r.json.id), { snippet: 'gespeichert', checklistDone: 2, checklistTotal: 3, hasImage: true });
  const stored = (await call('GET', `/notes?notebookId=${work}`)).json.find((n: any) => n.id === r.json.id);
  assert.deepEqual([stored.snippet, stored.checklist, stored.hasImage], ['gespeichert', { done: 2, total: 3 }, true]);
  // a note from before the list columns: computed from its body and written back (updatedAt kept)
  assert.equal(row('legacy')['snippet'], null);
  const legacyUpdated = (row('legacy')['updatedAt'] as Date).getTime();
  const legacy = (await call('GET', `/notes?notebookId=${defaultId}`)).json.find((n: any) => n.id === 'legacy');
  assert.deepEqual([legacy.snippet, legacy.checklist, legacy.hasImage], ['alter Text', null, false]);
  assert.deepEqual([row('legacy')['snippet'], row('legacy')['hasImage']], ['alter Text', false]);
  assert.equal((row('legacy')['updatedAt'] as Date).getTime(), legacyUpdated);
  assert.equal((await call('PATCH', `/notes/${r.json.id}`, { bodyHtml: 'x'.repeat(2 * 1024 * 1024 + 1) })).status, 400);
});

test('views and sort: pinned first in all, pinned, recent, search, category, title order', async () => {
  const einkauf = note.rows.find((n) => n['subject'] === 'Einkauf')!['id'] as string;
  const p = await call('PATCH', `/notes/${einkauf}`, { pinned: true });
  assert.ok(p.json.pinnedAt);
  const all = (await call('GET', '/notes')).json;
  assert.equal(all[0].id, einkauf, 'pinned first');
  assert.equal(all.length, 4);
  assert.deepEqual((await call('GET', '/notes?view=pinned')).json.map((n: any) => n.id), [einkauf]);
  const recent = (await call('GET', '/notes?view=recent')).json.map((n: any) => n.id);
  assert.ok(!recent.includes('legacy'), 'older than 30 days');
  assert.deepEqual((await call('GET', '/notes?q=TEXT')).json.map((n: any) => n.id).sort(), ['legacy', note.rows.find((n) => n['subject'] === 'Liste')!['id']].sort());
  assert.deepEqual((await call('GET', '/notes?category=Haushalt')).json.map((n: any) => n.id), [einkauf]);
  const titles = (await call('GET', '/notes?sort=title')).json.map((n: any) => n.subject);
  assert.deepEqual(titles, ['Einkauf', 'Alt', 'Liste', 'Plan'], 'pinned first, then by title');
  assert.equal((await call('GET', '/notes?view=bogus')).status, 400);
  assert.equal((await call('PATCH', `/notes/${einkauf}`, { pinned: false })).json.pinnedAt, null);
  assert.equal((await call('GET', '/notes', undefined, 'bob')).json.length, 0);
});

test('trash: delete, list, restore, permanent delete only from the trash, empty trash', async () => {
  const plan = note.rows.find((n) => n['subject'] === 'Plan')!['id'] as string;
  assert.deepEqual((await call('DELETE', `/notes/${plan}?permanent=true`)).json.code, 'NOTE_NOT_TRASHED');
  assert.deepEqual((await call('DELETE', `/notes/${plan}`)).json, { ok: true });
  assert.ok(!(await call('GET', '/notes')).json.some((n: any) => n.id === plan));
  const trash = (await call('GET', '/notes?view=trash')).json;
  assert.deepEqual(trash.map((n: any) => n.id), [plan]);
  assert.ok(trash[0].deletedAt);
  assert.ok((await call('GET', `/notes/${plan}`)).json.deletedAt, 'a trashed note can still be opened');
  const back = await call('POST', `/notes/${plan}/restore`);
  assert.deepEqual([back.json.deletedAt, back.json.notebookId], [null, work]);
  await call('DELETE', `/notes/${plan}`);
  assert.deepEqual((await call('DELETE', `/notes/${plan}?permanent=true`)).json, { ok: true });
  assert.equal((await call('GET', `/notes/${plan}`)).status, 404);
  const x = await call('POST', '/notes', { subject: 'weg' });
  await call('DELETE', `/notes/${x.json.id}`);
  assert.deepEqual((await call('POST', '/notes/trash/empty')).json, { purged: 1 });
  assert.equal((await call('POST', '/notes/missing/restore')).status, 404);
  assert.equal((await call('DELETE', '/notes/missing')).status, 404);
});

test('deleting a notebook trashes its notes and those of its children; a restore goes to the default notebook', async () => {
  const sub = await call('POST', '/notebooks', { name: 'Unter', parentId: work });
  const inSub = await call('POST', '/notes', { subject: 'tief', notebookId: sub.json.id });
  const liste = note.rows.find((n) => n['subject'] === 'Liste')!['id'] as string;
  const r = await call('DELETE', `/notebooks/${work}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.trashed.sort(), [inSub.json.id, liste].sort());
  assert.ok(!(await call('GET', '/notebooks')).json.some((b: any) => b.id === work || b.id === sub.json.id));
  const back = await call('POST', `/notes/${liste}/restore`);
  assert.equal(back.json.notebookId, defaultId);
});

test('per-user note cap answers 409 NOTE_LIMIT; every write announces `notes`', async () => {
  const before = note.rows.length;
  for (let i = 0; i < 10_000; i++) note.rows.push({ ...NOTE_DEFAULTS(), id: `fill${i}`, userId: 'carol' });
  const r = await call('POST', '/notes', { subject: 'one too many' }, 'carol');
  assert.deepEqual([r.status, r.json.code], [409, 'NOTE_LIMIT']);
  note.rows.splice(before);
  published.length = 0;
  await call('POST', '/notes', { subject: 'neu' });
  await call('POST', '/notebooks', { name: 'neu' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(published.map((p) => p.event['type']), ['notes', 'notes']);
});
