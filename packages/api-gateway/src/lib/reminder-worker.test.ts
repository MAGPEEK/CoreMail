/**
 * 10.19 server reminders (lib/reminder-worker.ts): due selection, the atomic claim (two
 * runs at once fire once), the 24 h catch-up skip, completed / deactivated / shared-mailbox
 * items, a new reminder time firing again, the reminder mail through smtp-outbound and the
 * realtime / push payloads. In-memory Prisma (test-support/memory-table.ts).
 * Run: node --import tsx --test --test-force-exit src/lib/reminder-worker.test.ts  (in packages/api-gateway)
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';
import { memoryTable, TASK_DEFAULTS, TASK_LIST_DEFAULTS } from '../test-support/memory-table.js';
import type { ReminderDeps } from './reminder-worker.js';

setTestEnv();

type Row = Record<string, unknown>;
const task = memoryTable('t', TASK_DEFAULTS);
const message = memoryTable('m');
const user = memoryTable('u');
const userSettings = memoryTable('s');
const taskList = memoryTable('l', TASK_LIST_DEFAULTS, ['defaultFor']);
installFakePrisma({ task, message, user, userSettings, taskList } as never);

const published: Array<{ channel: string; event: Row }> = [];
globalThis.__realtimeRedis = { publish: async (channel, message) => { published.push({ channel, event: JSON.parse(message) }); return 1; } };
const jobs: Array<{ name: string; data: Row }> = [];
(globalThis as Record<string, unknown>)['__outboundQueue'] = { add: async (name: string, data: Row) => { jobs.push({ name, data }); return { id: 'j1' }; } };

const worker = await import('./reminder-worker.js');
const { updateTaskWithRules } = await import('@coremail/storage');

const now = new Date('2026-12-20T09:00:30Z');
const minutesAgo = (n: number): Date => new Date(now.getTime() - n * 60_000);

interface Call { kind: string; userId: string; id: string; url?: string }
let calls: Call[] = [];
const deps: ReminderDeps = {
  publish: async (userId, r) => { calls.push({ kind: 'publish', userId, id: r.id }); },
  push: async (userId, r, url) => { calls.push({ kind: 'push', userId, id: r.id, url }); },
  mail: async (u, r) => { calls.push({ kind: 'mail', userId: u.id, id: r.id }); },
};
const fired = (kind = 'publish'): string[] => calls.filter((c) => c.kind === kind).map((c) => c.id).sort();

const addTask = (id: string, fields: Row): void => {
  task.rows.push({ ...TASK_DEFAULTS(), id, userId: 'u1', subject: id, createdAt: minutesAgo(600), updatedAt: minutesAgo(600), ...fields });
};
const addMail = (id: string, fields: Row, owner: string | null = 'u1'): void => {
  message.rows.push({
    id, subject: `Mail ${id}`, folderId: 'inbox', flagStatus: 'flagged', flagReminderAt: minutesAgo(1), flagReminderFiredAt: null,
    flagDueAt: null, deletedAt: null, folder: { mailbox: { userId: owner } }, ...fields,
  });
};

beforeEach(() => {
  for (const t of [task, message, user, userSettings]) t.rows.length = 0;
  user.rows.push({ id: 'u1', email: 'alice@example.com', displayName: 'Alice', active: true });
  user.rows.push({ id: 'u2', email: 'bob@example.com', displayName: 'Bob', active: false });
  calls = []; jobs.length = 0; published.length = 0;
});

test('due tasks and flagged mails fire once; future, completed, fired, shared and deleted ones do not', async () => {
  addTask('due', { reminder: minutesAgo(1), dueDate: new Date('2026-12-21T00:00:00Z') });
  addTask('future', { reminder: new Date(now.getTime() + 60_000) });
  addTask('completed', { reminder: minutesAgo(1), status: 'COMPLETED' });
  addTask('fired', { reminder: minutesAgo(1), reminderFiredAt: minutesAgo(1) });
  addMail('m-due', { folderId: 'f1' });
  addMail('m-complete', { flagStatus: 'complete' });
  addMail('m-shared', {}, null);
  addMail('m-deleted', { deletedAt: minutesAgo(5) });

  const r = await worker.runReminderTick(deps, now);
  assert.deepEqual(r, { fired: 2, skipped: 0, mails: 0 });
  assert.deepEqual(fired(), ['due', 'm-due']);
  assert.deepEqual(calls.filter((c) => c.kind === 'push').map((c) => c.url).sort(), ['/mail?folder=f1&message=m-due', '/tasks']);
  assert.ok(task.rows.find((t) => t['id'] === 'due')!['reminderFiredAt'] instanceof Date);
  assert.equal(task.rows.find((t) => t['id'] === 'completed')!['reminderFiredAt'], null, 'completed tasks are left alone');
  assert.equal(message.rows.find((m) => m['id'] === 'm-shared')!['flagReminderFiredAt'], null);

  calls = [];
  assert.deepEqual(await worker.runReminderTick(deps, now), { fired: 0, skipped: 0, mails: 0 }, 'nothing fires twice');
});

test('two runs at the same time (two gateway processes) fire every reminder exactly once', async () => {
  for (let i = 0; i < 5; i++) addTask(`t${i}`, { reminder: minutesAgo(i + 1) });
  for (let i = 0; i < 3; i++) addMail(`m${i}`, {});
  const [a, b] = await Promise.all([worker.runReminderTick(deps, now), worker.runReminderTick(deps, now)]);
  assert.equal(a.fired + b.fired, 8);
  assert.deepEqual(fired(), ['m0', 'm1', 'm2', 't0', 't1', 't2', 't3', 't4']);
});

test('24 h catch-up: older reminders and those of deactivated users are marked fired silently', async () => {
  addTask('ancient', { reminder: new Date(now.getTime() - 25 * 3_600_000) });
  addTask('yesterday', { reminder: new Date(now.getTime() - 23 * 3_600_000) });
  addTask('inactive', { reminder: minutesAgo(1), userId: 'u2' });
  addMail('m-ancient', { flagReminderAt: new Date(now.getTime() - 48 * 3_600_000) });
  const r = await worker.runReminderTick(deps, now);
  assert.deepEqual([r.fired, r.skipped], [1, 3]);
  assert.deepEqual(fired(), ['yesterday']);
  for (const id of ['ancient', 'inactive']) assert.ok(task.rows.find((t) => t['id'] === id)!['reminderFiredAt'], `${id} claimed`);
  assert.ok(message.rows[0]!['flagReminderFiredAt'], 'mail claimed');
  assert.deepEqual(await worker.runReminderTick(deps, now), { fired: 0, skipped: 0, mails: 0 });
});

test('first start: reminders due before the worker first ran (handled by the webmail before) fire silently', async () => {
  const since = now.getTime() - 10 * 60_000;
  addTask('before-upgrade', { reminder: minutesAgo(30), reminderByMail: true });
  addMail('m-before', { flagReminderAt: minutesAgo(20) });
  addTask('after-upgrade', { reminder: minutesAgo(5) });
  const r = await worker.runReminderTick(deps, now, since);
  assert.deepEqual([r.fired, r.skipped, r.mails], [1, 2, 0]);
  assert.deepEqual(fired(), ['after-upgrade']);
  assert.ok(task.rows.find((t) => t['id'] === 'before-upgrade')!['reminderFiredAt'], 'claimed without notifying');
});

test('a new reminder time fires again; the claim keeps updatedAt (CalDAV ETag)', async () => {
  addTask('call', { reminder: minutesAgo(1) });
  const before = (task.rows[0]!['updatedAt'] as Date).getTime();
  await worker.runReminderTick(deps, now);
  assert.equal((task.rows[0]!['updatedAt'] as Date).getTime(), before);
  const row = { ...task.rows[0]! } as never;
  await updateTaskWithRules(row, { reminder: new Date(now.getTime() + 60_000) }, {});
  assert.equal(task.rows[0]!['reminderFiredAt'], null);
  calls = [];
  await worker.runReminderTick(deps, now);
  assert.deepEqual(fired(), [], 'not due yet');
  await worker.runReminderTick(deps, new Date(now.getTime() + 61_000));
  assert.deepEqual(fired(), ['call']);
});

test('reminderByMail: exactly one mail from and to the user, in the user\'s language', async () => {
  addTask('report', { reminder: minutesAgo(1), reminderByMail: true, subject: 'Bericht\r\nBcc: x@evil' });
  addTask('quiet', { reminder: minutesAgo(1) });
  const r = await worker.runReminderTick({ ...deps, mail: worker.productionReminderDeps.mail }, now);
  assert.equal(r.mails, 1);
  assert.equal(jobs.length, 1);
  const { name, data } = jobs[0]!;
  assert.equal(name, 'send');
  assert.deepEqual([data['from'], data['to'], data['messageId']], ['alice@example.com', ['alice@example.com'], `reminder-task-report-${minutesAgo(1).getTime()}`]);
  const raw = Buffer.from(data['rawMessage'] as string, 'base64').toString('utf8');
  assert.match(raw, /^Subject: Erinnerung: Bericht Bcc: x@evil\r$/m, 'header injection folded into the subject');
  assert.doesNotMatch(raw, /^Bcc:/m);
  assert.match(raw, /^Auto-Submitted: auto-generated\r$/m);
  assert.match(raw, /^From: Alice <alice@example\.com>\r$/m);

  userSettings.rows.push({ id: 's1', userId: 'u1', preferences: { regional: { language: 'en' } } });
  addTask('english', { reminder: minutesAgo(1), reminderByMail: true, subject: 'Report' });
  await worker.runReminderTick({ ...deps, mail: worker.productionReminderDeps.mail }, now);
  assert.match(Buffer.from(jobs[1]!.data['rawMessage'] as string, 'base64').toString('utf8'), /^Subject: Reminder: Report\r$/m);
});

test('a failing channel costs neither the others nor the rest of the run', async () => {
  addTask('a', { reminder: minutesAgo(2), reminderByMail: true });
  addTask('b', { reminder: minutesAgo(1), reminderByMail: true });
  const broken: ReminderDeps = {
    publish: async () => { throw new Error('redis down'); },
    push: async () => { throw new Error('push down'); },
    mail: async (u, r) => { calls.push({ kind: 'mail', userId: u.id, id: r.id }); },
  };
  const r = await worker.runReminderTick(broken, now);
  assert.deepEqual(r, { fired: 2, skipped: 0, mails: 2 });
  assert.deepEqual(fired('mail'), ['a', 'b']);
});

test('production publish: a validated `reminder` user event on the user\'s channel', async () => {
  await worker.productionReminderDeps.publish('u1', { kind: 'task', id: 't1', title: 'Bericht', remindAt: now.toISOString(), dueAt: null });
  assert.deepEqual(published, [{
    channel: 'user:u1:events',
    event: { type: 'reminder', reminder: { kind: 'task', id: 't1', title: 'Bericht', remindAt: now.toISOString(), dueAt: null } },
  }]);
});

test('push payload: generic text unless the device opted into previews', () => {
  const r = { kind: 'mail' as const, id: 'm1', title: 'Angebot', remindAt: now.toISOString(), dueAt: null };
  assert.deepEqual(worker.reminderNotification(r, '/mail?folder=f&message=m1', { preview: false, productName: 'CoreMail' }), {
    tag: 'reminder-mail-m1', url: '/mail?folder=f&message=m1', data: { kind: 'reminder' }, title: 'CoreMail', body: 'Erinnerung',
  });
  const shown = worker.reminderNotification({ ...r, title: 'x'.repeat(300) }, '/tasks', { preview: true, productName: 'CoreMail' });
  assert.deepEqual([shown.title, shown.body.length], ['Erinnerung', 120]);
});
