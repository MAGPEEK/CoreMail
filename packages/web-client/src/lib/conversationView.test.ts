import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cardStack, defaultOpenId, participantsLabel, showCount, threadActionBody, toConversationPage, type ThreadCommand,
} from './conversationView.ts';

test('conversation row: participants joined, own addresses as "Ich" (once), known names', () => {
  const parts = ['alice@example.com', 'me@example.com', 'bob@example.com', 'shared@example.com'];
  assert.equal(participantsLabel(parts, ['Me@Example.com'], 'Ich'), 'alice@example.com, Ich, bob@example.com, shared@example.com');
  // own address + the shared mailbox shown: both are "Ich", listed once
  assert.equal(participantsLabel(parts, ['me@example.com', 'shared@example.com'], 'Me'), 'alice@example.com, Me, bob@example.com');
  assert.equal(participantsLabel(parts, ['me@example.com', ''], 'Ich', { 'alice@example.com': 'Alice' }), 'Alice, Ich, bob@example.com, shared@example.com');
  assert.equal(participantsLabel(['me@example.com'], ['me@example.com'], 'Ich'), 'Ich');
  assert.equal(participantsLabel([], ['me@example.com'], 'Ich'), '');
});

test('conversation row: the count shows only above one message', () => {
  assert.equal(showCount(0), false);
  assert.equal(showCount(1), false);
  assert.equal(showCount(2), true);
  assert.equal(showCount(12), true);
});

const msgs = [
  { id: 'a', date: '2026-12-14T09:15:00Z' },
  { id: 'b', date: '2026-12-16T11:02:00Z' },
  { id: 'c', date: '2026-12-16T12:40:00Z' },
];

test('reading pane: card stack order follows "Innerhalb einer Konversation"', () => {
  assert.deepEqual(cardStack(msgs, 'newestFirst').map((m) => m.id), ['c', 'b', 'a']);
  assert.deepEqual(cardStack(msgs, 'oldestFirst').map((m) => m.id), ['a', 'b', 'c']);
  // input order does not matter, the input is not changed
  const shuffled = [msgs[1]!, msgs[2]!, msgs[0]!];
  assert.deepEqual(cardStack(shuffled, 'oldestFirst').map((m) => m.id), ['a', 'b', 'c']);
  assert.deepEqual(shuffled.map((m) => m.id), ['b', 'c', 'a']);
});

test('reading pane: the newest card is open, the oldest with "oldestFirst"', () => {
  assert.equal(defaultOpenId(msgs, 'newestFirst'), 'c');
  assert.equal(defaultOpenId(msgs, 'oldestFirst'), 'a');
  assert.equal(defaultOpenId([], 'newestFirst'), undefined);
});

test('collapsed row actions: POST /threads/:id/actions body per command', () => {
  const cases: [ThreadCommand, string | null | undefined, unknown][] = [
    ['read', undefined, { folderId: 'inbox', action: 'read' }],
    ['unread', undefined, { folderId: 'inbox', action: 'unread' }],
    ['flag', undefined, { folderId: 'inbox', action: 'flag' }],
    ['unflag', undefined, { folderId: 'inbox', action: 'unflag' }],
    ['delete', undefined, { folderId: 'inbox', action: 'delete' }],
    ['move', 'projects', { folderId: 'inbox', action: 'move', targetFolderId: 'projects' }],
    ['archive', 'archive', { folderId: 'inbox', action: 'move', targetFolderId: 'archive' }],
    ['move', null, null],
    ['move', 'inbox', null],
    ['archive', null, null],
  ];
  for (const [cmd, target, body] of cases) assert.deepEqual(threadActionBody(cmd, 'inbox', target), body, `${cmd} → ${target}`);
});

test('conversation page: rows keep the flat page shape (latest messages) for paging and command targets', () => {
  const latest = { id: 'm3', threadId: 't1' };
  const page = toConversationPage({
    conversations: [{ threadId: 't1', latest, count: 2, totalCount: 3, unread: 1, participants: [], hasAttachments: false, flagged: false }],
    total: 1, limit: 50, offset: 0,
  } as never);
  assert.deepEqual(page.messages, [latest]);
  assert.equal(page.conversations[0]!.threadId, 't1');
  assert.equal(page.total, 1);
});

