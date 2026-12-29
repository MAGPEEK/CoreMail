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

const { addOutboundJob, cleanJobsWithAttachments, deleteOutboundAttachments, sweepOutboundObjects } = await import('./queue-options.js');

interface Data { messageId: string; to: string[]; rawMessage?: string; rawKey?: string }
const objects = new Map<string, Buffer>();
const added: Data[] = [];
let usedBefore = true;
const queue = { add: async (_name: 'send', data: Data, _opts: object) => { added.push(data); return data; } };

before(() => {
  globalThis.__objectStore = {
    put: async (k: string, d: Buffer) => { objects.set(k, Buffer.from(d)); }, delete: async (k: string) => { objects.delete(k); },
    list: async function* (prefix: string) {
      for (const key of [...objects.keys()]) if (key.startsWith(prefix)) yield { key, size: 1, lastModified: new Date(key.includes('fresh') ? Date.now() - 3_600_000 : Date.now() - 25 * 3_600_000) };
    },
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

test('a failed add(): the objects go when the queue has no such job; they stay when it has one or cannot tell', async () => {
  const add = async (): Promise<Data> => { throw new Error('timeout'); };
  const failed = async (getJob?: (id: string) => Promise<unknown>, opts: { jobId?: string } = { jobId: 'j3' }) => {
    objects.clear();
    objects.set('outbound-queue/m3/0', Buffer.from('file'));
    const data = { messageId: 'm3', to: [], rawMessage: 'A'.repeat(200_000), message: { attachments: [{ minioPath: 'outbound-queue/m3/0' }] } };
    await assert.rejects(addOutboundJob({ add, ...(getJob ? { getJob } : {}) }, data, opts), /timeout/);
    return objects.size;
  };
  const asked: string[] = [];
  assert.equal(await failed(async (id) => { asked.push(id); return undefined; }), 0);
  assert.deepEqual(asked, ['j3']);
  assert.equal(await failed(async () => ({ id: 'j3' })), 2, 'only the answer was lost');
  assert.equal(await failed(async () => { throw new Error('no connection'); }), 2);
  assert.equal(await failed(async () => undefined, {}), 2, 'a job without an own id');
  assert.equal(await failed(), 2);
});

test('sweep: only old objects no job needs; never when the queue cannot be read', async () => {
  const fill = () => {
    objects.clear();
    for (const k of ['m1/message-a', 'm1/0', 'delayed/message-b', 'dead/0', 'gone/message-c', 'gone/0', 'fresh/message-d']) objects.set(`outbound-queue/${k}`, Buffer.from('x'));
    objects.set('attachments/other', Buffer.from('x'));
  };
  const data: Record<string, unknown> = {
    1: { rawKey: 'outbound-queue/m1/message-a', message: { attachments: [{ minioPath: 'outbound-queue/m1/0' }] } },
    2: { rawKey: 'outbound-queue/delayed/message-b' }, 3: { message: { attachments: [{ minioPath: 'outbound-queue/dead/0' }] } },
  };
  const states: string[][] = [];
  const queue = {
    getRanges: async (s: string[], start: number, end: number) => { states.push([...s, String(start), String(end)]); return [...Object.keys(data), 'removed-meanwhile']; },
    getJob: async (id: string) => (data[id] ? { data: data[id] } : undefined),
    toKey: (type: string) => `bull:q:${type}`, client: Promise.resolve({ exists: async (key: string) => (key === 'bull:q:id' && usedBefore ? 1 : 0) }),
  };
  fill();
  assert.equal(await sweepOutboundObjects(queue), 2);
  assert.deepEqual([...objects.keys()].sort(), ['attachments/other', 'outbound-queue/dead/0', 'outbound-queue/delayed/message-b', 'outbound-queue/fresh/message-d', 'outbound-queue/m1/0', 'outbound-queue/m1/message-a']);
  assert.deepEqual(states, [['waiting', 'active', 'delayed', 'prioritized', 'paused', 'waiting-children', 'failed', '0', '-1']], 'one look at all states');

  // Redis came back empty (not restored yet): nothing goes; an idle queue that was in use is cleaned
  const idle = { ...queue, getRanges: async () => [] };
  fill();
  const all = objects.size;
  usedBefore = false;
  assert.equal(await sweepOutboundObjects(idle), 0);
  assert.equal(objects.size, all);
  usedBefore = true;
  assert.ok(await sweepOutboundObjects(idle) > 2);

  for (const broken of [
    { ...queue, getRanges: async () => { throw new Error('down'); } }, { ...queue, getJob: async () => { throw new Error('down'); } },
  ]) {
    fill();
    const before = objects.size;
    await assert.rejects(sweepOutboundObjects(broken));
    assert.equal(objects.size, before);
  }
  objects.clear();
  objects.set('outbound-queue/fresh/0', Buffer.from('x'));
  states.length = 0;
  assert.equal(await sweepOutboundObjects(queue), 0);
  assert.equal(states.length, 0, 'nothing old: the queue is not read');
});
