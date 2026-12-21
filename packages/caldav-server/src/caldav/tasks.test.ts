/**
 * 9.5: the CalDAV task list on a real Express app (loopback port) with faked auth
 * and an in-memory Prisma fake: discovery, PUT/GET/DELETE with ETags, the task rules
 * (status ↔ %, the next task of a completed recurring task), REPORTs, realtime
 * announcements and the webmail module switch.
 * Run: node --import tsx --import ../storage/src/test-support/realtime-off.ts --test src/caldav/tasks.test.ts  (in packages/caldav-server)
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Request, Response, NextFunction } from 'express';
import type {} from '../auth.js'; // Request.davUser / davModules augmentation (type-only)

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

// ─── In-memory Prisma fake ───────────────────────────────────────────────────
type Row = Record<string, unknown>;
let clock = Date.now(); // sync tokens older than 29 days are refused
const tick = (): Date => new Date(++clock);
let seq = 0;

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    const v = row[k];
    if (cond instanceof Date) return v instanceof Date && v.getTime() === cond.getTime();
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      if ('in' in c) return (c['in'] as unknown[]).includes(v);
      if ('not' in c) return v !== c['not'];
      if ('gt' in c) return (v as Date) > (c['gt'] as Date);
      return false;
    }
    return (v ?? null) === cond;
  });
}

const tasks: Row[] = [];
const TASK_DEFAULTS = (): Row => ({
  body: '', bodyHtml: '', status: 'NOT_STARTED', priority: 'NORMAL', percentComplete: 0, completedAt: null, dueDate: null,
  startDate: null, reminder: null, reminderByMail: false, isPrivate: false, rrule: null, totalWorkMinutes: null,
  actualWorkMinutes: null, mileage: '', billingInfo: '', companies: '', uid: null, icalData: null, createdAt: new Date(clock),
  listId: null, parentId: null, sortOrder: 0, categories: [],
});
const taskModel = {
  findUnique: async (a: { where: Row }) => tasks.find((r) => matches(r, a.where)) ?? null,
  findFirst: async (a: { where: Row }) => tasks.find((r) => matches(r, a.where)) ?? null,
  findMany: async (a: { where?: Row } = {}) => tasks.filter((r) => matches(r, a.where)),
  aggregate: async (a: { where?: Row }) => {
    const hit = tasks.filter((r) => matches(r, a.where));
    const max = hit.reduce<Date | null>((m, r) => (!m || (r['updatedAt'] as Date) > m ? r['updatedAt'] as Date : m), null);
    return { _count: { _all: hit.length }, _max: { updatedAt: max } };
  },
  create: async (a: { data: Row }) => {
    if (a.data['uid'] && tasks.some((t) => t['userId'] === a.data['userId'] && t['uid'] === a.data['uid'])) throw Object.assign(new Error('unique'), { code: 'P2002' });
    const row = { id: `c${++seq}`, ...TASK_DEFAULTS(), ...a.data, updatedAt: tick() };
    tasks.push(row);
    return { ...row };
  },
  update: async (a: { where: Row; data: Row }) => {
    const row = tasks.find((r) => matches(r, a.where))!;
    Object.assign(row, a.data, { updatedAt: tick() });
    return { ...row };
  },
  updateMany: async (a: { where: Row; data: Row }) => {
    const hit = tasks.filter((r) => matches(r, a.where));
    for (const row of hit) Object.assign(row, a.data, { updatedAt: tick() });
    return { count: hit.length };
  },
  delete: async (a: { where: Row }) => tasks.splice(tasks.findIndex((r) => matches(r, a.where)), 1)[0],
  // 10.19: task counts per list (calendar home listing)
  groupBy: async (a: { where?: Row }) => {
    const counts = new Map<unknown, number>();
    for (const r of tasks.filter((t) => matches(t, a.where))) counts.set(r['listId'] ?? null, (counts.get(r['listId'] ?? null) ?? 0) + 1);
    return [...counts].map(([listId, n]) => ({ listId, _count: { _all: n } }));
  },
  // 10.19: deletes go through storage deleteTasks (subtasks + tombstones)
  deleteMany: async (a: { where: Row }) => {
    const hit = tasks.filter((r) => matches(r, a.where));
    for (const row of hit) tasks.splice(tasks.indexOf(row), 1);
    return { count: hit.length };
  },
};

// 10.19: the default task list every new task joins (storage task-lists.ts)
const taskLists: Row[] = [];
const taskListModel = {
  findUnique: async (a: { where: Row }) => taskLists.find((r) => matches(r, a.where)) ?? null,
  findFirst: async (a: { where: Row }) => taskLists.find((r) => matches(r, a.where)) ?? null,
  create: async (a: { data: Row }) => {
    const row = { id: `l${++seq}`, color: '#0078D4', sortOrder: 0, isDefault: false, ...a.data };
    taskLists.push(row);
    return { ...row };
  },
  // 10.19: one collection per list (default first), DELETE of a list collection
  findMany: async (a: { where?: Row } = {}) => taskLists.filter((r) => matches(r, a.where))
    .sort((x, y) => Number(y['isDefault']) - Number(x['isDefault']) || (x['sortOrder'] as number) - (y['sortOrder'] as number)),
  delete: async (a: { where: Row }) => taskLists.splice(taskLists.findIndex((r) => matches(r, a.where)), 1)[0],
};

// 10.10.7: DAV tombstones (storage dav-tombstones.ts)
const tombstoneRows: Row[] = [];
const davTombstone = {
  rows: tombstoneRows,
  createMany: async (a: { data: Row[] }) => { for (const d of a.data) tombstoneRows.push({ hidden: false, ...d, deletedAt: tick() }); return { count: a.data.length }; },
  deleteMany: async () => ({ count: 0 }),
  findMany: async (a: { where: { collection: string; deletedAt: { gt: Date }; hidden?: boolean } }) =>
    tombstoneRows.filter((t) => t["collection"] === a.where.collection && (t["deletedAt"] as Date) > a.where.deletedAt.gt
      && (a.where.hidden === undefined || t["hidden"] === a.where.hidden)),
  groupBy: async (a: { where: { collection: { in: string[] }; hidden?: boolean } }) => {
    const max = new Map<string, Date>();
    for (const t of tombstoneRows) {
      const k = t["collection"] as string;
      if (!a.where.collection.in.includes(k) || (a.where.hidden !== undefined && t["hidden"] !== a.where.hidden)) continue;
      if (!max.has(k) || (t["deletedAt"] as Date) > max.get(k)!) max.set(k, t["deletedAt"] as Date);
    }
    return [...max].map(([collection, d]) => ({ collection, _max: { deletedAt: d } }));
  },
};
const empty = { findMany: async () => [], groupBy: async () => [], findUnique: async () => null };
const db: Row = {
  $on: () => undefined,
  $transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  task: taskModel,
  taskList: taskListModel,
  davTombstone,
  // 10.21: task deletes release attachment objects (none here)
  taskAttachment: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
  calendar: empty,
  calendarShare: empty,
  calendarEvent: empty,
};
(globalThis as Record<string, unknown>)['__prisma'] = db;
const published: Array<{ channel: string; event: Row }> = [];
(globalThis as Record<string, unknown>)['__realtimeRedis'] = {
  publish: async (channel: string, message: string) => { published.push({ channel, event: JSON.parse(message) as Row }); return 1; },
};

const express = (await import('express')).default;
const { caldavTasksRouter } = await import('./tasks.js');
const { caldavRouter } = await import('./index.js');

let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.text({ type: ['text/calendar', 'application/xml', 'text/xml'], limit: '10mb' }));
  // Faked auth + webmail modules (davFeatureGate is tested in auth.test.ts)
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const u = req.get('X-Test-User');
    if (u) req.davUser = { userId: u, email: `${u}@example.com` };
    if (req.get('X-Test-No-Tasks')) req.davModules = { calendar: true, tasks: false };
    next();
  });
  app.use('/dav', caldavTasksRouter, caldavRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });
beforeEach(() => { tasks.length = 0; published.length = 0; });

async function dav(method: string, path: string, opts: { user?: string; body?: string; type?: string; headers?: Record<string, string> } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'X-Test-User': opts.user ?? 'alice',
      ...(opts.body !== undefined ? { 'Content-Type': opts.type ?? 'text/calendar; charset=utf-8' } : {}),
      ...(opts.headers ?? {}),
    },
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
  return { status: res.status, etag: res.headers.get('etag'), text: await res.text() };
}

const LIST = '/dav/calendars/alice/tasks/';
const vtodo = (uid: string, ...props: string[]): string => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Client//EN', 'BEGIN:VTODO',
  `UID:${uid}`, ...props, 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n');
const xml = (body: string) => ({ type: 'application/xml; charset=utf-8', body: `<?xml version="1.0"?>${body}` });
const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"';
const unfold = (s: string): string => s.replace(/\r\n[ \t]/g, '');

test('discovery: the calendar home lists the task list (VTODO) unless the tasks module is off', async () => {
  const home = await dav('PROPFIND', '/dav/calendars/alice', { headers: { Depth: '1' } });
  assert.equal(home.status, 207);
  assert.match(home.text, /<d:href>\/dav\/calendars\/alice\/tasks\/<\/d:href>/);
  assert.match(home.text, /<c:comp name="VTODO"\/>/);
  assert.match(home.text, /<d:displayname>Aufgaben<\/d:displayname>/);
  const off = await dav('PROPFIND', '/dav/calendars/alice', { headers: { Depth: '1', 'X-Test-No-Tasks': '1' } });
  assert.doesNotMatch(off.text, /\/tasks\//);

  const list = await dav('PROPFIND', LIST, { headers: { Depth: '0' } });
  assert.equal(list.status, 207);
  assert.match(list.text, /<c:supported-calendar-component-set><c:comp name="VTODO"\/>/);
  assert.match(list.text, /<d:sync-token>/);
  assert.equal((await dav('PROPFIND', '/dav/calendars/bob/tasks/', { headers: { Depth: '0' } })).status, 403, 'another user\'s list');
  assert.equal((await dav('MKCALENDAR', LIST)).status, 405, 'the task list exists already');
});

test('PUT creates a task (status rules applied), GET returns it with unknown properties; REST rows appear as tasks', async () => {
  const put = await dav('PUT', `${LIST}abc.ics`, {
    headers: { 'If-None-Match': '*' },
    body: vtodo('abc@client', 'SUMMARY:Angebot', 'STATUS:NEEDS-ACTION', 'PERCENT-COMPLETE:30', 'DUE;VALUE=DATE:20261205', 'PRIORITY:1', 'CATEGORIES:Kunde'),
  });
  assert.equal(put.status, 201);
  assert.equal(put.etag, null, 'the stored form differs from the body (DTSTAMP …) → no ETag');
  const row = tasks.find((t) => t['id'] === 'abc')!;
  assert.equal(row['userId'], 'alice');
  assert.equal(row['subject'], 'Angebot');
  assert.equal(row['status'], 'IN_PROGRESS', 'a percentage starts the task (task rules)');
  assert.equal(row['percentComplete'], 30);
  assert.equal((row['dueDate'] as Date).toISOString(), '2026-12-05T00:00:00.000Z');
  assert.equal(row['priority'], 'HIGH');
  assert.equal(row['uid'], 'abc@client');
  assert.deepEqual(published.map((p) => [p.channel, p.event['type'], p.event['action'], p.event['ids']]),
    [['user:alice:events', 'tasks', 'create', ['abc']]]);

  const get = await dav('GET', `${LIST}abc.ics`);
  assert.equal(get.status, 200);
  assert.ok(get.etag);
  const text = unfold(get.text);
  for (const line of ['UID:abc@client', 'STATUS:IN-PROCESS', 'PERCENT-COMPLETE:30', 'CATEGORIES:Kunde', 'PRIORITY:1', 'DUE;VALUE=DATE:20261205']) {
    assert.ok(text.includes(`\r\n${line}\r\n`), `missing ${line}:\n${text}`);
  }
  assert.equal((await dav('GET', `${LIST}abc.ics`, { headers: { 'If-None-Match': get.etag! } })).status, 304);

  // a task created in the webmail (no stored VTODO) is listed and rendered
  await taskModel.create({ data: { userId: 'alice', subject: 'Aus dem Webmail', status: 'COMPLETED', percentComplete: 100, completedAt: new Date('2026-11-17T10:00:00Z') } });
  const listing = await dav('PROPFIND', LIST, { headers: { Depth: '1' } });
  assert.match(listing.text, /\/dav\/calendars\/alice\/tasks\/c\d+\.ics/);
  const webmailTask = tasks.find((t) => t['subject'] === 'Aus dem Webmail')!;
  const rendered = unfold((await dav('GET', `${LIST}${webmailTask['id'] as string}.ics`)).text);
  assert.match(rendered, /\r\nSTATUS:COMPLETED\r\n/);
  assert.match(rendered, /\r\nCOMPLETED:20261117T100000Z\r\n/);
  assert.match(rendered, new RegExp(`\\r\\nUID:${webmailTask['id'] as string}\\r\\n`));
  // other users never see it
  assert.equal((await dav('GET', `/dav/calendars/bob/tasks/${webmailTask['id'] as string}.ics`, { user: 'bob' })).status, 404);
});

test('PUT with the stored form returns an ETag; If-Match is enforced on update and delete', async () => {
  await dav('PUT', `${LIST}t1.ics`, { body: vtodo('t1', 'SUMMARY:Eins') });
  const stored = await dav('GET', `${LIST}t1.ics`);
  const same = await dav('PUT', `${LIST}t1.ics`, { headers: { 'If-Match': stored.etag! }, body: stored.text });
  assert.equal(same.status, 204);
  assert.ok(same.etag, 'unchanged representation → ETag');
  assert.notEqual(same.etag, stored.etag);

  assert.equal((await dav('PUT', `${LIST}t1.ics`, { headers: { 'If-Match': stored.etag! }, body: stored.text })).status, 412, 'stale If-Match');
  assert.equal((await dav('PUT', `${LIST}t1.ics`, { headers: { 'If-None-Match': '*' }, body: stored.text })).status, 412, 'exists already');
  assert.equal((await dav('DELETE', `${LIST}t1.ics`, { headers: { 'If-Match': stored.etag! } })).status, 412);
  const del = await dav('DELETE', `${LIST}t1.ics`, { headers: { 'If-Match': same.etag! } });
  assert.equal(del.status, 204);
  assert.equal(tasks.length, 0);
  assert.equal(published.at(-1)?.event['action'], 'delete');
  assert.equal((await dav('GET', `${LIST}t1.ics`)).status, 404);
});

test('completing a recurring task over CalDAV closes it and creates the next one (task rules)', async () => {
  await dav('PUT', `${LIST}weekly.ics`, { body: vtodo('weekly', 'SUMMARY:Wochenbericht', 'DUE;VALUE=DATE:20261204', 'RRULE:FREQ=WEEKLY', 'CATEGORIES:Team') });
  published.length = 0;
  const done = await dav('PUT', `${LIST}weekly.ics`, {
    body: vtodo('weekly', 'SUMMARY:Wochenbericht', 'DUE;VALUE=DATE:20261204', 'RRULE:FREQ=WEEKLY', 'CATEGORIES:Team', 'STATUS:COMPLETED', 'COMPLETED:20261204T150000Z'),
  });
  assert.equal(done.status, 204);
  assert.equal(done.etag, null, 'the server removed the rule → the client must fetch again');
  assert.equal(tasks.length, 2);
  const closed = tasks.find((t) => t['id'] === 'weekly')!;
  assert.equal(closed['status'], 'COMPLETED');
  assert.equal(closed['rrule'], null);
  assert.equal((closed['completedAt'] as Date).toISOString(), '2026-12-04T15:00:00.000Z');
  const next = tasks.find((t) => t['id'] !== 'weekly')!;
  assert.equal(next['status'], 'NOT_STARTED');
  assert.equal((next['dueDate'] as Date).toISOString(), '2026-12-11T00:00:00.000Z');
  assert.equal(next['rrule'], 'FREQ=WEEKLY');
  assert.deepEqual(published[0]?.event['ids'], ['weekly', next['id']]);

  const nextText = unfold((await dav('GET', `${LIST}${next['id'] as string}.ics`)).text);
  assert.match(nextText, new RegExp(`\\r\\nUID:${next['id'] as string}\\r\\n`), 'the next task has its own UID');
  assert.match(nextText, /\r\nCATEGORIES:Team\r\n/, 'client properties carry over');
  assert.match(nextText, /\r\nSTATUS:NEEDS-ACTION\r\n/);
  assert.doesNotMatch(nextText, /COMPLETED:/);

  // sending the completion again creates nothing more
  await dav('PUT', `${LIST}weekly.ics`, { body: vtodo('weekly', 'SUMMARY:Wochenbericht', 'DUE;VALUE=DATE:20261204', 'RRULE:FREQ=WEEKLY', 'STATUS:COMPLETED') });
  assert.equal(tasks.length, 2);
  // review: …and does not revive the rule on the completed task (reopening it later would start a second series)
  assert.equal(closed['rrule'], null);
  assert.doesNotMatch(unfold((await dav('GET', `${LIST}weekly.ics`)).text), /\r\nRRULE:/);
  // reopening it with its rule is the client's explicit choice
  await dav('PUT', `${LIST}weekly.ics`, { body: vtodo('weekly', 'SUMMARY:Wochenbericht', 'DUE;VALUE=DATE:20261204', 'RRULE:FREQ=WEEKLY', 'STATUS:NEEDS-ACTION') });
  assert.equal(closed['status'], 'NOT_STARTED');
  assert.equal(closed['rrule'], 'FREQ=WEEKLY');
});

test('review: the reserved name — no second "tasks" collection in the home, MKCALENDAR refused in every spelling', async () => {
  const legacy = { id: 'tasks', name: 'Alt', userId: 'alice', color: '#0078D4', sortOrder: 0 };
  const shared = { id: 'Tasks', name: 'Geteilt', userId: 'bob', color: '#0078D4', sortOrder: 0 };
  db['calendar'] = { ...empty, findMany: async () => [legacy, { ...legacy, id: 'work', name: 'Arbeit' }] };
  db['calendarShare'] = { ...empty, findMany: async () => [{ id: 'sh1', permission: 'READ', localColor: null, sortOrder: 0, calendar: { ...shared, user: { displayName: 'Bob', email: 'bob@example.com' } } }] };
  try {
    const home = await dav('PROPFIND', '/dav/calendars/alice', { headers: { Depth: '1' } });
    assert.equal(home.status, 207);
    assert.equal((home.text.match(/<d:href>\/dav\/calendars\/alice\/tasks\/<\/d:href>/gi) ?? []).length, 1, 'only the task list');
    assert.match(home.text, /\/dav\/calendars\/alice\/work\//);
  } finally {
    db['calendar'] = empty;
    db['calendarShare'] = empty;
  }
  for (const path of ['/dav/calendars/alice/Tasks/', '/dav/calendars/alice/%74asks/']) {
    assert.equal((await dav('MKCALENDAR', path)).status, 405, path);
  }
});

test('PUT preconditions: UID conflict, foreign resource name, VEVENT, unsupported rule', async () => {
  await dav('PUT', `${LIST}a.ics`, { body: vtodo('same-uid', 'SUMMARY:A') });
  const clash = await dav('PUT', `${LIST}b.ics`, { body: vtodo('same-uid', 'SUMMARY:B') });
  assert.equal(clash.status, 409);
  assert.match(clash.text, /no-uid-conflict/);
  assert.match(clash.text, /\/tasks\/a\.ics/);

  await taskModel.create({ data: { id: 'bobs', userId: 'bob', subject: 'Bob' } });
  const foreign = await dav('PUT', `${LIST}bobs.ics`, { body: vtodo('x', 'SUMMARY:x') });
  assert.equal(foreign.status, 409);
  assert.doesNotMatch(foreign.text, /bob/i, 'no hint about the other user');

  const event = await dav('PUT', `${LIST}e.ics`, { body: vtodo('e').replace('BEGIN:VTODO', 'BEGIN:VEVENT\r\nUID:e\r\nDTSTART:20261201T090000Z\r\nEND:VEVENT\r\nBEGIN:VTODO') });
  assert.equal(event.status, 403);
  assert.match(event.text, /supported-calendar-component/);
  assert.equal((await dav('PUT', `${LIST}h.ics`, { body: vtodo('h', 'SUMMARY:h', 'RRULE:FREQ=HOURLY') })).status, 403);
  assert.equal((await dav('PUT', `/dav/calendars/bob/tasks/x.ics`, { body: vtodo('x', 'SUMMARY:x') })).status, 403, 'another user\'s list');
});

test('REPORT: calendar-query (VTODO, time-range, prop-filter), multiget, sync-collection', async () => {
  await dav('PUT', `${LIST}dec.ics`, { body: vtodo('dec', 'SUMMARY:Dezember', 'DUE;VALUE=DATE:20261210', 'CATEGORIES:Arbeit') });
  await dav('PUT', `${LIST}jan.ics`, { body: vtodo('jan', 'SUMMARY:Januar', 'DUE;VALUE=DATE:20270110') });
  await dav('PUT', `${LIST}none.ics`, { body: vtodo('none', 'SUMMARY:Ohne Datum') });

  const query = (filter: string) => dav('REPORT', LIST, { headers: { Depth: '1' }, ...xml(
    `<c:calendar-query ${NS}><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR">${filter}</c:comp-filter></c:filter></c:calendar-query>`) });
  const all = await query('<c:comp-filter name="VTODO"/>');
  assert.equal(all.status, 207);
  assert.equal((all.text.match(/<d:response>/g) ?? []).length, 3);
  const december = await query('<c:comp-filter name="VTODO"><c:time-range start="20261201T000000Z" end="20270101T000000Z"/></c:comp-filter>');
  assert.match(december.text, /dec\.ics/);
  assert.match(december.text, /none\.ics/, 'a task without dates matches every range');
  assert.doesNotMatch(december.text, /jan\.ics/);
  const tagged = await query('<c:comp-filter name="VTODO"><c:prop-filter name="CATEGORIES"><c:text-match>arbeit</c:text-match></c:prop-filter></c:comp-filter>');
  assert.equal((tagged.text.match(/<d:response>/g) ?? []).length, 1);
  assert.equal(((await query('<c:comp-filter name="VEVENT"/>')).text.match(/<d:response>/g) ?? []).length, 0, 'no events here');

  const multi = await dav('REPORT', LIST, { headers: { Depth: '1' }, ...xml(
    `<c:calendar-multiget ${NS}><d:prop><d:getetag/><c:calendar-data/></d:prop><d:href>${LIST}dec.ics</d:href><d:href>${LIST}gone.ics</d:href><d:href>${LIST}dec.ics</d:href><d:href>${LIST}gone.ics</d:href></c:calendar-multiget>`) });
  assert.match(multi.text, /SUMMARY:Dezember/);
  assert.equal((multi.text.match(/<d:response>/g) ?? []).length, 2, 'a repeated href is answered once');
  assert.match(multi.text, /gone\.ics<\/d:href><d:status>HTTP\/1\.1 404 Not Found/);

  const sync = (token: string) => dav('REPORT', LIST, { headers: { Depth: '1' }, ...xml(
    `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:prop><d:getetag/></d:prop></d:sync-collection>`) });
  const first = await sync('');
  assert.equal((first.text.match(/<d:response>/g) ?? []).length, 3);
  const token = /<d:sync-token>([^<]+)<\/d:sync-token>/.exec(first.text)![1]!;
  assert.equal(((await sync(token)).text.match(/<d:response>/g) ?? []).length, 0, 'same token: no changes');
  await dav('DELETE', `${LIST}jan.ics`);
  // 10.10.7: the older token gets the delta — the deleted task as 404, nothing else
  const delta = await sync(token);
  assert.equal(delta.status, 207);
  assert.match(delta.text, /jan\.ics<\/d:href><d:status>HTTP\/1\.1 404 Not Found/);
  assert.notEqual(/<d:sync-token>([^<]+)<\/d:sync-token>/.exec(delta.text)![1], token);
  const old = await sync(token.replace('/v2-', '/'));
  assert.equal(old.status, 403, 'a pre-10.10.7 token still means: resync in full');
  assert.match(old.text, /valid-sync-token/);
});

test('10.19: deleting a parent removes its subtasks with tombstones; an RRULE on a subtask is refused (403)', async () => {
  await taskModel.create({ data: { id: 'parent', userId: 'alice', subject: 'Parent' } });
  await taskModel.create({ data: { id: 'child', userId: 'alice', subject: 'Child', parentId: 'parent' } });
  const repeat = await dav('PUT', `${LIST}child.ics`, { body: vtodo('child', 'SUMMARY:Child', 'RELATED-TO:parent', 'RRULE:FREQ=WEEKLY') });
  assert.equal(repeat.status, 403);
  assert.match(repeat.text, /valid-calendar-object-resource/);
  assert.equal((await dav('PUT', `${LIST}child.ics`, { body: vtodo('child', 'SUMMARY:Child renamed', 'RELATED-TO:parent') })).status, 204, 'without the rule it saves');

  assert.equal(tasks.find((t) => t['id'] === 'child')?.['parentId'], 'parent', 'still a subtask');
  assert.equal((await dav('DELETE', `${LIST}parent.ics`)).status, 204);
  assert.deepEqual(tasks.map((t) => t['id']), []);
  assert.deepEqual(tombstoneRows.filter((t) => t['collection'] === 'tasks:alice').map((t) => t['resourceId']).slice(-2).sort(), ['child', 'parent']);
  assert.deepEqual(published.at(-1)?.event['ids'], ['parent', 'child']);
});

// ─── 10.19: one collection per task list ─────────────────────────────────────

const addList = (id: string, name: string, color: string, sortOrder: number): void => {
  const i = taskLists.findIndex((l) => l['id'] === id);
  if (i >= 0) taskLists.splice(i, 1);
  taskLists.push({ id, userId: 'alice', name, color, sortOrder, isDefault: false, defaultFor: null });
};
const syncReport = (path: string, token: string) => dav('REPORT', path, { headers: { Depth: '1' }, ...xml(
  `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:prop><d:getetag/></d:prop></d:sync-collection>`) });
const tokenOf = (text: string): string => /<d:sync-token>([^<]+)<\/d:sync-token>/.exec(text)![1]!;
const defaultListId = (): string => taskLists.find((l) => l['defaultFor'] === 'alice')!['id'] as string;

test('10.19: the home lists every task list (name, colour, VTODO); the default list stays at /tasks/', async () => {
  addList('work', 'Arbeit', '#D13438', 2000);
  const home = await dav('PROPFIND', '/dav/calendars/alice', { headers: { Depth: '1' } });
  assert.equal(home.status, 207);
  assert.match(home.text, /<d:href>\/dav\/calendars\/alice\/tasks\/<\/d:href>[\s\S]*?<d:displayname>Aufgaben<\/d:displayname>/);
  assert.match(home.text, /<d:href>\/dav\/calendars\/alice\/tasks-work\/<\/d:href>[\s\S]*?<d:displayname>Arbeit<\/d:displayname><ic:calendar-color>#D13438<\/ic:calendar-color>/);
  assert.equal((home.text.match(/<c:comp name="VTODO"\/>/g) ?? []).length, 2);
  assert.equal((await dav('PROPFIND', `/dav/calendars/alice/tasks-${defaultListId()}/`, { headers: { Depth: '0' } })).status, 404, 'the default list only at /tasks/');
  assert.equal((await dav('PROPFIND', '/dav/calendars/alice/tasks-nope/', { headers: { Depth: '0' } })).status, 404);
  assert.equal((await dav('PROPFIND', '/dav/calendars/bob/tasks-work/', { user: 'bob', headers: { Depth: '0' } })).status, 404, 'another user\'s list');
  assert.equal((await dav('MKCALENDAR', '/dav/calendars/alice/tasks-new/')).status, 403, 'no new list over MKCALENDAR');
  const off = await dav('PROPFIND', '/dav/calendars/alice', { headers: { Depth: '1', 'X-Test-No-Tasks': '1' } });
  assert.doesNotMatch(off.text, /tasks-work/);
});

test('10.19: PUT into a list collection; a PUT into another collection moves the task (old collection reports it gone)', async () => {
  addList('work', 'Arbeit', '#D13438', 2000);
  const WORK = '/dav/calendars/alice/tasks-work/';
  assert.equal((await dav('PUT', `${WORK}w1.ics`, { headers: { 'If-None-Match': '*' }, body: vtodo('w1', 'SUMMARY:Im Büro') })).status, 201);
  assert.equal(tasks.find((t) => t['id'] === 'w1')?.['listId'], 'work');
  assert.equal((await dav('PUT', `${LIST}d1.ics`, { body: vtodo('d1', 'SUMMARY:Daheim') })).status, 201);
  assert.equal(tasks.find((t) => t['id'] === 'd1')?.['listId'], defaultListId());
  assert.equal((await dav('GET', `${LIST}w1.ics`)).status, 404, 'only in its own collection');
  assert.equal((await dav('GET', `${WORK}w1.ics`)).status, 200);
  const listing = await dav('PROPFIND', WORK, { headers: { Depth: '1' } });
  assert.match(listing.text, /tasks-work\/w1\.ics/);
  assert.doesNotMatch(listing.text, /d1\.ics/);

  const defToken = tokenOf((await syncReport(LIST, '')).text);
  const workToken = tokenOf((await syncReport(WORK, '')).text);
  // a client moves d1 into "Arbeit": PUT of the same resource name there (If-None-Match: * — new in this collection)
  const moved = await dav('PUT', `${WORK}d1.ics`, { headers: { 'If-None-Match': '*' }, body: vtodo('d1', 'SUMMARY:Daheim') });
  assert.equal(moved.status, 201);
  assert.equal(tasks.find((t) => t['id'] === 'd1')?.['listId'], 'work');
  const defDelta = await syncReport(LIST, defToken);
  assert.match(defDelta.text, /tasks\/d1\.ics<\/d:href><d:status>HTTP\/1\.1 404 Not Found/, 'gone from the default list');
  assert.notEqual(tokenOf(defDelta.text), defToken);
  const workDelta = await syncReport(WORK, workToken);
  assert.match(workDelta.text, /tasks-work\/d1\.ics<\/d:href><d:propstat>/);
  // the client's DELETE of the old resource finds nothing there — the task survives
  assert.equal((await dav('DELETE', `${LIST}d1.ics`)).status, 404);
  assert.ok(tasks.some((t) => t['id'] === 'd1'));
  // another object (other UID) under the name of a task of another list does not overwrite that task
  const other = await dav('PUT', `${LIST}d1.ics`, { headers: { 'If-None-Match': '*' }, body: vtodo('stranger', 'SUMMARY:Fremd') });
  assert.equal(other.status, 409);
  assert.deepEqual([tasks.find((t) => t['id'] === 'd1')?.['subject'], tasks.find((t) => t['id'] === 'd1')?.['listId']], ['Daheim', 'work']);
});

test('10.19: RELATED-TO maps to the parent; unknown parents leave the task top-level; a parent moves with its subtasks', async () => {
  addList('work', 'Arbeit', '#D13438', 2000);
  await dav('PUT', `${LIST}p.ics`, { body: vtodo('parent@client', 'SUMMARY:Umzug') });
  assert.equal((await dav('PUT', `${LIST}k.ics`, { body: vtodo('kid@client', 'SUMMARY:Kartons', 'RELATED-TO;RELTYPE=PARENT:parent@client', 'CATEGORIES:Privat,Haus') })).status, 201);
  const kid = tasks.find((t) => t['id'] === 'k')!;
  assert.equal(kid['parentId'], 'p');
  assert.deepEqual(kid['categories'], ['Privat', 'Haus']);
  const text = unfold((await dav('GET', `${LIST}k.ics`)).text);
  assert.match(text, /\r\nRELATED-TO;RELTYPE=PARENT:parent@client\r\n/);
  assert.match(text, /\r\nCATEGORIES:Privat,Haus\r\n/);
  // a webmail subtask (no stored VTODO) gets the relation from the column
  await taskModel.create({ data: { id: 'web', userId: 'alice', subject: 'Web', parentId: 'p', listId: defaultListId() } });
  assert.match(unfold((await dav('GET', `${LIST}web.ics`)).text), /\r\nRELATED-TO;RELTYPE=PARENT:parent@client\r\n/);

  assert.equal((await dav('PUT', `${LIST}o.ics`, { body: vtodo('o', 'SUMMARY:Waise', 'RELATED-TO:unknown@client') })).status, 201);
  assert.equal(tasks.find((t) => t['id'] === 'o')?.['parentId'], null, 'unknown parent → top-level');
  // a subtask cannot leave its parent's list on its own (task rule → 403)
  const alone = await dav('PUT', '/dav/calendars/alice/tasks-work/k.ics', { body: vtodo('kid@client', 'SUMMARY:Kartons', 'RELATED-TO:parent@client') });
  assert.equal(alone.status, 403);
  // the parent moves, its subtasks follow
  assert.equal((await dav('PUT', '/dav/calendars/alice/tasks-work/p.ics', { body: vtodo('parent@client', 'SUMMARY:Umzug') })).status, 201);
  assert.deepEqual(tasks.filter((t) => ['p', 'k', 'web'].includes(t['id'] as string)).map((t) => t['listId']), ['work', 'work', 'work']);
});

test('10.19: DELETE of a list collection deletes the list and its tasks; the default list is refused', async () => {
  addList('old', 'Alt', '#000000', 3000);
  await dav('PUT', '/dav/calendars/alice/tasks-old/x.ics', { body: vtodo('x', 'SUMMARY:x') });
  assert.equal((await dav('DELETE', LIST)).status, 403);
  published.length = 0;
  assert.equal((await dav('DELETE', '/dav/calendars/alice/tasks-old/')).status, 204);
  assert.equal(taskLists.some((l) => l['id'] === 'old'), false);
  assert.equal(tasks.some((t) => t['id'] === 'x'), false);
  assert.deepEqual(published.at(-1)?.event['ids'], ['x']);
  assert.equal((await dav('PROPFIND', '/dav/calendars/alice/tasks-old/', { headers: { Depth: '0' } })).status, 404);
});

/**
 * 10.24.8: simulate a concurrent write between the precondition check and the write: the next
 * read of row `id` through `method` returns the old version while the stored row changes.
 */
