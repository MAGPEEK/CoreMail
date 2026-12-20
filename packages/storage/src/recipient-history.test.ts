/**
 * Sent-folder recipient suggestions: parsing, ranking, filters.
 * Run: node --import tsx --import ./src/test-support/realtime-off.ts --test src/recipient-history.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://x:x@localhost:5432/x';
process.env['JWT_SECRET'] ??= 'j'.repeat(40);
process.env['PEPPER'] ??= 'p'.repeat(40);
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };
const { parseStoredAddress, rankSentRecipients } = await import('./recipient-history.js');

const NOW = new Date('2026-12-20T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const msg = (d: number, to: string[], cc: string[] = [], bcc: string[] = []) => ({ date: daysAgo(d), toAddrs: to, ccAddrs: cc, bccAddrs: bcc });
const rank = (messages: ReturnType<typeof msg>[], o: Partial<Parameters<typeof rankSentRecipients>[1]> = {}) =>
  rankSentRecipients(messages, { query: 'ex', now: NOW, ...o });

test('parses bare, named and quoted addresses; rejects junk', () => {
  assert.deepEqual(parseStoredAddress('Anna@Ex.com'), { email: 'anna@ex.com' });
  assert.deepEqual(parseStoredAddress('Anna Muster <Anna@Ex.com>'), { email: 'anna@ex.com', name: 'Anna Muster' });
  assert.deepEqual(parseStoredAddress('"Muster, Anna" <anna@ex.com>'), { email: 'anna@ex.com', name: 'Muster, Anna' });
  assert.deepEqual(parseStoredAddress('<anna@ex.com>'), { email: 'anna@ex.com' });
  assert.equal(parseStoredAddress('not an address'), null);
});

test('more frequent and more recent addresses rank first', () => {
  const r = rank([msg(1, ['a@ex.com']), msg(2, ['a@ex.com']), msg(3, ['b@ex.com']), msg(300, ['c@ex.com', 'c@ex.com']), msg(310, ['c@ex.com'])]);
  assert.deepEqual(r.map((x) => x.email), ['a@ex.com', 'b@ex.com', 'c@ex.com']);
  assert.equal(r[0]!.count, 2);
  // one recent mail beats several very old ones
  const old = rank([msg(1, ['new@ex.com']), ...Array.from({ length: 3 }, (_, i) => msg(200 + i, ['old@ex.com']))]);
  assert.equal(old[0]!.email, 'new@ex.com');
});

test('To/Cc/Bcc count once per message, latest name wins, lastUsedAt is the newest mail', () => {
  const r = rank([msg(10, ['Old Name <a@ex.com>']), msg(1, ['A@ex.com'], ['New Name <a@ex.com>'], ['a@ex.com'])]);
  assert.equal(r.length, 1);
  assert.equal(r[0]!.count, 2);
  assert.equal(r[0]!.name, 'New Name');
  assert.equal(r[0]!.lastUsedAt.getTime(), daysAgo(1).getTime());
});

test('query matches email or name case-insensitively and needs 2 characters', () => {
  const m = [msg(1, ['Zoë Weber <z@firma.de>', 'q@other.de'])];
  assert.deepEqual(rank(m, { query: 'WEB' }).map((x) => x.email), ['z@firma.de']);
  assert.deepEqual(rank(m, { query: 'other' }).map((x) => x.email), ['q@other.de']);
  assert.deepEqual(rank(m, { query: 'z' }), []);
});

test('hidden and own addresses are dropped, limit applies', () => {
  const m = [msg(1, ['me@ex.com', 'gone@ex.com', 'a1@ex.com', 'a2@ex.com', 'a3@ex.com'])];
  const r = rank(m, { hidden: ['GONE@ex.com'], own: ['me@ex.com'], limit: 2 });
  assert.equal(r.length, 2);
  assert.ok(r.every((x) => x.email !== 'me@ex.com' && x.email !== 'gone@ex.com'));
});
