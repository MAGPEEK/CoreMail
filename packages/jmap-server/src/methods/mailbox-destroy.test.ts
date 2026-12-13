/**
 * 10.9.6: Mailbox/set destroy goes through storage deleteFolderMovingMail — the
 * mail of a destroyed mailbox ends up in Trash (never cascaded away), and
 * mailboxHasEmail counts only live email (tombstones do not block the destroy).
 * In-memory Prisma fake from storage; folder.delete cascades like the real schema.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

type Row = Record<string, unknown>;
const { emptyDb, createFake } = await import('../../../storage/src/test-support/mailbox-fake.js');
const db = emptyDb();
const fake = createFake(db) as Record<string, Record<string, (...a: never[]) => unknown>>;
fake['$queryRaw'] = (async () => []) as never;
const folderFindFirst = fake['folder']!['findFirst']!;
fake['folder']!['findFirst'] = (async (a: { where: Row; select?: Row }) => {
  const sel = (a.select?.['_count'] as { select: { messages: true | { where: Row } } } | undefined)?.select;
  if (!sel) return folderFindFirst(a as never);
  const f = db.folders.find((x) => x['id'] === a.where['id'] && x['mailboxId'] === a.where['mailboxId']);
  if (!f) return null;
  const liveOnly = sel.messages !== true && sel.messages.where['deletedAt'] === null;
  const msgs = db.messages.filter((m) => m['folderId'] === f['id'] && (!liveOnly || m['deletedAt'] === null));
  return { ...f, _count: { children: db.folders.filter((x) => x['parentId'] === f['id']).length, messages: msgs.length } };
}) as never;
fake['folder']!['delete'] = (async ({ where }: { where: { id: string } }) => {
  db.folders = db.folders.filter((f) => f['id'] !== where.id);
  db.messages = db.messages.filter((m) => m['folderId'] !== where.id); // onDelete: Cascade
  return {};
}) as never;
(globalThis as Record<string, unknown>)['__prisma'] = fake;

const { parseRequest, processRequest } = await import('../dispatcher.js');
const { CAP_CORE, CAP_MAIL } = await import('../capabilities.js');
await import('./mailbox.js');
import type { AccountContext, JmapUser } from '../types.js';

const user: JmapUser = { userId: 'u1', email: 'a@ex.com', displayName: 'A', domainId: 'd', role: 'USER' };
const account: AccountContext = {
  accountId: 'u1', mailboxId: 'mb1', ownerUserId: 'u1', sharedMailboxId: null, name: 'a@ex.com', email: 'a@ex.com',
  readOnly: false, isPersonal: true, maySend: true,
};
const folder = (id: string, name: string): Row => ({
  id, mailboxId: 'mb1', name, displayName: name, parentId: null, sortOrder: 0, totalCount: 0, unreadCount: 0, subscribed: true, createdAt: new Date(0),
});

function reset(): void {
  db.mailboxes.splice(0, db.mailboxes.length, { id: 'mb1', uidNext: 10, highestModSeq: 5n });
  db.folders = [folder('f-trash', 'Trash'), folder('f-work', 'Work')];
  db.messages = [];
}

async function destroy(args: Row): Promise<Row> {
  const res = await processRequest(
    parseRequest({ using: [CAP_CORE, CAP_MAIL], methodCalls: [['Mailbox/set', { accountId: 'u1', destroy: ['f-work'], ...args }, 'c0']] }),
    user, new Map([['u1', account]]), 's',
  );
  return res.methodResponses[0]![1] as Row;
}

test('Mailbox/set destroy with onDestroyRemoveEmails moves the mail (live and tombstones) to Trash', async () => {
  reset();
  db.messages.push(
    { id: 'm1', folderId: 'f-work', uid: 1, modSeq: 2n, flags: [], deletedAt: null },
    { id: 'm2', folderId: 'f-work', uid: 2, modSeq: 3n, flags: [], deletedAt: new Date() },
  );
  const out = await destroy({ onDestroyRemoveEmails: true });
  assert.deepEqual(out['destroyed'], ['f-work'], JSON.stringify(out));
  assert.equal(db.folders.some((f) => f['id'] === 'f-work'), false);
  assert.deepEqual(db.messages.map((m) => [m['id'], m['folderId']]).sort(), [['m1', 'f-trash'], ['m2', 'f-trash']]);
});

test('Mailbox/set destroy: mailboxHasEmail counts live email only', async () => {
  reset();
  db.messages.push({ id: 'm1', folderId: 'f-work', uid: 1, modSeq: 2n, flags: [], deletedAt: null });
  const blocked = await destroy({});
  assert.equal((blocked['notDestroyed'] as Record<string, Row>)['f-work']?.['type'], 'mailboxHasEmail');
  db.messages[0]!['deletedAt'] = new Date();
  const out = await destroy({});
  assert.deepEqual(out['destroyed'], ['f-work'], JSON.stringify(out));
  assert.equal(db.messages[0]!['folderId'], 'f-trash', 'the tombstone stays recoverable in Trash');
});
