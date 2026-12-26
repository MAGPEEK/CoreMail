/**
 * listBackups pages through every ListObjectsV2 page before it sorts and cuts.
 * Run: node --import tsx --test src/upload/s3-list.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'x'.repeat(40);
process.env['PEPPER'] ??= 'y'.repeat(40);
(globalThis as Record<string, unknown>)['__prisma'] ??= { $on: () => undefined };
const { listBackups, LIST_MAX } = await import('./s3.js');

test('listBackups: reads all pages, newest first, then cuts to LIST_MAX (mailbox/ and system/ keys sort last)', async () => {
  // key order as S3 returns it: LIST_MAX + 500 old full-backup parts, then the newest mailbox/ and system/ objects
  const objects = [
    ...Array.from({ length: LIST_MAX + 500 }, (_, i) => ({
      Key: `full-backup/2026-01-01/run1/u${String(i).padStart(6, '0')}_at_ex.test.zip.enc`, Size: 1, LastModified: new Date(Date.UTC(2026, 0, 1) + i * 1000),
    })),
    { Key: 'mailbox/u1/1766300000000.zip.enc', Size: 2, LastModified: new Date('2026-12-21T02:00:00Z') },
    { Key: 'mailbox/u1/1766300000000.zip.index.enc', Size: 1, LastModified: new Date('2026-12-21T02:00:01Z') }, // no backup of its own
    { Key: 'system/2026-12-20/j1/coremail-db.dump.enc', Size: 3, LastModified: new Date('2026-12-20T01:30:00Z') },
  ];
  const PAGE = 1000;
  let calls = 0;
  const client = {
    send: async (cmd: { input: { ContinuationToken?: string } }) => {
      calls++;
      const start = Number(cmd.input.ContinuationToken ?? 0);
      const next = start + PAGE;
      return { Contents: objects.slice(start, next), IsTruncated: next < objects.length, NextContinuationToken: String(next) };
    },
  };
  const out = await listBackups('', client as never);
  assert.equal(calls, Math.ceil(objects.length / PAGE), 'every page read');
  assert.equal(out.length, LIST_MAX);
  assert.deepEqual(out.slice(0, 2).map((o) => o.key), ['mailbox/u1/1766300000000.zip.enc', 'system/2026-12-20/j1/coremail-db.dump.enc']);
  assert.equal(out[2]!.key, objects[LIST_MAX + 499]!.Key, 'then the newest full-backup part');
  assert.ok(!out.some((o) => o.key === objects[0]!.Key), 'the oldest objects are the ones cut');
});
