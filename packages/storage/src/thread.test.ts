/**
 * Thread assignment (RFC 8621 §3, moved from the jmap-server) with the stored
 * References chain (v9.1): a message whose direct parent is not in the mailbox
 * joins the thread of its nearest known ancestor. The first tests hand a small
 * query-counting fake to resolveThreadId; the conversation-view tests (fallback
 * rule, Junk, system notices, backfill) run on the storage mailbox fake
 * (globalThis.__prisma).
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

const { emptyDb, createFake } = await import('./test-support/mailbox-fake.js');
const store = emptyDb();
(globalThis as unknown as { __prisma: unknown }).__prisma = createFake(store);

type Row = Record<string, unknown>;
const rows: Row[] = [];

function matches(r: Row, where: Row): boolean {
  if ((r['mailboxId'] as string) !== (where['folder'] as Row)['mailboxId']) return false;
  const not = (where['id'] as Row | undefined)?.['not'];
  if (not !== undefined && r['id'] === not) return false;
  const mid = where['messageId'];
  if (typeof mid === 'string') return r['messageId'] === mid;
  if (mid && typeof mid === 'object') return ((mid as Row)['in'] as string[]).includes(r['messageId'] as string);
  return true;
}
const byCreated = (a: Row, b: Row): number => (a['createdAt'] as number) - (b['createdAt'] as number);
let queries = 0;
const db = {
  message: {
    findFirst: async ({ where }: { where: Row }) => { queries++; return rows.filter((r) => matches(r, where)).sort(byCreated)[0] ?? null; },
    findMany: async ({ where }: { where: Row }) => { queries++; return rows.filter((r) => matches(r, where)).sort(byCreated); },
  },
};
const { resolveThreadId, threadForNewMessage, backfillThreads, deriveMissingThreads, runLockedThreadBackfill, startThreadBackfill, THREAD_BACKFILL_LOCK_KEY } = await import('./thread.js');
const { REFERENCES_BACKFILL_PASS_KEY } = await import('./references-backfill.js');

const add = (id: string, messageId: string, threadId: string | null, extra: Row = {}): void => {
  rows.push({ id, messageId, threadId, inReplyTo: null, references: null, mailboxId: 'mb1', createdAt: rows.length, ...extra });
};

beforeEach(() => { rows.length = 0; queries = 0; });

test('direct parent known → its thread (In-Reply-To first, unchanged)', async () => {
  add('a', '<a@x>', 'T1');
  const t = await resolveThreadId({ id: '', messageId: '<b@x>', inReplyTo: '<a@x>', references: ['<a@x>'] }, 'mb1', db as never);
  assert.equal(t, 'T1');
});

test('direct parent missing → nearest known ancestor of the References chain', async () => {
  add('root', '<root@x>', 'T-root');
  add('mid', '<mid@x>', 'T-mid');
  const t = await resolveThreadId(
    { id: '', messageId: '<new@x>', inReplyTo: '<gone@x>', references: ['<root@x>', '<mid@x>', '<gone@x>'] },
    'mb1', db as never,
  );
  assert.equal(t, 'T-mid');
});

test('References as the stored column string; ancestor without thread is resolved recursively', async () => {
  add('root', '<root@x>', 'T-root');
  add('mid', '<mid@x>', null, { inReplyTo: '<root@x>' });
  const assigned = new Map<string, string>();
  const t = await resolveThreadId({ id: '', messageId: '<new@x>', inReplyTo: null, references: '<root@x> <mid@x> <gone@x>' }, 'mb1', db as never, assigned);
  assert.equal(t, 'T-root');
  assert.equal(assigned.get('mid'), 'T-root');
});

test('other mailboxes and the message itself are ignored; nothing known → root', async () => {
  add('other', '<root@x>', 'T-other', { mailboxId: 'mb2' });
  add('self', '<self@x>', 'T-self');
  const t = await resolveThreadId({ id: 'self', messageId: '<self@x>', inReplyTo: null, references: ['<root@x>', '<self@x>'] }, 'mb1', db as never);
  assert.equal(t, null);
});

test('one query for the whole chain', async () => {
  add('root', '<root@x>', 'T-root');
  const refs = Array.from({ length: 100 }, (_, i) => `<r${i}@x>`);
  refs[0] = '<root@x>';
  await resolveThreadId({ id: '', messageId: '<new@x>', inReplyTo: '<r99@x>', references: refs }, 'mb1', db as never);
  // In-Reply-To lookup + one References lookup (+ none for the child check: root found).
  assert.equal(queries, 2);
});

// ── conversation view: store-time resolution, fallback rule, Junk, notices, backfill ──

const DAY = 86_400_000;
const T0 = new Date('2026-12-01T10:00:00Z').getTime();
let seq = 0;

function seedStore(): void {
  Object.assign(store, emptyDb());
  store.mailboxes.push({ id: 'mb1', userId: 'u1', sharedBoxId: null, uidNext: 1, highestModSeq: 1n,
    user: { email: 'me@ex.com', aliases: [{ address: 'Info@Ex.com' }] }, sharedBox: null });
  store.mailboxes.push({ id: 'mb2', userId: 'u2', sharedBoxId: null, uidNext: 1, highestModSeq: 1n, user: null, sharedBox: null });
  for (const [id, name, mailboxId] of [['in', 'INBOX', 'mb1'], ['sent', 'Sent', 'mb1'], ['junk', 'Junk', 'mb1'], ['in2', 'INBOX', 'mb2']]) {
    store.folders.push({ id, name, mailboxId, parentId: null, totalCount: 0, unreadCount: 0 });
  }
}
beforeEach(seedStore);

/** A stored row (threadId given = already threaded). */
function put(id: string, m: Row): Row {
  const row: Row = {
    id, folderId: 'in', messageId: `<${id}@x>`, inReplyTo: null, references: null, threadId: id,
    subject: 'Rechnung', fromAddr: 'alice@x.com', toAddrs: ['me@ex.com'], ccAddrs: [],
    date: new Date(T0), createdAt: new Date(T0 + ++seq), deletedAt: null, modSeq: 5n, ...m,
  };
  store.messages.push(row);
  return row;
}
/** The parsed fields of a new message (threadForNewMessage input). */
const incoming = (m: Partial<Parameters<typeof threadForNewMessage>[2]> = {}) => ({
  messageId: '<new@x>', inReplyTo: null, references: [] as string[], subject: 'Rechnung',
  fromAddr: 'alice@x.com', toAddrs: ['me@ex.com'], ccAddrs: [] as string[], date: new Date(T0 + DAY), ...m,
});

