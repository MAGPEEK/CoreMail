/**
 * Backup export of ORIGINAL messages (mboxrd + EML) and the MBOX restore round trip.
 * Fake Prisma + fake object storage, temp files only.
 * Run: node --import tsx --test src/export/mbox.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';

const objects = new Map<string, Buffer>();
(globalThis as unknown as { __minioClient: unknown }).__minioClient = {
  getObject: async (_b: string, key: string) => {
    const data = objects.get(key);
    if (!data) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' });
    return Readable.from([data]);
  },
  putObject: async (_b: string, key: string, data: Buffer) => { objects.set(key, Buffer.from(data)); return {}; },
  statObject: async (_b: string, key: string) => {
    if (!objects.has(key)) throw Object.assign(new Error('NotFound'), { code: 'NotFound' });
    return {};
  },
};

let rows: Array<Record<string, unknown>> = [];
const created: Array<Record<string, unknown>> = [];
const attachmentsCreated: Array<Record<string, unknown>> = [];
const exportedFolders: string[] = [];
const prismaFake = {
  $on: () => undefined,
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(prismaFake),
  mailbox: {
    findFirst: async ({ where }: { where?: { userId?: string } } = {}) => (where?.userId === 'u2' ? { id: 'mb2' } : { id: 'mb1' }),
    findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id }),
    update: async () => ({ uidNext: 2, highestModSeq: 1n }),
    updateMany: async () => ({ count: 0 }),
  },
  folder: {
    // f1 belongs to mailbox mb1 (user u1), f2 to mb2 (user u2)
    findMany: async ({ where }: { where?: { mailboxId?: string; id?: { in: string[] } } } = {}) =>
      [{ id: 'f1', mailboxId: 'mb1' }, { id: 'f2', mailboxId: 'mb2' }]
        .filter((f) => (where?.mailboxId === undefined || f.mailboxId === where.mailboxId) && (!where?.id || where.id.in.includes(f.id)))
        .map(({ id }) => ({ id })),
    findUnique: async () => ({ name: 'INBOX' }),
    findFirst: async () => ({ id: 'f1', mailboxId: 'mb1' }),
    update: async () => ({}),
  },
  message: {
    findMany: async ({ where, orderBy }: { where?: { folderId?: string; OR?: unknown }; orderBy?: unknown }) => {
      exportedFolders.push(where?.folderId ?? '');
      return orderBy && !where?.OR ? rows : []; // the export's first page (a later keyset page carries OR); restore lookups find nothing
    },
    aggregate: async () => ({ _max: { modSeq: null, uid: null } }),
    findFirst: async () => null, // 9.3: restore dedupe lookup (nothing restored yet)
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = { id: `new-${created.length + 1}`, ...data };
      created.push(row);
      return row;
    },
  },
  attachment: { create: async ({ data }: { data: Record<string, unknown> }) => { attachmentsCreated.push(data); return data; } },
};
(globalThis as unknown as { __prisma: unknown }).__prisma = prismaFake;

const { storeRawMessage } = await import('@coremail/storage');
const { exportMbox, exportEmlStream, mboxEntry, mboxDate } = await import('./mbox.js');
const { restorePrepared } = await import('../restore/job.js');
const { NESTED_MESSAGE } = await import('../../../storage/src/mime/fixtures.js');

const WITH_FROM_LINES = Buffer.from(
  'From: a@x.test\r\nTo: b@x.test\r\nSubject: quoting\r\n\r\nFrom here on\r\n>From quoted\r\nend\r\n',
);

const legacy = {
  id: 'l1', uid: 3, storagePath: null, subject: 'Legacy', fromAddr: 'old@x.test', fromName: 'Old',
  toAddrs: ['b@x.test'], ccAddrs: [], replyTo: null, messageId: '<l1@x.test>', inReplyTo: null,
  date: new Date('2025-01-01T00:00:00Z'), bodyText: 'legacy text', bodyHtml: '', flags: [],
  attachments: [{ filename: 'n.txt', mimeType: 'text/plain', storagePath: 'attachments/l1/0', contentId: null, inline: false }],
};

test('mboxDate / mboxEntry: asctime separator and mboxrd quoting', () => {
  assert.equal(mboxDate(new Date('2026-02-03T10:20:30Z')), 'Tue Feb  3 10:20:30 2026');
  const entry = mboxEntry(WITH_FROM_LINES, 'a@x.test', new Date('2026-02-03T10:20:30Z')).toString();
  assert.ok(entry.startsWith('From a@x.test Tue Feb  3 10:20:30 2026\r\nFrom: a@x.test\r\n'));
  assert.ok(entry.includes('\r\n>From here on\r\n>>From quoted\r\n'));
  assert.ok(entry.endsWith('end\r\n\r\n'));
});

test('MBOX + EML export contain the original raw messages (attachments, all headers); round trip restores them', async () => {
  objects.set('attachments/l1/0', Buffer.from('legacy attachment'));
  const a = await storeRawMessage(NESTED_MESSAGE);
  const b = await storeRawMessage(WITH_FROM_LINES);
  rows = [
    { ...legacy, id: 'm1', uid: 1, storagePath: a.storagePath, fromAddr: 'alice@example.test', attachments: [] },
    { ...legacy, id: 'm2', uid: 2, storagePath: b.storagePath, fromAddr: 'a@x.test', attachments: [] },
    legacy,
  ];
  const dir = mkdtempSync(join(tmpdir(), 'coremail-mbox-'));
  const out = join(dir, 'export.mbox');
  const { messageCount, sizeBytes } = await exportMbox('u1', null, out);
  const file = readFileSync(out);
  assert.equal(messageCount, 3);
  assert.equal(sizeBytes, file.length);
  const text = file.toString('latin1');
  assert.ok(text.includes(NESTED_MESSAGE.toString('latin1')), 'nested message with attachment exported byte-exactly');
  assert.ok(text.includes('Content-Disposition: attachment; filename="report.pdf"'));
  assert.ok(text.includes(Buffer.from('legacy attachment').toString('base64')), 'legacy attachment content included');

  const eml = [];
  for await (const e of exportEmlStream('u1', null)) eml.push(e);
  assert.deepEqual(eml.map((e) => e.filename), ['INBOX/1.eml', 'INBOX/2.eml', 'INBOX/3.eml']);
  assert.deepEqual(eml[0]!.content, NESTED_MESSAGE);
  assert.deepEqual(eml[1]!.content, WITH_FROM_LINES);

  // Restore: every message comes back as its original raw object.
  writeFileSync(join(dir, 'in.mbox'), file);
  const res = await restorePrepared({ path: join(dir, 'in.mbox'), format: 'mbox', mailboxId: 'mb1', mode: 'folder', folderId: 'f1', rootName: '' }, { maxMessageBytes: 150 * 1024 * 1024 });
  assert.deepEqual([res.imported, res.failed, res.duplicates], [3, 0, 0]);
  assert.deepEqual(objects.get(created[0]!['storagePath'] as string), NESTED_MESSAGE);
  assert.deepEqual(objects.get(created[1]!['storagePath'] as string), WITH_FROM_LINES);
  assert.equal(created[0]!['subject'], 'Quarterly report');
  assert.equal(created[0]!['rawSize'], NESTED_MESSAGE.length);
  assert.ok(attachmentsCreated.some((x) => x['filename'] === 'report.pdf'));
  await assert.rejects(exportMbox('u1', null, join(dir, 'missing', 'x.mbox')), /ENOENT/, 'a write error fails the export, not the process');
});

test('folderIds from the request are limited to the caller\'s own mailbox (foreign folders are refused)', async () => {
  rows = [];
  const dir = mkdtempSync(join(tmpdir(), 'coremail-mbox-'));
  exportedFolders.length = 0;
  await exportMbox('u1', ['f2'], join(dir, 'foreign.mbox'));
  assert.deepEqual(exportedFolders, [], 'f2 belongs to u2: no message of it is read');
  for await (const _ of exportEmlStream('u1', ['f1', 'f2'])) { /* no rows */ }
  assert.deepEqual(exportedFolders, ['f1'], 'only the own folder is exported');
  exportedFolders.length = 0;
  await exportMbox('u2', ['f2'], join(dir, 'own.mbox'));
  assert.deepEqual(exportedFolders, ['f2']);
});

test('10.9.3: a mailbox without a user (shared mailbox) is exported by its mailbox id', async () => {
  rows = [];
  exportedFolders.length = 0;
  for await (const _ of exportEmlStream(null, null, 'mb2')) { /* no rows */ }
  assert.deepEqual(exportedFolders, ['f2']);
});
