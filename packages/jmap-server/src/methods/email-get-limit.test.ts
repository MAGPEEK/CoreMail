/**
 * Email/get loads messages in chunks and keeps a running budget over the body values it
 * returns: many large messages → requestTooLarge instead of exhausting memory; below the
 * cap the result is unchanged (order, notFound, body values). Prisma via the globalThis.__prisma seam.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

type Row = Record<string, unknown>;
const BIG = 'x'.repeat(1024 * 1024); // 1 MiB body of the fake messages "big*"
const loads: number[] = []; // ids per message load (thread derivation excluded)
const row = (id: string): Row => ({
  id, folderId: 'inbox', flags: [], createdAt: new Date(0), rawSize: 10, threadId: `t-${id}`,
  subject: `s-${id}`, fromAddr: 'a@b.de', fromName: '', toAddrs: [], ccAddrs: [], bccAddrs: [], replyTo: null,
  messageId: null, inReplyTo: null, date: new Date(0), bodyText: id.startsWith('big') ? BIG : `body-${id}`, bodyHtml: '',
  storagePath: null, attachments: [],
});
(globalThis as Row)['__prisma'] = {
  $on: () => undefined,
  message: {
    findMany: async (a: { where: Row }) => {
      if (a.where['threadId'] === null) return []; // deriveMissingThreads: nothing to derive
      const ids = (a.where['id'] as { in: string[] }).in;
      loads.push(ids.length);
      return ids.filter((id) => !id.startsWith('none')).map(row);
    },
    aggregate: async () => ({ _max: { modSeq: 1n, createdAt: new Date(0) }, _count: { _all: 1 } }),
  },
  mailbox: { findUnique: async () => ({ highestModSeq: 1n }) },
};

const { parseRequest, processRequest } = await import('../dispatcher.js');
const { CAP_CORE, CAP_MAIL } = await import('../capabilities.js');
await import('./email.js');
type AccountContext = import('../types.js').AccountContext;
type JmapUser = import('../types.js').JmapUser;

const user: JmapUser = { userId: 'u1', email: 'a@b.de', displayName: 'A', domainId: 'd', role: 'USER' };
const accounts = new Map<string, AccountContext>([['rw', {
  accountId: 'rw', mailboxId: 'mb-rw', ownerUserId: null, sharedMailboxId: null, name: 'rw', email: 'rw@b.de',
  readOnly: false, isPersonal: true, maySend: true,
}]]);

async function emailGet(ids: string[], properties = ['subject', 'bodyValues'], fetchAllBodyValues = true): Promise<[string, Row]> {
  const req = parseRequest({
    using: [CAP_CORE, CAP_MAIL],
    methodCalls: [['Email/get', { accountId: 'rw', ids, properties, fetchAllBodyValues }, 'c0']],
  });
  const res = await processRequest(req, user, accounts, 's');
  const [name, args] = res.methodResponses[0]!;
  return [name, args as Row];
}

test('Email/get over many large messages → requestTooLarge, stops loading at the chunk that crosses the cap', async () => {
  loads.length = 0;
  const [name, args] = await emailGet(Array.from({ length: 70 }, (_, i) => `big${i}`)); // 70 × 1 MiB > 64 MiB
  assert.equal(name, 'error');
  assert.equal(args['type'], 'requestTooLarge');
  assert.deepEqual(loads, [50, 20]);
});

test('Email/get below the cap: list in id order across chunks, notFound kept, full body values', async () => {
  loads.length = 0;
  const ids = Array.from({ length: 60 }, (_, i) => (i === 10 || i === 55 ? `none${i}` : `m${i}`));
  const [name, args] = await emailGet(ids);
  assert.equal(name, 'Email/get');
  assert.deepEqual(loads, [50, 10]);
  const list = args['list'] as Row[];
  assert.deepEqual(list.map((e) => e['id']), ids.filter((id) => !id.startsWith('none')));
  assert.deepEqual(args['notFound'], ['none10', 'none55']);
  assert.deepEqual(list[0], { id: 'm0', subject: 's-m0', bodyValues: { '1': { value: 'body-m0', isEncodingProblem: false, isTruncated: false } } });
});

test('Email/get without body values (a flag sync) is not limited by the size of the bodies', async () => {
  loads.length = 0;
  const [name, args] = await emailGet(Array.from({ length: 70 }, (_, i) => `big${i}`), ['keywords'], false);
  assert.equal(name, 'Email/get');
  assert.equal((args['list'] as Row[]).length, 70);
  assert.deepEqual(loads, [50, 20]);
});
