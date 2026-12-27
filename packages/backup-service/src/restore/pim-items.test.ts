/**
 * Contacts, notes and tasks of a stored backup: list, search, restore of picked entries and
 * of all of a kind, the same cases for a ZIP archive and for an incremental backup. Real
 * backup, routes and restore code over an in-memory database and an in-memory S3 server.
 * Run: node --import tsx --test src/restore/pim-items.test.ts  (in packages/backup-service)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import { audits, jobs, schedules, settings, storeRuns, fakeRedis, day } from '../test-support/fake-db.js';
import { s3Get, s3Hold, s3Objects } from '../test-support/fake-s3.js';

type Row = Record<string, unknown>;
const objects = new Map<string, Buffer>();
(globalThis as Row)['__objectStore'] = {
  driver: 'filesystem', location: 'memory', init: async () => ({ lifecycle: false }),
  put: async (key: string, data: Buffer) => { objects.set(key, Buffer.from(data)); },
  get: async (key: string) => { const d = objects.get(key); if (!d) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' }); return Buffer.from(d); },
  exists: async (key: string) => objects.has(key),
  stat: async (key: string) => (objects.has(key) ? { size: objects.get(key)!.length, lastModified: new Date() } : null),
  delete: async (key: string) => { objects.delete(key); },
};
const { createFake, emptyDb } = await import('../../../storage/src/test-support/mailbox-fake.js');
// (a variable specifier: the file lies outside this project, its types are not needed here)
const memoryTablePath = '../../../api-gateway/src/test-support/memory-table.js';
const { memoryTable, NOTE_DEFAULTS, NOTEBOOK_DEFAULTS, TASK_DEFAULTS, TASK_LIST_DEFAULTS } = await import(memoryTablePath) as {
  memoryTable: (prefix: string, defaults?: () => Row, unique?: string[]) => { rows: Row[] };
  NOTE_DEFAULTS: () => Row; NOTEBOOK_DEFAULTS: () => Row; TASK_DEFAULTS: () => Row; TASK_LIST_DEFAULTS: () => Row;
};
const db = emptyDb();
const t = {
  contact: memoryTable('ct'), contactGroup: memoryTable('cg'),
  note: memoryTable('note', NOTE_DEFAULTS), notebook: memoryTable('nb', NOTEBOOK_DEFAULTS, ['defaultFor']), notebookShare: memoryTable('ns'),
  task: memoryTable('task', TASK_DEFAULTS), taskList: memoryTable('tl', TASK_LIST_DEFAULTS, ['defaultFor']), taskAttachment: memoryTable('ta'), taskListShare: memoryTable('ts'),
};
const fake = {
  ...createFake(db), backupJob: jobs.api, backupSettings: settings.api, backupSchedule: schedules.api, auditLog: audits.api, backupStoreRun: storeRuns.api,
  calendar: { findMany: async () => [] }, ...t,
} as Row;
(globalThis as Row)['__prisma'] = fake;
// the grantee lookup of restored shares (storage folder-grantees.ts): AND [named addresses, directory]
const users = fake['user'] as Record<string, (a: { where: Row }) => Promise<unknown>>;
const plainFindMany = users['findMany']!;
users['findMany'] = async (a) => {
  const and = a.where['AND'] as Row[] | undefined;
  if (!and) return plainFindMany(a);
  const emails = ((and[0]!['OR'] as Row[])[0]!['email'] as { in: string[] }).in;
  return db.users.filter((u) => emails.includes(u['email'] as string)).map((u) => ({ id: u['id'], email: u['email'] }));
};

const { peekRedisClient } = await import('@coremail/core');
const { runSingleMailboxBackup } = await import('../scheduler/index.js');
const { runResult } = await import('../scheduler/backup-runs.js');
const { uploadToS3 } = await import('../upload/s3.js');
const { indexJobDone } = await import('../catalogue/open-index.js');
const { registerItemRoutes } = await import('./item-routes.js');
const { pimLimits } = await import('./pim-items.js');
const { emptyTasksCounts, restoreTasks } = await import('./tasks.js');
const { SourceReadError } = await import('./zip-reader.js');
const archiver = (await import('archiver')).default;
const express = (await import('express')).default;

const redis = fakeRedis();
(globalThis as Row)['__backupRedis'] = redis;
const app = express();
app.use(express.json());
registerItemRoutes(app, ((req, _res, next) => { (req as unknown as Row)['userId'] = 'admin'; next(); }) as RequestHandler, () => redis as never);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/backup/admin`;
const dir = mkdtempSync(join(tmpdir(), 'cm-pim-'));
after(() => { server.close(); peekRedisClient()?.disconnect(); rmSync(dir, { recursive: true, force: true }); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const call = async (path: string, body?: unknown): Promise<{ status: number; body: Json }> => {
  const r = await fetch(base + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) }; // an unexpected error is not JSON here
};
const list = async (job: string, kind: string, more = ''): Promise<Json> => {
  const r = await call(`/archives/browse/messages?job=${job}&kind=${kind}${more}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const titles = (l: Json): string[] => l.items.map((i: Row) => i['title']);
const jobRow = (id: string): Row => jobs.rows.find((j) => j['id'] === id)!;
/** Starts a restore and waits for its end: the answer, the job and its counts. */
async function restore(body: Row): Promise<{ answer: Json; job: Row; meta: Row }> {
  const r = await call('/restore-items', body);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const job = jobRow(r.body.jobId);
  for (let i = 0; i < 500 && job['status'] === 'RUNNING'; i++) await new Promise((x) => setTimeout(x, 10));
  await new Promise((x) => setTimeout(x, 20)); // the lock is released after the job row is final
  return { answer: r.body, job, meta: job['progressMeta'] as Row };
}
const refused = async (body: Row): Promise<[number, string | undefined]> => { const r = await call('/restore-items', body); return [r.status, r.body.code]; };

