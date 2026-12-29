import { test } from 'node:test';
import assert from 'node:assert/strict';
import { neighbourOf } from './openAfterRemoval.ts';

test('the next row opens, at the end the one before, nothing when the list is empty', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.equal(neighbourOf(ids, 'b', new Set(['b'])), 'c');
  assert.equal(neighbourOf(ids, 'b', new Set(['b', 'c'])), 'd');
  assert.equal(neighbourOf(ids, 'd', new Set(['d'])), 'c');
  assert.equal(neighbourOf(['a'], 'a', new Set(['a'])), null);
});
