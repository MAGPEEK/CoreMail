import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRedisFolderPointerStore, pointerValues, settingsEntryIds, syncIssueEntryIds, type FolderPointerRedis } from './folder-pointers.js';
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

test('10.23: the sync helper folders are the first four AdditionalRenEntryIds entries, empty ones left out', () => {
  const e = (n: number): Buffer => Buffer.alloc(46, n);
  const pointers = new Map([[Tag.AdditionalRenEntryIds, [e(1), Buffer.alloc(0), e(3), e(4), e(5)]]]);
  assert.deepEqual(syncIssueEntryIds(pointers), [e(1), e(3), e(4)]);
  assert.deepEqual(syncIssueEntryIds(new Map()), []);
});

test('12.6.3: the settings folders are the blocks 0x8006 and 0x8007 of AdditionalRenEntryIdsEx; damaged data ends the list', () => {
  const rec = (id: number, data: Buffer): Buffer => { const h = Buffer.alloc(4); h.writeUInt16LE(id, 0); h.writeUInt16LE(data.length, 2); return Buffer.concat([h, data]); };
  const e = (n: number): Buffer => Buffer.alloc(46, n);
  const ids = (...parts: Buffer[]): Buffer[] => settingsEntryIds(new Map([[Tag.AdditionalRenEntryIdsEx, Buffer.concat(parts)]]));
  const rss = rec(0x8001, rec(1, e(1)));
  const actions = rec(0x8006, Buffer.concat([rec(2, Buffer.alloc(4)), rec(1, e(2))]));
  const quick = rec(0x8007, rec(1, e(3)));
  assert.deepEqual(ids(rss, actions, quick, Buffer.alloc(4)), [e(2), e(3)]);
  assert.deepEqual(ids(actions, Buffer.alloc(4), quick), [e(2)], 'nothing after the end mark');
  assert.deepEqual(ids(actions, quick.subarray(0, 20)), [e(2)], 'a cut block is dropped');
  assert.deepEqual(ids(rec(0x8006, rec(1, e(2)).subarray(0, 10))), [], 'a cut element is dropped');
  assert.deepEqual(settingsEntryIds(new Map()), []);
});
