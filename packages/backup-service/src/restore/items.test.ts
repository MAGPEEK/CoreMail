/**
 * Index of a backup, browsing it, restoring and downloading single messages:
 * real export, upload, routes and restore code over an in-memory database and an
 * in-memory S3 server.
 * Run: node --import tsx --test src/restore/items.test.ts  (in packages/backup-service)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import { audits, jobs, schedules, settings, fakeRedis, day } from '../test-support/fake-db.js';
import { s3Hold, s3Lock, s3Objects, s3Requests } from '../test-support/fake-s3.js';

type Row = Record<string, unknown>;
const objects = new Map<string, Buffer>();
(globalThis as Row)['__objectStore'] = {
  driver: 'filesystem', location: 'memory', init: async () => ({ lifecycle: false }),
  put: async (key: string, data: Buffer) => { objects.set(key, Buffer.from(data)); },
  get: async (key: string) => { const d = objects.get(key); if (!d) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' }); return Buffer.from(d); },
  exists: async (key: string) => objects.has(key),
  stat: async (key: string) => (objects.has(key) ? { size: objects.get(key)!.length, lastModified: new Date() } : null),
  delete: async (key: string) => { objects.delete(key); },
};
const { createFake, emptyDb } = await import('../../../storage/src/test-support/mailbox-fake.js');
const db = emptyDb();
const empty = { findMany: async () => [], findFirst: async () => null };
(globalThis as Row)['__prisma'] = {
  ...createFake(db), backupJob: jobs.api, backupSettings: settings.api, backupSchedule: schedules.api, auditLog: audits.api,
  contact: empty, contactGroup: empty, calendar: empty, note: empty, notebook: empty, notebookShare: empty,
  task: empty, taskList: empty, taskAttachment: empty, taskListShare: empty,
};

const { resetQuotaCache, storeRawMessage } = await import('@coremail/storage');
const { runFullBackup, runSingleMailboxBackup } = await import('../scheduler/index.js');
const { dailyExpiry, expireRuns, loadRuns, setRunPin } = await import('../scheduler/backup-runs.js');
const { listRuns } = await import('../scheduler/run-list.js');
const { LOCK_KEYS } = await import('../scheduler/locks.js');
const { readPlainRange, streamObject, backupKeyring, bucketLockState, uploadToS3 } = await import('../upload/s3.js');
const { HEADER_LENGTH, openDecryptedStream } = await import('../crypto/backup-crypto.js');
const { deleteArchive } = await import('../catalogue/build-index.js');
const { indexKeyOf, readIndexRows } = await import('../catalogue/index-file.js');
const { cacheLimits, cachedKeys, indexJobDone, openIndex } = await import('../catalogue/open-index.js');
const { registerItemRoutes } = await import('./item-routes.js');
const { removeStaleTempDirs, resolveArchive } = await import('./job.js');
const { isSafeArchiveKey } = await import('../http-utils.js');
const { openZip } = await import('./zip-reader.js');
const { archiveItems, attachmentDisposition, emlBaseName, zipEntryNames, zipMessages, zipReader } = await import('./items.js');
const archiver = (await import('archiver')).default;
const express = (await import('express')).default;

const redis = fakeRedis();
const app = express();
app.use(express.json({ limit: '2mb' }));
registerItemRoutes(app, ((req, _res, next) => { (req as unknown as Row)['userId'] = 'admin'; next(); }) as RequestHandler, () => redis as never);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/backup/admin`;
const dir = mkdtempSync(join(tmpdir(), 'cm-items-'));
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

const get = (path: string) => fetch(base + path);
const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response): Promise<any> => r.json();

// ── two mailboxes ────────────────────────────────────────────────────────────
const crlf = (...l: string[]) => Buffer.from(`${l.join('\r\n')}\r\n`, 'latin1');
let seq = 0;
function addMailbox(userId: string, folders: string[]): Record<string, string> {
  db.users.push({ id: userId, email: `${userId}@x.test`, active: true, quotaBytes: 0n, usedBytes: 0n });
  db.mailboxes.push({ id: `mb-${userId}`, userId, sharedBoxId: null, uidNext: 100, highestModSeq: 100n, user: { email: `${userId}@x.test` }, sharedBox: null });
  return Object.fromEntries(folders.map((name) => {
    const id = `f-${userId}-${++seq}`;
    db.folders.push({ id, mailboxId: `mb-${userId}`, name, displayName: name, parentId: null, totalCount: 0, unreadCount: 0 });
    return [name, id];
  }));
}
const alice = addMailbox('alice', ['INBOX', 'Akten.2026']);
addMailbox('bob', ['INBOX']);
const originals = new Map<string, { raw: Buffer; flags: string[]; internal: Date; folder: string }>();
async function addMessage(folder: string, uid: number, subject: string, body: string, flags: string[], attachment = false): Promise<void> {
  const raw = crlf(`From: "Carol" <carol@x.test>`, 'To: alice@x.test', `Subject: ${subject}`, `Date: Mon, 0${uid} Nov 2026 10:00:00 +0000`, `Message-ID: <m${uid}@x.test>`,
    ...(attachment ? ['Content-Disposition: attachment; filename="a.txt"'] : []), '', body);
  const internal = new Date(Date.UTC(2026, 9, uid, 9, 30, 15));
  const id = `src-${uid}`;
  db.messages.push({
    id, folderId: alice[folder], uid, modSeq: BigInt(uid), flags, toAddrs: ['alice@x.test'], ccAddrs: [], bccAddrs: [], replyTo: null, inReplyTo: null,
    subject, fromAddr: 'carol@x.test', fromName: 'Carol', messageId: `<m${uid}@x.test>`, date: new Date(Date.UTC(2026, 10, uid, 10)), bodyText: body, bodyHtml: '',
    deletedAt: null, createdAt: internal, rawSize: raw.length, storagePath: (await storeRawMessage(raw)).storagePath,
  });
  if (attachment) db.attachments.push({ id: `at-${uid}`, messageId: id, filename: 'a.txt', inline: false });
  originals.set(subject, { raw, flags, internal, folder });
}
// incompressible, so that the archive spans several 64 KiB frames
const noise = (n: number): string => Array.from({ length: n }, (_, i) => createHash('sha512').update(String(i)).digest('base64')).join('\r\n');
await addMessage('INBOX', 1, 'Angebot', 'eins', ['\\Seen', '\\Flagged']);
await addMessage('INBOX', 2, 'Lange Nachricht', noise(2500), ['$Forwarded'], true);
await addMessage('INBOX', 3, 'Rechnung', 'drei', []);
await addMessage('Akten.2026', 4, 'Akte', 'vier', ['\\Seen']);
await addMessage('Akten.2026', 5, 'Rechnung 2', 'fuenf', ['\\Answered']);

const mail = (mailbox: string): Row[] => db.messages.filter((m) => db.folders.some((f) => f['id'] === m['folderId'] && f['mailboxId'] === mailbox));
const nameOf = (folderId: unknown): unknown => db.folders.find((f) => f['id'] === folderId)?.['name'];
const jobRow = (id: string): Row => jobs.rows.find((j) => j['id'] === id)!;
async function restoreDone(id: string): Promise<Row> {
  for (let i = 0; i < 500 && jobRow(id)['status'] === 'RUNNING'; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20)); // the lock is released after the job row is final
  return jobRow(id);
}
const metaOf = (j: Row): Row => j['progressMeta'] as Row;
const plainOf = async (key: string): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const c of await openDecryptedStream((await streamObject(key)).stream, backupKeyring())) parts.push(c as Buffer);
  return Buffer.concat(parts);
};

const backup = await runSingleMailboxBackup({ userId: 'alice', format: 'zip' });
assert.equal((await backup.done).status, 'COMPLETED');
const J = backup.jobId;
const KEY = jobRow(J)['downloadUrl'] as string;
const ref = () => resolveArchive({ jobId: J, key: null }, isSafeArchiveKey);

test('index: every row matches the manifest, the ZIP directory and the stored bytes; listed as a companion of the archive', async () => {
  assert.deepEqual(metaOf(jobRow(J))['extraKeys'], [indexKeyOf(KEY)]);
  assert.ok(s3Objects.has(indexKeyOf(KEY)));
  assert.equal(s3Objects.get(indexKeyOf(KEY))!.toString('latin1', 0, 4), s3Objects.get(KEY)!.toString('latin1', 0, 4), 'encrypted like the archive');
  const out = await openIndex(await ref(), 'admin');
  assert.equal(out.state, 'ready');
  if (out.state !== 'ready') return;
  const { header } = out.index;
  assert.ok(header.version === 1);
  const plain = await plainOf(KEY);
  assert.equal(header.archiveSha256, createHash('sha256').update(plain).digest('hex'));
  assert.equal(header.archiveSha256, jobRow(J)['sha256']);
  assert.deepEqual([header.mailboxId, header.userId, header.owner], ['mb-alice', 'alice', 'alice@x.test']);
  const zipPath = join(dir, 'a.zip');
  writeFileSync(zipPath, plain);
  const zip = await openZip(zipPath);
  const manifest = JSON.parse((await zip.read(zip.entries.find((e) => e.name.endsWith('manifest.json'))!, 1e6)).toString()) as { createdAt: string; folders: string[]; messages: Row[] };
  assert.equal(header.created, manifest.createdAt);
  let n = 0;
  for await (const r of readIndexRows(out.index.path)) {
    n++;
    const m = manifest.messages.find((x) => x['path'] === r.path)!;
    assert.deepEqual([header.folders[r.folder]!.name, r.flags, r.internalDate, r.sha256], [manifest.folders[m['folder'] as number], m['flags'], m['internalDate'], m['sha256']]);
    const e = zip.entries.find((x) => x.name === r.path)!;
    assert.deepEqual([r.offset, r.compressedSize, r.method, r.size], [e.localHeaderOffset, e.compressedSize, e.method, e.uncompressedSize]);
    assert.ok((await zip.read(e, 1e7)).equals([...originals.values()].find((o) => createHash('sha256').update(o.raw).digest('hex') === r.sha256)!.raw));
  }
  assert.equal(n, 5);
  await zip.close();
});

test('readPlainRange: only the frames around the range are fetched', async () => {
  const plain = await plainOf(KEY);
  assert.ok(plain.length > 2 * 65536 + 1000);
  for (const [at, len] of [[0, 10], [65530, 20], [70000, 5], [plain.length - 7, 7], [100, plain.length - 200]] as const) {
    assert.ok((await readPlainRange(KEY, at, len)).equals(plain.subarray(at, at + len)), `${at}+${len}`);
  }
  s3Requests.length = 0;
  await readPlainRange(KEY, 70000, 5);
  const [from, to] = /(\d+)-(\d+)/.exec(s3Requests.at(-1)!.range!)!.slice(1).map(Number) as [number, number];
  assert.equal(to - from + 1, 65536 + 16);
});

test('browse: folders, search, dates, paging fields; never message text', async () => {
  const f = await json(await get(`/archives/browse/folders?job=${J}`));
  assert.equal(f.status, 'ready');
  assert.deepEqual([f.owner, f.messages, f.skipped], [{ email: 'alice@x.test', mailboxId: 'mb-alice', exists: true }, 5, 0]);
  assert.deepEqual(f.folders.map((x: Row) => [x['name'], x['messages']]).sort(), [['Akten.2026', 2], ['INBOX', 3]]);
  const inbox = f.folders.find((x: Row) => x['name'] === 'INBOX').id;

  const all = await json(await get(`/archives/browse/messages?key=${encodeURIComponent(KEY)}`));
  assert.deepEqual([all.total, all.nextCursor, all.items.length], [5, null, 5]);
  assert.deepEqual(all.items.map((i: Row) => i['received']), [...all.items.map((i: Row) => i['received'])].sort().reverse(), 'newest first');
  assert.deepEqual(Object.keys(all.items[0]).sort(), ['attachments', 'folder', 'from', 'path', 'received', 'size', 'subject']);
  assert.ok(!JSON.stringify(all).includes('fuenf'));

  const list = async (q: string) => (await json(await get(`/archives/browse/messages?job=${J}&${q}`))).items.map((i: Row) => i['subject']);
  assert.deepEqual(await list(`folder=${inbox}`), ['Rechnung', 'Lange Nachricht', 'Angebot']);
  assert.deepEqual(await list('q=rechnung'), ['Rechnung 2', 'Rechnung']);
  assert.deepEqual(await list('q=CAROL&from=2026-10-02&to=2026-10-03'), ['Rechnung', 'Lange Nachricht'], 'both days inclusive');
  assert.deepEqual(await list('cursor=5'), []);
  assert.deepEqual(all.items.filter((i: Row) => i['attachments']).map((i: Row) => i['subject']), ['Lange Nachricht']);
  for (const q of ['', `job=${J}&key=x`, `job=${J}&folder=x`, `job=${J}&from=2026-13-01`, `job=${J}&cursor=-1`, 'key=../x.zip', `job=${J}&q=a&q=b`]) {
    assert.equal((await get(`/archives/browse/messages?${q}`)).status, 400, q);
  }
  assert.equal((await get('/archives/browse/folders?job=nope')).status, 404);
  assert.equal((await get('/archives/browse/folders?key=mailbox/alice/1.zip.enc')).status, 404);
});

test('restore-points: the backups of a mailbox by mailbox or user id', async () => {
  for (const id of ['mb-alice', 'alice']) {
    const p = await json(await get(`/restore-points?mailboxId=${id}`));
    assert.deepEqual(p.mailbox, { id: 'mb-alice', userId: 'alice', email: 'alice@x.test' });
    assert.deepEqual(p.items.map((i: Row) => [i['jobId'], i['browsable'], i['indexed'], i['format'], i['messageCount']]), [[J, true, true, 'zip', 5]]);
  }
  assert.deepEqual((await json(await get('/restore-points?mailboxId=mb-bob'))).items, []);
  assert.equal((await get('/restore-points')).status, 400);
});

let paths: Record<string, string>;
test('restore 3 of 5 deleted messages to their folders: byte-exact, flags, internal date; a second run adds nothing', async () => {
  const items = (await json(await get(`/archives/browse/messages?job=${J}`))).items as Array<Row & { path: string; received: string }>;
  paths = Object.fromEntries(items.map((i) => [`${i['subject'] as string}@${i.received.slice(8, 10)}`, i.path]));
  const wanted = ['Angebot@01', 'Lange Nachricht@02', 'Akte@04'].map((k) => paths[k]!);
  // the whole folder of one of them is gone as well
  db.messages.splice(0);
  db.folders.splice(db.folders.findIndex((f) => f['id'] === alice['Akten.2026']), 1);
  s3Requests.length = 0;
  const r = await post('/restore-items', { job: J, paths: wanted, target: 'original' });
  const body = await json(r);
  assert.equal(r.status, 202, JSON.stringify(body));
  assert.deepEqual([body.count, body.targetMailboxId, body.targetEmail, body.targetFolder], [3, 'mb-alice', 'alice@x.test', null]);
  const done = await restoreDone(body.jobId);
  assert.deepEqual([done['status'], metaOf(done)['imported'], metaOf(done)['failed']], ['COMPLETED', 3, 0]);
  assert.ok(s3Requests.filter((q) => q.method === 'GET' && q.key === KEY).every((q) => q.range), 'single messages: no whole download');
  assert.equal(mail('mb-alice').length, 3);
  for (const m of mail('mb-alice')) {
    const o = originals.get(m['subject'] as string)!;
    assert.ok(objects.get(m['storagePath'] as string)!.equals(o.raw));
    assert.deepEqual([[...(m['flags'] as string[])].sort(), (m['createdAt'] as Date).getTime(), nameOf(m['folderId'])], [[...o.flags].sort(), o.internal.getTime(), o.folder]);
  }
  const again = await restoreDone((await json(await post('/restore-items', { job: J, paths: wanted, target: 'original' }))).jobId);
  assert.deepEqual([metaOf(again)['imported'], metaOf(again)['duplicates']], [0, 3]);
  assert.equal(mail('mb-alice').length, 3);
});

test('restore a folder / everything into the restore folder or another mailbox (never into its own folders)', async () => {
  const f = await json(await get(`/archives/browse/folders?job=${J}`));
  const inbox = f.folders.find((x: Row) => x['name'] === 'INBOX').id;
  const own = await json(await post('/restore-items', { job: J, folder: inbox, target: 'restore-folder' }));
  assert.equal(own.targetFolder, f.restoreFolder);
  await restoreDone(own.jobId);
  assert.equal(mail('mb-alice').filter((m) => String(nameOf(m['folderId'])).startsWith(f.restoreFolder)).length, 3);

  const toBob = { key: KEY, all: true, target: 'mailbox', mailboxId: 'mb-bob' };
  for (const confirmTarget of [undefined, 'alice@x.test']) {
    const asked = await post('/restore-items', { ...toBob, confirmTarget });
    const { error, ...rest } = await json(asked);
    assert.deepEqual([asked.status, rest], [409, { code: 'RESTORE_TARGET_MISMATCH', archiveOwner: 'alice@x.test', target: 'bob@x.test', id: 'bob' }], error);
  }
  assert.equal(mail('mb-bob').length, 0, 'nothing written without the confirmation');
  const same = await post('/restore-items', { job: J, folder: inbox, target: 'mailbox', mailboxId: 'mb-alice' });
  assert.equal(same.status, 202, 'the mailbox of the backup needs no confirmation');
  await restoreDone((await json(same)).jobId);
  const other = await json(await post('/restore-items', { ...toBob, confirmTarget: 'bob' }));
  assert.deepEqual([other.count, other.targetEmail, other.targetFolder], [5, 'bob@x.test', f.restoreFolder]);
  assert.equal((await restoreDone(other.jobId))['status'], 'COMPLETED');
  assert.equal(mail('mb-bob').length, 5);
  assert.ok(mail('mb-bob').every((m) => String(nameOf(m['folderId'])).startsWith(f.restoreFolder)));
});

test('more than 100 messages: one download of the archive, the same result', async () => {
  const id = addMailbox('dave', ['INBOX'])['INBOX'];
  for (let i = 1; i <= 101; i++) {
    const raw = crlf('From: carol@x.test', `Subject: n${i}`, `Message-ID: <n${i}@x.test>`, '', `text ${i}`);
    db.messages.push({
      id: `d-${i}`, folderId: id, uid: i, modSeq: BigInt(i), flags: [], toAddrs: [], ccAddrs: [], bccAddrs: [], subject: `n${i}`, fromAddr: 'carol@x.test', fromName: '',
      messageId: null, date: new Date(), bodyText: '', bodyHtml: '', deletedAt: null, createdAt: day(i), rawSize: raw.length, storagePath: (await storeRawMessage(raw)).storagePath,
    });
  }
  const b = await runSingleMailboxBackup({ userId: 'dave', format: 'zip' });
  await b.done;
  db.messages.splice(0, db.messages.length, ...db.messages.filter((m) => m['folderId'] !== id));
  const r = await json(await post('/restore-items', { job: b.jobId, all: true, target: 'original' }));
  assert.equal(metaOf(await restoreDone(r.jobId))['imported'], 101);
  assert.equal(mail('mb-dave').length, 101);
  const key = jobRow(b.jobId)['downloadUrl'] as string;
  assert.ok(s3Requests.some((q) => q.method === 'GET' && q.key === key && !q.range));

  // a damaged first frame fails the job, not the process
  const good = s3Objects.get(key)!;
  const bad = Buffer.from(good);
  bad[HEADER_LENGTH]! ^= 1;
  s3Objects.set(key, bad);
  const failed = await json(await post('/restore-items', { job: b.jobId, all: true, target: 'restore-folder' }));
  assert.equal((await restoreDone(failed.jobId))['status'], 'FAILED');
  s3Objects.set(key, good);
  assert.equal(mail('mb-dave').length, 101);
});

test('a selected message that the downloaded archive does not hold counts as failed', async () => {
  const out = await openIndex(await ref(), 'admin');
  assert.ok(out.state === 'ready');
  const row = (await readIndexRows(out.index.path).next()).value!;
  const path = join(dir, 'missing.zip');
  writeFileSync(path, await plainOf(KEY));
  const items = [];
  for await (const i of archiveItems(path, [{ row, folder: 'INBOX' }, { row: { ...row, path: 'mail/INBOX/gone.eml' }, folder: 'INBOX' }], { maxMessageBytes: 1e8 }, {} as never)) items.push([i.ref, i.raw !== null]);
  assert.deepEqual(items, [[row.path, true], ['mail/INBOX/gone.eml', false]]);
});

test('restore refusals: selection, target, quota (with override), busy mailbox, original mailbox gone', async () => {
  const one = [paths['Angebot@01']];
  const code = async (body: unknown): Promise<unknown[]> => { const r = await post('/restore-items', body); return [r.status, (await json(r)).code]; };
  for (const body of [
    { job: J, paths: one }, { job: J, target: 'original' }, { job: J, paths: [], target: 'original' }, { job: J, paths: one, all: true, target: 'original' },
    { job: J, all: 'yes', target: 'original' }, { job: J, paths: one, target: 'mailbox' }, { job: J, paths: one, target: 'original', mailboxId: 'mb-bob' },
    { paths: one, target: 'original' }, { job: J, paths: Array.from({ length: 1001 }, (_, i) => `p${i}`), target: 'original' },
  ]) assert.equal((await code(body))[0], 400, JSON.stringify(body).slice(0, 80));
  assert.deepEqual(await code({ job: J, paths: [...one, '../../etc/passwd'], target: 'original' }), [400, 'ITEMS_NOT_FOUND']);
  assert.deepEqual(await code({ job: J, folder: 99, target: 'original' }), [400, 'ITEMS_NOT_FOUND']);
  assert.equal((await code({ job: J, paths: one, target: 'mailbox', mailboxId: 'nope' }))[0], 404);

  const user = db.users.find((u) => u['id'] === 'alice')!;
  const box = db.mailboxes.find((m) => m['id'] === 'mb-alice')!;
  user['quotaBytes'] = 10n;
  resetQuotaCache();
  assert.deepEqual(await code({ job: J, paths: one, target: 'original' }), [409, 'RESTORE_OVER_QUOTA']);
  const forced = await post('/restore-items', { job: J, paths: one, target: 'original', force: true });
  assert.equal(forced.status, 202);
  await restoreDone((await json(forced)).jobId);

  user['quotaBytes'] = 0n;
  resetQuotaCache();

  await redis.set(LOCK_KEYS.restore('mb-alice'), 'someone');
  assert.deepEqual(await code({ job: J, paths: one, target: 'original' }), [409, 'RESTORE_BUSY']);
  await redis.eval('"del"', 1, LOCK_KEYS.restore('mb-alice'), 'someone');

  const at = db.mailboxes.indexOf(box);
  db.mailboxes.splice(at, 1);
  assert.deepEqual(await code({ job: J, paths: one, target: 'original' }), [409, 'ORIGINAL_MAILBOX_GONE']);
  jobs.add({ id: 'before', userId: 'alice', downloadUrl: 'mailbox/alice/1600000000000.zip.enc', createdAt: day(1) }); // names no mailbox id
  for (const id of ['alice', 'mb-alice']) {
    assert.deepEqual((await json(await get(`/restore-points?mailboxId=${id}`))).items.map((i: Row) => i['jobId']), [J, 'before'], `the backups of a deleted mailbox are still found by ${id}`);
  }
  assert.deepEqual((await json(await get('/restore-points?mailboxId=nobody'))).items, []);
  db.mailboxes.push(box);
});

test('download: one message as .eml with its original bytes, several as a ZIP in their folders', async () => {
  const one = await post('/archives/download-items', { job: J, paths: [paths['Angebot@01']] });
  assert.equal(one.headers.get('content-type'), 'message/rfc822');
  assert.match(one.headers.get('content-disposition')!, /^attachment; filename="2026-10-01-Angebot\.eml"/);
  assert.equal(one.headers.get('x-backup-items'), '1');
  assert.ok(Buffer.from(await one.arrayBuffer()).equals(originals.get('Angebot')!.raw));

  const all = await post('/archives/download-items', { job: J, all: true });
  assert.equal(all.headers.get('content-type'), 'application/zip');
  const file = join(dir, 'download.zip');
  writeFileSync(file, Buffer.from(await all.arrayBuffer()));
  const zip = await openZip(file);
  assert.equal(zip.entries.length, 5);
  assert.equal(zip.entries.filter((e) => e.name.startsWith('INBOX/')).length, 3);
  for (const e of zip.entries) {
    const [, subject] = /\d{4}-\d\d-\d\d-(.*)\.eml$/.exec(e.name)!;
    assert.ok((await zip.read(e, 1e7)).equals(originals.get(subject!)!.raw), e.name);
  }
  await zip.close();
});

test('download file names: no path, control or header characters, clashes numbered', () => {
  const row = { subject: '../..\\a"b\r\nX: 1\u202egnp', internalDate: '2026-10-01T00:00:00.000Z', date: null };
  assert.ok(!/[\\/:"\r\n\u202e]/.test(emlBaseName(row)), emlBaseName(row));
  assert.equal(emlBaseName({ subject: ' ', internalDate: null, date: null }), 'ohne-datum-ohne-betreff');
  assert.doesNotThrow(() => encodeURIComponent(emlBaseName({ ...row, subject: '😀'.repeat(200) })), 'cut between characters');
  assert.equal(attachmentDisposition('Größe "1".eml'), `attachment; filename="Gr__e _1_.eml"; filename*=UTF-8''Gr%C3%B6%C3%9Fe%20%221%22.eml`);
  const picked = { row, folder: '..' } as never;
  const names = zipEntryNames([picked, picked]);
  assert.ok(names.every((n) => n.split('/').every((s) => s && s !== '..')) && names[0] !== names[1], names.join());
  const of = (subject: string) => ({ row: { ...row, subject }, folder: 'A' }) as never;
  assert.deepEqual(zipEntryNames(['x', 'x (2)', 'X', 'x'].map(of)).map((n) => n.slice('A/2026-10-01-'.length)), ['x.eml', 'x (2).eml', 'X (3).eml', 'x (4).eml']);
  const started = Date.now();
  assert.equal(new Set(zipEntryNames(Array.from({ length: 20_000 }, () => of('x')))).size, 20_000);
  assert.ok(Date.now() - started < 5000, 'linear in the number of equal names');
});

test('a changed frame is refused: nothing restored, no file delivered', async () => {
  const good = s3Objects.get(KEY)!;
  const bad = Buffer.from(good);
  bad[good.length >> 1]! ^= 1;
  s3Objects.set(KEY, bad);
  try {
    const before = mail('mb-bob').length;
    await assert.rejects(readPlainRange(KEY, 70_000, 10), /authentication failed in frame 1/);
    const dl = await post('/archives/download-items', { job: J, paths: [paths['Lange Nachricht@02']] });
    assert.equal(dl.status, 422);
    const r = await json(await post('/restore-items', { job: J, paths: [paths['Lange Nachricht@02']], target: 'mailbox', mailboxId: 'mb-bob', confirmTarget: 'bob@x.test' }));
    assert.equal((await restoreDone(r.jobId))['status'], 'FAILED');
    assert.equal(mail('mb-bob').length, before);
    await assert.rejects(post('/archives/download-items', { job: J, all: true }).then((x) => (x.ok ? x.arrayBuffer() : Promise.reject(new Error(String(x.status))))), 'broken off, never a complete file');
  } finally {
    s3Objects.set(KEY, good);
  }
});

test('a truncated or exchanged archive delivers nothing', async () => {
  const good = s3Objects.get(KEY)!;
  const other = await runSingleMailboxBackup({ userId: 'bob', format: 'zip' });
  await other.done;
  try {
    for (const [what, bytes] of [['truncated', good.subarray(0, 60_000)], ['exchanged', s3Objects.get(jobRow(other.jobId)['downloadUrl'] as string)!]] as const) {
      s3Objects.set(KEY, bytes);
      assert.equal((await post('/archives/download-items', { job: J, paths: [paths['Lange Nachricht@02']] })).status, 422, what);
      const before = db.messages.length;
      const r = await json(await post('/restore-items', { job: J, paths: [paths['Lange Nachricht@02']], target: 'restore-folder' }));
      if (r.jobId) assert.equal((await restoreDone(r.jobId))['status'], 'FAILED', what);
      assert.equal(db.messages.length, before, what);
    }
  } finally {
    s3Objects.set(KEY, good);
  }
});

test('a damaged index, or the index of another archive, is not used: it is built again', async () => {
  for (const spoil of ['damaged', 'exchanged']) {
    const b = await runSingleMailboxBackup({ userId: 'bob', format: 'zip' });
    await b.done;
    const key = jobRow(b.jobId)['downloadUrl'] as string;
    const index = Buffer.from(s3Objects.get(spoil === 'exchanged' ? indexKeyOf(KEY) : indexKeyOf(key))!);
    if (spoil === 'damaged') index[HEADER_LENGTH]! ^= 1;
    s3Objects.set(indexKeyOf(key), index);
    assert.equal((await get(`/archives/browse/folders?job=${b.jobId}`)).status, 202, spoil);
    await indexJobDone(key);
    const f = await json(await get(`/archives/browse/folders?job=${b.jobId}`));
    assert.deepEqual([f.status, f.owner.email, f.messages], ['ready', 'bob@x.test', mail('mb-bob').length], spoil);
  }
});

test('client abort: the download stops reading the backup', async () => {
  const raw = randomBytes(1024 * 1024);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  const stored = Buffer.concat([local, raw]);
  let reads = 0;
  const reader = { size: stored.length, read: async (o: number, n: number) => { reads++; return stored.subarray(o, o + n); } };
  const row = { path: 'mail/INBOX/1.eml', subject: 'x', internalDate: null, date: null, method: 0, offset: 0, compressedSize: raw.length, size: raw.length, sha256: createHash('sha256').update(raw).digest('hex') };
  let ended: Promise<unknown> = Promise.resolve();
  const srv = http.createServer((_req, res) => {
    ended = zipMessages(zipReader(reader, 1e8), Array.from({ length: 300 }, () => ({ row, folder: 'INBOX' })) as never, raw, res).then(() => 'complete', () => 'broken off');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const abort = new AbortController();
  const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/`, { signal: abort.signal });
  await r.body!.getReader().read();
  abort.abort();
  assert.equal(await ended, 'broken off');
  const after = reads;
  await new Promise((done) => setTimeout(done, 50));
  assert.ok(reads === after && reads < 600, `${reads} reads`);
  srv.close();
});

test('client gone before the first byte, or while a message is read: the download ends, the process goes on', async () => {
  const picked = Array.from({ length: 3 }, (_, i) => ({ row: { path: `mail/INBOX/${i}.eml`, subject: 'x', internalDate: null, date: null }, folder: 'INBOX' })) as never;
  let reads = 0;
  const gone = new PassThrough().destroy();
  await zipMessages(async () => { reads++; return Buffer.from('x'); }, picked, Buffer.from('x'), gone);
  assert.equal(reads, 0);
  // gone right after the check for it: only the listener on the archive is left
  let asked = 0;
  const late = Object.defineProperty(new PassThrough().destroy(), 'destroyed', { get: () => asked++ > 0 });
  await assert.rejects(zipMessages(async () => Buffer.from('x'), picked, Buffer.from('x'), late));
  const out = new PassThrough().resume();
  await assert.rejects(zipMessages(async () => {
    out.destroy();
    await new Promise((r) => setTimeout(r, 20));
    throw new Error('read stopped');
  }, picked, Buffer.from('x'), out));
  await new Promise((r) => setTimeout(r, 20)); // an error without a listener would fail this test
});

test('service start removes left-over temp directories, only its own', async () => {
  const root = join(dir, 'tmp');
  for (const d of ['coremail-restore-aB3xYz', 'coremail-restore-notours', 'coremail-system-aB3xYz']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'coremail-restore-aB3xYz', 'index.ndjson'), 'x');
  writeFileSync(join(root, 'coremail-restore-abcdef'), 'a file');
  assert.equal(await removeStaleTempDirs(root), 1);
  assert.deepEqual(['coremail-restore-aB3xYz', 'coremail-restore-notours', 'coremail-system-aB3xYz', 'coremail-restore-abcdef'].map((d) => existsSync(join(root, d))), [false, true, true, true]);
});

/** Stores a ZIP without index as a finished backup job. */
async function oldArchive(id: string, s3Key: string, entries: Record<string, Buffer | string>, job: Row = {}, spoil: (zip: Buffer) => Buffer = (b) => b): Promise<string> {
  const zip = archiver('zip', { store: true });
  const parts: Buffer[] = [];
  zip.on('data', (c: Buffer) => parts.push(c));
  for (const [name, data] of Object.entries(entries)) zip.append(data, { name });
  await zip.finalize();
  const file = join(dir, `${id}.zip`);
  writeFileSync(file, spoil(Buffer.concat(parts)));
  const { key } = await uploadToS3(file, s3Key, 'application/zip');
  jobs.add({ id, userId: null, downloadUrl: key, createdAt: day(3), ...job });
  return key;
}

