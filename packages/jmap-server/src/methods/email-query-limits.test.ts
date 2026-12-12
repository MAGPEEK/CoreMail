/** Email/query filter limits (size, depth) and address matches resolved in one SQL query. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const rawCalls: unknown[][] = [];
(globalThis as unknown as { __prisma: unknown }).__prisma = {
  $on: () => undefined,
  // ids 'm1' match placeholder 1, 'm2' matches placeholder 2
  $queryRawUnsafe: async (...args: unknown[]) => { rawCalls.push(args); return [{ id: 'm1', idx: 1n }, { id: 'm2', idx: 2n }]; },
};

const { MethodError } = await import('../errors.js');
const { filterToWhere, resolveAddressMatches, MAX_FILTER_CONDITIONS, MAX_FILTER_DEPTH } = await import('./email-query.js');

const isUnsupportedFilter = (e: unknown): boolean => e instanceof MethodError && e.type === 'unsupportedFilter';
const nest = (levels: number): unknown => {
  let f: unknown = { subject: 'x' };
  for (let i = 1; i < levels; i++) f = { operator: 'AND', conditions: [f] };
  return f;
};

test('an OR of more than MAX_FILTER_CONDITIONS conditions is refused with unsupportedFilter', () => {
  const conditions = Array.from({ length: 500_000 }, (_, i) => ({ to: `u${i}@x` }));
  assert.throws(() => filterToWhere({ operator: 'OR', conditions }), isUnsupportedFilter);
  const ok = Array.from({ length: MAX_FILTER_CONDITIONS - 1 }, (_, i) => ({ to: `u${i}@x` }));
  assert.doesNotThrow(() => filterToWhere({ operator: 'OR', conditions: ok }));
});

test('the condition budget counts nested operators too', () => {
  // two OR operators of half the budget each + the AND: over the limit only when operators count
  const half = Array.from({ length: MAX_FILTER_CONDITIONS / 2 }, () => ({ subject: 'a' }));
  assert.throws(() => filterToWhere({ operator: 'AND', conditions: [
    { operator: 'OR', conditions: half }, { operator: 'OR', conditions: half },
  ] }), isUnsupportedFilter);
});

test('nesting deeper than MAX_FILTER_DEPTH is refused with unsupportedFilter', () => {
  assert.doesNotThrow(() => filterToWhere(nest(MAX_FILTER_DEPTH)));
  assert.throws(() => filterToWhere(nest(MAX_FILTER_DEPTH + 1)), isUnsupportedFilter);
  assert.throws(() => filterToWhere(nest(10_000)), isUnsupportedFilter);
});

test('all address conditions of a filter are resolved with ONE SQL query', async () => {
  rawCalls.length = 0;
  const where = filterToWhere({ operator: 'OR', conditions: [{ to: 'a%b' }, { cc: 'c' }, { bcc: 'd' }] });
  const resolved = await resolveAddressMatches(where, 'mb1');
  assert.equal(rawCalls.length, 1);
  const [sql, mailboxId, patterns, masks] = rawCalls[0]!;
  assert.match(String(sql), /unnest\(\$2::text\[\], \$3::int\[\]\) WITH ORDINALITY/);
  assert.equal(mailboxId, 'mb1');
  assert.deepEqual(patterns, ['%a\\%b%', '%c%', '%d%']);
  assert.deepEqual(masks, [1, 2, 4]);
  assert.deepEqual(resolved, { OR: [{ id: { in: ['m1'] } }, { id: { in: ['m2'] } }, { id: { in: [] } }] });
});

test('a filter without address conditions runs no SQL', async () => {
  rawCalls.length = 0;
  const where = filterToWhere({ subject: 'x' });
  assert.deepEqual(await resolveAddressMatches(where, 'mb1'), where);
  assert.equal(rawCalls.length, 0);
});
