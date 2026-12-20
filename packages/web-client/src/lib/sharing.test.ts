import test from 'node:test';
import assert from 'node:assert/strict';
import { accessOf, assigneeCandidates, canWrite, inSmartLists, isNoteConflict, isOwner, isShared, refetchAction, memberAvatars, personName, sameOwner } from './sharing.ts';

const m = (id: string) => ({ id, name: `N${id}`, email: `${id}@x.de`, permission: 'WRITE' as const });

test('no access field means own', () => {
  assert.equal(accessOf({}), 'owner');
  assert.ok(isOwner(undefined) && canWrite(undefined));
  assert.ok(!isShared({ members: [m('a')] }));
  assert.ok(isShared({ members: [m('a'), m('b')] }));
});

test('read access cannot write, write can', () => {
  assert.ok(!canWrite({ access: 'read' }));
  assert.ok(canWrite({ access: 'write' }) && !isOwner({ access: 'write' }));
  assert.ok(isShared({ access: 'read' }));
});

test('avatar overflow', () => {
  assert.deepEqual(memberAvatars([m('a'), m('b'), m('c')]).more, 0);
  const r = memberAvatars([m('a'), m('b'), m('c'), m('d'), m('e')]);
  assert.equal(r.shown.length, 3);
  assert.equal(r.more, 2);
  assert.deepEqual(memberAvatars(undefined), { shown: [], more: 0 });
});

test('assignee candidates are the members, once, without permission', () => {
  const c = assigneeCandidates({ members: [m('a'), m('b'), m('a')] });
  assert.deepEqual(c.map((p) => p.id), ['a', 'b']);
  assert.ok(!('permission' in c[0]!));
  assert.deepEqual(assigneeCandidates(null), []);
});

test('smart lists: own lists, or tasks assigned to me', () => {
  assert.ok(inSmartLists({}, { access: 'owner' }, 'me'));
  assert.ok(!inSmartLists({ assigneeId: 'x' }, { access: 'write' }, 'me'));
  assert.ok(inSmartLists({ assigneeId: 'me' }, { access: 'read' }, 'me'));
  assert.ok(!inSmartLists({ assigneeId: null }, { access: 'read' }, null));
});

test('same owner', () => {
  assert.ok(sameOwner({}, { access: 'owner' }));
  assert.ok(sameOwner({ owner: { id: 'o', name: '', email: '' } }, { owner: { id: 'o', name: '', email: '' } }));
  assert.ok(!sameOwner({}, { owner: { id: 'o', name: '', email: '' } }));
});

test('person name falls back to the address', () => {
  assert.equal(personName({ name: ' ', email: 'a@b.de' }), 'a@b.de');
  assert.equal(personName({ name: 'Anna', email: 'a@b.de' }), 'Anna');
});

test('note conflict detection', () => {
  assert.ok(isNoteConflict({ code: 'NOTE_CONFLICT', status: 409 }));
  assert.ok(!isNoteConflict({ code: 'OTHER', status: 409 }));
  assert.ok(!isNoteConflict(new Error('x')));
  assert.ok(!isNoteConflict(null));
});

test('refetched data: other content reloads, same content only moves base, busy keeps', () => {
  const known = { subject: 'A', bodyHtml: '<p>x</p>', categories: ['t'] };
  const at = (u: string, over = {}) => ({ ...known, updatedAt: u, ...over });
  assert.equal(refetchAction('1', at('1'), known, false), 'keep');
  assert.equal(refetchAction('1', at('2'), known, false), 'adopt');
  assert.equal(refetchAction('1', at('2', { bodyHtml: '<p>y</p>' }), known, false), 'reload');
  assert.equal(refetchAction('1', at('2', { subject: 'B' }), known, false), 'reload');
  assert.equal(refetchAction('1', at('2', { categories: [] }), known, false), 'reload');
  assert.equal(refetchAction('1', at('2', { bodyHtml: '<p>y</p>' }), known, true), 'keep');
});
