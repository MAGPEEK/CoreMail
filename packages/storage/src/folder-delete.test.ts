/**
 * "Is this folder inside Trash?" — one rule for parentId links (webmail) and
 * name hierarchy (IMAP CREATE `Trash.Old` sets no parentId). Deleting a folder
 * inside Trash expunges its live mail first (recoverable) instead of moving it
 * back to live Trash.
 * Run: node --import tsx --test src/folder-delete.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isBelowByName, isInsideTrash, deleteFolderMovingMail, type FolderDeleteDb, type FolderDeleteMode,
} from './folder-delete.js';
import { resetMessageStoreCache } from './message-store.js';
import { emptyDb, createFake, type FakeDb } from './test-support/mailbox-fake.js';

type Folder = { id: string; mailboxId: string; name: string; parentId: string | null };
const folders: Folder[] = [
  { id: 'trash', mailboxId: 'mb', name: 'Trash', parentId: null },
  { id: 'old', mailboxId: 'mb', name: 'Trash.Old', parentId: null },
  { id: 'old-child', mailboxId: 'mb', name: 'Sub', parentId: 'old' },
  { id: 'linked', mailboxId: 'mb', name: 'Linked', parentId: 'trash' },
  { id: 'linked-deep', mailboxId: 'mb', name: 'Deep', parentId: 'linked' },
  { id: 'work', mailboxId: 'mb', name: 'Work', parentId: null },
  { id: 'work-child', mailboxId: 'mb', name: 'Work.Trash.Old', parentId: 'work' },
  { id: 'lookalike', mailboxId: 'mb', name: 'TrashCan', parentId: null },
  { id: 'loop-a', mailboxId: 'mb', name: 'A', parentId: 'loop-b' },
  { id: 'loop-b', mailboxId: 'mb', name: 'B', parentId: 'loop-a' },
];
const tx = {
  folder: {
    findFirst: async (a: { where: { id: string; mailboxId: string } }) =>
      folders.find((f) => f.id === a.where.id && f.mailboxId === a.where.mailboxId) ?? null,
  },
} as unknown as Parameters<typeof isInsideTrash>[0];
const trash = { id: 'trash', name: 'Trash' };
const inside = (id: string) => isInsideTrash(tx, 'mb', folders.find((f) => f.id === id)!, trash);

test('isBelowByName: only real inferiors of the name', () => {
  assert.equal(isBelowByName('Trash.Old', 'Trash'), true);
  assert.equal(isBelowByName('Trash.Old.2025', 'Trash'), true);
  assert.equal(isBelowByName('Trash', 'Trash'), false, 'Trash itself is not below Trash');
  assert.equal(isBelowByName('TrashCan', 'Trash'), false);
  assert.equal(isBelowByName('Work.Trash.Old', 'Trash'), false);
});

test('isInsideTrash: name-based and parent-based nesting are treated alike', async () => {
  assert.equal(await inside('old'), true, 'Trash.Old without parentId');
  assert.equal(await inside('old-child'), true, 'parentId → Trash.Old');
  assert.equal(await inside('linked'), true, 'parentId → Trash');
  assert.equal(await inside('linked-deep'), true, 'parentId chain → Trash');
  assert.equal(await inside('work'), false);
  assert.equal(await inside('work-child'), false);
  assert.equal(await inside('lookalike'), false);
  assert.equal(await inside('loop-a'), false, 'a parentId cycle terminates');
});

// ── 10.9.4: no lost APPEND — locks before the message read ──────────────────────
type Row = Record<string, unknown>;

/**
 * deleteFolderMovingMail against the in-memory fake. `folder.delete` cascades to the
 * messages like the real `onDelete: Cascade`, so a message the delete missed is gone.
 * `onFolderLock` runs when the folder rows are locked: a concurrent APPEND that
 * committed while the delete waited for that lock.
 */
