/**
 * Email/set update: the keyword patch is applied to the flags re-read under the mailbox
 * lock (modifyFlags), so a flag another client (IMAP STORE) set after Email/set read the
 * message is kept. Prisma is replaced through the globalThis.__prisma seam.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

type Row = Record<string, unknown>;
const msg: Row = { id: 'e1', folderId: 'inbox', flags: ['\\Seen'], modSeq: 3n, flagStatus: 'none', deletedAt: null };
let race: (() => void) | null = null;
const db: Row = {
  $on: () => undefined,
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  mailbox: {
    update: async () => ({ uidNext: 10, highestModSeq: 4n }),
    updateMany: async () => ({ count: 0 }),
  },
  folder: {
    findFirst: async (a: { where: Row }) => (a.where['id'] === 'inbox' ? { id: 'inbox' } : null),
    update: async () => ({}),
  },
  message: {
    // Email/set reads the message, then another client changes its flags
    findFirst: async () => { const r = { ...msg, flags: [...(msg['flags'] as string[])] }; race?.(); return r; },
    findMany: async () => [{ ...msg, flags: [...(msg['flags'] as string[])] }],
    aggregate: async () => ({ _max: { modSeq: 3n, uid: 1 } }),
    update: async (a: { data: Row }) => Object.assign(msg, a.data),
  },
};
(globalThis as Row)['__prisma'] = db;

const { runEmailSet } = await import('./email.js');
type AccountContext = import('../types.js').AccountContext;

test('Email/set keywords/$flagged keeps a \\Answered set by IMAP after the read', async () => {
  race = () => { msg['flags'] = ['\\Seen', '\\Answered']; };
  const acc = { accountId: 'u1', mailboxId: 'mb1' } as AccountContext;
  const r = await runEmailSet(acc, { resolveId: (i: string) => i, createdIds: new Map() }, {}, { e1: { 'keywords/$flagged': true } }, []);
  assert.deepEqual(r.notUpdated, {});
  assert.deepEqual([...(msg['flags'] as string[])].sort(), ['\\Answered', '\\Flagged', '\\Seen']);
});
