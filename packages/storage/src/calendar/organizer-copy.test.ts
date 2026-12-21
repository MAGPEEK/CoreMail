/**
 * 9.5: whose copy of a meeting is written — the organizer's own copy (it sends
 * invitations / cancellations) or an attendee's copy (changes only itself).
 * Run: node --import tsx --import ./src/test-support/realtime-off.ts --test src/calendar/organizer-copy.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  user: { findUnique: async (a: unknown) => ((a as { where: { id: string } }).where.id === 'bob' ? { email: 'Bob@Example.com' } : null) },
  emailAlias: {
    findFirst: async (a: unknown) => {
      const where = (a as { where: { targetUserId: { in: string[] }; address: { equals: string } } }).where;
      return where.targetUserId.in.includes('alice') && where.address.equals === 'sales@example.com' ? { id: 'al1' } : null;
    },
  },
};

const { isOrganizerCopy } = await import('./organizer-copy.js');

const alice = { userId: 'alice', email: 'alice@example.com', calendarOwnerId: 'alice' };

test('an appointment without organizer and the acting user\'s own meeting are organizer copies', async () => {
  assert.equal(await isOrganizerCopy(null, alice), true);
  assert.equal(await isOrganizerCopy('mailto:Alice@Example.com ', alice), true);
});

test('an active alias of the acting user counts as an own address', async () => {
  assert.equal(await isOrganizerCopy('sales@example.com', alice), true);
});

test('a delegate with WRITE on the organizer\'s calendar writes the organizer\'s copy', async () => {
  assert.equal(await isOrganizerCopy('bob@example.com', { ...alice, calendarOwnerId: 'bob' }), true);
});

test('someone else\'s meeting in the own calendar is an attendee\'s copy', async () => {
  assert.equal(await isOrganizerCopy('olga@ext.test', alice), false);
  assert.equal(await isOrganizerCopy('bob@example.com', alice), false, 'bob\'s meeting in alice\'s own calendar');
});
