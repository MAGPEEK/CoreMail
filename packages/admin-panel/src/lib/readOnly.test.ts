import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedWriteTarget, READONLY_BLOCKED } from './readOnly.ts';

const el = (match: boolean) => ({ closest: (sel: string) => (sel === READONLY_BLOCKED && match ? {} : null) });

test('read-only guard blocks write buttons (and their children), not other controls', () => {
  assert.equal(isBlockedWriteTarget(el(true)), true);
  assert.equal(isBlockedWriteTarget(el(false)), false);
  assert.equal(isBlockedWriteTarget(null), false);
  assert.equal(isBlockedWriteTarget({}), false, 'text nodes / window have no closest()');
});