function addMailbox(userId: string): void {
  db.users.push({ id: userId, email: `${userId}@x.test`, domainId: 'd1', active: true, quotaBytes: 0n, usedBytes: 0n });
  db.mailboxes.push({ id: `mb-${userId}`, userId, sharedBoxId: null, uidNext: 1, highestModSeq: 1n, user: { email: `${userId}@x.test` }, sharedBox: null });
  db.folders.push({ id: `f-${userId}`, mailboxId: `mb-${userId}`, name: 'INBOX', displayName: 'INBOX', parentId: null, totalCount: 0, unreadCount: 0 });
}
const of = (table: { rows: Row[] }, userId: string): Row[] => table.rows.filter((r) => r['userId'] === userId);
const drop = (table: { rows: Row[] }, gone: (r: Row) => boolean): void => { for (let i = table.rows.length - 1; i >= 0; i--) if (gone(table.rows[i]!)) table.rows.splice(i, 1); };
const card = (uid: string, name: string, more: string[] = []): string => ['BEGIN:VCARD', 'VERSION:3.0', `UID:${uid}`, `FN:${name}`, `N:${name};;;;`, ...more, 'END:VCARD', ''].join('\r\n');
const file = Buffer.from('attachment bytes');
const fileSha = createHash('sha256').update(file).digest('hex');
objects.set('task-attachments/a', file);

addMailbox('carol');
db.mailboxes.push({ id: 'mb-team', userId: null, sharedBoxId: 'sb1', uidNext: 1, highestModSeq: 1n, user: null, sharedBox: { email: 'team@x.test' } });

