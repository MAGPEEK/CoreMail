/**
 * 10.15.1: Email/set move and destroy re-check the row in the write itself. When IMAP
 * moved or expunged the message after Email/set read it, JMAP must not move it again,
 * reset its deletedAt (retention window) or adjust the folder counters a second time:
 * the id is reported notFound. Prisma is replaced through the globalThis.__prisma seam.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

type Row = Record<string, unknown>;
let msg: Row;
let race: (() => void) | null;
let folderUpdates: string[];

/** Minimal where matcher for the fields the message store and email.ts use. */
function matches(row: Row, where: Row = {}): boolean {
  for (const [k, v] of Object.entries(where)) {
    if (k === 'folder') continue; // mailbox scope: one mailbox in this test
    if (k === 'NOT') { if (matches(row, v as Row)) return false; continue; }
    if (v && typeof v === 'object' && 'in' in (v as Row)) { if (!((v as Row)['in'] as unknown[]).includes(row[k])) return false; continue; }
    if (row[k] !== v) return false;
  }
  return true;
}
const copy = (): Row => ({ ...msg, flags: [...(msg['flags'] as string[])] });

const db: Row = {
  $on: () => undefined,
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  mailbox: {
    update: async () => ({ uidNext: 10, highestModSeq: 4n }),
    updateMany: async () => ({ count: 0 }),
  },
  folder: {
    findFirst: async (a: { where: Row }) => (['inbox', 'archive', 'trash'].includes(a.where['id'] as string) ? { id: a.where['id'], name: a.where['id'] } : null),
    findUnique: async () => ({ mailboxId: 'mb1' }),
    update: async (a: { where: Row; data: Row }) => { if ('totalCount' in a.data) folderUpdates.push(a.where['id'] as string); return {}; },
  },
  message: {
    // Email/set reads the message, then IMAP changes it before the write
    findFirst: async (a: { where: Row }) => { if (!matches(msg, a.where)) return null; const r = copy(); race?.(); race = null; return r; },
    findMany: async (a: { where: Row }) => (matches(msg, a.where) ? [copy()] : []),
    aggregate: async () => ({ _max: { modSeq: 3n, uid: 1 } }),
    update: async (a: { data: Row }) => Object.assign(msg, a.data),
    updateMany: async (a: { where: Row; data: Row }) => {
      if (!matches(msg, a.where)) return { count: 0 };
      Object.assign(msg, a.data);
      return { count: 1 };
    },
  },
};
(globalThis as Row)['__prisma'] = db;

const { runEmailSet } = await import('./email.js');
type AccountContext = import('../types.js').AccountContext;
const acc = { accountId: 'u1', mailboxId: 'mb1' } as AccountContext;
const ctx = { resolveId: (i: string) => i, createdIds: new Map<string, string>() };

beforeEach(() => {
  msg = { id: 'e1', folderId: 'inbox', uid: 1, flags: ['\\Seen'], modSeq: 3n, flagStatus: 'none', deletedAt: null };
  race = null;
  folderUpdates = [];
});

test('Email/set move of a message IMAP moved meanwhile: notFound, not moved again, counters untouched', async () => {
  race = () => { msg['folderId'] = 'trash'; };
  const r = await runEmailSet(acc, ctx, {}, { e1: { mailboxIds: { archive: true } } }, []);
  assert.equal((r.notUpdated['e1'] as Row | undefined)?.['type'], 'notFound');
  assert.equal(msg['folderId'], 'trash');
  assert.deepEqual(folderUpdates, []);
});

test('Email/set move of a message IMAP expunged meanwhile: notFound, stays a tombstone', async () => {
  const gone = new Date('2026-01-01T00:00:00Z');
  race = () => { msg['deletedAt'] = gone; };
  const r = await runEmailSet(acc, ctx, {}, { e1: { mailboxIds: { archive: true } } }, []);
  assert.equal((r.notUpdated['e1'] as Row | undefined)?.['type'], 'notFound');
  assert.equal(msg['folderId'], 'inbox');
  assert.deepEqual(folderUpdates, []);
});

test('Email/destroy of a message IMAP expunged meanwhile: notFound, deletedAt and counters untouched', async () => {
  const gone = new Date('2026-01-01T00:00:00Z');
  race = () => { msg['deletedAt'] = gone; };
  const r = await runEmailSet(acc, ctx, {}, {}, ['e1']);
  assert.deepEqual(r.destroyed, []);
  assert.equal((r.notDestroyed['e1'] as Row | undefined)?.['type'], 'notFound');
  assert.equal(msg['deletedAt'], gone);
  assert.deepEqual(folderUpdates, []);
});

test('Email/set move and destroy without a race still work', async () => {
  const r = await runEmailSet(acc, ctx, {}, { e1: { mailboxIds: { archive: true } } }, []);
  assert.deepEqual(r.notUpdated, {});
  assert.equal(msg['folderId'], 'archive');
  assert.deepEqual(folderUpdates, ['inbox', 'archive']);
  folderUpdates = [];
  const d = await runEmailSet(acc, ctx, {}, {}, ['e1']);
  assert.deepEqual(d.destroyed, ['e1']);
  assert.ok(msg['deletedAt'] instanceof Date);
  assert.deepEqual(folderUpdates, ['archive']);
});