async function runDelete(
  folderRows: Row[], mode: FolderDeleteMode, onFolderLock: (db: FakeDb) => void,
): Promise<{ db: FakeDb; log: string[]; raw: Array<{ sql: string; values: unknown[] }>; result: Awaited<ReturnType<typeof deleteFolderMovingMail>> }> {
  resetMessageStoreCache();
  const db = emptyDb();
  db.mailboxes.push({ id: 'mb', uidNext: 10, highestModSeq: 5n });
  db.folders.push(...folderRows);
  const fake = createFake(db) as Record<string, Record<string, (...a: never[]) => unknown>>;
  const log: string[] = [];
  const raw: Array<{ sql: string; values: unknown[] }> = [];
  fake['$queryRaw'] = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    raw.push({ sql, values });
    log.push(sql.includes('"folders"') ? 'lock:folders' : 'lock:mailbox');
    if (sql.includes('"folders"')) onFolderLock(db);
    return [];
  }) as unknown as Record<string, (...a: never[]) => unknown>;
  const findMany = fake['message']!['findMany']!;
  fake['message']!['findMany'] = ((args: never) => { log.push('message.findMany'); return findMany(args); }) as never;
  fake['folder']!['delete'] = (async ({ where }: { where: { id: string } }) => {
    db.folders = db.folders.filter((f) => f['id'] !== where.id);
    db.messages = db.messages.filter((m) => m['folderId'] !== where.id); // onDelete: Cascade
    return {};
  }) as never;
  const result = await deleteFolderMovingMail(fake as unknown as FolderDeleteDb, { id: 'work', mailboxId: 'mb' }, mode);
  return { db, log, raw, result };
}

const appendInto = (folderId: string) => (db: FakeDb): void => {
  db.messages.push({ id: `new-${folderId}`, folderId, uid: 9, modSeq: 5n, flags: [], deletedAt: null });
};

test('10.9.4 folder delete: mailbox and folder rows are locked before any message is read', async () => {
  const { log, raw } = await runDelete([
    { id: 'trash', mailboxId: 'mb', name: 'Trash', parentId: null },
    { id: 'work', mailboxId: 'mb', name: 'Work', parentId: null },
  ], 'reparent', () => undefined);
  assert.deepEqual(log.slice(0, 2), ['lock:mailbox', 'lock:folders']);
  assert.match(raw[0]!.sql, /FROM "mailboxes" WHERE "id" = \? FOR NO KEY UPDATE/);
  assert.deepEqual(raw[0]!.values, ['mb']);
  assert.match(raw[1]!.sql, /FROM "folders" WHERE "id" = ANY\(\?\) FOR UPDATE/);
  assert.deepEqual(raw[1]!.values, [['work']]);
});

test('10.9.4 folder delete: a message appended while the delete waited for the lock goes to Trash, not lost', async () => {
  const { db, result } = await runDelete([
    { id: 'trash', mailboxId: 'mb', name: 'Trash', parentId: null },
    { id: 'work', mailboxId: 'mb', name: 'Work', parentId: null },
  ], 'reparent', appendInto('work'));
  assert.equal(result.ok, true);
  assert.equal(result.moved, 1);
  assert.equal(result.live, 1);
  const m = db.messages.find((x) => x['id'] === 'new-work');
  assert.ok(m, 'the appended message survived the folder delete');
  assert.equal(m['folderId'], 'trash');
  assert.equal(m['deletedAt'], null);
  assert.equal(db.folders.some((f) => f['id'] === 'work'), false);
});

test('10.9.4 folder delete (recursive): all subtree folders are locked; a message appended to a subfolder is kept', async () => {
  const { db, raw, result } = await runDelete([
    { id: 'trash', mailboxId: 'mb', name: 'Trash', parentId: null },
    { id: 'work', mailboxId: 'mb', name: 'Work', parentId: null },
    { id: 'work-sub', mailboxId: 'mb', name: 'Sub', parentId: 'work' },
  ], 'recursive', appendInto('work-sub'));
  assert.deepEqual(raw[1]!.values, [['work', 'work-sub']]);
  assert.equal(result.ok, true);
  assert.equal(result.folders, 2);
  assert.equal(db.messages.find((x) => x['id'] === 'new-work-sub')?.['folderId'], 'trash');
});

test('10.9.4 folder delete: without Trash a folder that got a message meanwhile is left unchanged', async () => {
  const { db, result } = await runDelete([
    { id: 'work', mailboxId: 'mb', name: 'Work', parentId: null },
  ], 'reparent', appendInto('work'));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-trash');
  assert.equal(db.folders.some((f) => f['id'] === 'work'), true);
  assert.equal(db.messages.find((x) => x['id'] === 'new-work')?.['folderId'], 'work');
});