/** A user with contacts, notes and tasks; ids start with the user id. */
function addOwner(u: string): void {
  addMailbox(u);
  t.contact.rows.push(
    { id: `${u}-c1`, userId: u, uid: 'card-a', vcardData: card('card-a', 'Erika Muster', ['EMAIL:erika@x.test']) },
    { id: `${u}-c2`, userId: u, uid: 'card-b', vcardData: card('card-b', 'Bernd Beispiel', ['ORG:Beispiel AG']) },
    { id: `${u}-c3`, userId: u, uid: '', vcardData: 'not a card' },
  );
  t.contactGroup.rows.push({
    id: `${u}-g1`, userId: u, uid: 'group-1', name: 'Team', members: [{ kind: 'address', address: 'info@y.test', name: 'Info' }],
    vcardData: card('group-1', 'Team', ['X-ADDRESSBOOKSERVER-KIND:group', 'X-ADDRESSBOOKSERVER-MEMBER:mailto:info@y.test']),
  });
  t.notebook.rows.push(
    { ...NOTEBOOK_DEFAULTS(), id: `${u}-nd`, userId: u, name: 'Notizen', isDefault: true, defaultFor: u },
    { ...NOTEBOOK_DEFAULTS(), id: `${u}-nw`, userId: u, name: 'Arbeit' },
    { ...NOTEBOOK_DEFAULTS(), id: `${u}-np`, userId: u, name: 'Projekt', parentId: `${u}-nw` },
    { ...NOTEBOOK_DEFAULTS(), id: `${u}-nx`, userId: u, name: 'Leer' },
  );
  t.notebookShare.rows.push({ id: `${u}-ns`, notebookId: `${u}-np`, ownerId: u, granteeId: 'carol', permission: 'READ' });
  const note = (id: string, subject: string, notebookId: string, d: number, o: Row = {}): Row => (
    { ...NOTE_DEFAULTS(), id: `${u}-${id}`, userId: u, subject, body: 'secret text', notebookId: `${u}-${notebookId}`, createdAt: day(d), updatedAt: day(d, 3), ...o });
  t.note.rows.push(note('n1', 'Plan', 'np', 1), note('n2', 'Einkauf', 'nd', 2), note('n3', 'Alt', 'nd', 3, { deletedAt: day(4) }));
  t.taskList.rows.push(
    { ...TASK_LIST_DEFAULTS(), id: `${u}-ld`, userId: u, name: 'Aufgaben', isDefault: true, defaultFor: u },
    { ...TASK_LIST_DEFAULTS(), id: `${u}-lp`, userId: u, name: 'Release' },
    { ...TASK_LIST_DEFAULTS(), id: `${u}-lx`, userId: u, name: 'Leer' },
  );
  t.taskListShare.rows.push({ id: `${u}-ls`, listId: `${u}-lp`, ownerId: u, granteeId: 'carol', permission: 'WRITE' });
  const task = (id: string, subject: string, listId: string, o: Row = {}): Row => (
    { ...TASK_DEFAULTS(), id: `${u}-${id}`, userId: u, subject, body: 'secret text', listId: `${u}-${listId}`, createdAt: day(1), updatedAt: day(1), ...o });
  t.task.rows.push(
    task('t1', 'Freigabe', 'lp', { dueDate: day(20) }), task('t2', 'Notizen schreiben', 'lp', { parentId: `${u}-t1` }),
    task('t3', 'Einkaufen', 'ld'), task('t4', 'Kaputt', 'ld', { percentComplete: 900 }),
  );
  t.taskAttachment.rows.push({ id: `${u}-ta`, taskId: `${u}-t1`, userId: u, filename: 'a.txt', mimeType: 'text/plain', size: file.length, sha256: fileSha, storageKey: 'task-attachments/a', createdAt: day(1) });
}

// both backups first: a test registered at the top level starts at once
const backups: Array<{ format: string; job: string }> = [];
for (const format of ['zip', 'snapshot'] as const) {
  addOwner(`own${format}`);
  addMailbox(`other${format}`);
  const run = await runSingleMailboxBackup({ userId: `own${format}`, format });
  assert.equal((await run.done).status, 'COMPLETED');
  backups.push({ format, job: run.jobId });
}