test('an old archive with a damaged first frame: the browse request fails, the process lives', async () => {
  const key = await oldArchive('frame0', 'mailbox/bob/1700000000002.zip', { 'mail/INBOX/1.eml': originals.get('Lange Nachricht')!.raw }, { userId: 'bob' });
  s3Objects.get(key)![HEADER_LENGTH]! ^= 1;
  await get('/archives/browse/folders?job=frame0');
  await indexJobDone(key);
  const r = await get('/archives/browse/folders?job=frame0');
  assert.deepEqual([r.status, (await json(r)).code], [422, 'BACKUP_INDEX_FAILED']);
});

test('unreadable messages of an old archive are counted: folders answer, restore result, download header', async () => {
  const bad = originals.get('Akte')!.raw;
  const key = await oldArchive('part', 'mailbox/bob/1700000000003.zip', { 'mail/INBOX/1.eml': originals.get('Angebot')!.raw, 'mail/INBOX/2.eml': bad }, { userId: 'bob' }, (zip) => {
    zip[zip.indexOf(bad)]! ^= 1; // CRC mismatch
    return zip;
  });
  await get('/archives/browse/folders?job=part');
  await indexJobDone(key);
  const f = await json(await get('/archives/browse/folders?job=part'));
  assert.deepEqual([f.messages, f.skipped], [1, 1]);
  const all = await json(await post('/restore-items', { job: 'part', all: true, target: 'original' }));
  assert.deepEqual([all.count, all.skipped], [1, 1]);
  const done = await restoreDone(all.jobId);
  assert.deepEqual([done['status'], metaOf(done)['imported'], metaOf(done)['skipped']], ['COMPLETED', 1, 1]);
  assert.match(done['errorMsg'] as string, /1 Nachrichten dieser Sicherung sind nicht lesbar/);
  assert.equal((await post('/archives/download-items', { job: 'part', all: true })).headers.get('x-backup-skipped'), '1');
  assert.equal((await post('/archives/download-items', { job: 'part', paths: ['mail/INBOX/1.eml'] })).headers.get('x-backup-skipped'), '0', 'nothing of the selection is missing');
});

