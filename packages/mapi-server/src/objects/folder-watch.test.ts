import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forgetFolderWatch, watchFolders } from './folder-watch.js';
import type { LogonState } from './state.js';

// a root with one child folder; `extra` adds a subfolder only one kind of logon sees
function logon(kind: 'own' | 'delegated', extra: boolean): LogonState {
  const node = (counter: bigint) => ({ counter, record: { totalCount: 1, unreadCount: 0, modSeq: 5n } } as never);
  const root = node(1n);
  const cal = node(2n);
  const view = {
    special: () => root,
    descendants: () => [{ node: cal }],
    children: (c: bigint) => (c === 1n ? [{ counter: 2n, displayName: 'Calendar' }] : extra && c === 2n ? [{ counter: 3n, displayName: 'Shared' }] : []),
  };
  return { mailbox: { mailboxId: 'mb1', kind }, view } as unknown as LogonState;
}

test('10.16.4 folder-watch: an owner and a delegate with different views do not move each other\'s stamps', () => {
  forgetFolderWatch();
  const own = logon('own', true);
  const del = logon('delegated', false);
  watchFolders(own, new Date(1000));
  watchFolders(del, new Date(2000));
  watchFolders(own, new Date(3000));
  watchFolders(del, new Date(4000));
  const calOf = (l: LogonState) => (l.view as unknown as { descendants: () => Array<{ node: { watch: { hierRev: Date } } }> }).descendants()[0]!.node.watch.hierRev.getTime();
  assert.equal(calOf(own), 1000);
  assert.equal(calOf(del), 2000);
});