for (const { format, job } of backups) {
  const u = `own${format}`;
  const o = `other${format}`;
  const name = (kind: string, id: string): string => `${kind}/${u}-${id}.${kind === 'contacts' ? 'vcf' : 'json'}`;
  const into = { job, target: 'mailbox', mailboxId: `mb-${o}`, confirmTarget: `${o}@x.test` };

  test(`${format}: list with search and pages, malformed entries counted, no text`, async () => {
    const contacts = await list(job, 'contacts');
    assert.deepEqual([titles(contacts), contacts.total, contacts.skipped, contacts.kind], [['Bernd Beispiel', 'Erika Muster', 'Team'], 3, 1, 'contacts']);
    assert.deepEqual(contacts.items.map((i: Row) => [i['type'], i['detail']]), [['contact', 'Beispiel AG'], ['contact', 'erika@x.test'], ['group', 'Info']]);
    assert.deepEqual(titles(await list(job, 'contacts', '&q=ERIKA')), ['Erika Muster']);
    const last = await list(job, 'contacts', '&cursor=2');
    assert.deepEqual([titles(last), last.total, last.nextCursor], [['Team'], 3, null]);
    const notes = await list(job, 'notes');
    assert.deepEqual(notes.items.map((i: Row) => [i['title'], i['detail'], i['trashed'], i['date']]), [
      ['Alt', 'Notizen', true, day(3, 3).toISOString()], ['Einkauf', 'Notizen', false, day(2, 3).toISOString()], ['Plan', 'Projekt', false, day(1, 3).toISOString()],
    ]);
    const tasks = await list(job, 'tasks');
    assert.deepEqual([tasks.items.map((i: Row) => [i['title'], i['detail'], i['date']]), tasks.skipped], [[
      ['Einkaufen', 'Aufgaben', null], ['Freigabe', 'Release', day(20).toISOString()], ['Notizen schreiben', 'Release · Freigabe', null],
    ], 1]);
    assert.doesNotMatch(JSON.stringify([contacts, notes, tasks]), /secret text/);
    assert.equal(contacts.archive.owner, `${u}@x.test`);
  });

  test(`${format}: picked entries into another mailbox only after a confirmation; only their notebooks and lists, no shares`, async () => {
    const { confirmTarget: _c, ...asked } = into;
    const picked = { kind: 'notes', paths: [name('notes', 'n1')] };
    assert.deepEqual(await refused({ ...asked, ...picked }), [409, 'RESTORE_TARGET_MISMATCH']);
    assert.equal(of(t.note, o).length, 0);
    const n = await restore({ ...into, ...picked });
    assert.deepEqual([n.answer.kind, n.answer.count, n.answer.targetFolder, n.job['status'], n.job['messageCount']], ['notes', 1, null, 'COMPLETED', null]);
    assert.deepEqual([n.meta['notesImported'], n.meta['notesFailed'], (n.meta['source'] as Row)['itemKind']], [1, 0, 'notes']);
    const [note] = of(t.note, o);
    assert.deepEqual([note!['subject'], note!['body'], (note!['createdAt'] as Date).toISOString()], ['Plan', 'secret text', day(1).toISOString()]);
    assert.deepEqual(of(t.notebook, o).map((b) => b['name']).sort(), ['Arbeit', 'Notizen', 'Projekt']);
    assert.equal(t.notebook.rows.find((b) => b['id'] === note!['notebookId'])!['name'], 'Projekt');

    const k = await restore({ ...into, kind: 'tasks', paths: [name('tasks', 't1'), name('tasks', 't2')] });
    assert.deepEqual([k.meta['tasksImported'], k.meta['tasksFailed']], [2, 0]);
    const tasks = of(t.task, o);
    assert.equal(tasks.find((x) => x['subject'] === 'Notizen schreiben')!['parentId'], tasks.find((x) => x['subject'] === 'Freigabe')!['id']);
    assert.deepEqual(of(t.taskList, o).map((l) => l['name']).sort(), ['Aufgaben', 'Release']);
    assert.deepEqual(of(t.taskAttachment, o).map((a) => a['sha256']), [fileSha]);
    assert.ok(![...t.notebookShare.rows, ...t.taskListShare.rows].some((s) => s['ownerId'] === o), 'nobody gets access to the other mailbox');

    const c = await restore({ ...into, kind: 'contacts', paths: [name('contacts', 'c1')] });
    assert.deepEqual([c.meta['contactsImported'], of(t.contact, o).length], [1, 1]);
  });

  test(`${format}: all of a kind; what is there already is skipped and counted, a malformed entry as failed`, async () => {
    db.users.find((x) => x['id'] === o)!['quotaBytes'] = 1n; // the quota counts messages only
    const c = await restore({ ...into, kind: 'contacts', all: true });
    assert.deepEqual(['contactsImported', 'contactsDuplicates', 'contactGroupsImported', 'addressBookFailed'].map((x) => c.meta[x]), [1, 1, 1, 1]);
    assert.deepEqual([c.job['status'], runResult(c.job as never)], ['COMPLETED', 'partial'], 'the run list shows that something is missing');
    const n = await restore({ ...into, kind: 'notes', all: true });
    assert.deepEqual([n.meta['notesImported'], n.meta['notesDuplicates'], n.meta['notesFailed']], [2, 1, 0]);
    assert.ok(of(t.note, o).find((x) => x['subject'] === 'Alt')!['deletedAt'], 'a note from the trash goes to the trash');
    const k = await restore({ ...into, kind: 'tasks', all: true });
    assert.deepEqual([k.meta['tasksImported'], k.meta['tasksDuplicates'], k.meta['tasksFailed']], [1, 2, 1]);
    const before = [t.contact, t.contactGroup, t.note, t.task].map((x) => of(x, o).length);
    for (const kind of ['contacts', 'notes', 'tasks']) await restore({ ...into, kind, all: true });
    assert.deepEqual([t.contact, t.contactGroup, t.note, t.task].map((x) => of(x, o).length), before, 'a second restore adds nothing');
    const bad = await restore({ ...into, kind: 'tasks', paths: [name('tasks', 't4')] });
    assert.deepEqual([bad.job['status'], bad.job['errorMsg']], ['FAILED', 'Kein Eintrag wiederhergestellt (1 fehlgeschlagen)']);
  });

  test(`${format}: back into the original mailbox; nothing there is changed`, async () => {
    // an edited contact with the same UID stays as it is
    const edited = t.contact.rows.find((x) => x['id'] === `${u}-c1`)!;
    edited['vcardData'] = card('card-a', 'Erika Neu');
    const c = await restore({ job, kind: 'contacts', paths: [name('contacts', 'c1')], target: 'original' });
    assert.deepEqual([c.meta['contactsImported'], c.meta['contactsDuplicates'], edited['vcardData']], [0, 1, card('card-a', 'Erika Neu')]);
    // a note in the trash does not keep the backed-up one out, and stays there
    const n2 = t.note.rows.find((x) => x['id'] === `${u}-n2`)!;
    n2['deletedAt'] = day(9);
    const again = { job, kind: 'notes', paths: [name('notes', 'n2')], target: 'original' };
    assert.equal((await restore(again)).meta['notesImported'], 1);
    assert.equal((await restore(again)).meta['notesDuplicates'], 1);
    assert.deepEqual(n2['deletedAt'], day(9));
    // a picked subtask returns below its parent, which is still there and was not picked
    drop(t.task, (x) => x['id'] === `${u}-t2`);
    await restore({ job, kind: 'tasks', paths: [name('tasks', 't2')], target: 'original' });
    assert.equal(of(t.task, u).find((x) => x['subject'] === 'Notizen schreiben')!['parentId'], `${u}-t1`);
    // a deleted notebook comes back with the people it was shared with
    drop(t.notebook, (x) => x['id'] === `${u}-np`);
    drop(t.note, (x) => x['id'] === `${u}-n1`);
    await restore({ job, kind: 'notes', paths: [name('notes', 'n1')], target: 'original' });
    const book = of(t.notebook, u).find((x) => x['name'] === 'Projekt')!;
    assert.ok(t.notebookShare.rows.some((s) => s['notebookId'] === book['id'] && s['granteeId'] === 'carol'));
    // a subtask without its parent is kept as a task of its list
    drop(t.task, (x) => x['userId'] === u);
    await restore({ job, kind: 'tasks', paths: [name('tasks', 't2')], target: 'original' });
    const [alone] = of(t.task, u);
    assert.deepEqual([alone!['parentId'], alone!['listId']], [null, `${u}-lp`]);
  });

  test(`${format}: refused selections and targets`, async () => {
    const all = { job, kind: 'contacts', all: true };
    assert.deepEqual(await refused({ ...into, kind: 'contacts', paths: [name('notes', 'n1')] }), [400, 'ITEMS_NOT_FOUND'], 'an entry of another kind');
    assert.deepEqual(await refused({ ...into, kind: 'notes', paths: ['notes/notebooks.json'] }), [400, 'ITEMS_NOT_FOUND']);
    assert.deepEqual(await refused({ ...all, target: 'mailbox', mailboxId: 'mb-team' }), [409, 'TARGET_NOT_PERSONAL']);
    for (const body of [{ ...all, target: 'restore-folder' }, { ...all, kind: 'calendar', target: 'original' }, { job, kind: 'notes', folder: 0, target: 'original' }]) {
      assert.equal((await refused(body))[0], 400, JSON.stringify(body));
    }
    assert.equal((await call('/archives/download-items', all)).status, 400, 'never the messages instead');
    for (const q of ['kind=x', 'kind=notes&folder=0', 'kind=notes&from=2026-01-01']) assert.equal((await call(`/archives/browse/messages?job=${job}&${q}`)).status, 400, q);
  });

  test(`${format}: more data than the limit is refused before anything is written`, async () => {
    const max = pimLimits.maxBytes;
    pimLimits.maxBytes = 100;
    try {
      assert.deepEqual(await refused({ job, kind: 'tasks', all: true, target: 'original' }), [413, 'ITEM_LIST_TOO_LARGE']);
    } finally {
      pimLimits.maxBytes = max;
    }
  });
}