test('a deleted shared mailbox is not replaced by a new one with its address', async () => {
  const shared = (id: string) => ({ id, userId: null, sharedBoxId: `sb-${id}`, uidNext: 1, highestModSeq: 1n, user: null, sharedBox: { email: 'team@x.test' } });
  db.mailboxes.push(shared('mb-team-new'));
  const entries = { 'mail/INBOX/1.eml': originals.get('Angebot')!.raw };
  const ready = async (id: string, key: string) => { await get(`/archives/browse/folders?job=${id}`); await indexJobDone(key); return json(await get(`/archives/browse/folders?job=${id}`)); };
  const gone = await oldArchive('team', 'full-backup/2026-01-04/run/shared/team_at_x.test.zip', entries, { progressMeta: { mailboxId: 'mb-team-old' } });
  assert.deepEqual((await ready('team', gone)).owner, { email: 'team@x.test', mailboxId: null, exists: false });
  const r = await post('/restore-items', { job: 'team', all: true, target: 'original' });
  assert.deepEqual([r.status, (await json(r)).code], [409, 'ORIGINAL_MAILBOX_GONE']);
  const into = await post('/restore-items', { job: 'team', all: true, target: 'mailbox', mailboxId: 'mb-team-new' });
  assert.deepEqual([into.status, (await json(into)).code], [409, 'RESTORE_TARGET_MISMATCH'], 'the successor only after a confirmation');
  // without a recorded id the address is all there is
  const byName = await oldArchive('team2', 'full-backup/2026-01-04/run2/shared/team_at_x.test.zip', entries);
  assert.equal((await ready('team2', byName)).owner.exists, true);
  db.mailboxes.pop();
});

