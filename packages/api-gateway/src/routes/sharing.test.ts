/**
 * 10.23: sharing task lists and notebooks — access matrix (owner / WRITE / READ / stranger) on
 * lists, tasks, attachments, comments and notes; the grantee lookup (one answer for unknown,
 * hidden, other domain and self); cross-owner moves; assignment; share removal clearing the
 * assignee; note edit conflicts (409); notifications and realtime fan-out to owner + grantees.
 * Express app on a loopback port, in-memory Prisma (test-support/memory-table.ts).
 * Run: node --import tsx --test --test-force-exit src/routes/sharing.test.ts  (in packages/api-gateway)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';
import { matches, memoryTable, NOTE_DEFAULTS, NOTEBOOK_DEFAULTS, TASK_DEFAULTS, TASK_LIST_DEFAULTS } from '../test-support/memory-table.js';

setTestEnv();
const published: Array<{ channel: string; event: Record<string, unknown> }> = [];
globalThis.__realtimeRedis = { publish: async (channel, message) => { published.push({ channel, event: JSON.parse(message) }); return 1; } };
const objects = new Map<string, Buffer>();
(globalThis as Record<string, unknown>)['__objectStore'] = {
  driver: 'filesystem', location: 'memory',
  async put(k: string, d: Buffer) { objects.set(k, Buffer.from(d)); },
  async get(k: string) { const v = objects.get(k); if (!v) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' }); return v; },
  async getStream(k: string) { return Readable.from([objects.get(k) ?? Buffer.alloc(0)]); },
  async delete(k: string) { objects.delete(k); },
};

type Row = Record<string, unknown>;
const users: Row[] = [
  { id: 'alice', email: 'alice@example.com', displayName: 'Anna Neumann', domainId: 'd1', active: true, hidden: false },
  { id: 'bob', email: 'bob@example.com', displayName: 'Bob', domainId: 'd1', active: true, hidden: false },
  { id: 'carol', email: 'carol@example.com', displayName: 'Carol', domainId: 'd1', active: true, hidden: false },
  { id: 'dave', email: 'dave@example.com', displayName: 'Dave', domainId: 'd1', active: true, hidden: false },
  { id: 'eve', email: 'eve@other.org', displayName: 'Eve', domainId: 'd2', active: true, hidden: false },
  { id: 'hid', email: 'hid@example.com', displayName: 'Hidden', domainId: 'd1', active: true, hidden: true },
  { id: 'off', email: 'off@example.com', displayName: 'Off', domainId: 'd1', active: false, hidden: false },
];
// the grantee lookup (storage folder-grantees.ts) queries AND [named, directory OR alwaysIds]
const user = {
  findUnique: (a: { where: Row }) => users.find((u) => matches(u, a.where)) ?? null,
  findFirst: (a: { where: Row }) => users.find((u) => matches(u, a.where)) ?? null,
  findMany: (a: { where: Row }) => {
    const and = a.where['AND'] as Row[] | undefined;
    if (!and) return users.filter((u) => matches(u, a.where));
    const emails = ((and[0]!['OR'] as Row[])[0]!['email'] as { in: string[] }).in;
    const dir = (and[1]!['OR'] as Row[])[0]!;
    return users.filter((u) => emails.includes(u['email'] as string)
      && u['domainId'] === dir['domainId'] && u['active'] === dir['active'] && !u['hidden']);
  },
};
const notified: string[] = [];
// notification throttle (lib/notify-throttle.ts): SET NX EX in memory
const throttle = new Set<string>();
globalThis.__notifyThrottleRedis = { set: async (k: string) => (throttle.has(k) ? null : (throttle.add(k), 'OK')) };
const mailbox = { findFirst: (a: { where: Row }) => { notified.push(a.where['userId'] as string); return null; } };

const task = memoryTable('t', TASK_DEFAULTS);
const taskList = memoryTable('l', TASK_LIST_DEFAULTS, ['defaultFor']);
const taskListShare = memoryTable('s');
const taskComment = memoryTable('c');
const taskAttachment = memoryTable('a');
const notebook = memoryTable('n', NOTEBOOK_DEFAULTS, ['defaultFor']);
const note = memoryTable('o', NOTE_DEFAULTS);
const notebookShare = memoryTable('ns');
const davTombstone = memoryTable('d');
const webmailPolicy = memoryTable('w');
installFakePrisma({ user, mailbox, task, taskList, taskListShare, taskComment, taskAttachment, notebook, note, notebookShare, davTombstone, webmailPolicy } as never);

const express = (await import('express')).default;
const { signAccessToken } = await import('@coremail/core');
const { tasksRouter } = await import('./tasks.js');
const { taskListsRouter } = await import('./task-lists.js');
const { notesRouter } = await import('./notes.js');
const { notebooksRouter } = await import('./notebooks.js');

const tokenOf = (sub: string) => signAccessToken({ sub, email: users.find((u) => u['id'] === sub)!['email'] as string, role: 'USER', domainId: 'd1', sessionId: `s-${sub}`, mfaVerified: false });
let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/tasks', tasksRouter);
  app.use('/api/v1/task-lists', taskListsRouter);
  app.use('/api/v1/notes', notesRouter);
  app.use('/api/v1/notebooks', notebooksRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
after(() => { server.close(); });

async function call(method: string, path: string, body?: unknown, who = 'alice'): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method, headers: { Authorization: `Bearer ${tokenOf(who)}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

let list = '';
let other = ''; // alice's list that is not shared
let t1 = '';
let bobShare = '';

test('share a list: one 400 for unknown / other domain / hidden / deactivated / self; upsert; owner only', async () => {
  list = (await call('POST', '/task-lists', { name: 'Serverumzug' })).json.id;
  other = (await call('POST', '/task-lists', { name: 'Privat' })).json.id;
  t1 = (await call('POST', '/tasks', { subject: 'DNS umstellen', listId: list })).json.id;

  const refused = await Promise.all(['nobody@example.com', 'eve@other.org', 'hid@example.com', 'off@example.com', 'alice@example.com']
    .map((email) => call('POST', `/task-lists/${list}/shares`, { email, permission: 'READ' })));
  for (const r of refused) assert.deepEqual([r.status, r.json], [400, refused[0]!.json]);
  assert.equal(refused[0]!.json.code, 'SHARE_GRANTEE_INVALID');

  notified.length = 0;
  const b = await call('POST', `/task-lists/${list}/shares`, { email: ' BOB@example.com ', permission: 'WRITE' });
  assert.deepEqual([b.status, b.json.user, b.json.permission], [201, { id: 'bob', name: 'Bob', email: 'bob@example.com' }, 'WRITE']);
  bobShare = b.json.id;
  assert.equal((await call('POST', `/task-lists/${list}/shares`, { email: 'carol@example.com', permission: 'WRITE' })).status, 201);
  const again = await call('POST', `/task-lists/${list}/shares`, { email: 'carol@example.com', permission: 'READ' });
  assert.deepEqual([again.status, again.json.permission], [200, 'READ'], 'upsert');
  await settle();
  assert.deepEqual(notified, ['bob', 'carol'], 'new shares mail, a permission change does not');

  assert.equal((await call('POST', `/task-lists/${list}/shares`, { email: 'dave@example.com', permission: 'READ' }, 'bob')).status, 404, 'grantees cannot share');
  assert.equal((await call('GET', `/task-lists/${list}/shares`, undefined, 'bob')).status, 404);
  const shares = await call('GET', `/task-lists/${list}/shares`);
  assert.deepEqual(shares.json.map((s: any) => [s.user.id, s.permission]), [['bob', 'WRITE'], ['carol', 'READ']]);
  assert.equal((await call('PATCH', `/task-lists/${list}`, { name: 'x' }, 'bob')).status, 404, 'rename is owner-only');
  assert.equal((await call('DELETE', `/task-lists/${list}`, undefined, 'bob')).status, 404);
});

test('GET /task-lists: shared lists after own ones with access, owner and members', async () => {
  const mine = (await call('GET', '/task-lists')).json.find((l: any) => l.id === list);
  assert.deepEqual([mine.access, mine.owner, mine.members.map((m: any) => [m.id, m.permission])],
    ['owner', null, [['alice', 'OWNER'], ['bob', 'WRITE'], ['carol', 'READ']]]);
  const bobs = (await call('GET', '/task-lists', undefined, 'bob')).json;
  const shared = bobs.at(-1);
  assert.deepEqual([shared.id, shared.access, shared.owner.name, shared.name, shared.openCount], [list, 'write', 'Anna Neumann', 'Serverumzug', 1]);
  assert.ok(bobs.slice(0, -1).every((l: any) => l.access === 'owner'));
  assert.ok(!(await call('GET', '/task-lists', undefined, 'dave')).json.some((l: any) => l.id === list));
  assert.ok(!bobs.some((l: any) => l.id === other));
});

test('tasks: owner and WRITE change, READ reads, strangers see nothing (404)', async () => {
  for (const who of ['alice', 'bob', 'carol']) {
    assert.deepEqual((await call('GET', `/tasks?listId=${list}`, undefined, who)).json.map((t: any) => t.id), [t1], who);
    assert.equal((await call('GET', `/tasks/${t1}`, undefined, who)).status, 200, who);
  }
  assert.deepEqual((await call('GET', `/tasks?listId=${list}`, undefined, 'dave')).json, []);
  assert.equal((await call('GET', `/tasks/${t1}`, undefined, 'dave')).status, 404);
  assert.equal((await call('PATCH', `/tasks/${t1}`, { subject: 'DNS umstellen!' }, 'bob')).status, 200);
  for (const who of ['carol', 'dave']) {
    assert.equal((await call('PATCH', `/tasks/${t1}`, { subject: 'no' }, who)).status, 404, who);
    assert.equal((await call('DELETE', `/tasks/${t1}`, undefined, who)).status, 404, who);
    assert.equal((await call('POST', '/tasks', { subject: 'no', listId: list }, who)).json.code, 'LIST_NOT_FOUND', who);
    assert.equal((await call('POST', '/tasks/reorder', { listId: list, ids: [t1] }, who)).json.code, 'LIST_NOT_FOUND', who);
  }
  published.length = 0;
  const byBob = await call('POST', '/tasks', { subject: 'TTL senken', listId: list }, 'bob');
  assert.equal(byBob.status, 201);
  assert.equal(task.rows.find((t) => t['id'] === byBob.json.id)!['userId'], 'alice', 'a grantee writes into the owner\'s data');
  await settle();
  const heard = new Set(published.filter((p) => p.event['type'] === 'tasks').map((p) => p.channel));
  assert.deepEqual([...heard].sort(), ['user:alice:events', 'user:bob:events', 'user:carol:events']);
  assert.equal((await call('DELETE', `/tasks/${byBob.json.id as string}`, undefined, 'bob')).status, 200);
  assert.ok(!(await call('GET', '/tasks', undefined, 'bob')).json.some((t: any) => t.id === t1), 'smart lists: own tasks only (unassigned)');
});

test('moves: to another owner → CROSS_OWNER_MOVE, to an unshared list of the owner → LIST_NOT_FOUND', async () => {
  const bobList = (await call('POST', '/task-lists', { name: 'Bobs' }, 'bob')).json.id;
  assert.equal((await call('POST', `/tasks/${t1}/move`, { listId: bobList }, 'bob')).json.code, 'CROSS_OWNER_MOVE');
  assert.equal((await call('PATCH', `/tasks/${t1}`, { listId: bobList }, 'bob')).json.code, 'CROSS_OWNER_MOVE');
  assert.equal((await call('POST', `/tasks/${t1}/move`, { listId: other }, 'bob')).json.code, 'LIST_NOT_FOUND');
  const own = (await call('POST', '/tasks', { subject: 'mein', listId: bobList }, 'bob')).json.id;
  assert.equal((await call('POST', `/tasks/${own}/move`, { listId: list }, 'bob')).json.code, 'CROSS_OWNER_MOVE');
  assert.equal((await call('POST', `/tasks/${t1}/move`, { listId: other })).status, 200, 'the owner may');
  assert.equal((await call('POST', `/tasks/${t1}/move`, { listId: list })).status, 200);
});

test('assignment: members only; notifies; shows in the assignee\'s smart lists', async () => {
  notified.length = 0;
  const r = await call('PATCH', `/tasks/${t1}`, { assigneeId: 'bob' });
  assert.deepEqual([r.status, r.json.assigneeId, r.json.assignee], [200, 'bob', { id: 'bob', name: 'Bob', email: 'bob@example.com' }]);
  await settle();
  assert.deepEqual(notified, ['bob']);
  assert.equal((await call('PATCH', `/tasks/${t1}`, { assigneeId: 'dave' })).json.code, 'ASSIGNEE_INVALID');
  assert.equal((await call('PATCH', `/tasks/${t1}`, { assigneeId: 'eve' })).json.code, 'ASSIGNEE_INVALID');
  assert.equal((await call('PATCH', `/tasks/${t1}`, { assigneeId: 'carol' }, 'carol')).status, 404, 'READ cannot assign');
  assert.ok((await call('GET', '/tasks', undefined, 'bob')).json.some((t: any) => t.id === t1));
  assert.deepEqual((await call('GET', `/tasks?listId=${list}&assigned=me`, undefined, 'bob')).json.map((t: any) => t.id), [t1]);
  assert.deepEqual((await call('GET', '/tasks?assigned=me', undefined, 'carol')).json, []);
  assert.equal((await call('GET', '/tasks?assigned=you')).status, 400);
  // a move to a list where the assignee is no member clears the assignment
  await call('POST', `/tasks/${t1}/move`, { listId: other });
  assert.equal(task.rows.find((t) => t['id'] === t1)!['assigneeId'], null);
  await call('POST', `/tasks/${t1}/move`, { listId: list });
  assert.equal((await call('PATCH', `/tasks/${t1}`, { assigneeId: 'bob' })).status, 200);
});

test('comments: everyone with access reads, owner + WRITE write, author or owner delete; text only', async () => {
  const c = await call('POST', `/tasks/${t1}/comments`, { body: '  <b>erledigt?</b> ' }, 'bob');
  assert.deepEqual([c.status, c.json.body, c.json.author.id, c.json.canDelete], [201, '<b>erledigt?</b>', 'bob', true]);
  assert.equal((await call('POST', `/tasks/${t1}/comments`, { body: 'x' }, 'carol')).status, 404);
  assert.equal((await call('POST', `/tasks/${t1}/comments`, { body: 'x' }, 'dave')).status, 404);
  assert.equal((await call('POST', `/tasks/${t1}/comments`, { body: '   ' }, 'bob')).json.code, 'COMMENT_INVALID');
  assert.equal((await call('POST', `/tasks/${t1}/comments`, { body: 'x'.repeat(4001) }, 'bob')).json.code, 'COMMENT_INVALID');
  const forCarol = await call('GET', `/tasks/${t1}/comments`, undefined, 'carol');
  assert.deepEqual([forCarol.status, forCarol.json.length, forCarol.json[0].canDelete], [200, 1, false]);
  assert.equal((await call('GET', `/tasks/${t1}/comments`, undefined, 'dave')).status, 404);
  assert.equal((await call('DELETE', `/tasks/${t1}/comments/${c.json.id as string}`, undefined, 'carol')).status, 404);
  const a = await call('POST', `/tasks/${t1}/comments`, { body: 'von Anna' });
  assert.equal((await call('DELETE', `/tasks/${t1}/comments/${a.json.id as string}`, undefined, 'bob')).status, 404, 'not the author');
  assert.equal((await call('DELETE', `/tasks/${t1}/comments/${c.json.id as string}`)).status, 200, 'the owner deletes any');
  assert.deepEqual((await call('GET', `/tasks/${t1}/comments`)).json.map((x: any) => x.body), ['von Anna']);
});

test('attachments: WRITE uploads into the owner\'s task; READ downloads; strangers 404', async () => {
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('%PDF-1.4 hi')], { type: 'application/pdf' }), 'plan.pdf');
  const up = await fetch(`${base}/tasks/${t1}/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${tokenOf('bob')}` }, body: form });
  const att = await up.json() as { id: string };
  assert.equal(up.status, 201);
  assert.equal(taskAttachment.rows[0]!['userId'], 'alice');
  assert.equal((await call('GET', `/tasks/${t1}`, undefined, 'carol')).json.attachments.length, 1);
  const dl = await fetch(`${base}/tasks/${t1}/attachments/${att.id}`, { headers: { Authorization: `Bearer ${tokenOf('carol')}` } });
  assert.equal(dl.status, 200);
  const stranger = await fetch(`${base}/tasks/${t1}/attachments/${att.id}`, { headers: { Authorization: `Bearer ${tokenOf('dave')}` } });
  assert.equal(stranger.status, 404);
  assert.equal((await call('DELETE', `/tasks/${t1}/attachments/${att.id}`, undefined, 'carol')).status, 404);
  assert.equal((await call('DELETE', `/tasks/${t1}/attachments/${att.id}`, undefined, 'bob')).status, 200);
});

test('removing a share clears the assignee in the same step; a grantee may leave', async () => {
  assert.equal(task.rows.find((t) => t['id'] === t1)!['assigneeId'], 'bob');
  published.length = 0;
  assert.equal((await call('DELETE', `/task-lists/${list}/shares/${bobShare}`, undefined, 'carol')).status, 404, 'not carol\'s share');
  assert.equal((await call('DELETE', `/task-lists/${list}/shares/${bobShare}`)).status, 200);
  assert.equal(task.rows.find((t) => t['id'] === t1)!['assigneeId'], null);
  await settle();
  assert.ok(published.some((p) => p.channel === 'user:bob:events'), 'the removed grantee hears it');
  assert.equal((await call('GET', `/tasks/${t1}`, undefined, 'bob')).status, 404);
  assert.equal((await call('DELETE', `/task-lists/${list}/shares/me`, undefined, 'carol')).status, 200);
  assert.equal((await call('GET', `/tasks/${t1}`, undefined, 'carol')).status, 404);
  assert.equal((await call('DELETE', `/task-lists/${list}/shares/me`, undefined, 'carol')).status, 404);
});

test('notebooks: shared notes for WRITE / READ, no trash or pins for grantees, cross-owner move, 409 conflict', async () => {
  const nb = (await call('POST', '/notebooks', { name: 'Projekt' })).json.id;
  const priv = (await call('POST', '/notebooks', { name: 'Privat' })).json.id;
  assert.equal((await call('POST', `/notebooks/${nb}/shares`, { email: 'eve@other.org', permission: 'WRITE' })).json.code, 'SHARE_GRANTEE_INVALID');
  assert.equal((await call('POST', `/notebooks/${nb}/shares`, { email: 'bob@example.com', permission: 'WRITE' })).status, 201);
  assert.equal((await call('POST', `/notebooks/${nb}/shares`, { email: 'carol@example.com', permission: 'READ' })).status, 201);
  const n1 = (await call('POST', '/notes', { subject: 'Plan', notebookId: nb })).json;
  const gone = (await call('POST', '/notes', { subject: 'Alt', notebookId: nb })).json.id;
  await call('DELETE', `/notes/${gone}`);

  const bobBooks = (await call('GET', '/notebooks', undefined, 'bob')).json;
  assert.deepEqual([bobBooks.at(-1).id, bobBooks.at(-1).access, bobBooks.at(-1).noteCount], [nb, 'write', 1]);
  for (const who of ['bob', 'carol']) {
    assert.deepEqual((await call('GET', `/notes?notebookId=${nb}`, undefined, who)).json.map((n: any) => n.id), [n1.id], who);
    assert.deepEqual((await call('GET', `/notes?notebookId=${nb}&view=trash`, undefined, who)).json.map((n: any) => n.id), [n1.id], `${who}: no trash`);
    assert.equal((await call('GET', `/notes/${gone}`, undefined, who)).status, 404, `${who}: trashed note`);
    assert.ok(!(await call('GET', '/notes', undefined, who)).json.some((n: any) => n.id === n1.id), `${who}: "Alle Notizen" own only`);
  }
  assert.deepEqual((await call('GET', `/notes?notebookId=${nb}`, undefined, 'dave')).json, []);
  assert.equal((await call('GET', `/notes/${n1.id as string}`, undefined, 'dave')).status, 404);
  assert.equal((await call('PATCH', `/notes/${n1.id as string}`, { subject: 'x' }, 'carol')).status, 404);
  assert.equal((await call('POST', '/notes', { subject: 'x', notebookId: nb }, 'carol')).json.code, 'NOTEBOOK_NOT_FOUND');
  assert.equal((await call('PATCH', `/notes/${n1.id as string}`, { pinned: true }, 'bob')).status, 404, 'pin is owner-only');
  assert.equal((await call('POST', `/notes/${gone}/restore`, undefined, 'bob')).status, 404);

  const byBob = await call('POST', '/notes', { subject: 'Von Bob', notebookId: nb }, 'bob');
  assert.equal(note.rows.find((n) => n['id'] === byBob.json.id)!['userId'], 'alice');
  const bobsOwn = (await call('POST', '/notebooks', { name: 'Bobs' }, 'bob')).json.id;
  assert.equal((await call('PATCH', `/notes/${byBob.json.id as string}`, { notebookId: bobsOwn }, 'bob')).json.code, 'CROSS_OWNER_MOVE');
  assert.equal((await call('PATCH', `/notes/${byBob.json.id as string}`, { notebookId: priv }, 'bob')).json.code, 'NOTEBOOK_NOT_FOUND');

  const edited = await call('PATCH', `/notes/${n1.id as string}`, { subject: 'Plan v2', baseUpdatedAt: n1.updatedAt }, 'bob');
  assert.equal(edited.status, 200);
  const stale = await call('PATCH', `/notes/${n1.id as string}`, { subject: 'Plan v3', baseUpdatedAt: n1.updatedAt });
  assert.deepEqual([stale.status, stale.json.code, stale.json.note.subject], [409, 'NOTE_CONFLICT', 'Plan v2']);
  assert.equal((await call('PATCH', `/notes/${n1.id as string}`, { subject: 'Plan v3', baseUpdatedAt: edited.json.updatedAt })).status, 200);

  assert.equal((await call('DELETE', `/notes/${byBob.json.id as string}`, undefined, 'bob')).status, 200);
  assert.ok(note.rows.find((n) => n['id'] === byBob.json.id)!['deletedAt'], 'into the owner\'s trash');
  assert.ok((await call('GET', '/notes?view=trash')).json.some((n: any) => n.id === byBob.json.id));
  assert.equal((await call('DELETE', `/notebooks/${nb}/shares/me`, undefined, 'carol')).status, 200);
  assert.equal((await call('GET', `/notes/${n1.id as string}`, undefined, 'carol')).status, 404);
});

test('throttle: a share or assignment mail goes out once per person and 10 minutes', async () => {
  notified.length = 0;
  const again = await call('POST', `/task-lists/${list}/shares`, { email: 'bob@example.com', permission: 'WRITE' });
  assert.equal(again.status, 201, 'a new share after the removal');
  bobShare = again.json.id;
  await call('PATCH', `/tasks/${t1}`, { assigneeId: null });
  await call('PATCH', `/tasks/${t1}`, { assigneeId: 'bob' });
  await settle();
  assert.deepEqual(notified, [], 'bob had both mails minutes ago');
  throttle.clear();
  await call('PATCH', `/tasks/${t1}`, { assigneeId: null });
  await call('PATCH', `/tasks/${t1}`, { assigneeId: 'bob' });
  await settle();
  assert.deepEqual(notified, ['bob']);
});

test('reminder, reminderByMail and My Day are the owner\'s: a grantee\'s values are ignored', async () => {
  const r = await call('PATCH', `/tasks/${t1}`, { subject: 'DNS!', reminder: '2026-12-24T08:00:00.000Z', reminderByMail: true, myDayDate: '2026-12-20' }, 'bob');
  assert.deepEqual([r.status, r.json.subject, r.json.reminder, r.json.reminderByMail, r.json.myDayDate], [200, 'DNS!', null, false, null]);
  const c = await call('POST', '/tasks', { subject: 'neu', listId: list, reminder: '2026-12-24T08:00:00.000Z', myDayDate: '2026-12-20' }, 'bob');
  assert.deepEqual([c.status, c.json.reminder, c.json.myDayDate], [201, null, null]);
  const own = await call('PATCH', `/tasks/${t1}`, { myDayDate: '2026-12-20' });
  assert.equal(own.json.myDayDate, '2026-12-20', 'the owner may');
});

test('a parent moving to another list takes its subtasks along and clears assignees who are no members there', async () => {
  const parent = (await call('POST', '/tasks', { subject: 'Umzug', listId: list })).json.id;
  const sub = (await call('POST', '/tasks', { subject: 'Kabel', parentId: parent })).json.id;
  const ownSub = (await call('POST', '/tasks', { subject: 'Kisten', parentId: parent })).json.id;
  assert.equal((await call('PATCH', `/tasks/${sub}`, { assigneeId: 'bob' })).status, 200);
  assert.equal((await call('PATCH', `/tasks/${ownSub}`, { assigneeId: 'alice' })).status, 200);
  assert.equal((await call('POST', `/tasks/${parent}/move`, { listId: other })).status, 200);
  const row = (id: string) => task.rows.find((t) => t['id'] === id)!;
  assert.deepEqual([row(sub)['listId'], row(sub)['assigneeId'], row(ownSub)['assigneeId']], [other, null, 'alice']);
});

test('a share removed while an assignment is written: the assignment is cleared again', async () => {
  const realCount = taskListShare.count;
  let once = true; // the membership check before the write still sees dave's share
  (taskListShare as Record<string, unknown>)['count'] = (a: { where?: Row }) => (once ? ((once = false), 1) : realCount(a));
  try {
    const r = await call('PATCH', `/tasks/${t1}`, { assigneeId: 'dave' });
    assert.deepEqual([r.status, r.json.assigneeId], [200, null]);
    assert.equal(task.rows.find((t) => t['id'] === t1)!['assigneeId'], null);
  } finally {
    (taskListShare as Record<string, unknown>)['count'] = realCount;
  }
});

test('a private task and its subtasks stay the owner\'s: hidden from grantees in lists, counts and every task route', async () => {
  const l = (await call('POST', '/task-lists', { name: 'Team' })).json.id;
  assert.equal((await call('POST', `/task-lists/${l}/shares`, { email: 'dave@example.com', permission: 'WRITE' })).status, 201);
  const pub = (await call('POST', '/tasks', { subject: 'Offen', listId: l })).json.id;
  const priv = (await call('POST', '/tasks', { subject: 'Arzttermin', body: 'Diagnose', listId: l, isPrivate: true })).json.id;
  const sub = (await call('POST', '/tasks', { subject: 'Rezept holen', parentId: priv })).json.id;
  assert.equal((await call('POST', `/tasks/${priv}/comments`, { body: 'vertraulich' })).status, 201);
  const up = new FormData();
  up.append('file', new Blob([Buffer.from('geheim')], { type: 'text/plain' }), 'befund.txt');
  const att = await fetch(`${base}/tasks/${priv}/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${tokenOf('alice')}` }, body: up });
  assert.equal(att.status, 201);
  const attId = ((await att.json()) as { id: string }).id;

  const ids = (r: { json: Array<{ id: string }> }) => r.json.map((t) => t.id).sort();
  assert.deepEqual(ids(await call('GET', `/tasks?listId=${l}`, undefined, 'dave')), [pub]);
  assert.deepEqual(ids(await call('GET', `/tasks?parentId=${priv}`, undefined, 'dave')), []);
  assert.deepEqual(ids(await call('GET', `/tasks?listId=${l}`)), [pub, priv, sub].sort(), 'the owner sees everything');
  assert.equal((await call('GET', '/task-lists', undefined, 'dave')).json.find((x: any) => x.id === l).openCount, 1, 'open count without the private task');

  for (const id of [priv, sub]) {
    for (const [method, path, body] of [
      ['GET', `/tasks/${id}`], ['PATCH', `/tasks/${id}`, { subject: 'x' }], ['PUT', `/tasks/${id}`, { subject: 'x' }],
      ['DELETE', `/tasks/${id}`], ['POST', `/tasks/${id}/move`, { listId: l }],
      ['GET', `/tasks/${id}/comments`], ['POST', `/tasks/${id}/comments`, { body: 'hallo' }],
    ] as Array<[string, string, unknown?]>) {
      assert.equal((await call(method, path, body, 'dave')).status, 404, `${method} ${path}`);
    }
  }
  assert.equal((await call('GET', `/tasks/${priv}/attachments/${attId}`, undefined, 'dave')).status, 404);
  assert.equal((await call('DELETE', `/tasks/${priv}/attachments/${attId}`, undefined, 'dave')).status, 404);
  assert.equal((await call('POST', '/tasks', { subject: 'unter privat', parentId: priv }, 'dave')).status, 400, 'no subtask under it');
  assert.equal(task.rows.find((t) => t['id'] === priv)!['subject'], 'Arzttermin', 'untouched');
  assert.equal((await call('GET', `/tasks/${priv}`)).json.body, 'Diagnose');
});