test('storage that fails while a list or restore reads: an error, never a shorter list or a note in the wrong notebook', async () => {
  for (const format of ['zip', 'snapshot'] as const) {
    addOwner(`flaky${format}`);
    addMailbox(`empty${format}`);
    const run = await runSingleMailboxBackup({ userId: `flaky${format}`, format });
    await run.done;
    const url = `/archives/browse/messages?job=${run.jobId}&kind=notes`;
    assert.equal((await call(`/archives/browse/folders?job=${run.jobId}`)).status, 200);
    /** Repeats the call with the first, second, … download refused until none is; answers how many it needs. */
    const eachRefused = async (go: () => Promise<void>, ok: () => Promise<boolean>): Promise<number> => {
      for (let n = 1; n < 30; n++) {
        let seen = 0;
        let key = '';
        // only the archive that is read: the check of the store runs in the background
        s3Get.hook = (k) => { if (!k.includes(format === 'zip' ? '/flakyzip/' : '.pim') || ++seen !== n) return undefined; key = k; return 403; };
        try { await go(); } finally { s3Get.hook = null; }
        if (seen < n) { assert.ok(await ok()); return n - 1; }
        assert.ok(!await ok(), `download ${n} refused: ${key}`);
      }
      throw new Error('never succeeded');
    };
    let last: Awaited<ReturnType<typeof call>>;
    const reads = await eachRefused(async () => { last = await call(url); }, async () => last.status === 200);
    assert.ok(reads >= 1, format);
    assert.deepEqual([last!.body.total, last!.body.skipped, last!.body.items[2].detail], [3, 0, 'Projekt']);
  }
  // the restore: whatever is refused, a note is never put into another notebook
  const job = jobs.rows.find((j) => j['userId'] === 'flakyzip' && j['scope'] === 'user')!['id'] as string;
  for (let n = 1; ; n++) {
    let seen = 0;
    s3Get.hook = (k) => (k.includes('/flakyzip/') && ++seen === n ? 403 : undefined);
    const r = await call('/restore-items', { job, kind: 'notes', paths: ['notes/flakyzip-n1.json'], target: 'mailbox', mailboxId: 'mb-emptyzip', confirmTarget: 'emptyzip@x.test' });
    if (r.status === 202) { const row = jobRow(r.body.jobId); while (row['status'] === 'RUNNING') await new Promise((x) => setTimeout(x, 10)); await new Promise((x) => setTimeout(x, 20)); }
    s3Get.hook = null;
    const [note] = of(t.note, 'emptyzip');
    if (note) { assert.equal(t.notebook.rows.find((b) => b['id'] === note['notebookId'])!['name'], 'Projekt'); break; }
    assert.ok(n < 30);
  }
  // tasks, every single read refused in turn (the read-ahead of the storage hides most of them): what is missing
  // is counted, and a subtask is below its parent or not there, because the next try would skip it
  const content: Record<string, unknown> = {
    'tasks/lists.json': [], 'tasks/p.json': { id: 'p', uid: 'p', subject: 'Parent' }, 'tasks/s.json': { id: 's', uid: 's', subject: 'Sub', parentId: 'p' },
  };
  const mine = (): Row[] => of(t.task, 'emptyzip');
  for (const only of [null, new Set(['tasks/s.json'])]) {
    for (let n = 1; ; n++) {
      drop(t.task, (x) => x['userId'] === 'emptyzip' && (!only || x['subject'] === 'Sub'));
      let seen = 0;
      const counts = emptyTasksCounts();
      const zip = {
        entries: Object.keys(content).map((name) => ({ name })), close: async () => undefined,
        read: async (e: { name: string }) => { if (++seen === n) throw new SourceReadError('refused'); return Buffer.from(JSON.stringify(content[e.name])); },
      };
      const aborted = await restoreTasks(zip as never, 'emptyzip', counts, 1000, undefined, undefined, { only, shares: false }).then(() => false, () => true);
      const [parent, sub] = ['Parent', 'Sub'].map((x) => mine().find((r) => r['subject'] === x));
      if (sub) assert.equal(sub['parentId'], parent?.['id'] ?? 'its parent', `read ${n}`);
      assert.ok(aborted || counts.tasksFailed === 2 - mine().length, `read ${n}: ${counts.tasksFailed} counted, ${2 - mine().length} missing`);
      if (seen < n) { assert.equal(mine().length, 2); break; }
      assert.ok(n < 30);
    }
  }
});