test('an old archive (no index, no manifest) is indexed by a job on the first open; it is no backup run', async () => {
  const file = join(dir, 'old.zip');
  const zip = archiver('zip');
  const written = new Promise((r) => { zip.pipe(createWriteStream(file)).on('close', () => r(null)); });
  zip.append(originals.get('Angebot')!.raw, { name: 'mail/INBOX/7.eml' });
  zip.append(originals.get('Akte')!.raw, { name: 'mail/Alte Akten/8.eml' });
  zip.append('BEGIN:VCALENDAR', { name: 'calendar/x.ics' });
  await zip.finalize();
  await written;
  const { key } = await uploadToS3(file, 'mailbox/bob/1700000000000.zip', 'application/zip');
  jobs.add({ id: 'old', userId: 'bob', downloadUrl: key, createdAt: day(3), progressMeta: { phase: 'done' } });
  let release = (): void => undefined;
  s3Hold.set(key, new Promise((r) => { release = r; }));

  const [a, b] = await Promise.all([get('/archives/browse/folders?job=old'), get('/archives/browse/folders?job=old')]);
  const first = await json(a);
  assert.deepEqual([a.status, b.status, first.status], [202, 202, 'preparing']);
  assert.equal((await json(b)).jobId, first.jobId, 'one job per archive');
  const refused = await post('/restore-items', { job: 'old', all: true, target: 'original' });
  assert.deepEqual([refused.status, (await json(refused)).code], [409, 'BACKUP_PREPARING']);
  s3Hold.delete(key);
  release();
  await indexJobDone(key);
  const row = jobRow(first.jobId);
  assert.deepEqual([row['scope'], row['status'], row['messageCount'], row['downloadUrl']], ['index', 'COMPLETED', 2, null]);
  assert.deepEqual(metaOf(jobRow('old'))['extraKeys'], [indexKeyOf(key)]);

  const f = await json(await get('/archives/browse/folders?job=old'));
  assert.deepEqual(f.folders.map((x: Row) => x['name']), ['INBOX', 'Alte Akten']);
  assert.equal(f.restoreFolder, 'Wiederhergestellt 2026-01-04');
  const m = await json(await get('/archives/browse/messages?job=old&q=akte'));
  assert.deepEqual([m.items[0].subject, m.items[0].from, m.items[0].received], ['Akte', { name: 'Carol', address: 'carol@x.test' }, '2026-11-04T10:00:00.000Z']);

  assert.ok(![...(await loadRuns(null)).runs].some((r) => r.id === first.jobId));
  assert.ok(!(await listRuns({}, new Date(), { since: day(0), retention: async () => null })).items.some((r) => r.scope === 'index'));
  assert.equal(await setRunPin(first.jobId, { userId: 'admin', note: null }), 'not-found');
  row['createdAt'] = day(0);
  await dailyExpiry(day(30), { redis: redis as never });
  assert.ok(!jobs.rows.includes(row as never), 'its row is removed after a week');
});

