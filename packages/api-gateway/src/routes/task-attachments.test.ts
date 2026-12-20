/**
 * 10.21: "Mein Tag" (`myDayDate`) and task attachments on /api/v1/tasks — validation, owner
 * checks (404), webmail upload limits (413) and block list (403), the cap of 20 (409),
 * download headers (always attachment, nosniff, RFC 5987 name), shared objects released with
 * the last row, task and list deletes removing their objects, realtime announcements.
 * Express app on a loopback port, in-memory Prisma (test-support/memory-table.ts), in-memory object store.
 * Run: node --import tsx --test --test-force-exit src/routes/task-attachments.test.ts  (in packages/api-gateway)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';
import { memoryTable, TASK_DEFAULTS, TASK_LIST_DEFAULTS } from '../test-support/memory-table.js';

setTestEnv();
const published: Array<{ channel: string; event: Record<string, unknown> }> = [];
globalThis.__realtimeRedis = { publish: async (channel, message) => { published.push({ channel, event: JSON.parse(message) }); return 1; } };

const objects = new Map<string, Buffer>();
const notFound = (k: string) => Object.assign(new Error(`NoSuchKey ${k}`), { code: 'NoSuchKey' });
(globalThis as Record<string, unknown>)['__objectStore'] = {
  driver: 'filesystem', location: 'memory',
  async put(k: string, d: Buffer) { objects.set(k, Buffer.from(d)); },
  async get(k: string) { const v = objects.get(k); if (!v) throw notFound(k); return v; },
  async getStream(k: string) { const v = objects.get(k); if (!v) throw notFound(k); return Readable.from([v]); },
  async delete(k: string) { objects.delete(k); },
};

const task = memoryTable('t', TASK_DEFAULTS);
const taskList = memoryTable('l', TASK_LIST_DEFAULTS, ['defaultFor']);
const taskAttachment = memoryTable('a');
const davTombstone = memoryTable('d');
// server level of the webmail policy: 1 MB per upload, .exe blocked
const webmailPolicy = memoryTable('w');
webmailPolicy.rows.push({ id: 'global', domainId: null, userId: null, maxUploadMb: 1, blockedExtensions: ['exe'], downloadOnlyExtensions: null, externalImages: null });
installFakePrisma({ task, taskList, taskAttachment, davTombstone, webmailPolicy } as never);

const express = (await import('express')).default;
const { signAccessToken } = await import('@coremail/core');
const { tasksRouter } = await import('./tasks.js');
const { taskListsRouter } = await import('./task-lists.js');

const tokenOf = (sub: string) => signAccessToken({ sub, email: `${sub}@example.com`, role: 'USER', domainId: 'd1', sessionId: `s-${sub}`, mfaVerified: false });
let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/tasks', tasksRouter);
  app.use('/api/v1/task-lists', taskListsRouter);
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

async function upload(taskId: string, name: string, bytes: Buffer, type = 'application/pdf', user = 'alice'): Promise<{ status: number; json: any }> {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), name);
  const res = await fetch(`${base}/tasks/${taskId}/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${tokenOf(user)}` }, body: form });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const newTask = async (subject: string, extra: Record<string, unknown> = {}) => (await call('POST', '/tasks', { subject, ...extra })).json;

test('myDayDate: a real YYYY-MM-DD date or null, returned on every task, kept on completion', async () => {
  const t = await newTask('Heute erledigen', { myDayDate: '2026-12-20' });
  assert.deepEqual([t.myDayDate, t.attachments], ['2026-12-20', []]);
  for (const bad of ['2026-02-30', '20.12.2026', '2026-1-5', 5]) {
    assert.equal((await call('POST', '/tasks', { subject: 'x', myDayDate: bad })).status, 400, String(bad));
  }
  const done = await call('PUT', `/tasks/${t.id as string}`, { status: 'COMPLETED' });
  assert.deepEqual([done.status, done.json.status, done.json.myDayDate], [200, 'COMPLETED', '2026-12-20']);
  const cleared = await call('PATCH', `/tasks/${t.id as string}`, { myDayDate: null });
  assert.deepEqual([cleared.status, cleared.json.myDayDate, cleared.json.status], [200, null, 'COMPLETED'], 'PATCH = partial update');
  assert.equal((await call('GET', '/tasks')).json.find((x: any) => x.id === t.id).myDayDate, null);
});

test('upload + list + download: content-addressed key, public shape only, always a download', async () => {
  const t = await newTask('Angebot');
  const bytes = Buffer.from('%PDF-1.4 Angebot');
  published.length = 0;
  const r = await upload(t.id, 'Bericht März.pdf', bytes);
  assert.equal(r.status, 201);
  assert.deepEqual(Object.keys(r.json).sort(), ['createdAt', 'filename', 'id', 'mimeType', 'size']);
  assert.deepEqual([r.json.filename, r.json.mimeType, r.json.size], ['Bericht März.pdf', 'application/pdf', bytes.length]);
  const row = taskAttachment.rows.find((a) => a['id'] === r.json.id)!;
  assert.match(String(row['storageKey']), /^task-attachments\/([0-9a-f]{2})\/\1[0-9a-f]{62}$/);
  assert.deepEqual(objects.get(String(row['storageKey'])), bytes);
  await new Promise((resolve) => setTimeout(resolve, 20)); // announced after the response finished
  assert.ok(published.some((p) => p.channel === 'user:alice:events' && p.event['type'] === 'tasks'), 'attachment writes announce tasks');

  const detail = await call('GET', `/tasks/${t.id as string}`);
  assert.deepEqual(detail.json.attachments.map((a: any) => [a.id, a.filename, 'storageKey' in a]), [[r.json.id, 'Bericht März.pdf', false]]);
  assert.equal((await call('GET', '/tasks')).json.find((x: any) => x.id === t.id).attachments.length, 1);
  assert.equal((await call('PUT', `/tasks/${t.id as string}`, { priority: 'HIGH' })).json.attachments.length, 1, 'writes return them too');

  const png = await upload(t.id, 'bild.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), 'image/png');
  const dl = await fetch(`${base}/tasks/${t.id as string}/attachments/${png.json.id as string}?inline=1`, { headers: { Authorization: `Bearer ${tokenOf('alice')}` } });
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition')!, /^attachment; /, 'never inline');
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  const pdf = await fetch(`${base}/tasks/${t.id as string}/attachments/${r.json.id as string}`, { headers: { Authorization: `Bearer ${tokenOf('alice')}` } });
  assert.match(pdf.headers.get('content-disposition')!, /filename\*=UTF-8''Bericht%20M%C3%A4rz\.pdf/);
  assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), bytes);
});

test('owner only: another user or another task path is 404; no file 400; delete', async () => {
  const t = await newTask('Privat');
  const other = await newTask('Andere');
  const r = await upload(t.id, 'a.txt', Buffer.from('hallo'), 'text/plain');
  assert.equal((await upload(t.id, 'b.txt', Buffer.from('x'), 'text/plain', 'bob')).status, 404);
  const get = (taskId: string, user = 'alice') => fetch(`${base}/tasks/${taskId}/attachments/${r.json.id as string}`, { headers: { Authorization: `Bearer ${tokenOf(user)}` } });
  assert.equal((await get(t.id, 'bob')).status, 404);
  assert.equal((await get(other.id)).status, 404, 'attachment of another task');
  assert.equal((await call('DELETE', `/tasks/${t.id as string}/attachments/${r.json.id as string}`, undefined, 'bob')).status, 404);
  const empty = await fetch(`${base}/tasks/${t.id as string}/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${tokenOf('alice')}` }, body: new FormData() });
  assert.equal(empty.status, 400);
  const del = await call('DELETE', `/tasks/${t.id as string}/attachments/${r.json.id as string}`);
  assert.deepEqual([del.status, del.json], [200, { ok: true }]);
  assert.equal((await call('GET', `/tasks/${t.id as string}`)).json.attachments.length, 0);
  assert.equal((await call('DELETE', `/tasks/${t.id as string}/attachments/${r.json.id as string}`)).status, 404);
});

test('webmail policy: over the upload limit 413, blocked type 403 (by name and by content)', async () => {
  const t = await newTask('Grenzen');
  const big = await upload(t.id, 'gross.bin', Buffer.alloc(1024 * 1024 + 1), 'application/octet-stream');
  assert.deepEqual([big.status, big.json.code], [413, 'ATTACHMENT_TOO_LARGE']);
  const exe = await upload(t.id, 'tool.exe', Buffer.from('x'), 'application/octet-stream');
  assert.deepEqual([exe.status, exe.json.code], [403, 'ATTACHMENT_BLOCKED']);
  const disguised = await upload(t.id, 'harmlos.txt', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]), 'text/plain');
  assert.deepEqual([disguised.status, disguised.json.code], [403, 'ATTACHMENT_BLOCKED'], 'magic bytes count');
  assert.equal(taskAttachment.rows.filter((a) => a['taskId'] === t.id).length, 0);
});

test('at most 20 attachments per task: the 21st is 409 TASK_ATTACHMENT_LIMIT', async () => {
  const t = await newTask('Viele');
  for (let i = 0; i < 20; i++) assert.equal((await upload(t.id, `f${i}.txt`, Buffer.from(`f${i}`), 'text/plain')).status, 201);
  const r = await upload(t.id, 'zuviel.txt', Buffer.from('x'), 'text/plain');
  assert.deepEqual([r.status, r.json.code], [409, 'TASK_ATTACHMENT_LIMIT']);
});

test('shared bytes: the object stays while a row uses it; task and list deletes remove theirs', async () => {
  const a = await newTask('Eins');
  const b = await newTask('Zwei');
  const bytes = Buffer.from('gleicher Inhalt');
  const ra = await upload(a.id, 'x.txt', bytes, 'text/plain');
  await upload(b.id, 'y.txt', bytes, 'text/plain');
  const key = String(taskAttachment.rows.find((r) => r['id'] === ra.json.id)!['storageKey']);
  await call('DELETE', `/tasks/${a.id as string}/attachments/${ra.json.id as string}`);
  assert.ok(objects.has(key), 'still used by task b');
  // a subtask's attachment goes with its parent
  const sub = await newTask('Schritt', { parentId: b.id });
  await upload(sub.id, 'z.txt', Buffer.from('nur im Schritt'), 'text/plain');
  const subKey = String(taskAttachment.rows.find((r) => r['taskId'] === sub.id)!['storageKey']);
  assert.equal((await call('DELETE', `/tasks/${b.id as string}`)).status, 200);
  assert.ok(!objects.has(key) && !objects.has(subKey), 'released with the last row');
  assert.equal(taskAttachment.rows.filter((r) => r['taskId'] === b.id || r['taskId'] === sub.id).length, 0);

  const list = await call('POST', '/task-lists', { name: 'Projekt' });
  const inList = await newTask('In der Liste', { listId: list.json.id });
  await upload(inList.id, 'p.txt', Buffer.from('Projektdatei'), 'text/plain');
  const listKey = String(taskAttachment.rows.find((r) => r['taskId'] === inList.id)!['storageKey']);
  assert.equal((await call('DELETE', `/task-lists/${list.json.id as string}`)).status, 200);
  assert.ok(!objects.has(listKey), 'list delete releases the objects of its tasks');
});
