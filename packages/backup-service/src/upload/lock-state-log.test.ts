/**
 * An unreadable Object Lock state is logged once per change, not once per deleted key.
 * Run: node --import tsx --test src/upload/lock-state-log.test.ts  (in packages/backup-service)
 */
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client } from '@aws-sdk/client-s3';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'x'.repeat(40);
process.env['PEPPER'] ??= 'y'.repeat(40);
process.env['NODE_ENV'] = 'test';
process.env['S3_ACCESS_KEY'] = 'test';
process.env['S3_SECRET_KEY'] = 'test';
process.env['LOG_LEVEL'] = 'warn';
let enabled = false;
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined, backupSettings: { findUnique: async () => ({ objectLockEnabled: enabled, objectLockMode: 'GOVERNANCE', objectLockDays: 30 }) },
};
const { logger } = await import('@coremail/core');
const { assertDeletable, bucketLockState } = await import('./s3.js');

test('unreadable Object Lock state: one warning per change', async () => {
  let answer: () => unknown = () => { throw Object.assign(new Error('no'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }); };
  mock.method(S3Client.prototype, 'send', async () => answer());
  let warnings = 0;
  // the stream every child logger writes to
  const key = Object.getOwnPropertySymbols(logger).find((s) => s.description === 'pino.stream')!;
  const stream = (logger as unknown as Record<symbol, { write: (line: string) => unknown }>)[key]!;
  mock.method(stream, 'write', (line: string) => { if (line.includes('Object Lock state not readable')) warnings++; });
  try {
    for (let i = 0; i < 5; i++) assert.equal(await assertDeletable(`mailbox/u1/${i}.zip.enc`), null);
    assert.equal(warnings, 1, 'many keys, one warning');
    enabled = true;
    for (let i = 0; i < 3; i++) assert.equal((await bucketLockState(true)).available, false);
    assert.equal(warnings, 2, 'the setting changed what it means');
    const denied = answer;
    answer = () => ({ ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } });
    assert.equal((await bucketLockState(true)).available, true);
    answer = denied;
    await bucketLockState(true);
    assert.equal(warnings, 3, 'readable in between: said again');
  } finally {
    mock.restoreAll();
  }
});
