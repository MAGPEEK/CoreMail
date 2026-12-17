import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRedisFolderPointerStore, pointerValues, type FolderPointerRedis } from './folder-pointers.js';
import { Tag } from '../props/tags.js';

test('10.10.18: folder pointers round-trip through Redis; foreign tags, oversized and damaged entries are dropped', async () => {
  const hash = new Map<string, Record<string, string>>();
  const redis: FolderPointerRedis = {
    hgetall: async (k) => ({ ...(hash.get(k) ?? {}) }),
    hset: async (k, v) => { hash.set(k, { ...(hash.get(k) ?? {}), ...v }); },
  };
  const store = createRedisFolderPointerStore(() => redis);
  const ex = Buffer.from('0180', 'hex');
  const ren = [Buffer.alloc(0), Buffer.from('aa', 'hex')];
  const values = pointerValues([
    { tag: Tag.AdditionalRenEntryIdsEx, value: ex },
    { tag: Tag.AdditionalRenEntryIds, value: ren },
    { tag: Tag.IpmAppointmentEntryId, value: Buffer.from('ff', 'hex') },
    { tag: Tag.FreeBusyEntryIds, value: [Buffer.alloc(600)] },
  ]);
  assert.deepEqual([...values.keys()].sort(), [Tag.AdditionalRenEntryIds, Tag.AdditionalRenEntryIdsEx].sort());
  await store.set('mb1', values);
  hash.get('mapi:folder-pointers:mb1')![String(Tag.FreeBusyEntryIds)] = '{damaged';
  const back = await store.get('mb1');
  assert.deepEqual(back.get(Tag.AdditionalRenEntryIdsEx), ex);
  assert.deepEqual(back.get(Tag.AdditionalRenEntryIds), ren);
  assert.equal(back.has(Tag.FreeBusyEntryIds), false);
});
