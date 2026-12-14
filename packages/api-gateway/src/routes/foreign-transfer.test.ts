/**
 * 10.10: POST /mail/{shared,delegated}-mailboxes/:id/messages/transfer — webmail
 * drag & drop between the caller's own mailbox and a foreign one:
 *  - 'in' (own → foreign) needs the create right in the target folder, 'out'
 *    (foreign → own) the delete right in the source folder;
 *  - READ_ONLY → 403 READ_ONLY, a folder grant without the right → 403 NO_PERMISSION;
 *  - ids of other mailboxes are ignored, a target folder outside the target mailbox → 404;
 *  - the hard quota of the target refuses (507 OVER_QUOTA), nothing moves;
 *  - audited as mailbox.foreign.message.move.
 * Fixture: test-support/foreign-mailbox-fixture.ts.
 * Run: node --import tsx --test --test-force-exit src/routes/foreign-transfer.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  auditRows, sharedQuota, addFolder, addMessage, addFolderPerm, msg, tok, call, S, D, flush, type Row,
} from '../test-support/foreign-mailbox-fixture.js';

const { ROLE_RIGHTS } = await import('@coremail/storage');
const T = (prefix: string) => `${prefix}/messages/transfer`;

test('FULL_ACCESS: own → shared and shared → own, audited, other ids ignored', async () => {
  const t = tok('alice');
  const into = await call('POST', T(S('sm1')), t, { ids: ['m-alice', 'm-sm2'], direction: 'in', folderId: 'f-sm1-proj' });
  assert.deepEqual([into.status, into.json['affected']], [200, 1]);
  assert.equal(msg('m-alice')['folderId'], 'f-sm1-proj');
  assert.equal(msg('m-alice')['createdBy'], 'alice', 'own item in the shared mailbox');
  assert.equal(msg('m-sm2')['folderId'], 'f-sm2-inbox', 'a message of another mailbox stays');

  const out = await call('POST', T(S('sm1')), t, { ids: ['m-sm1', 'm-alice'], direction: 'out', folderId: 'f-alice-inbox' });
  assert.deepEqual([out.status, out.json['affected']], [200, 2]);
  assert.equal(msg('m-sm1')['folderId'], 'f-alice-inbox');
  assert.equal(msg('m-sm1')['createdBy'], null, 'no creator claim in the own mailbox');

  await flush();
  const moves = auditRows.filter((a) => a['action'] === 'mailbox.foreign.message.move');
  assert.deepEqual(moves.map((a) => [(a['changes'] as Row)['direction'], (a['changes'] as Row)['count']]), [['in', 1], ['out', 2]]);
});

test('target folder outside the target mailbox → 404, nothing moved; bad body → 400', async () => {
  const t = tok('alice');
  // 'in' with an own folder as target, 'out' with a folder of the shared mailbox
  assert.equal((await call('POST', T(S('sm1')), t, { ids: ['m-alice'], direction: 'in', folderId: 'f-alice-inbox' })).status, 404);
  assert.equal((await call('POST', T(S('sm1')), t, { ids: ['m-sm1'], direction: 'out', folderId: 'f-sm1-proj' })).status, 404);
  assert.equal((await call('POST', T(S('sm1')), t, { ids: ['m-sm1'], direction: 'out', folderId: 'f-sm2-inbox' })).status, 404);
  assert.equal((await call('POST', T(S('sm1')), t, { ids: ['m-erin'], direction: 'out', folderId: 'f-alice-inbox' })).status, 404, 'no message of THIS mailbox');
  assert.equal((await call('POST', T(S('sm1')), t, { ids: ['m-sm1'], direction: 'sideways', folderId: 'f-alice-inbox' })).status, 400);
  assert.equal(msg('m-sm1')['folderId'], 'f-sm1-inbox');
  assert.equal(msg('m-alice')['folderId'], 'f-alice-inbox');
});

test('READ_ONLY: both directions 403 READ_ONLY; no access → 403 NO_ACCESS', async () => {
  const t = tok('alice');
  const into = await call('POST', T(S('sm2')), t, { ids: ['m-alice'], direction: 'in', folderId: 'f-sm2-proj' });
  assert.deepEqual([into.status, into.json['code']], [403, 'READ_ONLY']);
  const out = await call('POST', T(S('sm2')), t, { ids: ['m-sm2'], direction: 'out', folderId: 'f-alice-inbox' });
  assert.deepEqual([out.status, out.json['code']], [403, 'READ_ONLY']);
  const none = await call('POST', T(D('mb-erin')), t, { ids: ['m-erin'], direction: 'out', folderId: 'f-alice-inbox' });
  assert.deepEqual([none.status, none.json['code']], [403, 'NO_ACCESS']);
  assert.equal(msg('m-alice')['folderId'], 'f-alice-inbox');
  assert.equal(msg('m-sm2')['folderId'], 'f-sm2-inbox');
});

test('folder grants: create right for in, delete right for out (Reviewer → NO_PERMISSION)', async () => {
  addFolder('f-hank-inbox', 'mb-hank', 'INBOX');
  addMessage('m-hank', 'f-hank-inbox');
  addFolder('f-erin-proj', 'mb-erin', 'Projekte');
  addFolder('f-erin-read', 'mb-erin', 'Lesen');
  addMessage('m-p1', 'f-erin-proj');
  addMessage('m-r1', 'f-erin-read');
  addFolderPerm('f-erin-proj', 'user:hank', ROLE_RIGHTS.editor);
  addFolderPerm('f-erin-read', 'user:hank', ROLE_RIGHTS.reviewer);
  const t = tok('hank');
  const E = D('mb-erin');

  const noCreate = await call('POST', T(E), t, { ids: ['m-hank'], direction: 'in', folderId: 'f-erin-read' });
  assert.deepEqual([noCreate.status, noCreate.json['code']], [403, 'NO_PERMISSION']);
  const noDelete = await call('POST', T(E), t, { ids: ['m-r1'], direction: 'out', folderId: 'f-hank-inbox' });
  assert.deepEqual([noDelete.status, noDelete.json['code']], [403, 'NO_PERMISSION']);
  assert.equal((await call('POST', T(E), t, { ids: ['m-hank'], direction: 'in', folderId: 'f-erin-inbox' })).status, 404, 'ungranted folder: no oracle');

  assert.equal((await call('POST', T(E), t, { ids: ['m-hank'], direction: 'in', folderId: 'f-erin-proj' })).status, 200);
  assert.equal(msg('m-hank')['folderId'], 'f-erin-proj');
  assert.equal((await call('POST', T(E), t, { ids: ['m-p1'], direction: 'out', folderId: 'f-hank-inbox' })).status, 200);
  assert.equal(msg('m-p1')['folderId'], 'f-hank-inbox');
  assert.equal(msg('m-r1')['folderId'], 'f-erin-read');

  // all or nothing: one message without the delete right refuses the whole batch
  addMessage('m-p2', 'f-erin-proj');
  const mixed = await call('POST', T(E), t, { ids: ['m-p2', 'm-r1'], direction: 'out', folderId: 'f-hank-inbox' });
  assert.deepEqual([mixed.status, mixed.json['code']], [403, 'NO_PERMISSION']);
  assert.equal(msg('m-p2')['folderId'], 'f-erin-proj');
  // a message in a folder hank cannot read: 404, never 403 (no oracle)
  addMessage('m-hidden', 'f-erin-inbox');
  assert.equal((await call('POST', T(E), t, { ids: ['m-hidden'], direction: 'out', folderId: 'f-hank-inbox' })).status, 404);
  assert.equal(msg('m-hidden')['folderId'], 'f-erin-inbox');
});

test('hard quota of the target mailbox → 507 OVER_QUOTA, nothing moved', async () => {
  sharedQuota.set('sm1', 5); // the message has rawSize 10
  const r = await call('POST', T(S('sm1')), tok('alice'), { ids: ['m-alice'], direction: 'in', folderId: 'f-sm1-proj' });
  assert.deepEqual([r.status, r.json['code']], [507, 'OVER_QUOTA']);
  assert.equal(msg('m-alice')['folderId'], 'f-alice-inbox');
});
