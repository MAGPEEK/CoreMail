/**
 * storeRawInFolder: raw object first, row through the message store (UID +
 * modSeq from the mailbox counters), attachment rows with their objects,
 * folder counters. In-memory Prisma fake + object-store seam.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

const { emptyDb, createFake } = await import('./test-support/mailbox-fake.js');
const db = emptyDb();
(globalThis as unknown as { __prisma: unknown }).__prisma = createFake(db);
const objects = new Map<string, Buffer>();
(globalThis as unknown as { __objectStore: unknown }).__objectStore = {
  driver: 'memory', location: 'memory',
  put: async (k: string, b: Buffer) => { objects.set(k, Buffer.from(b)); },
  get: async (k: string) => objects.get(k) ?? Buffer.alloc(0),
  exists: async (k: string) => objects.has(k),
  delete: async (k: string) => { objects.delete(k); },
};

const { storeRawInFolder } = await import('./store-raw.js');
const { resetMessageStoreCache } = await import('./message-store.js');

const RAW = Buffer.from([
  'From: Alice <alice@example.test>',
  'To: bob@example.test',
  'Subject: Hello',
  'Message-ID: <m1@example.test>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b"',
  '',
  '--b',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Body text',
  '--b',
  'Content-Type: application/octet-stream; name="a.bin"',
  'Content-Disposition: attachment; filename="a.bin"',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('attachment-bytes').toString('base64'),
  '--b--',
  '',
].join('\r\n'));

beforeEach(() => {
  Object.assign(db, emptyDb());
  objects.clear();
  resetMessageStoreCache();
  db.mailboxes.push({ id: 'mb1', userId: 'u1', sharedBoxId: null, uidNext: 7, highestModSeq: 40n });
  db.folders.push({ id: 'sent', mailboxId: 'mb1', name: 'Sent', displayName: 'Sent Items', totalCount: 0, unreadCount: 0 });
});

test('storeRawInFolder: raw object, row with message-store UID/modSeq, attachments, counters', async () => {
  const msg = await storeRawInFolder({ mailboxId: 'mb1', folderId: 'sent', raw: RAW, flags: ['\\Seen'], bccAddrs: ['carol@example.test'] });
  assert.equal(msg.uid, 7);
  assert.equal(msg.modSeq, 41n);
  assert.equal(msg.subject, 'Hello');
  assert.deepEqual(msg.bccAddrs, ['carol@example.test']);
  assert.ok(msg.storagePath && objects.has(msg.storagePath), 'raw object stored');
  assert.equal(objects.get(msg.storagePath!)!.equals(RAW), true);
  assert.equal(db.attachments.length, 1);
  assert.equal(db.attachments[0]!['filename'], 'a.bin');
  assert.equal(objects.get(String(db.attachments[0]!['storagePath']))!.toString(), 'attachment-bytes');
  assert.deepEqual([db.folders[0]!['totalCount'], db.folders[0]!['unreadCount']], [1, 0]);
});

test('storeRawInFolder: an unread message counts as unread', async () => {
  await storeRawInFolder({ mailboxId: 'mb1', folderId: 'sent', raw: RAW, flags: [] });
  assert.deepEqual([db.folders[0]!['totalCount'], db.folders[0]!['unreadCount']], [1, 1]);
});

test('10.9.3: a failing attachment upload after the row is committed does not fail the store; counters are applied', async () => {
  const put = (globalThis as unknown as { __objectStore: { put: (k: string, b: Buffer) => Promise<void> } }).__objectStore.put;
  (globalThis as unknown as { __objectStore: { put: unknown } }).__objectStore.put = async (k: string, b: Buffer) => {
    if (k.startsWith('attachments/')) throw new Error('object store down');
    await put(k, b);
  };
  try {
    const msg = await storeRawInFolder({ mailboxId: 'mb1', folderId: 'sent', raw: RAW, flags: [] });
    assert.ok(msg.id, 'stored — the caller has no reason to retry (no second copy)');
    assert.equal(db.messages.length, 1);
    assert.equal(db.attachments.length, 0, 'attachment row skipped; the raw object holds the part');
    assert.ok(objects.has(msg.storagePath!), 'raw object written');
    assert.deepEqual([db.folders[0]!['totalCount'], db.folders[0]!['unreadCount']], [1, 1]);
  } finally {
    (globalThis as unknown as { __objectStore: { put: unknown } }).__objectStore.put = put;
  }
});

test('S/MIME mail with a given arrival time carries the server clock for the check of its certificate', async () => {
  for (const type of ['application/pkcs7-mime; name="smime.p7m"', 'multipart/signed; boundary="b"']) {
    const raw = Buffer.from(`From: a@x.test\r\nMIME-Version: 1.0\r\nContent-Type: ${type}\r\n\r\n--b\r\n\r\nx\r\n--b\r\nContent-Type: application/pkcs7-signature; name="smime.p7s"\r\n\r\nx\r\n--b--\r\n`);
    const store = (createdAt?: Date) => storeRawInFolder({ mailboxId: 'mb1', folderId: 'sent', raw, flags: [], ...(createdAt ? { createdAt } : {}) });
    const { skippedAt, ...rest } = JSON.parse(String((await store(new Date('2020-01-01'))).smimeMeta)) as Record<string, unknown>;
    assert.ok(Date.now() - Date.parse(String(skippedAt)) < 60_000, type);
    assert.deepEqual(rest, {}, 'no verdict');
    assert.equal((await store()).smimeMeta ?? null, null, 'its createdAt is the server clock');
  }
});

test('10.9.6 (JMAP) + conversation view: createdAt kept; the thread is set with the row', async () => {
  const at = new Date('2026-01-02T03:04:05Z');
  const root = await storeRawInFolder({ mailboxId: 'mb1', folderId: 'sent', raw: RAW, flags: [], createdAt: at });
  assert.equal(root.createdAt.getTime(), at.getTime());
  assert.equal(root.smimeMeta ?? null, null);
  assert.equal(root.threadId, root.id, 'nothing known: own thread root');
  assert.equal(db.messages.find((m) => m['id'] === root.id)!['threadId'], root.id);
  const reply = Buffer.from(RAW.toString('latin1').replace('Subject: Hello', 'Subject: Other')
    .replace('Message-ID: <m1@example.test>', 'Message-ID: <m2@example.test>\r\nIn-Reply-To: <m1@example.test>'), 'latin1');
  const joined = await storeRawInFolder({ mailboxId: 'mb1', folderId: 'sent', raw: reply, flags: [] });
  assert.equal(joined.threadId, root.id, 'In-Reply-To joins the parent thread (subject changed)');
});
