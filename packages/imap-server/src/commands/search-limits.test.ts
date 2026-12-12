/**
 * SEARCH resource bounds: NO [LIMIT] above IMAP_SORT_MAX_MESSAGES (like SORT),
 * rows read in batches with only the columns the criteria need, bodies only for
 * BODY/TEXT, large sequence sets parsed once.
 * Run: node --import tsx --test src/commands/search-limits.test.ts (in packages/imap-server)
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
process.env['LOG_LEVEL'] ??= 'error';

const COUNT = 1200;
const messages = Array.from({ length: COUNT }, (_, i) => ({
  id: `m${i + 1}`, uid: i + 1, modSeq: 1n, flags: [] as string[], subject: i % 2 ? 'odd' : 'even',
  fromAddr: 'a@x', fromName: '', toAddrs: [], ccAddrs: [], bccAddrs: [], replyTo: null, messageId: null,
  inReplyTo: null, date: new Date(0), createdAt: new Date(0), rawSize: 10,
  bodyText: i === 700 ? 'needle' : 'hay', bodyHtml: '',
}));

interface FindArgs { where: { uid?: { gt: number } }; select?: Record<string, true>; take?: number }
const calls: Array<FindArgs & { returned: number }> = [];
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  folder: { findFirst: async () => null },
  message: {
    count: async () => COUNT,
    findMany: async (args: FindArgs) => {
      const rows = messages.filter((m) => m.uid > (args.where.uid?.gt ?? 0)).slice(0, args.take ?? Infinity)
        .map((m) => (args.select ? Object.fromEntries(Object.keys(args.select).map((k) => [k, m[k as keyof typeof m]])) : m));
      calls.push({ ...args, returned: rows.length });
      return rows;
    },
  },
};

const { tokenize } = await import('../server/tokenizer.js');
const { createSession } = await import('../session/state.js');
const { createView } = await import('../session/view.js');
const { setMaxSortMessages } = await import('../server/limits.js');
const { handleSearch } = await import('./index.js');

async function search(program: string): Promise<{ out: string; searchCalls: typeof calls }> {
  let out = '';
  const session = createSession({ write: (s: string) => { out += s; return true; } } as never, true);
  session.state = 'SELECTED';
  session.selected = createView({ id: 'f1', name: 'INBOX', uidValidity: 1 }, messages, false);
  calls.length = 0;
  await handleSearch(session, 'A1', tokenize([`A1 SEARCH ${program}`]).slice(2), true);
  return { out, searchCalls: calls.filter((c) => c.take !== undefined) };
}

test('content SEARCH (BODY/TEXT/HEADER) above IMAP_SORT_MAX_MESSAGES is refused with NO [LIMIT] without reading messages', async (t: TestContext) => {
  setMaxSortMessages(COUNT - 1);
  t.after(() => setMaxSortMessages(100_000));
  for (const program of ['TEXT needle', 'BODY needle', 'HEADER X-Spam yes']) {
    const { out, searchCalls } = await search(program);
    assert.match(out, /^A1 NO \[LIMIT\] UID SEARCH is limited/m, program);
    assert.equal(searchCalls.length, 0, program);
  }
});

test('flag/date/address SEARCH on a large view is not refused (client sync of archive folders)', async (t: TestContext) => {
  setMaxSortMessages(COUNT - 1);
  t.after(() => setMaxSortMessages(100_000));
  for (const program of ['ALL', '1:* NOT DELETED', 'UNSEEN', 'SUBJECT odd']) {
    const { out } = await search(program);
    assert.doesNotMatch(out, /NO \[LIMIT\]/, program);
    assert.match(out, /^A1 OK/m, program);
  }
});

test('BODY search reads bodies in batches of at most 500 rows', async () => {
  const { out, searchCalls } = await search('BODY needle');
  assert.match(out, /^\* SEARCH 701\r$/m);
  assert.match(out, /^A1 OK/m);
  assert.deepEqual(searchCalls.map((c) => c.returned), [500, 500, 200]);
  assert.ok(searchCalls.every((c) => c.take === 500 && c.select?.['bodyText']));
});

test('only the columns the criteria need are selected (no bodies for SUBJECT)', async () => {
  const { out, searchCalls } = await search('SUBJECT odd');
  assert.match(out, /^\* SEARCH 2 4 6 /m);
  assert.deepEqual(Object.keys(searchCalls[0]!.select!).sort(), ['flags', 'id', 'modSeq', 'subject', 'uid']);
});

test('a UID set of 50 000 parts is evaluated correctly', async () => {
  const set = Array.from({ length: 50_000 }, (_, i) => `${2 * i + 1}`).join(',');
  const started = Date.now();
  const { out } = await search(`UID ${set}`);
  const hits = /^\* SEARCH (.*)\r$/m.exec(out)![1]!.split(' ').map(Number);
  assert.equal(hits.length, COUNT / 2);
  assert.ok(hits.every((uid) => uid % 2 === 1));
  assert.ok(Date.now() - started < 5_000, 'set parsed once, not per message');
});