test('an archive that differs from its recorded checksum gets no index; MBOX backups cannot be browsed', async () => {
  const file = join(dir, 'old.zip');
  const { key } = await uploadToS3(file, 'mailbox/bob/1700000000001.zip', 'application/zip');
  jobs.add({ id: 'wrong', userId: 'bob', downloadUrl: key, createdAt: day(3), sha256: 'f'.repeat(64) });
  assert.equal((await get('/archives/browse/folders?job=wrong')).status, 202);
  await indexJobDone(key);
  const r = await get('/archives/browse/folders?job=wrong');
  assert.deepEqual([r.status, (await json(r)).code], [422, 'BACKUP_INDEX_FAILED']);
  assert.ok(!s3Objects.has(indexKeyOf(key)));
  jobs.add({ id: 'mbox', userId: 'bob', downloadUrl: 'mailbox/bob/1.mbox.enc', createdAt: day(3) });
  const mbox = await get('/archives/browse/folders?job=mbox');
  assert.deepEqual([mbox.status, (await json(mbox)).code], [409, 'BACKUP_NOT_BROWSABLE']);
});

test('unpacked indexes: capped, and gone with the archive', async () => {
  await get(`/archives/browse/folders?job=${J}`);
  assert.ok(cachedKeys().includes(KEY) && cachedKeys().length > 1);
  const next = await runSingleMailboxBackup({ userId: 'bob', format: 'zip' });
  await next.done;
  cacheLimits.totalBytes = 1;
  await get(`/archives/browse/folders?job=${next.jobId}`);
  assert.deepEqual(cachedKeys(), [jobRow(next.jobId)['downloadUrl']], 'the least recently used ones went, the open one stays');
  cacheLimits.totalBytes = 1024 ** 3;
  await get(`/archives/browse/folders?job=${J}`);
  const archive = s3Objects.get(KEY)!;
  s3Objects.delete(KEY);
  assert.equal((await get(`/archives/browse/folders?job=${J}`)).status, 404);
  assert.ok(!cachedKeys().includes(KEY));
  s3Objects.set(KEY, archive);
});