test('one backup part in memory at a time: another request waits, then gets "busy"; the manifest counts towards the limit', async () => {
  const run = await runSingleMailboxBackup({ userId: 'ownsnapshot', format: 'snapshot' });
  await run.done;
  const { job } = backups[0]!;
  const pim = [...s3Objects.keys()].filter((k) => k.includes('/ownsnapshot/') && k.endsWith('.pim.zip.enc')).sort().at(-1)!;
  const [{ maxBytes, waitMs }, all] = [{ ...pimLimits }, { job, kind: 'contacts', all: true, target: 'mailbox', mailboxId: 'mb-otherzip', confirmTarget: 'otherzip@x.test' }];
  let go!: () => void;
  s3Hold.set(pim, new Promise((r) => { go = r; }));
  try {
    const first = list(run.jobId, 'notes');
    await new Promise((r) => setTimeout(r, 100));
    pimLimits.waitMs = 30;
    assert.deepEqual(await refused(all), [409, 'RESTORE_BUSY']);
    pimLimits.waitMs = 10_000;
    const second = restore(all);
    await new Promise((r) => setTimeout(r, 50));
    go();
    assert.equal((await first).total > 0, true);
    assert.equal((await second).job['status'], 'COMPLETED');

    pimLimits.maxBytes = (await list(job, 'contacts')).totalBytes + 50; // enough for the cards alone
    assert.deepEqual(await refused(all), [413, 'ITEM_LIST_TOO_LARGE']);
  } finally {
    go();
    s3Hold.delete(pim);
    Object.assign(pimLimits, { maxBytes, waitMs });
  }
});

