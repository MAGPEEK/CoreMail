/** 10.10.5: incrWithTtl gives a counter without a TTL one, and never extends a live window. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://x:x@localhost:5432/x';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-test-jwt-secret-1234567890';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

const counts = new Map<string, number>();
const ttls = new Map<string, number>();
globalThis.__authRedis = {
  get: async () => null, setex: async () => 'OK', del: async () => 1, decr: async () => 0,
  incr: async (k: string) => { const n = (counts.get(k) ?? 0) + 1; counts.set(k, n); return n; },
  expire: async (k: string, s: number, mode?: 'NX') => { if (mode !== 'NX' || !ttls.has(k)) ttls.set(k, s); return 1; },
};
const { incrWithTtl } = await import('./redis.js');

test('a counter left without a TTL (crash between INCR and EXPIRE) gets one on the next call', async () => {
  counts.set('stuck', 7); // no TTL: before 10.10.5 it stayed forever and locked the key out
  assert.equal(await incrWithTtl('stuck', 900), 8);
  assert.equal(ttls.get('stuck'), 900);
});

test('later calls do not extend the window of a live counter', async () => {
  await incrWithTtl('k', 60);
  ttls.set('k', 12); // 48 s later
  await incrWithTtl('k', 60);
  assert.equal(ttls.get('k'), 12);
});