test('store time: In-Reply-To joins the parent thread — a participant also with a changed subject', async () => {
  put('p', { threadId: 'T-p' }); // from alice@x.com
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ inReplyTo: '<p@x>', subject: 'ganz anders', fromAddr: 'Alice@X.com' })), 'T-p');
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ inReplyTo: '<p@x>', subject: 'AW: Rechnung', fromAddr: 'zed@y.com' })), 'T-p',
    'same subject key: anyone');
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ inReplyTo: '<p@x>', subject: '', fromAddr: 'zed@y.com' })), 'T-p',
    'an empty subject key counts as equal');
});

test('forged In-Reply-To / References: a stranger with another subject starts its own thread', async () => {
  put('p', { threadId: 'T-p' });
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ inReplyTo: '<p@x>', subject: 'Gewinnspiel', fromAddr: 'zed@y.com' })), null);
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ references: ['<p@x>'], subject: 'Gewinnspiel', fromAddr: 'zed@y.com' })), null);
  // a participant of another row of that thread (here Cc of the reply) joins
  put('r', { threadId: 'T-p', subject: 'Re: Rechnung', ccAddrs: ['Zed@Y.com'] });
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ inReplyTo: '<p@x>', subject: 'Gewinnspiel', fromAddr: 'zed@y.com' })), 'T-p');
  // the mailbox's own message (Sent / Drafts, any From) always joins; a stranger in INBOX does not
  assert.equal(await threadForNewMessage('mb1', 'sent', incoming({ inReplyTo: '<p@x>', subject: 'Neues Thema', fromAddr: 'other@ex.com' })), 'T-p');
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ inReplyTo: '<p@x>', subject: 'Neues Thema', fromAddr: 'carol@z.com', toAddrs: ['me@ex.com'] })), null);
  // a forged From of the mailbox itself (address or alias, any case) in INBOX does not count as a participant
  for (const fromAddr of ['me@ex.com', 'INFO@ex.com']) {
    assert.equal(await threadForNewMessage('mb1', 'in', incoming({ inReplyTo: '<p@x>', subject: 'Gewinnspiel', fromAddr })), null, fromAddr);
  }
});

test('store time: References with the parent missing → the known grandparent', async () => {
  put('gp', { threadId: 'T-gp' });
  const t = await threadForNewMessage('mb1', 'in', incoming({ inReplyTo: '<gone@x>', references: ['<gp@x>', '<gone@x>'], subject: 'Re: Rechnung', fromAddr: 'zed@y.com' }));
  assert.equal(t, 'T-gp');
});

