import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptedMessage, canOpenMessageWindow, handOffMailbox, handOffMessage, isMessageId, messageWindowMailbox,
  messageWindowName, messageWindowUrl, parseMessageWindowMessage,
} from './messageWindow.ts';
import { OWN_MAILBOX } from './mailboxContext.ts';

const shared = { kind: 'shared', id: 'abc123' } as const;

test('url and mailbox round trip; invalid keys are the own mailbox', () => {
  assert.equal(messageWindowUrl('m1'), '/message/m1');
  assert.equal(messageWindowUrl('m1', shared), '/message/m1?mailbox=shared%3Aabc123');
  assert.deepEqual(messageWindowMailbox('?mailbox=shared%3Aabc123'), shared);
  assert.deepEqual(messageWindowMailbox(''), OWN_MAILBOX);
  assert.deepEqual(messageWindowMailbox('?mailbox=nonsense'), OWN_MAILBOX);
});

test('window name is per mail and mailbox, and safe', () => {
  assert.equal(messageWindowName('m1'), 'coremail-message-own-m1');
  assert.notEqual(messageWindowName('m1'), messageWindowName('m1', shared));
  assert.match(messageWindowName('m1', shared), /^[A-Za-z0-9_-]+$/);
});

test('only plain ids are accepted', () => {
  assert.ok(isMessageId('cm1x_Y-9'));
  for (const bad of ['', 'a/b', 'a b', '../x', 5, null, 'x'.repeat(101)]) assert.ok(!isMessageId(bad), String(bad));
});

test('hand-off message round trip, mailbox kept', () => {
  const msg = handOffMessage('replyAll', 'm1', shared);
  const parsed = parseMessageWindowMessage(JSON.parse(JSON.stringify(msg)));
  assert.deepEqual(parsed, msg);
  assert.deepEqual(handOffMailbox(parsed!), shared);
  assert.deepEqual(parseMessageWindowMessage(acceptedMessage('m1')), acceptedMessage('m1'));
});

test('foreign or malformed messages are refused', () => {
  assert.equal(parseMessageWindowMessage(null), null);
  assert.equal(parseMessageWindowMessage({ kind: 'other', type: 'accepted', messageId: 'm1' }), null);
  assert.equal(parseMessageWindowMessage({ kind: 'coremail-message', type: 'handoff', mode: 'delete', messageId: 'm1', mailbox: 'own' }), null);
  assert.equal(parseMessageWindowMessage({ kind: 'coremail-message', type: 'handoff', mode: 'reply', messageId: '../x', mailbox: 'own' }), null);
});

test('phones (single-pane layout) get no separate window', () => {
  assert.equal(canOpenMessageWindow(375), false);
  assert.equal(canOpenMessageWindow(767), false);
  assert.equal(canOpenMessageWindow(768), true);
});
