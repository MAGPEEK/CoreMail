/**
 * 10.16.0: MAPI change numbers of contacts — a MAPI write (contact-store `mapi`) takes the next
 * CN of the mailbox counter with its PCL in the same transaction; another writer's version gets
 * a new CN when MAPI next reads it; deleted contacts get none.
 * Run: node --import tsx --import ./src/test-support/realtime-off.ts --test src/contacts/contact-mapi.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

type Row = Record<string, unknown>;
const contacts: Row[] = [];
const changes: Row[] = [];
const mailbox: Row = { id: 'mb1', highestModSeq: 5n };
let clock = Date.UTC(2026, 2, 1);
const inList = (v: unknown, where: Row, k: string): boolean => ((where[k] as Row)['in'] as unknown[]).includes(v);
const fake: Row = {
  $on: () => undefined,
  contact: {
    create: async (a: { data: Row }) => { const r = { id: `c${contacts.length + 1}`, ...a.data, updatedAt: new Date(clock += 1000) }; contacts.push(r); return r; },
    update: async (a: { where: Row; data: Row }) => { const r = contacts.find((c) => c['id'] === a.where['id'])!; Object.assign(r, a.data, { updatedAt: new Date(clock += 1000) }); return r; },
    findMany: async (a: { where: Row }) => contacts.filter((c) => inList(c['id'], a.where, 'id')).map((c) => ({ id: c['id'] })),
  },
  mapiContactChange: {
    findMany: async (a: { where: Row }) => changes.filter((c) => inList(c['contactId'], a.where, 'contactId')),
    upsert: async (a: { where: Row; create: Row; update: Row }) => {
      const r = changes.find((c) => c['contactId'] === a.where['contactId']);
      if (r) Object.assign(r, a.update); else changes.push({ ...a.create });
      return {};
    },
  },
  // allocateModSeqs (message-store): the counter of the mailbox row, no messages
  mailbox: {
    update: async (a: { data: { highestChangeNumber?: bigint } }) => {
      if (a.data.highestChangeNumber !== undefined) mailbox['highestChangeNumber'] = a.data.highestChangeNumber;
      return { highestModSeq: mailbox['highestModSeq'], highestChangeNumber: mailbox['highestChangeNumber'] };
    },
    updateMany: async () => ({ count: 0 }),
  },
  message: { aggregate: async () => ({ _max: { modSeq: null, uid: null } }) },
};
fake['$transaction'] = async (fn: (tx: unknown) => Promise<unknown>) => fn(fake);
(globalThis as { __prisma?: unknown }).__prisma = fake;

const { createContactRow, updateContactRow } = await import('./contact-store.js');
const { contactChangeNumbers } = await import('./contact-mapi.js');

const VCARD = (fn: string): string => ['BEGIN:VCARD', 'VERSION:3.0', 'UID:x-1', `FN:${fn}`, 'END:VCARD', ''].join('\r\n');

test('contact change numbers: MAPI writes allocate with their PCL; another writer\'s version gets a new CN on the next read; deleted contacts none', async () => {
  const row = await createContactRow('u1', VCARD('A'), undefined, { mailboxId: 'mb1', pcl: Buffer.from('pcl') });
  const version = () => ({ id: row.id, updatedAt: contacts[0]!['updatedAt'] as Date });
  assert.deepEqual(await contactChangeNumbers('mb1', [version()]), new Map([[row.id, { changeNumber: 6n, pcl: Buffer.from('pcl') }]]));
  assert.equal(mailbox['highestChangeNumber'], 6n, 'a known version allocates nothing');

  await updateContactRow(row.id, VCARD('B')); // webmail / CardDAV / ActiveSync: no MAPI info
  const gone = { id: 'deleted', updatedAt: new Date() };
  assert.deepEqual(await contactChangeNumbers('mb1', [version(), gone]), new Map([[row.id, { changeNumber: 7n, pcl: null }]]));
  await updateContactRow(row.id, VCARD('C'), { mailboxId: 'mb1', pcl: null });
  assert.equal((await contactChangeNumbers('mb1', [version()])).get(row.id)!.changeNumber > 7n, true, 'strictly increasing');
  assert.equal(mailbox['highestModSeq'], 5n, 'the mail-visible highestModSeq never moves');
});
