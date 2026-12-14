/**
 * 10.9.6: "empty folder" moves/expunges in batches of EMPTY_FOLDER_BATCH (one
 * short transaction each — a single one hit the 5 s interactive timeout) and
 * recounts the folder counters at the end instead of resetting them to 0.
 * Prisma faked via globalThis.__prisma (message store runs for real).
 * Run: node --import tsx --test --test-force-exit src/lib/empty-folder.test.ts
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();

type Row = Record<string, unknown>;
let messages: Row[] = [];
const folders: Record<string, Row> = {};
let mbx = { uidNext: 1, highestModSeq: 0n };
let transactions = 0;
let onTransaction: (() => void) | null = null;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, c]) => {
    if (k === 'NOT') return !matches(row, c as Row);
    if (c && typeof c === 'object') {
      if ('in' in c) return (c as { in: unknown[] }).in.includes(row[k]);
      if ('has' in c) return (row[k] as string[]).includes((c as { has: string }).has);
      return true;
    }
    return (row[k] ?? null) === c;
  });
}

installFakePrisma({
  message: {
    findMany: (a) => messages.filter((m) => matches(m, (a as { where: Row }).where)).map((m) => ({ ...m })),
    updateMany: (a) => {
      const { where, data } = a as { where: Row; data: Row };
      const hit = messages.filter((m) => matches(m, where));
      for (const m of hit) Object.assign(m, data);
      return { count: hit.length };
    },
    count: (a) => messages.filter((m) => matches(m, (a as { where: Row }).where)).length,
    aggregate: () => ({ _max: { modSeq: null, uid: null } }),
  },
  mailbox: {
    update: (a) => {
      const d = (a as { data: { uidNext?: { increment: number } } }).data;
      mbx = { uidNext: mbx.uidNext + (d.uidNext?.increment ?? 0), highestModSeq: mbx.highestModSeq + 1n };
      return { ...mbx };
    },
  },
  folder: {
    update: (a) => { const { where, data } = a as { where: { id: string }; data: Row }; Object.assign(folders[where.id]!, data); return folders[where.id]; },
  },
});
// count the per-batch transactions (the fake runs them on the same client)
const client = (globalThis as Record<string, unknown>)['__prisma'] as Record<string, unknown>;
const tx = client['$transaction'] as (fn: unknown) => Promise<unknown>;
Object.defineProperty(globalThis, '__prisma', {
  configurable: true,
  value: new Proxy(client, {
    get: (t, p) => (p === '$transaction'
      ? (fn: unknown) => { transactions++; onTransaction?.(); return tx(fn); }
      : (t as Record<string | symbol, unknown>)[p]),
  }),
});

const { emptyFolder, EMPTY_FOLDER_BATCH } = await import('./empty-folder.js');

const N = EMPTY_FOLDER_BATCH * 2 + 100;
beforeEach(() => {
  messages = Array.from({ length: N }, (_, i) => ({
    id: `m${i}`, uid: i + 1, folderId: 'inbox', deletedAt: null, flags: i % 2 ? ['\\Seen'] : [], flagStatus: 0,
  }));
  folders['inbox'] = { totalCount: N, unreadCount: N / 2 };
  folders['trash'] = { totalCount: 0, unreadCount: 0 };
  mbx = { uidNext: N + 1, highestModSeq: 1n };
  transactions = 0;
  onTransaction = null;
});

test('move to Trash: batches of 500, every message moved, both folders recounted', async () => {
  const moved = await emptyFolder('mb1', 'inbox', { id: 'trash', mailboxId: 'mb1' });
  assert.equal(moved, N);
  assert.equal(transactions, 4, 'one transaction per batch of 500, plus the locked recount (10.10.3)');
  assert.equal(messages.filter((m) => m['folderId'] === 'trash').length, N);
  const counts = (f: Row) => ({ totalCount: f['totalCount'], unreadCount: f['unreadCount'] }); // 10.10.4: uidNext beside them
  assert.deepEqual(counts(folders['inbox']!), { totalCount: 0, unreadCount: 0 });
  assert.deepEqual(counts(folders['trash']!), { totalCount: N, unreadCount: N / 2 });
});

test('expunge (Trash/Junk): batches; a message arriving meanwhile stays and is counted', async () => {
  onTransaction = () => {
    if (transactions === 2) messages.push({ id: 'late', uid: N + 1, folderId: 'inbox', deletedAt: null, flags: [], flagStatus: 0 });
  };
  const n = await emptyFolder('mb1', 'inbox');
  assert.equal(n, N);
  assert.equal(transactions, 4); // 3 batches + the locked recount (10.10.3)
  assert.equal(messages.filter((m) => m['deletedAt'] === null).map((m) => m['id']).join(), 'late');
  assert.deepEqual(folders['inbox'], { totalCount: 1, unreadCount: 1 }, 'recounted, not reset to 0');
});
