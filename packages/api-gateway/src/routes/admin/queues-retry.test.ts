/**
 * v8.1 review: an admin "Retry" of a dead letter restarts the retry window
 * (expiryBaseMs) and resets the attempt counter, keeping the delivery progress.
 * Run: node --import tsx --test --test-force-exit src/routes/admin/queues-retry.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakePrisma, setTestEnv } from '../../test-support/fake-prisma.js';

setTestEnv();
installFakePrisma({});

const deleted: string[] = [];
(globalThis as unknown as { __objectStore: unknown }).__objectStore = { delete: async (key: string) => { deleted.push(key); } };

const { adminRetryJob, adminRetryOrPromoteJob, adminRemoveJob, adminFlushQueue } = await import('./queues.js');
const { isExpiredInQueue } = await import('@coremail/storage');

test('adminRetryJob sets expiryBaseMs before retrying and resets the attempts', async () => {
  const calls: string[] = [];
  const now = 1_000_000_000_000;
  const job = {
    data: { messageId: 'm', from: 'a@corp.test', to: ['x@ext.test'], finalNdrRcpts: ['x@ext.test'], deliveredRcpts: ['y@ext.test'] } as Record<string, unknown>,
    async updateData(d: Record<string, unknown>) { calls.push('updateData'); job.data = d; },
    async retry(state?: string, opts?: Record<string, unknown>) { calls.push(`retry:${state}:${JSON.stringify(opts)}`); },
  };
  await adminRetryJob(job as never, now);
  assert.deepEqual(calls, ['updateData', 'retry:failed:{"resetAttemptsMade":true,"resetAttemptsStarted":true}']);
  assert.equal(job.data['expiryBaseMs'], now);
  assert.deepEqual(job.data['finalNdrRcpts'], ['x@ext.test']);
  assert.deepEqual(job.data['deliveredRcpts'], ['y@ext.test']);
  // a job enqueued 100 h ago is no longer expired after the retry
  assert.equal(isExpiredInQueue({ timestamp: now - 100 * 3_600_000, data: job.data }, null, now + 60_000), false);
});

test('"Retry now" promotes a delayed job and retries a dead letter; other states are refused', async () => {
  const mk = (state: string) => {
    const calls: string[] = [];
    const job = {
      data: {} as Record<string, unknown>,
      async getState() { return state; },
      async promote() { calls.push('promote'); },
      async updateData(d: Record<string, unknown>) { calls.push('updateData'); job.data = d; },
      async retry(s?: string) { calls.push(`retry:${s}`); },
    };
    return { job, calls };
  };
  const delayed = mk('delayed');
  assert.equal(await adminRetryOrPromoteJob(delayed.job as never), true);
  assert.deepEqual(delayed.calls, ['promote']);
  const failed = mk('failed');
  assert.equal(await adminRetryOrPromoteJob(failed.job as never), true);
  assert.deepEqual(failed.calls, ['updateData', 'retry:failed']);
  const active = mk('active');
  assert.equal(await adminRetryOrPromoteJob(active.job as never), false);
  assert.deepEqual(active.calls, []);
});

test('admin delete removes the job, then its stored attachments', async () => {
  deleted.length = 0;
  const calls: string[] = [];
  const job = {
    id: 'j1',
    data: { message: { attachments: [{ minioPath: 'outbound-queue/j1/a.pdf' }, { minioPath: 'outbound-queue/j1/b.png' }] } },
    async remove() { calls.push('remove'); },
  };
  await adminRemoveJob(job as never);
  assert.deepEqual(calls, ['remove']);
  assert.deepEqual(deleted.sort(), ['outbound-queue/j1/a.pdf', 'outbound-queue/j1/b.png']);
});

test('admin flush deletes the attachments of the removed jobs only', async () => {
  deleted.length = 0;
  const att = (id: string) => ({ id, data: { message: { attachments: [{ minioPath: `outbound-queue/${id}/x` }] } } });
  const q = {
    getJobs: async () => [att('a'), att('b')],
    clean: async (grace: number, limit: number, state: string) => { assert.deepEqual([grace, limit, state], [0, 5000, 'failed']); return ['a']; },
  };
  assert.equal(await adminFlushQueue(q as never, 'failed'), 1);
  assert.deepEqual(deleted, ['outbound-queue/a/x']);
});
