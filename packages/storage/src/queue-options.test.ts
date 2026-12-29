/**
 * Long finished messages of the outbound queue wait in the object store.
 * Run: node --import tsx --test src/queue-options.test.ts  (in packages/storage)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const { addOutboundJob, cleanJobsWithAttachments, deleteOutboundAttachments } = await import('./queue-options.js');

interface Data { messageId: string; to: string[]; rawMessage?: string; rawKey?: string }
const objects = new Map<string, Buffer>();
const added: Data[] = [];
const queue = { add: async (_name: 'send', data: Data, _opts: object) => { added.push(data); return data; } };

before(() => {
  globalThis.__objectStore = {
    put: async (k: string, d: Buffer) => { objects.set(k, Buffer.from(d)); }, delete: async (k: string) => { objects.delete(k); },
  } as unknown as typeof globalThis.__objectStore;
});
after(() => { globalThis.__objectStore = undefined; });

test('a long message goes to the object store, a short one stays in the job; removal deletes exactly its own object', async () => {
  const short = await addOutboundJob(queue, { messageId: 'm1', to: ['a@x.test'], rawMessage: Buffer.from('short').toString('base64') }, {});
  assert.ok(short.rawMessage && !short.rawKey && objects.size === 0);

  const raw = Buffer.alloc(200_000, 0xe4);
  // the same messageId twice: a split submission must not share the object
  const [one, two] = [
    await addOutboundJob(queue, { messageId: 'm/../2', to: ['a@x.test'], rawMessage: raw.toString('base64') }, {}),
    await addOutboundJob(queue, { messageId: 'm/../2', to: ['b@x.test'], rawMessage: raw.toString('base64') }, {}),
  ];
  assert.deepEqual([one.rawMessage, one.to, objects.size], [undefined, ['a@x.test'], 2]);
  assert.match(one.rawKey!, /^outbound-queue\/m%2F\.\.%2F2\/message-[0-9a-f-]{36}$/);
  assert.ok(objects.get(one.rawKey!)!.equals(raw));

  await deleteOutboundAttachments(one);
  assert.deepEqual([...objects.keys()], [two.rawKey]);
  await cleanJobsWithAttachments({ getJobs: async () => [{ id: '7', data: two }], clean: async () => ['7'] }, 0, 10, 'completed');
  assert.equal(objects.size, 0);
});

test('a failed add() keeps the object: the job may be in the queue all the same', async () => {
  const broken = { add: async (): Promise<Data> => { throw new Error('timeout'); } };
  await assert.rejects(addOutboundJob(broken, { messageId: 'm3', to: [], rawMessage: 'A'.repeat(200_000) }, {}));
  assert.equal(objects.size, 1);
});