function changeAfterNextRead(model: Record<string, unknown>, method: string, id: string, change: Row): void {
  const orig = model[method] as (a: { where?: Row }) => Promise<Row | null>;
  model[method] = async (a: { where?: Row }) => {
    const row = await orig(a);
    if (!row || row['id'] !== id) return row;
    model[method] = orig;
    const before = { ...row };
    Object.assign(tasks.find((r) => r['id'] === id)!, change, { updatedAt: tick() });
    return before;
  };
}

test('10.24.8: a task changed between the If-Match check and the write is neither overwritten nor deleted (412)', async () => {
  const href = `${LIST}race.ics`;
  assert.equal((await dav('PUT', href, { body: vtodo('race@client', 'SUMMARY:Erst') })).status, 201);
  const row = (): Row | undefined => tasks.find((t) => t['id'] === 'race');

  const { etag } = await dav('GET', href);
  changeAfterNextRead(taskModel, 'findUnique', 'race', { subject: 'concurrent' });
  const put = await dav('PUT', href, { body: vtodo('race@client', 'SUMMARY:Mine'), headers: { 'If-Match': etag! } });
  assert.equal(put.status, 412);
  assert.equal(row()?.['subject'], 'concurrent', 'the concurrent change is kept');

  const cur = await dav('GET', href);
  changeAfterNextRead(taskModel, 'findFirst', 'race', { subject: 'edited' });
  assert.equal((await dav('DELETE', href, { headers: { 'If-Match': cur.etag! } })).status, 412);
  assert.ok(row(), 'still stored');
  assert.ok(!tombstoneRows.some((t) => t['resourceId'] === 'race'), 'no tombstone of a stale delete');

  const fresh = await dav('GET', href);
  assert.equal((await dav('PUT', href, { body: vtodo('race@client', 'SUMMARY:Mine'), headers: { 'If-Match': fresh.etag! } })).status, 204);
  assert.equal(row()?.['subject'], 'Mine');
  const last = await dav('GET', href);
  assert.equal((await dav('DELETE', href, { headers: { 'If-Match': last.etag! } })).status, 204);
  assert.equal(row(), undefined);
});
