/**
 * 10.10.7: greylisting flow against a fake Redis — first attempt defers, an early
 * retry defers, a retry after the wait passes and auto-whitelists the exact IP
 * only (not its /24), a Redis error accepts (fail open).
 * Run: node --import tsx --test src/greylisting/greylisting.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
process.env['NODE_ENV'] = 'test';
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const { checkGreylist } = await import('./index.js');
type Redis = import('./index.js').GreylistRedis;

function fakeRedis() {
  const store = new Map<string, string>();
  const redis = {
    exists: async (k: string) => (store.has(k) ? 1 : 0),
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => { store.set(k, v); return 'OK'; },
    del: async (k: string) => (store.delete(k) ? 1 : 0),
  } as unknown as Redis;
  return { store, redis };
}

const opts = { waitSec: 300, ttlSec: 4 * 3600, whitelist: [] as string[] };

test('greylisting: defer, too soon, pass after the wait, then only the exact IP is whitelisted', async () => {
  const { store, redis } = fakeRedis();
  let now = 1_000_000;
  const deps = { redis, opts, now: () => now };

  const first = await checkGreylist('198.51.100.7', 'a@sender.example', 'u@local.example', deps);
  assert.equal(first.action, 'defer');

  now += 60_000;
  const early = await checkGreylist('198.51.100.7', 'a@sender.example', 'u@local.example', deps);
  assert.equal(early.action, 'defer');
  assert.match(early.reason ?? '', /retry in 240 seconds/);

  now += 300_000; // retry from another IP of the same /24 (provider pool) passes the triplet
  assert.equal((await checkGreylist('198.51.100.9', 'a@sender.example', 'u@local.example', deps)).action, 'pass');
  assert.ok(store.has('greylist:white:198.51.100.9'), 'the passing IP is auto-whitelisted');
  assert.ok(![...store.keys()].some((k) => k.includes('/24')), 'never the whole /24');

  // the whitelisted IP passes any triplet; a neighbour is still greylisted
  assert.equal((await checkGreylist('198.51.100.9', 'other@x.example', 'u@local.example', deps)).action, 'pass');
  assert.equal((await checkGreylist('198.51.100.50', 'spam@y.example', 'u@local.example', deps)).action, 'defer');
});

test('greylisting: a Redis error accepts the mail (fail open, the existing policy)', async () => {
  const broken = {
    exists: async () => { throw new Error('ECONNREFUSED'); },
    get: async () => { throw new Error('ECONNREFUSED'); },
    set: async () => { throw new Error('ECONNREFUSED'); },
    del: async () => { throw new Error('ECONNREFUSED'); },
  } as unknown as Redis;
  assert.deepEqual(await checkGreylist('203.0.113.5', 'a@b.example', 'u@local.example', { redis: broken, opts }), { action: 'pass' });
});
