/**
 * 10.19: task lists, subtasks, manual order and the reminder claim (task-lists.ts /
 * task-store.ts), 10.21: task attachments (task-attachments.ts) on an in-memory Prisma fake that interleaves calls (every call yields once)
 * and enforces the unique default list like PostgreSQL.
 * Run: node --import tsx --import ./src/test-support/realtime-off.ts --test src/task-lists.test.ts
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

const time = (v: unknown): number | null => (v instanceof Date ? v.getTime() : null);
function field(v: unknown, c: unknown): boolean {
  if (c instanceof Date) return time(v) === c.getTime();
  if (c !== null && typeof c === 'object') {
    const o = c as Row;
    if ('in' in o) return (o['in'] as unknown[]).includes(v ?? null);
    if ('not' in o) return (v ?? null) !== o['not'];
    if ('lte' in o) return time(v) !== null && time(v)! <= (o['lte'] as Date).getTime();
    return false;
  }
  return (v ?? null) === c;
}
const matches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, c]) =>
  (k === 'OR' ? (c as Row[]).some((w) => matches(row, w)) : field(row[k], c)));

function table(name: string, defaults: () => Row, unique: string[] = []) {
  const rows: Row[] = [];
  const pick = (r: Row) => ({ ...r });
  return {
    rows,
    findUnique: async (a: { where: Row }) => { await tick(); const r = rows.find((x) => matches(x, a.where)); return r ? pick(r) : null; },
    findFirst: async (a: { where: Row }) => { await tick(); const r = rows.find((x) => matches(x, a.where)); return r ? pick(r) : null; },
    findMany: async (a: { where?: Row; orderBy?: Array<Record<string, 'asc' | 'desc'>> } = {}) => {
      await tick();
      const out = rows.filter((x) => matches(x, a.where)).map(pick);
      for (const o of [...(a.orderBy ?? [])].reverse()) {
        const [k, dir] = Object.entries(o)[0]!;
        out.sort((x, y) => (Number(x[k] instanceof Date ? time(x[k]) : x[k]) - Number(y[k] instanceof Date ? time(y[k]) : y[k])) * (dir === 'asc' ? 1 : -1));
      }
      return out;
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
      const row: Row = { id: `${name}${++seq}`, ...defaults(), ...a.data, createdAt: new Date(++clock), updatedAt: new Date(clock) };
      for (const k of unique) {
        if (row[k] != null && rows.some((x) => x[k] === row[k])) throw Object.assign(new Error(`unique ${k}`), { code: 'P2002' });
      }
      rows.push(row);
      return pick(row);
    },
    update: async (a: { where: Row; data: Row }) => {
      await tick();
      const row = rows.find((x) => matches(x, a.where));
      if (!row) throw new Error(`${name} not found`);
      Object.assign(row, { updatedAt: new Date(++clock) }, a.data);
      return pick(row);
    },
    updateMany: async (a: { where: Row; data: Row }) => {
      await tick();
      const hit = rows.filter((x) => matches(x, a.where));
      for (const row of hit) Object.assign(row, { updatedAt: new Date(++clock) }, a.data);
      return { count: hit.length };
    },
    delete: async (a: { where: Row }) => { await tick(); return rows.splice(rows.findIndex((x) => matches(x, a.where)), 1)[0]; },
    deleteMany: async (a: { where: Row }) => {
      await tick();
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i]!, a.where)) rows.splice(i, 1);
      return { count: before - rows.length };
    },
    createMany: async (a: { data: Row[] }) => { await tick(); for (const d of a.data) rows.push({ ...d }); return { count: a.data.length }; },
  };
}

const task = table('t', () => ({
  body: '', bodyHtml: '', status: 'NOT_STARTED', priority: 'NORMAL', percentComplete: 0, completedAt: null, dueDate: null,
  startDate: null, reminder: null, reminderByMail: false, reminderFiredAt: null, isPrivate: false, rrule: null,
  totalWorkMinutes: null, mileage: '', billingInfo: '', companies: '', icalData: null, listId: null, parentId: null,
  sortOrder: 0, categories: [],
}));
const taskList = table('l', () => ({ color: '#0078D4', icon: null, sortOrder: 0, isDefault: false, defaultFor: null }), ['defaultFor']);
const davTombstone = table('d', () => ({}));
const taskAttachment = table('a', () => ({}));
const db: Row = { $on: () => undefined, task, taskList, davTombstone, taskAttachment };
const objects = new Map<string, Buffer>();
const objectStore = {
  driver: 'filesystem', location: 'memory',
  async put(k: string, d: Buffer) { objects.set(k, Buffer.from(d)); },
  async get(k: string) { const v = objects.get(k); if (!v) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' }); return v; },
  async delete(k: string) { objects.delete(k); },
};
(globalThis as Record<string, unknown>)['__objectStore'] = objectStore;
db['$transaction'] = async (fn: (tx: unknown) => unknown) => fn(db);
(globalThis as Record<string, unknown>)['__prisma'] = db;

const lists = await import('./task-lists.js');
const store = await import('./task-store.js');
const attachments = await import('./task-attachments.js');
const { TaskRuleError } = lists;

beforeEach(() => { task.rows.length = 0; taskList.rows.length = 0; davTombstone.rows.length = 0; taskAttachment.rows.length = 0; objects.clear(); });

const rule = (code: string) => (err: unknown) => err instanceof TaskRuleError && err.code === code;
const row = (id: string): Row => task.rows.find((t) => t['id'] === id)!;
const newTask = (subject: string, columns: Parameters<typeof store.createTaskWithRules>[2] = {}, userId = 'u1') =>
  store.createTaskWithRules(userId, subject, columns, {});

test('default list: idempotent, one row under parallel calls, legacy tasks join it', async () => {
  task.rows.push({ id: 'legacy', userId: 'u1', listId: null, parentId: null, status: 'NOT_STARTED', sortOrder: 0 });
  task.rows.push({ id: 'other-user', userId: 'u2', listId: null, parentId: null, status: 'NOT_STARTED', sortOrder: 0 });
  const results = await Promise.all(Array.from({ length: 8 }, () => lists.ensureDefaultTaskList('u1')));
  assert.equal(taskList.rows.filter((l) => l['userId'] === 'u1').length, 1, 'exactly one default list');
  assert.equal(new Set(results.map((l) => l.id)).size, 1, 'every caller gets the same list');
  const def = results[0]!;
  assert.deepEqual([def.isDefault, def.name, def.defaultFor], [true, 'Aufgaben', 'u1']);
  assert.equal(row('legacy')['listId'], def.id, 'backfilled');
  assert.equal(row('other-user')['listId'], null, 'other users untouched');
  assert.equal((await lists.ensureDefaultTaskList('u1')).id, def.id);
});

test('default list backfill: categories and parents from the stored VTODO, one level only, updatedAt kept', async () => {
  const vtodo = (uid: string, ...lines: string[]) =>
    ['BEGIN:VCALENDAR', 'BEGIN:VTODO', `UID:${uid}`, ...lines, 'END:VTODO', 'END:VCALENDAR'].join('\r\n');
  const legacy = (id: string, icalData: string | null, extra: Row = {}) => task.rows.push({
    id, userId: 'u1', uid: id, listId: null, parentId: null, status: 'NOT_STARTED', sortOrder: 0, categories: [],
    rrule: null, icalData, updatedAt: new Date(Date.parse('2026-01-01T00:00:00Z') + task.rows.length), ...extra,
  });
  legacy('p', vtodo('p', 'CATEGORIES:Rot,Blau\\, hell', 'CATEGORIES:Rot', 'CATEGORIES:Grün'));
  legacy('c', vtodo('c', 'RELATED-TO:p', `CATEGORIES:${'x'.repeat(60)}`));
  legacy('c2', vtodo('c2', 'RELATED-TO;RELTYPE=PARENT:p'));
  legacy('sib', vtodo('sib', 'RELATED-TO;RELTYPE=SIBLING:p'));
  legacy('grand', vtodo('grand', 'RELATED-TO:c'));           // c gets a child, so c itself stays top-level
  legacy('rec', vtodo('rec', 'RELATED-TO:p'), { rrule: 'FREQ=DAILY' }); // a subtask never repeats
  legacy('self', vtodo('self', 'RELATED-TO:self'));
  legacy('lost', vtodo('lost', 'RELATED-TO:nobody'));
  legacy('folded', 'BEGIN:VTODO\r\nUID:folded\r\nCATEGORIES:Lang\r\n e,Zwei\r\nRELATED-TO:p\r\nEND:VTODO');
  legacy('plain', null);
  const before = new Map(task.rows.map((t) => [t['id'], time(t['updatedAt'])]));

  const def = await lists.ensureDefaultTaskList('u1');
  assert.deepEqual(row('p')['categories'], ['Rot', 'Blau, hell', 'Grün']);
  assert.deepEqual(row('c')['categories'], ['x'.repeat(50)]);
  assert.deepEqual(row('folded')['categories'], ['Lange', 'Zwei']);
  assert.equal(row('c')['parentId'], null, 'has a would-be child: stays top-level');
  for (const id of ['c2', 'folded']) assert.equal(row(id)['parentId'], 'p', id);
  assert.equal(row('grand')['parentId'], 'c', 'its parent stayed top-level');
  for (const id of ['p', 'sib', 'rec', 'self', 'lost', 'plain']) assert.equal(row(id)['parentId'], null, id);
  for (const t of task.rows) {
    assert.equal(t['listId'], def.id);
    assert.equal(time(t['updatedAt']), before.get(t['id']), `updatedAt of ${String(t['id'])}`);
  }

  const snapshot = JSON.stringify(task.rows);
  await lists.ensureDefaultTaskList('u1');
  assert.equal(JSON.stringify(task.rows), snapshot, 'second call changes nothing');
});

test('default list backfill: a legacy child of a parent in another list joins that list', async () => {
  const work = await lists.createTaskList('u1', { name: 'Arbeit' });
  const parent = await newTask('Parent', { listId: work.id, uid: 'P-1' });
  task.rows.push({ id: 'old', userId: 'u1', uid: null, listId: null, parentId: null, rrule: null, categories: [], sortOrder: 0,
    status: 'NOT_STARTED', updatedAt: new Date(1), icalData: 'BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:old\r\nRELATED-TO:P-1\r\nEND:VTODO\r\nEND:VCALENDAR' });
  await lists.ensureDefaultTaskList('u1');
  assert.deepEqual([row('old')['parentId'], row('old')['listId']], [parent.id, work.id]);
});

test('new tasks: default list at the end (step 1000); a subtask joins its parent list; list ownership checked', async () => {
  const a = await newTask('A');
  const b = await newTask('B');
  const def = await lists.ensureDefaultTaskList('u1');
  assert.deepEqual([a['listId'], a['sortOrder'], b['sortOrder']], [def.id, 1000, 2000]);
  const work = await lists.createTaskList('u1', { name: 'Arbeit', color: '#FF0000' });
  const c = await newTask('C', { listId: work.id, categories: ['x'] });
  assert.deepEqual([c['listId'], c['sortOrder'], c['categories']], [work.id, 1000, ['x']]);
  const sub = await newTask('C.1', { parentId: c.id });
  assert.deepEqual([sub['listId'], sub['parentId'], sub['sortOrder']], [work.id, c.id, 1000], 'own sibling numbering');
  const foreign = await lists.createTaskList('u2', { name: 'Fremd' });
  await assert.rejects(newTask('X', { listId: foreign.id }), rule('LIST_NOT_FOUND'));
  await assert.rejects(newTask('X', { listId: 'nope' }), rule('LIST_NOT_FOUND'));
});

test('subtasks: one level, same user and list, never recurring', async () => {
  const work = await lists.createTaskList('u1', { name: 'Arbeit' });
  const parent = await newTask('Parent', { listId: work.id });
  const sub = await newTask('Sub', { parentId: parent.id });
  await assert.rejects(newTask('Grandchild', { parentId: sub.id }), rule('NESTED_SUBTASK'));
  await assert.rejects(newTask('Elsewhere', { parentId: parent.id, listId: (await lists.ensureDefaultTaskList('u1')).id }), rule('PARENT_OTHER_LIST'));
  await assert.rejects(newTask('Repeating', { parentId: parent.id, rrule: 'FREQ=DAILY' }), rule('SUBTASK_RRULE'));
  await assert.rejects(newTask('Foreign', { parentId: parent.id }, 'u2'), rule('PARENT_NOT_FOUND'));
  await assert.rejects(store.updateTaskWithRules(row(sub.id) as never, { rrule: 'FREQ=WEEKLY' }, {}), rule('SUBTASK_RRULE'));
  // a task with subtasks cannot become a subtask; a task cannot be its own parent
  const other = await newTask('Other', { listId: work.id });
  await assert.rejects(store.updateTaskWithRules(row(parent.id) as never, { parentId: other.id }, {}), rule('NESTED_SUBTASK'));
  await assert.rejects(store.updateTaskWithRules(row(other.id) as never, { parentId: other.id }, {}), rule('PARENT_NOT_FOUND'));
  // a recurring task cannot become a subtask unless its rule goes
  const weekly = await newTask('Weekly', { listId: work.id, rrule: 'FREQ=WEEKLY' });
  await assert.rejects(store.updateTaskWithRules(row(weekly.id) as never, { parentId: other.id }, {}), rule('SUBTASK_RRULE'));
  const { updated } = await store.updateTaskWithRules(row(weekly.id) as never, { parentId: other.id, rrule: null }, {});
  assert.deepEqual([updated?.['parentId'], updated?.['rrule'], updated?.['sortOrder']], [other.id, null, 1000]);
  // promoting a subtask puts it at the end of the top-level tasks
  const promoted = await store.updateTaskWithRules(row(sub.id) as never, { parentId: null }, {});
  assert.equal(promoted.updated?.['parentId'], null);
  assert.ok((promoted.updated?.['sortOrder'] as number) > (row(other.id)['sortOrder'] as number));
  // completing a parent leaves its subtasks open
  const sub2 = await newTask('Sub 2', { parentId: parent.id });
  await store.updateTaskWithRules(row(parent.id) as never, {}, { status: 'COMPLETED' });
  assert.equal(row(sub2.id)['status'], 'NOT_STARTED');
});

test('moving: a parent takes its subtasks along (to the end of the list); a subtask alone cannot move', async () => {
  const work = await lists.createTaskList('u1', { name: 'Arbeit' });
  const home = await lists.createTaskList('u1', { name: 'Zuhause' });
  await newTask('Already there', { listId: home.id });
  const parent = await newTask('Parent', { listId: work.id });
  const sub = await newTask('Sub', { parentId: parent.id });
  const moved = await store.moveTask('u1', parent.id, home.id);
  assert.deepEqual([moved?.['listId'], moved?.['sortOrder']], [home.id, 2000]);
  assert.equal(row(sub.id)['listId'], home.id, 'subtask followed');
  await assert.rejects(store.moveTask('u1', sub.id, work.id), rule('SUBTASK_MOVE'));
  assert.equal(await store.moveTask('u2', parent.id, home.id), null, 'other users: unknown');
  const placed = await store.moveTask('u1', parent.id, work.id, 500);
  assert.equal(placed?.['sortOrder'], 500);
});

test('delete: a parent deletes its subtasks, a list its tasks — with tombstones; the default list stays', async () => {
  const def = await lists.ensureDefaultTaskList('u1');
  await assert.rejects(store.deleteTaskList('u1', def.id), rule('DEFAULT_LIST'));
  const work = await lists.createTaskList('u1', { name: 'Arbeit' });
  const parent = await newTask('Parent', { listId: work.id });
  const sub = await newTask('Sub', { parentId: parent.id });
  const keep = await newTask('Keep');

  assert.deepEqual((await store.deleteTasks('u1', [parent.id])).sort(), [parent.id, sub.id].sort());
  assert.deepEqual(davTombstone.rows.map((t) => [t['collection'], t['resourceId']]).sort(), [['tasks:u1', parent.id], ['tasks:u1', sub.id]].sort());
  assert.deepEqual(await store.deleteTasks('u2', [keep.id]), [], 'other users: nothing');

  const a = await newTask('A', { listId: work.id });
  const b = await newTask('B', { parentId: a.id });
  assert.deepEqual((await store.deleteTaskList('u1', work.id))?.sort(), [a.id, b.id].sort());
  assert.equal(taskList.rows.some((l) => l['id'] === work.id), false, 'list gone');
  assert.ok(davTombstone.rows.some((t) => t['resourceId'] === b.id));
  assert.ok(row(keep.id), 'tasks of other lists stay');
  assert.equal(await store.deleteTaskList('u1', work.id), null, 'unknown now');
});

test('reorder: tasks and lists get 1000-step positions in the given order; foreign ids refused', async () => {
  const work = await lists.createTaskList('u1', { name: 'Arbeit' });
  const [a, b, c] = [await newTask('A', { listId: work.id }), await newTask('B', { listId: work.id }), await newTask('C', { listId: work.id })];
  await store.reorderTasks('u1', work.id, [c.id, a.id, b.id]);
  assert.deepEqual([row(c.id), row(a.id), row(b.id)].map((t) => t['sortOrder']), [1000, 2000, 3000]);
  const elsewhere = await newTask('Default list');
  await assert.rejects(store.reorderTasks('u1', work.id, [a.id, elsewhere.id]), rule('TASK_NOT_IN_LIST'));
  await assert.rejects(store.reorderTasks('u2', work.id, [a.id]), rule('LIST_NOT_FOUND'));

  const def = await lists.ensureDefaultTaskList('u1');
  await lists.reorderTaskLists('u1', [work.id, def.id]);
  assert.deepEqual((await lists.listTaskLists('u1')).map((l) => l.id), [work.id, def.id]);
  await assert.rejects(lists.reorderTaskLists('u2', [work.id]), rule('LIST_NOT_FOUND'));
});

test('lists: open counts count open top-level tasks; rename keeps the default flag; the list cap holds', async () => {
  const def = await lists.ensureDefaultTaskList('u1');
  const p = await newTask('Open');
  await newTask('Sub', { parentId: p.id });
  const done = await newTask('Done');
  await store.updateTaskWithRules(row(done.id) as never, {}, { status: 'COMPLETED' });
  const [view] = await lists.listTaskLists('u1');
  assert.deepEqual([view?.id, view?.openCount, 'defaultFor' in (view ?? {})], [def.id, 1, false]);
  const renamed = await lists.updateTaskList('u1', def.id, { name: 'Inbox', color: '#00AA00', icon: 'star' });
  assert.deepEqual([renamed?.name, renamed?.color, renamed?.icon, renamed?.isDefault], ['Inbox', '#00AA00', 'star', true]);
  assert.equal(await lists.updateTaskList('u2', def.id, { name: 'x' }), null);
  for (let i = taskList.rows.length; i < lists.MAX_TASK_LISTS; i++) taskList.rows.push({ id: `bulk${i}`, userId: 'u1', sortOrder: 0 });
  await assert.rejects(lists.createTaskList('u1', { name: 'one too many' }), rule('TOO_MANY_LISTS'));
});

test('recurring: the next task stays in the list with its place and categories', async () => {
  const work = await lists.createTaskList('u1', { name: 'Arbeit' });
  const t = await newTask('Weekly', { listId: work.id, rrule: 'FREQ=WEEKLY', dueDate: new Date('2026-12-21T00:00:00Z'), categories: ['Rot'], sortOrder: 4000 });
  const { created } = await store.updateTaskWithRules(row(t.id) as never, {}, { status: 'COMPLETED' });
  assert.deepEqual([created?.['listId'], created?.['sortOrder'], created?.['categories']], [work.id, 4000, ['Rot']]);
});

test('reminder: claimed once while due and open; the same time resent keeps the marker, a new time clears it', async () => {
  const at = new Date('2026-12-20T09:00:00Z');
  const now = new Date('2026-12-20T09:00:30Z');
  const t = await newTask('Call', { reminder: at });
  const read = { ...row(t.id) };
  assert.equal(await store.claimTaskReminder(read as never, new Date('2026-12-20T08:59:00Z')), false, 'not due');
  assert.equal(await store.claimTaskReminder(read as never, now), true);
  assert.equal(await store.claimTaskReminder(read as never, now), false, 'a second worker loses');
  assert.equal(time(row(t.id)['reminderFiredAt']), now.getTime());
  assert.equal(time(row(t.id)['updatedAt']), time(read['updatedAt']), 'updatedAt (ETag) unchanged');

  // CalDAV / EAS resend the whole task: the same reminder keeps the marker
  await store.updateTaskWithRules(row(t.id) as never, { reminder: new Date(at.getTime()), subject: 'Call back' }, {});
  assert.equal(time(row(t.id)['reminderFiredAt']), now.getTime());
  // a new time fires again
  await store.updateTaskWithRules(row(t.id) as never, { reminder: new Date('2026-12-21T09:00:00Z') }, {});
  assert.equal(row(t.id)['reminderFiredAt'], null);

  // an edit after the worker read the row: the claim waits for the next run
  const stale = { ...row(t.id) };
  await store.updateTaskWithRules(row(t.id) as never, { subject: 'edited' }, {});
  assert.equal(await store.claimTaskReminder(stale as never, new Date('2026-12-21T09:01:00Z')), false);
  // completed tasks never fire
  await store.updateTaskWithRules(row(t.id) as never, {}, { status: 'COMPLETED' });
  assert.equal(await store.claimTaskReminder(row(t.id) as never, new Date('2026-12-21T09:01:00Z')), false);
});

test('attachments: own tasks only, content-addressed shared objects, cap of 20, release puts back a raced reference', async () => {
  const a = await newTask('A');
  const b = await newTask('B');
  const file = { filename: 'x.txt', mimeType: 'text/plain', data: Buffer.from('same') };
  assert.equal(await attachments.addTaskAttachment('u2', a.id, file), null, 'another user\'s task');
  const ra = (await attachments.addTaskAttachment('u1', a.id, file))!;
  const rb = (await attachments.addTaskAttachment('u1', b.id, file))!;
  assert.equal(ra.storageKey, rb.storageKey);
  assert.ok(attachments.isTaskAttachmentKey(ra.storageKey) && ra.storageKey.endsWith(ra.sha256));
  assert.equal(objects.size, 1);
  assert.deepEqual([...(await attachments.taskAttachmentsByTask('u1', [a.id, b.id])).keys()].sort(), [a.id, b.id].sort());
  assert.equal((await attachments.taskAttachmentsByTask('u2', [a.id])).size, 0);

  assert.equal(await attachments.deleteTaskAttachment('u1', b.id, ra.id), false, 'wrong task');
  assert.equal(await attachments.deleteTaskAttachment('u1', a.id, ra.id), true);
  assert.ok(objects.has(ra.storageKey), 'b still uses it');

  // a reference that shows up while the object is being deleted gets its bytes back
  const del = objectStore.delete;
  objectStore.delete = async (k: string) => { await del(k); taskAttachment.rows.push({ id: 'raced', taskId: a.id, userId: 'u1', storageKey: k }); };
  taskAttachment.rows.splice(taskAttachment.rows.findIndex((r) => r['id'] === rb.id), 1);
  await attachments.releaseTaskAttachmentObject(rb.storageKey);
  objectStore.delete = del;
  assert.deepEqual(objects.get(rb.storageKey), Buffer.from('same'));

  // deleting the task releases the object of its last row
  await store.deleteTasks('u1', [a.id]);
  assert.equal(taskAttachment.rows.length, 0);
  assert.equal(objects.size, 0);

  const c = await newTask('C');
  for (let i = 0; i < attachments.MAX_TASK_ATTACHMENTS; i++) {
    await attachments.addTaskAttachment('u1', c.id, { ...file, data: Buffer.from(String(i)) });
  }
  await assert.rejects(attachments.addTaskAttachment('u1', c.id, file), rule('TASK_ATTACHMENT_LIMIT'));
});