test('deleting an archive by its key removes its index', async () => {
  const b = await runSingleMailboxBackup({ userId: 'bob', format: 'zip' });
  await b.done;
  const key = jobRow(b.jobId)['downloadUrl'] as string;
  assert.ok(s3Objects.has(indexKeyOf(key)));
  await deleteArchive(key);
  assert.ok(!s3Objects.has(key) && !s3Objects.has(indexKeyOf(key)));
});

test('full backup: every archive has its index with the same Object Lock date; expiry removes both', async () => {
  s3Lock.enabled = true;
  await bucketLockState(true);
  settings.add({ id: 'singleton', objectLockEnabled: true, objectLockMode: 'GOVERNANCE', objectLockDays: 5, manualRetentionDays: null });
  s3Requests.length = 0;
  const full = await runFullBackup({ scheduleId: 's-exp' });
  assert.equal((await full.done).status, 'COMPLETED');
  const children = jobs.rows.filter((j) => j['parentJobId'] === full.jobId);
  assert.equal(children.length, 3);
  for (const c of children) {
    const key = c['downloadUrl'] as string;
    const puts = [key, indexKeyOf(key)].map((k) => s3Requests.find((q) => q.method === 'PUT' && q.key === k)?.lockUntil);
    assert.ok(puts[0] && puts[0] === puts[1], `${puts.join()}`);
    assert.equal(c['sha256'], createHash('sha256').update(await plainOf(key)).digest('hex'), 'ties the index to this archive');
  }
  s3Lock.enabled = false;
  await bucketLockState(true);
  settings.rows.length = 0;

  for (const j of [jobRow(full.jobId), ...children]) j['createdAt'] = day(1);
  const newer = await runFullBackup({ scheduleId: 's-exp' });
  await newer.done;
  await expireRuns({ id: 's-exp', name: 'x' }, { retentionDays: 7 }, new Date(), { since: day(0), redis: redis as never });
  for (const c of children) assert.equal(c['downloadUrl'], null);
  assert.ok(![...s3Objects.keys()].some((k) => k.includes(`/${full.jobId}/`)), 'archives and indexes gone');
  assert.ok([...s3Objects.keys()].some((k) => k.includes(`/${newer.jobId}/`) && k.endsWith('.index.enc')));
});