test('fallback: same subject without prefixes + overlapping partners joins (own addresses ignored)', async () => {
  put('a', { threadId: 'T-a' });
  // my answer without headers: From me, To alice — partner alice overlaps
  assert.equal(await threadForNewMessage('mb1', 'sent', incoming({ subject: 'AW: Re: rechnung', fromAddr: 'me@ex.com', toAddrs: ['alice@x.com'] })), 'T-a');
  // only own addresses in common (alias, other case) → no partner overlap
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ fromAddr: 'bob@y.com', toAddrs: ['info@ex.com'] })), null);
});

test('fallback: only same-subject messages within 30 days of this one count (backfill: relative to the old date)', async () => {
  put('old', { threadId: 'T-old' }); // "Rechnung", day 0
  put('reply', { threadId: 'T-old', subject: 'Zahlung erhalten', date: new Date(T0 + 35 * DAY) });
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ subject: 'Re: Rechnung', date: new Date(T0 + 40 * DAY) })), null,
    'the same-subject message is 40 days old: a later reply with another subject does not widen the window');
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ subject: 'Re: Rechnung', date: new Date(T0 - 20 * DAY) })), 'T-old',
    'an older message (backfill) within 30 days before it');
});

test('fallback: same subject but other partners stays apart; > 30 days stays apart; other mailbox ignored', async () => {
  put('a', { threadId: 'T-a' });
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ fromAddr: 'carol@z.com' })), null, 'two "Rechnung" mails of different senders');
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ date: new Date(T0 + 31 * DAY) })), null, 'over the window');
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ date: new Date(T0 + 30 * DAY) })), 'T-a', 'inside the window');
  put('other', { folderId: 'in2', threadId: 'T-other', subject: 'Projekt' });
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ subject: 'Projekt' })), null);
});

test('Junk: a new message in Junk is its own root; a message in Junk is never a parent or fallback match', async () => {
  put('p', { threadId: 'T-p' });
  assert.equal(await threadForNewMessage('mb1', 'junk', incoming({ inReplyTo: '<p@x>' })), null);
  put('j', { folderId: 'junk', threadId: 'T-j', subject: 'Gewinn' });
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ inReplyTo: '<j@x>', subject: 'x', fromAddr: 'zed@y.com' })), null);
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ subject: 'Gewinn' })), null);
});

test('system notices never get the fallback (null sender, MAILER-DAEMON, DSN / MDN part, flag)', async () => {
  put('a', { threadId: 'T-a', toAddrs: ['me@ex.com', 'mailer-daemon@x.com'] });
  for (const m of [
    { fromAddr: '' }, { fromAddr: 'MAILER-DAEMON@x.com' }, { fromAddr: 'postmaster@x.com' },
    { mimeTypes: ['text/plain', 'message/delivery-status'] }, { mimeTypes: ['message/disposition-notification'] },
    { systemNotice: true },
  ]) assert.equal(await threadForNewMessage('mb1', 'in', incoming(m)), null, JSON.stringify(m));
  // a header match still threads a notice (bounce quoting the original by References)
  assert.equal(await threadForNewMessage('mb1', 'in', incoming({ fromAddr: '', references: ['<a@x>'] })), 'T-a');
});

test('backfill: oldest first in batches, parents before children, fallback inside a batch, no modSeq change', async () => {
  put('root', { threadId: null, createdAt: new Date(T0 + 1) });
  put('reply', { threadId: null, inReplyTo: '<root@x>', subject: 'Re: x', createdAt: new Date(T0 + 2) });
  put('again', { threadId: null, messageId: null, subject: 'WG: Rechnung', fromAddr: 'me@ex.com', toAddrs: ['alice@x.com'], createdAt: new Date(T0 + 3) });
  put('stranger', { threadId: null, fromAddr: 'carol@z.com', createdAt: new Date(T0 + 4) });
  put('junked', { threadId: null, folderId: 'junk', inReplyTo: '<root@x>', createdAt: new Date(T0 + 5) });
  put('done', { threadId: 'T-done', subject: 'Sonstiges', createdAt: new Date(T0 + 6) });
  put('gone', { threadId: null, deletedAt: new Date(), createdAt: new Date(T0 + 7) });
  put('b2', { threadId: null, folderId: 'in2', createdAt: new Date(T0 + 8) });
  const n = await backfillThreads({ batchSize: 2 });
  const tid = (id: string) => store.messages.find((m) => m['id'] === id)!['threadId'];
  assert.equal(n, 6);
  assert.deepEqual(
    ['root', 'reply', 'again', 'stranger', 'junked', 'done', 'gone', 'b2'].map(tid),
    ['root', 'root', 'root', 'stranger', 'junked', 'T-done', null, 'b2'],
  );
  assert.ok(store.messages.every((m) => m['modSeq'] === 5n), 'quiet: no modSeq bump');
  assert.equal(await backfillThreads(), 0, 'second run: nothing left');
});

