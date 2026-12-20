/**
 * 10.22.0: savePreferencesPatch with a patch function rebuilds the patch from the row each
 * retry reads, so a write that lands in between is kept (two quick "hide suggestion" clicks).
 * Run: node --import tsx --import ../storage/src/test-support/realtime-off.ts --test src/lib/preferences-store.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-xx';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-xx';

type Row = { preferences: unknown; updatedAt: Date };
let row: Row = { preferences: { compose: { hiddenRecipientSuggestions: ['a@example.com'] } }, updatedAt: new Date(1) };
let interleave: (() => void) | null = null;

(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  userSettings: {
    findUnique: async () => ({ ...row }),
    updateMany: async ({ where, data }: { where: { updatedAt: Date }; data: { preferences: unknown } }) => {
      if (interleave) { const other = interleave; interleave = null; other(); } // another device writes first
      if (where.updatedAt.getTime() !== row.updatedAt.getTime()) return { count: 0 };
      row = { preferences: data.preferences, updatedAt: new Date(row.updatedAt.getTime() + 1) };
      return { count: 1 };
    },
  },
};

const { savePreferencesPatch } = await import('./preferences-store.js');

test('a patch function is re-applied to the freshly read row after a conflict', async () => {
  interleave = () => {
    row = { preferences: { compose: { hiddenRecipientSuggestions: ['a@example.com', 'b@example.com'] } }, updatedAt: new Date(row.updatedAt.getTime() + 1) };
  };
  await savePreferencesPatch('u1', (current) => ({
    compose: { hiddenRecipientSuggestions: [...current.compose.hiddenRecipientSuggestions, 'c@example.com'] },
  }));
  assert.deepEqual((row.preferences as { compose: { hiddenRecipientSuggestions: string[] } }).compose.hiddenRecipientSuggestions,
    ['a@example.com', 'b@example.com', 'c@example.com']);
});
