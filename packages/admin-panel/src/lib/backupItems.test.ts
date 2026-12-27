import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupsDe, backupsEn } from '../i18n/ux/backups.ts';
import {
  chooseKind, deletedOwners, downloadBody, flowAddress, isFiltered, listFields, pickMessages, reachableStep, readFlow, restoreErrorKey, restoreItemsBody, skippedCount, targetsFor,
  MAX_ITEMS, NEW_FLOW, NO_FILTER, type RestoreFlow,
} from './backupItems.ts';
import type { RestoreSource } from './backupRestore.ts';
import { backendErrorCodes } from '../../dev/backupBackend.ts';

const flow: RestoreFlow = {
  ...NEW_FLOW, step: 5, mailbox: 'm1', job: 'j1', folder: 0, filter: { q: 'invoice', from: '2026-12-01', to: '' },
  selection: { items: [{ path: 'mail/INBOX/1.eml', size: 10 }] }, target: 'mailbox', to: 'm2',
};

test('restore flow: a reload keeps every answer', () => {
  for (const f of [NEW_FLOW, flow, { ...flow, job: null, key: 'full-backup/x/a_at_b.zip.enc' }, { ...flow, run: 'r1' }, { ...flow, folder: null, kind: 'contacts' as const }, { ...NEW_FLOW, view: 'file' as const }]) {
    const { params, state } = flowAddress(f);
    assert.deepEqual(readFlow(new URLSearchParams(params), JSON.parse(JSON.stringify(state))), f);
  }
});

test('restore flow: archive key, search text and message paths stay out of the URL', () => {
  const url = new URLSearchParams(flowAddress({ ...flow, key: 'mailbox/anna_at_example.test' }).params).toString();
  assert.doesNotMatch(url, /anna|invoice|eml/);
});

test('restore flow: broken addresses fall back to the first step', () => {
  const f = readFlow(new URLSearchParams('step=9&mailbox=a/b&folder=-1&target=x&view=y&kind=calendar'), null);
  assert.deepEqual(f, NEW_FLOW);
  assert.equal(readFlow(new URLSearchParams('step=2.5'), 'x').step, 1);
});

test('restore flow: no step beyond an open question', () => {
  assert.equal(reachableStep({ ...NEW_FLOW, step: 5 }), 1);
  assert.equal(reachableStep({ ...NEW_FLOW, step: 5, mailbox: 'm1' }), 2);
  assert.equal(reachableStep({ ...NEW_FLOW, step: 3, key: 'k' }), 3);
  assert.equal(reachableStep({ ...flow, selection: null }), 3);
  assert.equal(reachableStep({ ...flow, to: null }), 4);
  assert.equal(reachableStep({ ...flow, target: null }), 4);
  assert.equal(reachableStep(flow), 5);
  assert.equal(reachableStep({ ...flow, step: 2 }), 2);
  assert.equal(reachableStep({ ...flow, step: 2, mailbox: null }), 1);
});

test('restore flow: a deleted mailbox offers only another mailbox', () => {
  assert.deepEqual(targetsFor(true, null), ['original', 'restore-folder', 'mailbox']);
  assert.deepEqual(targetsFor(false, null), ['mailbox']);
});

test('restore flow: contacts, notes and tasks', () => {
  assert.deepEqual([targetsFor(true, 'notes'), targetsFor(false, 'notes')], [['original', 'mailbox'], ['mailbox']], 'no mail folder as target');
  const tasks = { ...flow, ...chooseKind('tasks') };
  assert.deepEqual([tasks.job, tasks.folder, tasks.filter, tasks.selection, tasks.target, tasks.to], ['j1', null, NO_FILTER, null, null, null]);
  assert.equal(reachableStep(tasks), 3, 'another kind asks again');
  assert.deepEqual([listFields(flow), listFields(tasks)], [{ job: 'j1' }, { job: 'j1', kind: 'tasks' }]);
  assert.deepEqual(restoreItemsBody(tasks, { items: [{ path: 'tasks/1.json', size: 1 }] }, 'original', {}), { job: 'j1', kind: 'tasks', paths: ['tasks/1.json'], target: 'original' });
});

test('restore flow: owners without a mailbox are listed once', () => {
  const src = (ownerUserId: string | null, ownerEmail: string | null) => ({ ownerUserId, ownerEmail }) as RestoreSource;
  assert.deepEqual(
    deletedOwners([src('u1', 'a@x'), src('u9', null), src('u9', 'gone@x'), src(null, 'team@x')], [{ userId: 'u1' }, { userId: null }]),
    [{ id: 'u9', email: 'gone@x' }],
  );
});

test('selection: tick, untick, limit', () => {
  const m = (n: number) => ({ path: `p${n}`, size: n });
  const one = pickMessages(null, [m(1)], true)!.selection;
  assert.deepEqual(one, { items: [m(1)] });
  assert.deepEqual(pickMessages(one, [m(1), m(2)], true), { selection: { items: [m(1), m(2)] } });
  assert.deepEqual(pickMessages(one, [m(1)], false), { selection: null });
  const full = pickMessages(null, Array.from({ length: MAX_ITEMS }, (_, i) => m(i)), true)!.selection;
  assert.equal(pickMessages(full, [m(MAX_ITEMS)], true), null);
  assert.ok(pickMessages(full, [m(0)], true));
});

test('request bodies: one source, one kind of selection, mailbox only for the target mailbox', () => {
  assert.deepEqual(downloadBody(flow, flow.selection!), { job: 'j1', paths: ['mail/INBOX/1.eml'] });
  assert.deepEqual(downloadBody({ job: null, key: 'k' }, { folder: 0 }), { key: 'k', folder: 0 });
  assert.deepEqual(restoreItemsBody(flow, { all: true }, 'original', {}), { job: 'j1', all: true, target: 'original' });
  assert.deepEqual(
    restoreItemsBody(flow, { all: true }, 'mailbox', { force: true, confirmTarget: 'u1' }),
    { job: 'j1', all: true, target: 'mailbox', mailboxId: 'm2', force: true, confirmTarget: 'u1' },
  );
});

test('unreadable messages: number, header text, absent or broken', () => {
  assert.deepEqual([3, '3', 0, '0', null, undefined, '', 'x', -1, 1.5].map(skippedCount), [3, 3, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test('filter: only real input counts', () => {
  assert.equal(isFiltered(NO_FILTER), false);
  assert.equal(isFiltered({ ...NO_FILTER, q: '  ' }), false);
  assert.equal(isFiltered({ ...NO_FILTER, to: '2026-12-01' }), true);
});

test('every error code of the backup-service has its own German and English text', () => {
  const codes = backendErrorCodes();
  assert.ok(codes.includes('ITEMS_NOT_FOUND') && codes.includes('STORE_BUSY') && codes.includes('STORE_IMPORT_RUNNING'), codes.join());
  const keys = codes.map((c) => restoreErrorKey(c) as keyof typeof backupsDe);
  assert.equal(new Set(keys).size, codes.length);
  for (const k of keys) { assert.ok(backupsDe[k], k); assert.ok(backupsEn[k], k); assert.notEqual(backupsDe[k], backupsEn[k]); }
  assert.equal(restoreErrorKey('SOMETHING_ELSE'), null);
  assert.equal(restoreErrorKey('toString'), null);
  assert.equal(restoreErrorKey(undefined), null);
});