test('immutability: a thread set meanwhile by another process is kept (where threadId: null)', async () => {
  put('root', { threadId: null });
  const tx = (globalThis as unknown as { __prisma: { message: { updateMany: (a: { where: Row; data: Row }) => Promise<unknown> } } }).__prisma.message;
  const original = tx.updateMany;
  tx.updateMany = async (a) => { store.messages[0]!['threadId'] ??= 'T-other-process'; return original(a); };
  try {
    await deriveMissingThreads('mb1', { quiet: true });
  } finally { tx.updateMany = original; }
  assert.equal(store.messages[0]!['threadId'], 'T-other-process');
});

test('backfill: a row that throws is logged and skipped once in the pass, the rest goes on', async () => {
  put('root', { threadId: null, createdAt: new Date(T0 + 1) });
  put('bad', { threadId: null, inReplyTo: '<boom@x>', createdAt: new Date(T0 + 2) });
  put('reply', { threadId: null, inReplyTo: '<root@x>', createdAt: new Date(T0 + 3) });
  put('late', { threadId: null, subject: 'Anderes', createdAt: new Date(T0 + 4) });
  const msgs = (globalThis as unknown as { __prisma: { message: { findFirst: (a: { where: Row }) => Promise<unknown> } } }).__prisma.message;
  const original = msgs.findFirst;
  let throws = 0;
  msgs.findFirst = async (a) => { if (a.where['messageId'] === '<boom@x>') { throws++; throw new Error('db hiccup'); } return original(a); };
  try {
    assert.equal(await backfillThreads({ batchSize: 2 }), 3);
  } finally { msgs.findFirst = original; }
  const tid = (id: string) => store.messages.find((m) => m['id'] === id)!['threadId'];
  assert.deepEqual(['root', 'bad', 'reply', 'late'].map(tid), ['root', null, 'root', 'late']);
  assert.equal(throws, 1, 'not retried in the same pass');
  assert.equal(await backfillThreads(), 1, 'the next pass picks it up');
});

/** Redis fake: SET NX PX / GET / EVAL of the token scripts. */
function fakeRedis() {
  const kv = new Map<string, string>();
  return {
    kv,
    set: async (key: string, value: string, _px: 'PX', _ttl: number, _nx: 'NX'): Promise<'OK' | null> => {
      if (kv.has(key)) return null;
      kv.set(key, value);
      return 'OK';
    },
    get: async (key: string): Promise<string | null> => kv.get(key) ?? null,
    eval: async (script: string, _n: number, key: string, token: string): Promise<number> => {
      if (kv.get(key) !== token) return 0;
      if (script.includes("'del'")) kv.delete(key);
      return 1;
    },
  };
}

test('locked backfill: one instance at a time, the lock is released after the pass', async () => {
  put('root', { threadId: null });
  const redis = fakeRedis();
  redis.kv.set(THREAD_BACKFILL_LOCK_KEY, 'other-instance');
  assert.equal(await runLockedThreadBackfill(redis), null);
  assert.equal(store.messages[0]!['threadId'], null, 'nothing done while another instance holds the lock');
  redis.kv.delete(THREAD_BACKFILL_LOCK_KEY);
  assert.equal(await runLockedThreadBackfill(redis), 1);
  assert.equal(store.messages[0]!['threadId'], 'root');
  assert.equal(redis.kv.has(THREAD_BACKFILL_LOCK_KEY), false, 'released');
});

test('startThreadBackfill waits for the References backfill pass (not with REFERENCES_BACKFILL=off)', async () => {
  put('root', { threadId: null });
  const redis = fakeRedis();
  const tid = (id: string) => store.messages.find((m) => m['id'] === id)!['threadId'];
  /** Polls (up to 2 s) until `ok`; false on timeout. */
  const until = async (ok: () => boolean): Promise<boolean> => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((res) => setTimeout(res, 10));
    return ok();
  };
  let polls = 0;
  const get = redis.get;
  redis.get = async (key) => { polls++; return get(key); };
  const h = startThreadBackfill(redis, { initialDelayMs: 0, retryMs: 5, env: {} });
  try {
    assert.ok(await until(() => polls >= 3), 'the job keeps asking for the References pass');
    assert.equal(tid('root'), null, 'References not complete yet');
    redis.kv.set(REFERENCES_BACKFILL_PASS_KEY, new Date().toISOString());
    assert.ok(await until(() => tid('root') === 'root'));
  } finally { h.stop(); }
  put('more', { threadId: null, subject: 'Anderes' });
  const off = startThreadBackfill(fakeRedis(), { initialDelayMs: 0, retryMs: 5, env: { REFERENCES_BACKFILL: 'off' } });
  try {
    assert.ok(await until(() => tid('more') === 'more'));
  } finally { off.stop(); }
});
