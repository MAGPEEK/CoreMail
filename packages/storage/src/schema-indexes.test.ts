/**
 * Indexes the hot query paths rely on (prisma/schema.prisma, applied by
 * `prisma db push` in schema-sync).
 *  - Message.scheduledJobId: looked up on every outbound job (smtp-server queue.ts).
 * Run: node --import tsx --test src/schema-indexes.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const schema = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');

/** The body of one model block. */
function model(name: string): string {
  const m = new RegExp(`^model ${name} \\{([\\s\\S]*?)^\\}`, 'm').exec(schema);
  assert.ok(m, `model ${name} not found`);
  return m[1]!;
}

test('Message.scheduledJobId is indexed', () => {
  assert.match(model('Message'), /^\s*@@index\(\[scheduledJobId\]\)/m);
});
