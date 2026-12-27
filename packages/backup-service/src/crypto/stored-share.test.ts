/**
 * Share of encrypted stored backups and the key id shown in the BCP.
 * Run: node --import tsx --test src/crypto/stored-share.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { buildHeader, keyId, loadKeyring } from './backup-crypto.js';
import { storedShare, type JobCounter } from './stored-share.js';

interface Row { status: string; downloadUrl: string | null; createdAt: Date }

/** Evaluates exactly the filters storedShare sends. */
function fakeJobs(rows: Row[]): JobCounter {
  const match = (w: Record<string, unknown>) => rows.filter((r) => r.status === w['status'] && r.downloadUrl !== null
    && !(w['NOT'] && r.downloadUrl.endsWith((w['NOT'] as { downloadUrl: { endsWith: string } }).downloadUrl.endsWith)));
  return {
    count: async ({ where }) => match(where).length,
    findFirst: async ({ where }) => match(where).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
  };
}

const row = (downloadUrl: string | null, day: number, status = 'COMPLETED'): Row => ({ status, downloadUrl, createdAt: new Date(Date.UTC(2026, 0, day)) });

test('stored share: counts completed jobs with a stored backup, unencrypted = no .enc suffix', async () => {
  const share = await storedShare(fakeJobs([
    row('mailbox/u1/1.zip.enc', 5), row('mailbox/u1/2.snap.enc', 6), row('system/3.dump.enc', 7),
    row('mailbox/u1/old.zip', 1), row('mailbox/u1/older.mbox', 2),
    row(null, 8), row('mailbox/u1/failed.zip', 9, 'FAILED'),
  ]));
  assert.deepEqual(share, { total: 5, unencrypted: 2, newestUnencryptedAt: '2026-01-02T00:00:00.000Z' });
});

test('stored share: everything encrypted, and nothing stored at all', async () => {
  assert.deepEqual(await storedShare(fakeJobs([row('a.zip.enc', 1)])), { total: 1, unencrypted: 0, newestUnencryptedAt: null });
  assert.deepEqual(await storedShare(fakeJobs([])), { total: 0, unencrypted: 0, newestUnencryptedAt: null });
});

test('key id: stable, differs per key, is what archive headers record, holds no key material', () => {
  const a = randomBytes(32);
  const b = randomBytes(32);
  assert.deepEqual(keyId(a), keyId(Buffer.from(a)));
  assert.notDeepEqual(keyId(a), keyId(b));
  assert.equal(keyId(a).length, 8);

  const ring = loadKeyring({ BACKUP_ENCRYPTION_KEY: a.toString('hex') });
  assert.deepEqual(ring.current.id, keyId(a));
  assert.deepEqual(buildHeader(65536, randomBytes(16), ring.current.id).subarray(26, 34), keyId(a), 'the id of the header is the id shown');

  // not a slice of the key, and not a slice of its plain hash
  const key = Buffer.alloc(32, 0xab);
  const id = keyId(key).toString('hex');
  assert.ok(!key.toString('hex').includes(id));
  assert.ok(!key.toString('base64').includes(keyId(key).toString('base64').replace(/=+$/, '')));
  for (const algo of ['sha256', 'sha1', 'sha512', 'md5']) {
    assert.ok(!createHash(algo).update(key).digest('hex').includes(id), `${algo} of the key does not contain the id`);
  }
});


