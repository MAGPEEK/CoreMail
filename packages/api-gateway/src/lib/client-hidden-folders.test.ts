import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listedFolders } from './client-hidden-folders.js';

const f = (id: string, parentId: string | null, totalCount: number, clientHidden = false) => ({ id, parentId, totalCount, clientHidden });

test('empty sync helper folders are not listed, other folders are', () => {
  const out = listedFolders([f('inbox', null, 3), f('sync', null, 0, true), f('conf', 'sync', 0, true), f('mine', null, 0)]);
  assert.deepEqual(out.map((x) => x.id), ['inbox', 'mine']);
});

test('a helper folder with mail is listed with its helper parent, empty siblings stay hidden', () => {
  const out = listedFolders([f('sync', null, 0, true), f('conf', 'sync', 2, true), f('local', 'sync', 0, true)]);
  assert.deepEqual(out.map((x) => x.id), ['sync', 'conf']);
});

test('a normal folder a user made below a helper folder keeps the helper folder listed', () => {
  const out = listedFolders([f('sync', null, 0, true), f('own', 'sync', 0)]);
  assert.deepEqual(out.map((x) => x.id), ['sync', 'own']);
});

test('the helper root with mail is listed alone', () => {
  const out = listedFolders([f('sync', null, 1, true), f('conf', 'sync', 0, true)]);
  assert.deepEqual(out.map((x) => x.id), ['sync']);
});