test('i18n: every conv_ text exists in German, English, Spanish and Italian', async () => {
  const { translations } = await import('../i18n/translations.ts');
  const keys = Object.keys(translations.de).filter((k) => k.startsWith('conv_')) as (keyof typeof translations.de)[];
  assert.ok(keys.length >= 9);
  for (const k of keys) for (const lang of ['de', 'en', 'es', 'it'] as const) assert.ok(translations[lang][k]?.length, `${lang}.${k}`);
  assert.equal(translations.de.conv_me, 'Ich');
  assert.equal(translations.en.conv_me, 'Me');
});

test('collapsed row: junk, permanent delete and cross-mailbox drag use the thread messages of this folder', async () => {
  const { threadIdsInFolder } = await import('./conversationView.ts');
  const thread = [
    { id: 'a', folderId: 'inbox' }, { id: 'b', folderId: 'sent' }, { id: 'c', folderId: 'inbox' },
  ];
  assert.deepEqual(threadIdsInFolder(thread, 'inbox'), ['a', 'c']);
  assert.deepEqual(threadIdsInFolder(thread, 'archive'), []);
});

test('command targets: a focused sub-row is that one message, a collapsed row its thread', async () => {
  const { listCommandTargets } = await import('./conversationView.ts');
  // conversation A open in the reading pane, focus on a sub-row of conversation B → only that message
  assert.deepEqual(listCommandTargets('sub-row-b2', [], 'a3', 'thread-a'), [{ id: 'b2', single: true }]);
  // focus on a collapsed conversation row → the thread in this folder
  assert.deepEqual(listCommandTargets('msg-row-b3', [], 'a3', 'thread-a'), [{ id: 'b3', single: false }]);
  // checked rows win over focus
  assert.deepEqual(listCommandTargets('sub-row-b2', ['x', 'y'], null, null), [{ id: 'x', single: false }, { id: 'y', single: false }]);
  // no focus: the open conversation row, or the open message alone
  assert.deepEqual(listCommandTargets(undefined, [], 'a3', 'thread-a'), [{ id: 'a3', single: false }]);
  assert.deepEqual(listCommandTargets(undefined, [], 'b2', null), [{ id: 'b2', single: true }]);
  // focus on a date group header: falls back to the open message
  assert.deepEqual(listCommandTargets('grp-row-today', [], 'b2', null), [{ id: 'b2', single: true }]);
  assert.deepEqual(listCommandTargets(undefined, [], null, null), []);
});

test('Trash and Junk: every row is a single message', async () => {
  const { singleMessageFolder } = await import('./conversationView.ts');
  assert.equal(singleMessageFolder({ name: 'Trash' }), true);
  assert.equal(singleMessageFolder({ name: 'Junk' }), true);
  assert.equal(singleMessageFolder({ name: 'INBOX' }), false);
  assert.equal(singleMessageFolder({ name: 'Sent' }), false);
  assert.equal(singleMessageFolder(undefined), false);
});

test('sub-row / card sender: name with address, "Ich" only for own mail outside Inbox / Junk', async () => {
  const { threadSender } = await import('./conversationView.ts');
  const own = ['me@x.de', ''];
  const msg = (fromAddr: string, folderRole: string | null, fromName?: string) => ({ fromAddr, folderRole, fromName });
  assert.deepEqual(threadSender(msg('alice@x.de', 'inbox', 'Alice'), own, 'Ich'), { name: 'Alice', addr: 'alice@x.de' });
  assert.deepEqual(threadSender(msg('alice@x.de', null), own, 'Ich'), { name: 'alice@x.de', addr: null });
  // spoofed own address in the Inbox / Junk: the address, not "Ich"
  assert.deepEqual(threadSender(msg('Me@X.de', 'inbox', 'Me'), own, 'Ich'), { name: 'Me', addr: 'Me@X.de' });
  assert.deepEqual(threadSender(msg('me@x.de', 'junk'), own, 'Ich'), { name: 'me@x.de', addr: null });
  // own address in a custom folder or Archive, any sender in Sent / Drafts (aliases)
  assert.deepEqual(threadSender(msg('me@x.de', null, 'Me'), own, 'Ich'), { name: 'Ich', addr: null });
  assert.deepEqual(threadSender(msg('me@x.de', 'archive'), own, 'Ich'), { name: 'Ich', addr: null });
  assert.deepEqual(threadSender(msg('alias@x.de', 'sent', 'Me'), own, 'Ich'), { name: 'Ich', addr: null });
  assert.deepEqual(threadSender(msg('alias@x.de', 'drafts'), own, 'Ich'), { name: 'Ich', addr: null });
});
