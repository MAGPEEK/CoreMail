/**
 * 10.19: REST task lists (/api/v1/task-lists) and the new task fields of /api/v1/tasks —
 * list, subtask, order, categories, move / reorder, rule errors as 400, deletes with
 * subtasks. Express app on a loopback port, in-memory Prisma (test-support/memory-table.ts).
 * Run: node --import tsx --test --test-force-exit src/routes/task-lists.test.ts  (in packages/api-gateway)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';
import { memoryTable, TASK_DEFAULTS, TASK_LIST_DEFAULTS } from '../test-support/memory-table.js';

setTestEnv();
const published: Array<{ channel: string; event: Record<string, unknown> }> = [];
globalThis.__realtimeRedis = { publish: async (channel, message) => { published.push({ channel, event: JSON.parse(message) }); return 1; } };

const task = memoryTable('t', TASK_DEFAULTS);
const taskList = memoryTable('l', TASK_LIST_DEFAULTS, ['defaultFor']);
const davTombstone = memoryTable('d');
// a task written before 10.19 (no list)
task.rows.push({ ...TASK_DEFAULTS(), id: 'legacy', userId: 'alice', subject: 'Alt', createdAt: new Date(), updatedAt: new Date() });
installFakePrisma({ task, taskList, davTombstone } as never);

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

let defaultId = '';
let work = '';

test('GET /task-lists creates the default list, moves old tasks into it and counts open tasks', async () => {
  const r = await call('GET', '/task-lists');
  assert.equal(r.status, 200);
  assert.equal(r.json.length, 1);
  const [def] = r.json;
  assert.deepEqual([def.name, def.isDefault, def.color, def.openCount, 'defaultFor' in def], ['Aufgaben', true, '#0078D4', 1, false]);
  defaultId = def.id;
  const tasks = await call('GET', '/tasks');
  assert.equal(tasks.json.find((t: any) => t.id === 'legacy').listId, defaultId);
  assert.equal((await call('GET', '/task-lists')).json.length, 1, 'idempotent');
});

test('POST / PATCH /task-lists: validated name, #RRGGBB colour, icon; other users get 404', async () => {
  const r = await call('POST', '/task-lists', { name: '  Arbeit ', color: '#FF8800', icon: 'briefcase' });
  assert.equal(r.status, 201);
  assert.deepEqual([r.json.name, r.json.color, r.json.icon, r.json.isDefault, r.json.openCount], ['Arbeit', '#FF8800', 'briefcase', false, 0]);
  assert.ok(r.json.sortOrder > 0, 'after the default list');
  work = r.json.id;
  await new Promise((resolve) => setTimeout(resolve, 20)); // announced after the response finished
  assert.ok(published.some((p) => p.channel === 'user:alice:events' && p.event['type'] === 'tasks' && p.event['action'] === 'create'), 'list writes announce tasks');
  assert.equal((await call('POST', '/task-lists', { name: '' })).status, 400);
  assert.equal((await call('POST', '/task-lists', { name: 'x', color: 'red' })).status, 400);
  const patched = await call('PATCH', `/task-lists/${work}`, { color: '#00AA00', icon: null });
  assert.deepEqual([patched.status, patched.json.name, patched.json.color, patched.json.icon], [200, 'Arbeit', '#00AA00', null]);
  assert.equal((await call('PATCH', `/task-lists/${work}`, { name: 'mine' }, 'bob')).status, 404);
});

test('tasks: list, subtask, order, categories in and out; rules answer 400 with a code', async () => {
  const parent = await call('POST', '/tasks', { subject: 'Angebot', listId: work, categories: ['Rot', 'Rot', 'Kunde'] });
  assert.equal(parent.status, 201);
  assert.deepEqual([parent.json.listId, parent.json.parentId, parent.json.sortOrder, parent.json.categories, parent.json.reminderFiredAt],
    [work, null, 1000, ['Rot', 'Kunde'], null]);
  const sub = await call('POST', '/tasks', { subject: 'Preise prüfen', parentId: parent.json.id });
  assert.deepEqual([sub.status, sub.json.listId, sub.json.parentId], [201, work, parent.json.id]);

  const nested = await call('POST', '/tasks', { subject: 'x', parentId: sub.json.id });
  assert.deepEqual([nested.status, nested.json.code], [400, 'NESTED_SUBTASK']);
  const recurring = await call('POST', '/tasks', { subject: 'x', parentId: parent.json.id, rrule: 'FREQ=DAILY' });
  assert.deepEqual([recurring.status, recurring.json.code], [400, 'SUBTASK_RRULE']);
  assert.equal((await call('PUT', `/tasks/${sub.json.id}`, { rrule: 'FREQ=WEEKLY' })).json.code, 'SUBTASK_RRULE');
  assert.equal((await call('POST', '/tasks', { subject: 'x', listId: 'nope' })).json.code, 'LIST_NOT_FOUND');
  assert.equal((await call('POST', '/tasks', { subject: 'x', listId: work }, 'bob')).json.code, 'LIST_NOT_FOUND', 'another user\'s list');
  assert.equal((await call('POST', '/tasks', { subject: 'x', categories: Array.from({ length: 21 }, (_, i) => `c${i}`) })).status, 400);
  assert.equal((await call('POST', '/tasks', { subject: 'x', categories: ['x'.repeat(51)] })).status, 400);

  const filtered = await call('GET', `/tasks?listId=${work}`);
  assert.deepEqual(filtered.json.map((t: any) => t.subject).sort(), ['Angebot', 'Preise prüfen']);
  assert.deepEqual((await call('GET', `/tasks?parentId=${parent.json.id}`)).json.map((t: any) => t.id), [sub.json.id]);
  assert.equal((await call('GET', '/tasks?listId=')).status, 400);
  const lists = await call('GET', '/task-lists');
  assert.equal(lists.json.find((l: any) => l.id === work).openCount, 1, 'subtasks are not counted');
});

test('move + reorder: a parent moves with its subtasks; a subtask alone cannot; reorder sets 1000 steps', async () => {
  const parent = task.rows.find((t) => t['subject'] === 'Angebot')!;
  const sub = task.rows.find((t) => t['subject'] === 'Preise prüfen')!;
  const moved = await call('POST', `/tasks/${parent['id'] as string}/move`, { listId: defaultId });
  assert.deepEqual([moved.status, moved.json.listId], [200, defaultId]);
  assert.equal(sub['listId'], defaultId, 'subtask followed');
  const alone = await call('POST', `/tasks/${sub['id'] as string}/move`, { listId: work });
  assert.deepEqual([alone.status, alone.json.code], [400, 'SUBTASK_MOVE']);
  assert.equal((await call('POST', '/tasks/nope/move', { listId: work })).status, 404);
  assert.equal((await call('POST', `/tasks/${parent['id'] as string}/move`, { listId: work }, 'bob')).status, 404);

  const r = await call('POST', '/tasks/reorder', { listId: defaultId, ids: [parent['id'], 'legacy'] });
  assert.equal(r.status, 200);
  assert.deepEqual([parent['sortOrder'], task.rows.find((t) => t['id'] === 'legacy')!['sortOrder']], [1000, 2000]);
  assert.equal((await call('POST', '/tasks/reorder', { listId: work, ids: ['legacy'] })).json.code, 'TASK_NOT_IN_LIST');
  assert.equal((await call('POST', '/tasks/reorder', { listId: defaultId, ids: [] })).status, 400);

  assert.equal((await call('POST', '/task-lists/reorder', { ids: [work, defaultId] })).status, 200);
  assert.deepEqual((await call('GET', '/task-lists')).json.map((l: any) => l.id), [work, defaultId]);
  assert.equal((await call('POST', '/task-lists/reorder', { ids: [work] }, 'bob')).json.code, 'LIST_NOT_FOUND');
});

test('PUT: a new reminder clears reminderFiredAt; the same reminder keeps it', async () => {
  const t = await call('POST', '/tasks', { subject: 'Anrufen', reminder: '2026-12-20T09:00:00.000Z' });
  const row = task.rows.find((x) => x['id'] === t.json.id)!;
  row['reminderFiredAt'] = new Date('2026-12-20T09:00:10.000Z');
  const same = await call('PUT', `/tasks/${t.json.id as string}`, { reminder: '2026-12-20T09:00:00.000Z', subject: 'Anrufen!' });
  assert.equal(same.json.reminderFiredAt, '2026-12-20T09:00:10.000Z');
  const moved = await call('PUT', `/tasks/${t.json.id as string}`, { reminder: '2026-12-21T09:00:00.000Z' });
  assert.equal(moved.json.reminderFiredAt, null);
});

test('DELETE: a task takes its subtasks along; a list its tasks (tombstones); the default list stays', async () => {
  const parent = await call('POST', '/tasks', { subject: 'Umzug', listId: work });
  const sub = await call('POST', '/tasks', { subject: 'Kartons', parentId: parent.json.id });
  const del = await call('DELETE', `/tasks/${parent.json.id as string}`);
  assert.deepEqual([del.status, [...del.json.deleted].sort()], [200, [parent.json.id, sub.json.id].sort()]);
  assert.ok(davTombstone.rows.some((d) => d['resourceId'] === sub.json.id && d['collection'] === 'tasks:alice'));
  assert.equal((await call('DELETE', `/tasks/${parent.json.id as string}`)).status, 404);

  const keep = await call('POST', '/tasks', { subject: 'Bleibt', listId: work });
  assert.equal((await call('DELETE', `/task-lists/${defaultId}`)).json.code, 'DEFAULT_LIST');
  assert.equal((await call('DELETE', `/task-lists/${work}`, undefined, 'bob')).status, 404);
  const gone = await call('DELETE', `/task-lists/${work}`);
  assert.deepEqual([gone.status, gone.json.deleted], [200, [keep.json.id]]);
  assert.deepEqual((await call('GET', '/task-lists')).json.map((l: any) => l.id), [defaultId]);
});
