/**
 * 10.9.3: once the message row is committed the delivery has happened. A
 * failure afterwards (attachment upload, realtime recipient lookup / publish)
 * is logged and the delivery still reports "stored" — a 4yz there made the
 * sender retry and a second copy was stored. Folder counters and quota usage
 * commit with the row.
 * Run: node --import tsx --import ../storage/src/test-support/realtime-off.ts --test src/handlers/post-commit-best-effort.test.ts  (in packages/smtp-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

type W = Record<string, unknown>;
const none = async () => null;
const messages: W[] = [];
const attachments: W[] = [];
const folderUpdates: W[] = [];
const usage: W[] = [];
let txDepth = 0;
const inTx: string[] = [];
const shared = { id: 's1', email: 'team@corp.test', active: true, quotaBytes: null, usedBytes: 0n, quotaWarningBytes: null, quotaProhibitSendBytes: null };
const mailbox = { id: 'mb1', folders: [{ id: 'f-in', name: 'INBOX' }, { id: 'f-junk', name: 'Junk' }] };

const prisma: W = {
  $on: () => undefined,
  $transaction: async (fn: (tx: unknown) => unknown) => { txDepth++; try { return await fn(prisma); } finally { txDepth--; } },
  user: { findFirst: none, findUnique: none },
  sharedMailbox: {
    findFirst: async ({ where }: { where: W }) => (String(where['email']) === 'team@corp.test' ? { ...shared, mailbox } : null),
    findUnique: async () => ({ ...shared }),
    update: async (a: W) => { if (txDepth) inTx.push('usedBytes'); usage.push(a); return {}; },
  },
  mailFlowPolicy: { findUnique: none },
  serverSettings: { findUnique: async () => ({ quotaWarningPercent: 80, quotaProhibitSendPercent: 90, publicHostname: 'mail.corp.test' }) },
  mailbox: {
    update: async () => ({ uidNext: 2, highestModSeq: 1n }),
    updateMany: async () => ({ count: 0 }),
  },
  message: {
    aggregate: async () => ({ _sum: { rawSize: 0 }, _max: { modSeq: null, uid: null } }),
    create: async ({ data }: { data: W }) => { const row = { ...data, id: `msg-${messages.length + 1}` }; messages.push(row); return row; },
  },
  // 10.10.4: the UID allocation also writes the folder's UIDNEXT — only the counter write is recorded
  folder: { update: async (a: W) => { if ('uidNext' in (a as { data: object }).data) return {}; if (txDepth) inTx.push('folder'); folderUpdates.push(a); return {}; } },
  attachment: { create: async ({ data }: { data: W }) => { attachments.push(data); return data; } },
  sharedMailboxPerm: { findMany: async () => { throw new Error('db hiccup after commit'); } },
  systemLog: { create: async () => ({}) },
};
(globalThis as unknown as { __prisma: unknown }).__prisma = prisma;
const objects = new Map<string, Buffer>();
(globalThis as unknown as { __objectStore: unknown }).__objectStore = {
  driver: 'memory', location: 'memory',
  exists: async (k: string) => objects.has(k),
  get: async (k: string) => objects.get(k) ?? Buffer.alloc(0),
  put: async (k: string, b: Buffer) => {
    if (k.startsWith('attachments/')) throw new Error('object store down');
    objects.set(k, Buffer.from(b));
  },
};

const { storeInboundMessage, decryptedPlaintextClean } = await import('./message.js');

const RAW = Buffer.from([
  'From: alice@ext.test', 'To: team@corp.test', 'Subject: Report', 'Message-ID: <pc1@ext.test>',
  'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '',
  '--b', 'Content-Type: text/plain', '', 'see attached',
  '--b', 'Content-Type: application/pdf; name="r.pdf"', 'Content-Disposition: attachment; filename="r.pdf"',
  'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQK', '--b--', '',
].join('\r\n'));

test('attachment upload and realtime lookup fail after the row is committed: the delivery is "stored", stored once, counted', async () => {
  const result = await storeInboundMessage(RAW, { fromAddr: 'alice@ext.test', rcptTo: 'team@corp.test', toJunk: false });

  assert.equal(result, 'stored', 'no 4yz — the sender does not retry, so no second copy');
  assert.equal(messages.length, 1);
  assert.equal(attachments.length, 0, 'attachment skipped; the raw object holds the part');
  assert.ok(objects.has(String(messages[0]!['storagePath'])), 'raw object written before the row');
  assert.deepEqual(inTx, ['folder', 'usedBytes'], 'folder counter and quota usage commit with the row');
  assert.equal(folderUpdates.length, 1);
  assert.deepEqual((folderUpdates[0]!['data'] as W)['totalCount'], { increment: 1 });
  assert.equal(usage.length, 1);
});

test('a failure BEFORE the row is committed still fails the delivery (retry is correct then)', async () => {
  const create = (prisma['message'] as W)['create'];
  (prisma['message'] as W)['create'] = async () => { throw new Error('db down'); };
  try {
    await assert.rejects(storeInboundMessage(RAW, { fromAddr: 'alice@ext.test', rcptTo: 'team@corp.test', toJunk: false }), /db down/);
  } finally {
    (prisma['message'] as W)['create'] = create;
  }
});

test('10.9.6: decrypted S/MIME plaintext is stored only when the malware checks accept it', async () => {
  const calls: Array<{ url: string; ctx: W }> = [];
  const filter = (status: number, body: unknown) => async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, ctx: JSON.parse(init.headers['X-Filter-Context']!) as W });
    return { status, json: async () => body };
  };
  const s = { fromAddr: 'mallory@ext.test', rcptTo: 'bob@corp.test' };
  const plain = Buffer.from('Content-Type: application/octet-stream; name=x.exe\r\n\r\nMZ');
  assert.equal(await decryptedPlaintextClean(plain, s, filter(200, { action: 'accept' })), true);
  assert.equal(await decryptedPlaintextClean(plain, s, filter(200, { action: 'reject', reason: 'Dangerous file extension' })), false);
  assert.equal(await decryptedPlaintextClean(plain, s, filter(200, { action: 'quarantine', virusName: 'Eicar' })), false);
  assert.equal(await decryptedPlaintextClean(plain, s, filter(503, {})), false, 'filter unavailable: keep the encrypted original');
  assert.match(calls[0]!.url, /\/check\/malware$/);
  assert.equal(calls[0]!.ctx['senderIp'], '127.0.0.1', 'the filter only accepts an IP as senderIp');
  assert.equal(calls[0]!.ctx['rcptTo'], 'bob@corp.test');
});

test('10.9.6: junk is not forwarded by the admin forwarding — it is stored in Junk, also without "keep a copy"', async () => {
  const policy = (prisma['mailFlowPolicy'] as W)['findUnique'];
  (prisma['mailFlowPolicy'] as W)['findUnique'] = async () => ({ forwardTo: 'boss@ext.test', forwardKeepCopy: false });
  try {
    const before = messages.length;
    // a forward would need the queue (Redis) here — none is reached
    assert.equal(await storeInboundMessage(RAW, { fromAddr: 'spam@ext.test', rcptTo: 'team@corp.test', toJunk: true }), 'stored');
    assert.equal(messages.length, before + 1, 'kept locally');
    assert.equal(folderUpdates.at(-1)!['where'] && (folderUpdates.at(-1)!['where'] as W)['id'], 'f-junk');
  } finally {
    (prisma['mailFlowPolicy'] as W)['findUnique'] = policy;
  }
});
