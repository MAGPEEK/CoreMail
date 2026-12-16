/**
 * 10.9.3: FETCH/STORE/COPY/MOVE/EXPUNGE rows are read without the body columns,
 * large UID sets as a UID range (never the whole folder), CHANGEDSINCE in the query.
 * Run: node --import tsx --test src/commands/fetch-load.test.ts (in packages/imap-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
process.env['LOG_LEVEL'] ??= 'error';

const COUNT = 1500;
const messages = Array.from({ length: COUNT }, (_, i) => ({
  id: `m${i + 1}`, uid: i + 1, modSeq: BigInt(i + 1), flags: [] as string[], subject: 's',
  fromAddr: 'a@x', fromName: '', toAddrs: [], ccAddrs: [], bccAddrs: [], replyTo: null, messageId: null,
  inReplyTo: null, date: new Date(0), createdAt: new Date(0), rawSize: 10, storagePath: 'raw/x', createdBy: null,
  bodyText: 'big body', bodyHtml: '<p>big body</p>',
}));

type UidFilter = { in?: number[]; gte?: number; lte?: number; gt?: number };
interface FindArgs { where: { uid?: UidFilter; modSeq?: { gt: bigint }; flags?: { has: string } }; select?: Record<string, unknown>; orderBy?: unknown }
const calls: FindArgs[] = [];
const matches = (u: number, f?: UidFilter): boolean => !f
  || ((f.in === undefined || f.in.includes(u)) && (f.gte === undefined || u >= f.gte)
    && (f.lte === undefined || u <= f.lte) && (f.gt === undefined || u > f.gt));
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  folder: { findFirst: async () => null },
  message: {
    count: async () => COUNT,
    findMany: async (args: FindArgs) => {
      calls.push(args);
      return messages.filter((m) => matches(m.uid, args.where.uid) && (!args.where.modSeq || m.modSeq > args.where.modSeq.gt)
        && (!args.where.flags || m.flags.includes(args.where.flags.has)))
        .map((m) => (args.select ? Object.fromEntries(Object.keys(args.select).filter((k) => k in m).map((k) => [k, m[k as keyof typeof m]])) : m));
    },
  },
};

const { createSession } = await import('../session/state.js');
const { createView } = await import('../session/view.js');
const { handleFetch } = await import('./index.js');

async function fetch(args: string[]): Promise<{ out: string; load: FindArgs }> {
  let out = '';
  const session = createSession({ write: (s: string) => { out += s; return true; } } as never, true);
  session.state = 'SELECTED';
  session.selected = createView({ id: 'f1', name: 'INBOX', uidValidity: 1 }, messages, false);
  calls.length = 0;
  await handleFetch(session, 'A1', args, true);
  const load = calls.find((c) => c.select && 'rawSize' in c.select);
  assert.ok(load, 'loadMessages query issued');
  return { out, load };
}

test('UID FETCH 1:* (FLAGS) (CHANGEDSINCE n) on a large folder: no bodies, UID range, modSeq in the query', async () => {
  const { out, load } = await fetch(['1:*', '(FLAGS)', '(CHANGEDSINCE 1490)']);
  assert.equal(load.select!['bodyText'], undefined);
  assert.equal(load.select!['bodyHtml'], undefined);
  assert.deepEqual(load.where.uid, { gte: 1, lte: COUNT });
  assert.deepEqual(load.where.modSeq, { gt: 1490n });
  assert.equal(out.match(/^\* \d+ FETCH /gm)?.length, 10);
  assert.match(out, /^A1 OK /m);
});

test('a small UID set keeps the IN list and only returns the wanted UIDs', async () => {
  const { out, load } = await fetch(['3,7', '(FLAGS)']);
  assert.deepEqual(load.where.uid, { in: [3, 7] });
  assert.equal(load.select!['bodyText'], undefined);
  assert.deepEqual(out.match(/UID \d+/g), ['UID 3', 'UID 7']);
});

test('a large non-contiguous UID set is filtered to the wanted UIDs after the range query', async () => {
  const uids = Array.from({ length: 1450 }, (_, i) => i + 1).filter((u) => u !== 2 && u !== 1000);
  const set = uids.join(',');
  const { out, load } = await fetch([set, '(FLAGS)']);
  assert.deepEqual(load.where.uid, { gte: 1, lte: 1450 });
  assert.equal(out.match(/^\* \d+ FETCH /gm)?.length, uids.length);
  assert.doesNotMatch(out, /UID (2|1000) /);
});

test('content FETCH of a legacy row (no stored raw object) still rebuilds it from the body columns', async () => {
  const legacy = messages[4]!;
  const saved = legacy.storagePath;
  (legacy as { storagePath: string | null }).storagePath = null;
  const prisma = (globalThis as unknown as { __prisma: { message: Record<string, unknown>; attachment?: unknown } }).__prisma;
  const bodyReads: unknown[] = [];
  prisma.message['findUnique'] = async (args: { where: { id: string } }) => {
    bodyReads.push(args);
    const m = messages.find((x) => x.id === args.where.id)!;
    return { bodyText: m.bodyText, bodyHtml: m.bodyHtml };
  };
  prisma.message['updateMany'] = async () => ({ count: 1 });
  prisma.attachment = { findMany: async () => [] };
  try {
    const { out, load } = await fetch(['5', '(BODY.PEEK[TEXT])']);
    assert.equal(load.select!['bodyText'], undefined);
    assert.equal(bodyReads.length, 1);
    assert.match(out, /big body/);
    assert.match(out, /^A1 OK /m);
  } finally {
    (legacy as { storagePath: string | null }).storagePath = saved;
  }
});

test('EXPUNGE reads only the \\Deleted rows of the folder, never every message of the view', async () => {
  const { handleExpunge } = await import('./index.js');
  let out = '';
  const session = createSession({ write: (s: string) => { out += s; return true; } } as never, true);
  session.state = 'SELECTED';
  session.selected = createView({ id: 'f1', name: 'INBOX', uidValidity: 1 }, messages, false);
  calls.length = 0;
  await handleExpunge(session, 'A1');
  const first = calls[0] as unknown as { where: Record<string, unknown>; select: Record<string, unknown> };
  assert.deepEqual(first.where, { folderId: 'f1', deletedAt: null, flags: { has: '\\Deleted' } });
  assert.deepEqual(Object.keys(first.select).sort(), ['createdBy', 'id', 'uid']);
  assert.match(out, /^A1 OK EXPUNGE completed/m);
});
