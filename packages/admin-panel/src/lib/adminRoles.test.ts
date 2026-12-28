import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adminRows, areaOf, assignmentBody, candidates, domainOptions, initialChoice, roleErrorKey, saveBlocker, type RoleAccount,
} from './adminRoles.ts';

const acc = (id: string, role: string, names: string[] = [], displayName = id): RoleAccount => ({
  id, email: `${id}@example.test`, displayName, role, active: true,
  scope: names.length ? { kind: 'domains', domains: names.map((n) => ({ id: `d-${n}`, name: n })) } : { kind: 'organisation' },
});

test('list: admin accounts only, full access first, then by name', () => {
  const rows = adminRows([acc('u', 'USER'), acc('c', 'HELP_DESK'), acc('a', 'SERVER_MANAGEMENT', [], ''), acc('z', 'ORGANIZATION_MANAGEMENT')]);
  assert.deepEqual(rows.map((r) => r.id), ['z', 'a', 'c']);
});

test('area: all domains, short list, shortened list with the full names', () => {
  assert.equal(areaOf(acc('a', 'HELP_DESK')), null);
  assert.deepEqual(areaOf(acc('a', 'HELP_DESK', ['b', 'a'])), { text: 'a, b', full: 'a, b' });
  assert.deepEqual(areaOf(acc('a', 'HELP_DESK', ['e', 'd', 'c', 'b', 'a'])), { text: 'a, b, c +2', full: 'a, b, c, d, e' });
});

test('add: only accounts without an admin role, nothing without a query', () => {
  const many = Array.from({ length: 600 }, (_, i) => acc(`user${i}`, 'USER'));
  assert.equal(candidates(many, ' ').length, 0);
  assert.equal(candidates(many, 'USER').length, 600);
  assert.deepEqual(candidates([...many, acc('user-admin', 'HELP_DESK')], 'user-admin'), []);
  assert.deepEqual(candidates(many, 'user599@').map((a) => a.id), ['user599']);
});

test('"only certain domains" without a domain can never be saved as organisation-wide', () => {
  const user = acc('u', 'USER');
  assert.equal(saveBlocker(null, initialChoice(null)), 'account');
  assert.equal(saveBlocker(user, initialChoice(null)), 'role');
  assert.equal(saveBlocker(user, { role: 'HELP_DESK', all: false, picked: [] }), 'domains');
  assert.equal(saveBlocker(user, { role: 'SERVER_MANAGEMENT', all: false, picked: [] }), null, 'this role has no area');
  assert.equal(saveBlocker(user, { role: 'HELP_DESK', all: true, picked: [] }), null);
});

test('change: unchanged is not saved, any difference is', () => {
  const admin = acc('a', 'HELP_DESK', ['x', 'y']);
  const same = initialChoice(admin);
  assert.equal(saveBlocker(admin, same), 'unchanged');
  assert.equal(saveBlocker(admin, { ...same, picked: [...same.picked].reverse() }), 'unchanged');
  assert.equal(saveBlocker(admin, { ...same, all: true }), null);
  assert.equal(saveBlocker(admin, { ...same, picked: same.picked.slice(1) }), null);
  // rows left on a server admin: saving the same role clears them
  const server = acc('s', 'SERVER_MANAGEMENT', ['x']);
  assert.equal(saveBlocker(server, initialChoice(server)), null);
});

test('request body: a role without an area always sends an empty list', () => {
  const picked = [{ id: 'd1', name: 'x' }];
  assert.deepEqual(assignmentBody('HELP_DESK', { role: 'HELP_DESK', all: false, picked }), { role: 'HELP_DESK', domainIds: ['d1'] });
  assert.deepEqual(assignmentBody('HELP_DESK', { role: 'HELP_DESK', all: true, picked }).domainIds, []);
  assert.deepEqual(assignmentBody('ORGANIZATION_MANAGEMENT', { role: 'ORGANIZATION_MANAGEMENT', all: false, picked }).domainIds, []);
});

test('domain list keeps chosen domains that are not on the loaded page', () => {
  const loaded = [{ id: '1', name: 'a.test' }];
  assert.deepEqual(domainOptions(loaded, [{ id: '9', name: 'z.test' }, loaded[0]!], '').map((d) => d.id), ['1', '9']);
  assert.deepEqual(domainOptions(loaded, [{ id: '9', name: 'z.test' }], 'A.').map((d) => d.id), ['1']);
});

test('error codes', () => {
  assert.equal(roleErrorKey('LAST_ORG_ADMIN'), 'rbac_err_last');
  assert.equal(roleErrorKey('toString'), null);
  assert.equal(roleErrorKey(undefined), null);
});