test('mailbox without contacts: an empty list; a ZIP with broken entries: the readable ones; a damaged part: an error', async () => {
  const run = await runSingleMailboxBackup({ userId: 'carol', format: 'snapshot' });
  await run.done;
  assert.deepEqual([(await list(run.jobId, 'contacts')).total, await refused({ job: run.jobId, kind: 'contacts', all: true, target: 'original' })], [0, [400, 'ITEMS_NOT_FOUND']]);

  const zip = archiver('zip');
  const chunks: Buffer[] = [];
  zip.on('data', (c: Buffer) => chunks.push(c));
  for (const [name, data] of Object.entries({
    'notes/notebooks.json': '{', 'notes/a.json': '{', 'notes/b.json': 'null', 'notes/c.json': JSON.stringify({ subject: 'Gut', body: 'x', notebookId: 'weg' }),
    'tasks/x.json': '[]', 'contacts/two.vcf': card('1', 'A') + card('2', 'B'),
  })) zip.append(data, { name });
  await zip.finalize();
  const path = join(dir, 'broken.zip');
  writeFileSync(path, Buffer.concat(chunks));
  const { key } = await uploadToS3(path, 'mailbox/carol/1700000000009.zip', 'application/zip');
  jobs.add({ id: 'broken', userId: 'carol', downloadUrl: key, createdAt: day(3) });
  assert.equal((await call('/archives/browse/messages?job=broken&kind=notes')).status, 202, 'the index of an old archive is built first');
  await indexJobDone(key);
  const notes = await list('broken', 'notes');
  assert.deepEqual([titles(notes), notes.skipped], [['Gut'], 2]);
  assert.deepEqual([(await list('broken', 'tasks')).skipped, (await list('broken', 'contacts')).skipped], [1, 1]);
  const r = await restore({ job: 'broken', kind: 'notes', all: true, target: 'original' });
  assert.deepEqual([r.job['status'], r.meta['notesImported'], r.meta['notesFailed']], ['COMPLETED', 1, 3]);

  const pim = [...s3Objects.keys()].find((k) => k.includes('/ownsnapshot/') && k.includes('pim'))!;
  const good = s3Objects.get(pim)!;
  s3Objects.set(pim, s3Objects.get(key)!); // decrypts, but is another file
  try {
    const job = jobs.rows.find((j) => j['userId'] === 'ownsnapshot' && j['scope'] === 'user')!['id'] as string;
    assert.deepEqual(await refused({ job, kind: 'notes', all: true, target: 'original' }), [422, 'ITEM_LIST_UNREADABLE']);
  } finally {
    s3Objects.set(pim, good);
  }
});
