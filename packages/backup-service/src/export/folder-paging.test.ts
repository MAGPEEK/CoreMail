/**
 * 10.10.2: the export pages by (date, id). Messages leaving the folder mid-export
 * (retention moving old mail) no longer make later messages slip out of the export.
 * Run: node --import tsx --test src/export/folder-paging.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'x'.repeat(40);
process.env['PEPPER'] ??= 'y'.repeat(40);

type Row = { id: string; folderId: string; date: Date };
const rows: Row[] = Array.from({ length: 250 }, (_, i) => ({ id: `m${String(i).padStart(3, '0')}`, folderId: 'inbox', date: new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 3))) }));
type Where = { folderId: string; OR?: Array<{ date: Date | { gt: Date }; id?: { gt: string } }> };
const after = (r: Row, c: NonNullable<Where['OR']>[number]) => (c.date instanceof Date
  ? r.date.getTime() === c.date.getTime() && r.id > c.id!.gt
  : r.date > c.date.gt);
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  message: {
    findMany: async ({ where, take }: { where: Where; take: number }) => rows
      .filter((r) => r.folderId === where.folderId && (!where.OR || where.OR.some((c) => after(r, c))))
      .sort((a, b) => a.date.getTime() - b.date.getTime() || (a.id < b.id ? -1 : 1))
      .slice(0, take),
  },
};
const { folderMessages } = await import('./mbox.js');

test('10.10.2: moving the oldest messages away mid-export skips nothing that stays', async () => {
  const seen: string[] = [];
  for await (const m of folderMessages('inbox')) {
    seen.push(m.id);
    if (seen.length === 100) for (const r of rows.slice(0, 60)) r.folderId = 'archive'; // retention runs between pages
  }
  const stayed = rows.filter((r) => r.folderId === 'inbox').map((r) => r.id);
  assert.deepEqual(stayed.filter((id) => !seen.includes(id)), []);
  assert.equal(seen.length, 250, 'the 60 moved ones were exported before they left; nothing twice');
  assert.equal(new Set(seen).size, seen.length);
});
