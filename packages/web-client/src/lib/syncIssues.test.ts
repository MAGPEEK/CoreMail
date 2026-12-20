import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncIssueNotice } from './syncIssues.ts';

test('no hint while the helper folders are empty or absent', () => {
  assert.equal(syncIssueNotice([{ id: 'inbox', parentId: null, totalCount: 4 }]), null);
  assert.equal(syncIssueNotice([{ id: 'sync', parentId: null, totalCount: 0, clientHidden: true }]), null);
});

test('the hint counts all helper folders and opens the fullest one', () => {
  const n = syncIssueNotice([
    { id: 'sync', parentId: null, totalCount: 0, clientHidden: true },
    { id: 'conf', parentId: 'sync', totalCount: 1, clientHidden: true },
    { id: 'local', parentId: 'sync', totalCount: 3, clientHidden: true },
    { id: 'inbox', parentId: null, totalCount: 9 },
  ]);
  assert.deepEqual(n, { count: 4, folderId: 'local' });
});
