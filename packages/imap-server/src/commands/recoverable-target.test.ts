/**
 * Quota and retention skip "Recoverable Items…" folders: COPY, MOVE and APPEND
 * into such a folder are refused with NO [CANNOT]; nothing is written.
 * Run: node --import tsx --test src/commands/recoverable-target.test.ts (in packages/imap-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
process.env['LOG_LEVEL'] ??= 'error';

const folders = [
  { id: 'f1', name: 'INBOX', mailboxId: 'mb1', parentId: null },
  { id: 'rd', name: 'Recoverable Items/Deletions', mailboxId: 'mb1', parentId: null },
];
const writes: string[] = [];
const msg = { id: 'm1', uid: 1, modSeq: 1n, flags: [], rawSize: 10, storagePath: 'raw/x', createdBy: null, date: new Date(0), createdAt: new Date(0) };
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  $transaction: async () => { writes.push('transaction'); return { mapping: [] }; },
  folder: {
    findFirst: async (a: { where: { name?: string } }) => {
      const f = folders.find((x) => x.name === a.where.name);
      return f ? { ...f, mailbox: { id: 'mb1', uidValidity: 1 } } : null;
    },
    findMany: async () => folders,
  },
  message: { findMany: async () => [msg], count: async () => 1 },
};

const { createSession } = await import('../session/state.js');
const { createView } = await import('../session/view.js');
const { handleCopy, handleMove, appendTargetCheck } = await import('./index.js');

function session(): { s: ReturnType<typeof createSession>; out: () => string } {
  let out = '';
  const s = createSession({ write: (x: string) => { out += x; return true; } } as never, true);
  s.state = 'SELECTED';
  s.mailboxId = 'mb1';
  s.userId = 'u1';
  s.selected = createView({ id: 'f1', name: 'INBOX', uidValidity: 1 }, [msg] as never, false);
  return { s, out: () => out };
}

test('COPY / UID MOVE into "Recoverable Items…" → NO [CANNOT], nothing written', async () => {
  for (const [run, byUid] of [[handleCopy, false], [handleMove, true]] as const) {
    const { s, out } = session();
    await run(s, 'A1', ['1', 'Recoverable Items/Deletions'], byUid);
    assert.match(out(), /^A1 NO \[CANNOT\] Messages cannot be moved/m);
  }
  assert.deepEqual(writes, []);
});

test('APPEND into "Recoverable Items…" is refused before the literal is read', async () => {
  const { s } = session();
  assert.match(String(await appendTargetCheck(s, 'Recoverable Items/Deletions')), /^\[CANNOT\]/);
  assert.equal(await appendTargetCheck(s, 'INBOX'), null);
});
