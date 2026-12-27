/**
 * All backups on the external storage, against real storages instead of the in-memory ones of the tests:
 * backup, move, new backup, restore byte by byte, expiry, collector, clearing the old place, the way back.
 * The database and the mail store are in memory; the storages are the ones the environment names.
 * Not part of `npm test`: scripts/store-move-proof.sh starts the storages in containers and runs this.
 *
 *   S3_ENDPOINT, S3_ACCESS_KEY, S3_SECRET_KEY, BACKUP_BUCKET   the storage of the configuration
 *   PROOF_TARGET = s3 | folder; s3: PROOF_S3_ENDPOINT, PROOF_S3_ACCESS_KEY, PROOF_S3_SECRET_KEY, PROOF_S3_BUCKET
 *   PROOF_MB    size of the mail data (default 64)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { audits, fakeRedis, jobs, schedules, settings, storeRuns } from '../test-support/fake-db.js';

type Row = Record<string, unknown>;
const mail = new Map<string, Buffer>();
(globalThis as Row)['__objectStore'] = {
  driver: 'filesystem', location: 'memory', init: async () => ({ lifecycle: false }),
  put: async (key: string, data: Buffer) => { mail.set(key, Buffer.from(data)); },
  get: async (key: string) => { const d = mail.get(key); if (!d) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' }); return Buffer.from(d); },
  exists: async (key: string) => mail.has(key),
  stat: async (key: string) => (mail.has(key) ? { size: mail.get(key)!.length, lastModified: new Date() } : null),
  delete: async (key: string) => { mail.delete(key); },
};
const { createFake, emptyDb } = await import('../../../storage/src/test-support/mailbox-fake.js');
const db = emptyDb();
const empty = { findMany: async () => [], findFirst: async () => null };
(globalThis as Row)['__prisma'] = {
  ...createFake(db), backupJob: jobs.api, backupSettings: settings.api, backupSchedule: schedules.api, auditLog: audits.api, backupStoreRun: storeRuns.api,
  contact: empty, contactGroup: empty, calendar: empty, note: empty, notebook: empty, notebookShare: empty,
  task: empty, taskList: empty, taskAttachment: empty, taskListShare: empty,
};
const redis = fakeRedis();
(globalThis as Row)['__backupRedis'] = redis;

const { storeRawMessage } = await import('@coremail/storage');
const { peekRedisClient } = await import('@coremail/core');
const { runFullBackup } = await import('../scheduler/index.js');
const { expireRuns } = await import('../scheduler/backup-runs.js');
const { readIndexRows } = await import('../catalogue/index-file.js');
const { openSnapshot } = await import('../store/snapshot-read.js');
const { objectReader } = await import('../store/io.js');
const { startGc } = await import('../store/gc.js');
const { backupKeyring, backupStore, clientAt, collectorAccess, ensureBackupBucket, place, recordStorePlace } = await import('./s3.js');
const { checkTarget, saveTarget } = await import('./copy-target.js');
const { loadMove, moveIdle, OWN_ROOTS, startCleanup, startMove } = await import('./store-move.js');

const kind = process.env['PROOF_TARGET'] === 'folder' ? 'folder' : 's3';
const megabytes = Number(process.env['PROOF_MB'] ?? 64);
const dir = mkdtempSync(join(tmpdir(), 'cm-proof-'));
if (kind === 'folder') process.env['BACKUP_COPY_PATH'] = mkdtempSync(join(tmpdir(), 'cm-proof-folder-'));
after(() => { peekRedisClient()?.disconnect(); rmSync(dir, { recursive: true, force: true }); if (kind === 'folder') rmSync(process.env['BACKUP_COPY_PATH']!, { recursive: true, force: true }); });

// a folder of this test is no mount of its own: the check of a real share is not what is proven here
const deps = { waitMs: 200, target: { mounted: async () => true } };
const say = (text: string): void => { console.log(`PROOF ${text}`); };
const done = async (run: { done: Promise<{ status: string }> }): Promise<void> => {
  assert.equal((await run.done).status, 'COMPLETED');
  for (let i = 0; i < 3000 && storeRuns.rows.some((r) => r['status'] === 'RUNNING'); i++) await new Promise((r) => setTimeout(r, 20));
};
/** Every backup object a storage holds, with its size. */
async function held(where: 'default' | 'target'): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const root of OWN_ROOTS) {
    let token: string | undefined;
    do {
      const page = await clientAt(where).send(new ListObjectsV2Command({ Bucket: '', Prefix: root, ...(token ? { ContinuationToken: token } : {}) }));
      for (const o of page.Contents ?? []) out.set(o.Key!, o.Size ?? 0);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
  return out;
}
const originals = new Map<string, Buffer>();
let uid = 0;
async function addMessage(subject: string, body: Buffer): Promise<void> {
  const raw = Buffer.concat([Buffer.from(`From: carol@x.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@x.test>\r\n\r\n`), body]);
  originals.set(subject, raw);
  db.messages.push({
    id: `m-${++uid}`, folderId: 'f-alice', uid, modSeq: BigInt(uid), flags: [], toAddrs: ['alice@x.test'], ccAddrs: [], bccAddrs: [], replyTo: null, inReplyTo: null,
    subject, fromAddr: 'carol@x.test', fromName: 'Carol', messageId: `<${subject}@x.test>`, date: new Date(), bodyText: '', bodyHtml: '',
    deletedAt: null, createdAt: new Date(), rawSize: raw.length, storagePath: (await storeRawMessage(raw)).storagePath,
  });
}
/** Every message the newest backup of the mailbox lists reads back from the storage in use exactly as it was stored. */
async function restoresExactly(subjects: string[]): Promise<void> {
  const index = jobs.rows.filter((j) => j['status'] === 'COMPLETED' && String(j['downloadUrl'] ?? '').endsWith('.snap.enc')).at(-1)!['downloadUrl'] as string;
  const tmp = mkdtempSync(join(dir, 'idx-'));
  const { path, header } = await openSnapshot(index, backupStore(), tmp);
  const read = objectReader(backupStore().io, backupKeyring(), header.keyId, 1e9);
  const seen: string[] = [];
  for await (const row of readIndexRows(path)) {
    assert.ok((await read(row.sha256)).equals(originals.get(row.subject!)!), `${row.subject} is not what was stored`);
    seen.push(row.subject!);
  }
  assert.deepEqual(seen.sort(), [...subjects].sort());
}

test(`all backups on the external storage (${kind}), against real storages`, { timeout: 30 * 60_000 }, async () => {
  db.users.push({ id: 'alice', email: 'alice@x.test', active: true, quotaBytes: 0n, usedBytes: 0n });
  db.mailboxes.push({ id: 'mb-alice', userId: 'alice', sharedBoxId: null, uidNext: 100, highestModSeq: 100n, user: { email: 'alice@x.test' }, sharedBox: null });
  db.folders.push({ id: 'f-alice', mailboxId: 'mb-alice', name: 'INBOX', displayName: 'INBOX', parentId: null, totalCount: 0, unreadCount: 0 });
  schedules.add({ id: 's', name: 'Nacht' });
  await ensureBackupBucket();
  const first = ['klein', 'weg', ...Array.from({ length: Math.max(1, Math.round(megabytes / 8)) }, (_, i) => `gross-${i}`)];
  await addMessage('klein', Buffer.from('ein kurzer Text\r\n'));
  await addMessage('weg', randomBytes(300_000));
  for (const s of first.slice(2)) await addMessage(s, randomBytes(8 * 1024 * 1024));

  // 1. a backup on the storage of the configuration
  await done(await runFullBackup({ scheduleId: 's', format: 'snapshot' }));
  await restoresExactly(first);
  const atStart = await held('default');
  say(`backup 1: ${atStart.size} objects, ${Math.round([...atStart.values()].reduce((a, b) => a + b, 0) / 2 ** 20)} MB on the storage of the configuration`);

  // 2. the external storage is set up and checked, then everything moves
  const config = kind === 'folder'
    ? { kind: 'folder' as const, mode: 'overflow' as const, secret: '', hostKey: '' }
    : { kind: 's3' as const, mode: 'overflow' as const, hostKey: '', endpoint: process.env['PROOF_S3_ENDPOINT']!, region: 'us-east-1', bucket: process.env['PROOF_S3_BUCKET']!, accessKey: process.env['PROOF_S3_ACCESS_KEY']!, secret: process.env['PROOF_S3_SECRET_KEY']! };
  await checkTarget(config, process.env, deps.target);
  await saveTarget(config, 'proof', { at: new Date().toISOString(), ok: true, write: true, read: true, delete: true });
  await recordStorePlace();
  let t0 = Date.now();
  assert.deepEqual(await startMove('target', 'proof', deps), { ok: true });
  await moveIdle();
  let m = await loadMove();
  assert.deepEqual([m?.state, m?.error, (await place(true)).main], ['done', undefined, 'target']);
  const there = await held('target');
  assert.deepEqual([...there].sort(), [...atStart].sort(), 'the external storage holds exactly what the other one held');
  assert.deepEqual([...await held('default')].sort(), [...atStart].sort(), 'nothing was deleted at the storage the backups left');
  const secs = (Date.now() - t0) / 1000;
  say(`move there: ${m!.copied} objects, ${Math.round(m!.bytes / 2 ** 20)} MB in ${secs.toFixed(1)} s = ${(secs / (m!.bytes / 2 ** 30)).toFixed(0)} s per GB, ${m!.pass - 1} passes`);
  await restoresExactly(first);

  // 3. a new backup goes to the external storage and nowhere else
  db.messages.splice(db.messages.findIndex((x) => x['subject'] === 'weg'), 1);
  await addMessage('neu', randomBytes(500_000));
  const second = first.filter((s) => s !== 'weg').concat('neu');
  await done(await runFullBackup({ scheduleId: 's', format: 'snapshot' }));
  await restoresExactly(second);
  assert.deepEqual([...await held('default')].sort(), [...atStart].sort(), 'the new backup wrote nothing to the storage the backups left');
  assert.ok((await held('target')).size > there.size);

  // 4. the first backup expires, and the collector removes what only it listed
  const old = new Date(Date.now() - 60 * 86_400_000);
  const runs = jobs.rows.filter((j) => j['scheduleId'] === 's' && !j['parentJobId']);
  for (const j of jobs.rows) if (j['id'] === runs[0]!['id'] || j['parentJobId'] === runs[0]!['id']) j['createdAt'] = old;
  assert.ok(await expireRuns({ id: 's', name: 'Nacht' }, { retentionDays: 7 }, new Date(), { redis: redis as never, since: new Date(0) }) >= 1, 'the first backup expired');
  const before = (await held('target')).size;
  let deleted = 0;
  for (let i = 0; i < 2; i++) {
    const pass = await startGc(backupStore(), collectorAccess(), { triggeredBy: 'CRON', dryRun: false, limits: { graceMs: 0, maxDeletePercent: 100 }, onProblem: (p) => { say(`collector: ${p}`); } });
    deleted += (await pass.done).deleted;
  }
  assert.ok(deleted >= 1, 'the collector removed the object of the deleted message');
  await restoresExactly(second);
  say(`expiry and collector: ${before} -> ${(await held('target')).size} objects on the external storage, ${deleted} removed by the collector`);

  // 5. the old place is cleared only when asked
  assert.equal(await startCleanup('proof', deps), 'ok');
  await moveIdle();
  m = await loadMove();
  assert.deepEqual([m?.cleanup?.state, m?.cleanup?.error], ['done', undefined]);
  const left = await held('default');
  assert.ok([...left.keys()].every((k) => k.startsWith('objects/') || k.startsWith('store/')), 'no archive or index is left at the old place');
  assert.equal(left.size, m!.cleanup!.kept);
  say(`old place cleared: ${m!.cleanup!.deleted} deleted, ${m!.cleanup!.kept} kept (objects the collector removed at the storage in use)`);
  await restoresExactly(second);

  // 6. the way back, and a backup there
  t0 = Date.now();
  assert.deepEqual(await startMove('default', 'proof', deps), { ok: true });
  await moveIdle();
  m = await loadMove();
  assert.deepEqual([m?.state, m?.error, (await place(true)).main], ['done', undefined, 'default']);
  say(`way back: ${m!.copied} objects, ${Math.round(m!.bytes / 2 ** 20)} MB in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await restoresExactly(second);
  await addMessage('zuletzt', randomBytes(100_000));
  await done(await runFullBackup({ scheduleId: 's', format: 'snapshot' }));
  await restoresExactly([...second, 'zuletzt']);
  assert.equal(await startCleanup('proof', deps), 'ok');
  await moveIdle();
  m = await loadMove();
  assert.deepEqual([m?.cleanup?.state, m?.cleanup?.error, (await held('target')).size], ['done', undefined, 0]);
  say('external storage cleared after the way back: nothing of the backups is left there');
});
