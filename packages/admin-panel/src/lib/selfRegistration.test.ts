import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsDomain, sameIds } from './selfRegistration.ts';
import { areaForPath } from './adminAreas.ts';

test('switched on without an allowed active domain is not enough', () => {
  const domains = [{ id: 'a', name: 'a.test', active: true }, { id: 'b', name: 'b.test', active: false }];
  assert.equal(needsDomain(true, ['a'], domains), false);
  assert.equal(needsDomain(true, [], domains), true);
  assert.equal(needsDomain(true, ['b'], domains), true);
  assert.equal(needsDomain(false, [], domains), false);
});

test('domain selection compares as a set', () => {
  assert.equal(sameIds(['a', 'b'], ['b', 'a']), true);
  assert.equal(sameIds(['a'], ['a', 'b']), false);
  assert.equal(sameIds([], []), true);
});

test('the page lives in the recipients area (scoped admins see their approvals)', () => {
  assert.equal(areaForPath('/authentication/self-registration'), 'recipients');
});
