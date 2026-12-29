/**
 * Conversation view API (docs/plans/conversation-view.md, "API-Vertrag"):
 * GET /folders/:id/messages?view=conversations, GET /threads/:threadId and
 * POST /threads/:threadId/actions on the own mailbox (routes/mail.ts) and on
 * shared / delegated mailboxes (routes/foreign-mailbox.ts), plus the SQL builder
 * of lib/conversations.ts. Fixture: test-support/foreign-mailbox-fixture.ts — its
 * $queryRawUnsafe stands in for the page / total statements (the SQL itself needs
 * PostgreSQL and is only checked for its fixed shape here).
 * Run: node --import tsx --test --test-force-exit src/routes/conversations.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  messages, auditRows, addFolder, addMessage, addFolderPerm, msg, tok, call, S, D, flush, type Row,
} from '../test-support/foreign-mailbox-fixture.js';

const { ROLE_RIGHTS } = await import('@coremail/storage');
const { conversationPageSql, conversationTotalSql } = await import('../lib/conversations.js');

const OWN = '/api/v1/mail';
const at = (n: number): Date => new Date(Date.UTC(2026, 11, n));

/** alice: thread a1 over INBOX / Sent / Trash / Junk, a single unthreaded mail b1, a snoozed s1. */
function aliceMail(): void {
  messages.splice(messages.findIndex((m) => m['id'] === 'm-alice'), 1); // the fixture's own INBOX row
  addFolder('f-alice-sent', 'mb-alice', 'Sent');
  addFolder('f-alice-trash', 'mb-alice', 'Trash');
  addFolder('f-alice-junk', 'mb-alice', 'Junk');
  addFolder('f-alice-archive', 'mb-alice', 'Archive');
  addFolder('f-alice-sub', 'mb-alice', 'Sent', 'f-alice-archive'); // a subfolder named like a system folder
  addMessage('a1', 'f-alice-inbox', { threadId: 'a1', date: at(1), fromAddr: 'Bob@X.com' });
  addMessage('a3', 'f-alice-sent', { threadId: 'a1', date: at(2), fromAddr: 'alice@ex.com', flags: ['\\Seen'] });
  addMessage('a2', 'f-alice-inbox', {
    threadId: 'a1', date: at(3), fromAddr: 'carol@x.com', flags: ['\\Seen', '\\Flagged'], attachments: [{ id: 'att1' }],
  });
  addMessage('a4', 'f-alice-trash', { threadId: 'a1', date: at(4), fromAddr: 'trash@x.com' });
  addMessage('a5', 'f-alice-junk', { threadId: 'a1', date: at(5), fromAddr: 'junk@x.com' });
  addMessage('a6', 'f-alice-sub', { threadId: 'a1', date: at(6), fromAddr: 'bob@x.com', deletedAt: at(7) });
  addMessage('b1', 'f-alice-inbox', { threadId: null, date: at(2), fromAddr: 'dora@x.com' });
  addMessage('s1', 'f-alice-inbox', { threadId: 's1', date: at(9), snoozeUntil: new Date(Date.now() + 86_400_000) });
}

test('own list ?view=conversations: one row per thread, count / unread / totalCount / participants, paging, snooze', async () => {
  aliceMail();
  const t = tok('alice');
  const r = await call('GET', `${OWN}/folders/f-alice-inbox/messages?view=conversations&limit=10`, t);
  assert.equal(r.status, 200);
  assert.deepEqual([r.json['total'], r.json['limit'], r.json['offset']], [2, 10, 0], 'two threads, the snoozed one hidden');
  const [a, b] = r.json['conversations'] as Row[];
  assert.deepEqual(
    { threadId: a!['threadId'], latest: (a!['latest'] as Row)['id'], latestThread: (a!['latest'] as Row)['threadId'], count: a!['count'], totalCount: a!['totalCount'], unread: a!['unread'], participants: a!['participants'], hasAttachments: a!['hasAttachments'], flagged: a!['flagged'] },
    { threadId: 'a1', latest: 'a2', latestThread: 'a1', count: 2, totalCount: 3, unread: 1, participants: ['bob@x.com', 'alice@ex.com', 'carol@x.com'], hasAttachments: true, flagged: true },
    'Trash, Junk and expunged rows are not part of totalCount / participants',
  );
  assert.deepEqual((a!['latest'] as Row)['categories'], []);
  assert.deepEqual([b!['threadId'], (b!['latest'] as Row)['threadId'], b!['count'], b!['totalCount'], b!['unread'], b!['flagged']], ['b1', 'b1', 1, 1, 1, false],
    'a row without a thread is its own thread');

  const page2 = await call('GET', `${OWN}/folders/f-alice-inbox/messages?view=conversations&limit=1&offset=1`, t);
  assert.deepEqual([page2.json['total'], (page2.json['conversations'] as Row[]).map((c) => c['threadId'])], [2, ['b1']]);

  // the flat list (unchanged shape) carries threadId, null → own id
  const flat = await call('GET', `${OWN}/folders/f-alice-inbox/messages`, t);
  assert.deepEqual((flat.json['messages'] as Row[]).map((m) => [m['id'], m['threadId']]).sort(), [['a1', 'a1'], ['a2', 'a1'], ['b1', 'b1']]);
  const one = await call('GET', `${OWN}/messages/b1?markRead=false`, t);
  assert.equal(one.json['threadId'], 'b1', JSON.stringify([one.status, one.json]));
  // someone else's folder → 404 as before
  assert.equal((await call('GET', `${OWN}/folders/f-alice-inbox/messages?view=conversations`, tok('erin'))).status, 404);
});

test('own thread: all folders but Trash / Junk, oldest first, with folder name and role; another user gets 404', async () => {
  aliceMail();
  const r = await call('GET', `${OWN}/threads/a1`, tok('alice'));
  assert.equal(r.status, 200);
  assert.deepEqual((r.json['messages'] as Row[]).map((m) => [m['id'], m['threadId'], m['folderId'], m['folderName'], m['folderRole']]), [
    ['a1', 'a1', 'f-alice-inbox', 'INBOX', 'inbox'],
    ['a3', 'a1', 'f-alice-sent', 'Sent', 'sent'],
    ['a2', 'a1', 'f-alice-inbox', 'INBOX', 'inbox'],
  ]);
  assert.equal((await call('GET', `${OWN}/threads/b1`, tok('alice'))).status, 200, 'an unthreaded row by its own id');
  for (const [who, id] of [['erin', 'a1'], ['alice', 'nope'], ['alice', 'a2']] as const) {
    assert.equal((await call('GET', `${OWN}/threads/${id}`, tok(who))).status, 404, `${who} ${id}`);
  }
  // only Trash / Junk left → 404
  addMessage('t1', 'f-alice-trash', { threadId: 't1' });
  assert.equal((await call('GET', `${OWN}/threads/t1`, tok('alice'))).status, 404);
});

test('own thread actions: only the thread rows of the given folder; move / delete like the single actions', async () => {
  aliceMail();
  const t = tok('alice');
  const act = (body: unknown, id = 'a1') => call('POST', `${OWN}/threads/${id}/actions`, t, body);

  const read = await act({ folderId: 'f-alice-inbox', action: 'unread' });
  assert.deepEqual([read.status, read.json['affected']], [200, 2]);
  assert.ok(!(msg('a2')['flags'] as string[]).includes('\\Seen'));
  assert.ok((msg('a3')['flags'] as string[]).includes('\\Seen'), 'the Sent copy stays as it is');
  assert.ok(!(msg('b1')['flags'] as string[]).includes('\\Seen'), 'other threads untouched');
  assert.equal((await act({ folderId: 'f-alice-inbox', action: 'read' })).json['affected'], 2);
  assert.ok((msg('a1')['flags'] as string[]).includes('\\Seen'));

  assert.equal((await act({ folderId: 'f-alice-inbox', action: 'move' })).status, 400, 'move needs targetFolderId');
  assert.equal((await act({ folderId: 'f-alice-inbox', action: 'pin' })).status, 400, 'not a thread action');
  assert.equal((await act({ action: 'read' })).status, 400);
  assert.equal((await act({ folderId: 'f-alice-inbox', action: 'move', targetFolderId: 'f-erin-inbox' })).status, 404, 'target of another mailbox');
  const mv = await act({ folderId: 'f-alice-inbox', action: 'move', targetFolderId: 'f-alice-archive' });
  assert.deepEqual([mv.status, mv.json['affected']], [200, 2]);
  assert.deepEqual(['a1', 'a2', 'a3', 'b1'].map((id) => msg(id)['folderId']), ['f-alice-archive', 'f-alice-archive', 'f-alice-sent', 'f-alice-inbox']);

  const del = await act({ folderId: 'f-alice-sent', action: 'delete' });
  assert.deepEqual([del.status, del.json['affected'], msg('a3')['folderId']], [200, 1, 'f-alice-trash'], 'delete → Trash');

  // nothing of the thread in that folder, a folder of another user, another user's thread → 404
  assert.equal((await act({ folderId: 'f-alice-sent', action: 'read' })).status, 404);
  assert.equal((await call('POST', `${OWN}/threads/a1/actions`, tok('erin'), { folderId: 'f-alice-archive', action: 'delete' })).status, 404);
  assert.equal((await call('POST', `${OWN}/threads/a1/actions`, tok('erin'), { folderId: 'f-erin-inbox', action: 'delete' })).status, 404);
  assert.equal(msg('a1')['folderId'], 'f-alice-archive');
});

test('Trash / Junk are flat: one conversation per row with its stored threadId; thread actions there reach the rows', async () => {
  aliceMail();
  addMessage('a7', 'f-alice-trash', { threadId: 'a1', date: at(6), fromAddr: 'Eve@X.com', flags: ['\\Seen', '\\Flagged'] });
  addMessage('t2', 'f-alice-trash', { threadId: null, date: at(5), fromAddr: 'dora@x.com' });
  const t = tok('alice');
  const r = await call('GET', `${OWN}/folders/f-alice-trash/messages?view=conversations`, t);
  assert.equal(r.status, 200);
  assert.equal(r.json['total'], 3, 'every row counts');
  assert.deepEqual((r.json['conversations'] as Row[]).map((c) => [
    c['threadId'], (c['latest'] as Row)['id'], (c['latest'] as Row)['threadId'], c['count'], c['totalCount'], c['unread'], c['participants'], c['flagged'],
  ]), [
    ['a1', 'a7', 'a1', 1, 1, 0, ['eve@x.com'], true],
    ['t2', 't2', 't2', 1, 1, 1, ['dora@x.com'], false],
    ['a1', 'a4', 'a1', 1, 1, 1, ['trash@x.com'], false],
  ]);
  const junk = await call('GET', `${OWN}/folders/f-alice-junk/messages?view=conversations`, t);
  assert.deepEqual((junk.json['conversations'] as Row[]).map((c) => [c['threadId'], c['count'], c['totalCount']]), [['a1', 1, 1]]);
  // the thread's rows in Trash (hidden from the thread view) are still reachable by a thread action there
  const read = await call('POST', `${OWN}/threads/a1/actions`, t, { folderId: 'f-alice-trash', action: 'read' });
  assert.deepEqual([read.status, read.json['affected']], [200, 2]);
  assert.ok((msg('a4')['flags'] as string[]).includes('\\Seen'));
  assert.ok(!(msg('a1')['flags'] as string[]).includes('\\Seen'), 'the INBOX rows of the thread stay as they are');
});

test('a big thread loads its newest 200 rows; totalCount still counts them all', async () => {
  for (let i = 0; i < 205; i++) {
    addMessage(`big${i}`, 'f-alice-inbox', { threadId: 'big0', date: new Date(Date.UTC(2026, 10, 1, 0, i)), fromAddr: `p${i}@x.com` });
  }
  const t = tok('alice');
  const list = await call('GET', `${OWN}/folders/f-alice-inbox/messages?view=conversations`, t);
  const big = (list.json['conversations'] as Row[]).find((c) => c['threadId'] === 'big0')!;
  assert.deepEqual([big['count'], big['totalCount'], (big['participants'] as string[]).length, (big['participants'] as string[])[0]],
    [205, 205, 200, 'p5@x.com'], 'participants of the newest 200, oldest first');
  const thread = await call('GET', `${OWN}/threads/big0`, t);
  const ids = (thread.json['messages'] as Row[]).map((m) => m['id']);
  assert.deepEqual([ids.length, ids[0], ids[199]], [200, 'big5', 'big204']);
});

test('shared mailbox (FULL_ACCESS): list, thread and actions scoped to the mailbox, audited', async () => {
  addMessage('x1', 'f-sm1-inbox', { threadId: 'x1', date: at(1), fromAddr: 'a@x.com' });
  addMessage('x2', 'f-sm1-proj', { threadId: 'x1', date: at(2), fromAddr: 'b@x.com' });
  addMessage('x3', 'f-alice-inbox', { threadId: 'x1', date: at(3), fromAddr: 'own@x.com' }); // same id in another mailbox
  const t = tok('alice');
  const list = await call('GET', `${S('sm1')}/folders/f-sm1-inbox/messages?view=conversations`, t);
  assert.equal(list.status, 200);
  const x = (list.json['conversations'] as Row[]).find((c) => c['threadId'] === 'x1')!;
  assert.deepEqual([x['count'], x['totalCount'], x['participants']], [1, 2, ['a@x.com', 'b@x.com']]);
  assert.deepEqual((x['latest'] as Row)['categories'], []);

  const thread = await call('GET', `${S('sm1')}/threads/x1`, t);
  assert.deepEqual((thread.json['messages'] as Row[]).map((m) => [m['id'], m['folderName'], m['folderRole']]), [['x1', 'INBOX', 'inbox'], ['x2', 'Projekte', null]]);

  const mv = await call('POST', `${S('sm1')}/threads/x1/actions`, t, { folderId: 'f-sm1-proj', action: 'move', targetFolderId: 'f-sm1-archive' });
  assert.deepEqual([mv.status, mv.json['affected'], msg('x2')['folderId'], msg('x3')['folderId']], [200, 1, 'f-sm1-archive', 'f-alice-inbox']);
  await flush();
  assert.ok(auditRows.some((a) => JSON.stringify(a).includes('mailbox.foreign.message.move')), 'audited like a bulk move');
  assert.equal((await call('POST', `${S('sm1')}/threads/x1/actions`, t, { folderId: 'f-alice-inbox', action: 'read' })).status, 404,
    'a folder of another mailbox');
});

test('foreign mailbox without permission: no list, thread or action (403), READ_ONLY cannot act', async () => {
  addMessage('y1', 'f-sm1-inbox', { threadId: 'y1' });
  addMessage('y2', 'f-sm2-inbox', { threadId: 'y2' });
  for (const [token, path] of [
    [tok('bob'), `${S('sm1')}/threads/y1`], // SEND_AS only
    [tok('bob'), `${S('sm1')}/folders/f-sm1-inbox/messages?view=conversations`],
    [tok('alice'), `${S('sm3')}/threads/y1`], // inactive shared mailbox
    [tok('alice'), `${D('mb-erin')}/threads/y1`], // no grant at all
  ] as const) {
    const r = await call('GET', path, token);
    assert.deepEqual([r.status, r.json['code']], [403, 'NO_ACCESS'], path);
  }
  assert.equal((await call('POST', `${S('sm1')}/threads/y1/actions`, tok('bob'), { folderId: 'f-sm1-inbox', action: 'read' })).status, 403);
  // READ_ONLY: reading works, acting does not
  assert.equal((await call('GET', `${S('sm2')}/threads/y2`, tok('alice'))).status, 200);
  const ro = await call('POST', `${S('sm2')}/threads/y2/actions`, tok('alice'), { folderId: 'f-sm2-inbox', action: 'read' });
  assert.deepEqual([ro.status, ro.json['code']], [403, 'READ_ONLY']);
  assert.deepEqual(msg('y2')['flags'], []);
  // a thread of mailbox sm2 through sm1's path → 404
  assert.equal((await call('GET', `${S('sm1')}/threads/y2`, tok('alice'))).status, 404);
});

test('folder permissions only: thread and conversation figures never show folders the grantee cannot read', async () => {
  addFolder('f-erin-proj', 'mb-erin', 'Projekte');
  addFolderPerm('f-erin-proj', 'user:hank', ROLE_RIGHTS.reviewer);
  addMessage('z1', 'f-erin-inbox', { threadId: 'z1', date: at(1), fromAddr: 'secret@x.com' });
  addMessage('z2', 'f-erin-proj', { threadId: 'z1', date: at(2), fromAddr: 'open@x.com' });
  addMessage('w1', 'f-erin-inbox', { threadId: 'w1' });
  const t = tok('hank');
  const thread = await call('GET', `${D('mb-erin')}/threads/z1`, t);
  assert.deepEqual([thread.status, (thread.json['messages'] as Row[]).map((m) => m['id'])], [200, ['z2']]);
  assert.equal((await call('GET', `${D('mb-erin')}/threads/w1`, t)).status, 404, 'only in an unreadable folder');
  const list = await call('GET', `${D('mb-erin')}/folders/f-erin-proj/messages?view=conversations`, t);
  const z = (list.json['conversations'] as Row[])[0]!;
  assert.deepEqual([z['totalCount'], z['participants']], [1, ['open@x.com']]);
  // Reviewer: no write right anywhere → 403 READ_ONLY before any lookup (like /messages/bulk)
  for (const folderId of ['f-erin-proj', 'f-erin-inbox']) {
    const r = await call('POST', `${D('mb-erin')}/threads/z1/actions`, t, { folderId, action: 'read' });
    assert.deepEqual([r.status, r.json['code']], [403, 'READ_ONLY'], folderId);
  }
  assert.ok(messages.every((m) => !(m['flags'] as string[]).includes('\\Seen')));
});

test('12.8: the signature of a signed message is no attachment in list, conversation, thread, search and detail; nothing internal is answered', async () => {
  const file = (id: string, filename: string): Row => ({ id, filename, mimeType: 'application/pkcs7-signature', size: 1, contentId: null, inline: false, sha256: `sha-${id}` });
  const signed = { smimeMeta: JSON.stringify({ skippedAt: new Date(), signaturePart: 'sha-sig' }) };
  for (const [folder, base] of [['f-alice-inbox', OWN], ['f-sm1-inbox', S('sm1')], ['f-sm1-trash', S('sm1')]] as const) {
    if (folder === 'f-sm1-trash' && !messages.some((m) => m['folderId'] === folder)) addFolder(folder, 'mb-sm1', 'Trash');
    addMessage('p1', folder, { ...signed, threadId: 'p1', attachments: [file('sig', 'smime.p7s')] });
    addMessage('p2', folder, { ...signed, threadId: 'p2', attachments: [file('own', 'smime.p7s'), file('sig', 'smime.p7s')] });
    addMessage('p3', folder, { threadId: 'p3', attachments: [file('sig', 'smime.p7s')] }); // ordinary mail
    const want: Record<string, string[]> = { p1: [], p2: ['own'], p3: ['sig'] };
    const t = tok('alice');
    const seen = (rows: Row[], what: string) => {
      const mine = rows.filter((m) => String(m['id']) in want);
      for (const m of mine) {
        assert.deepEqual((m['attachments'] as Row[]).map((a) => a['id']), want[String(m['id'])], `${base} ${what} ${String(m['id'])}`);
        assert.ok(!('smimeMeta' in m) && !(m['attachments'] as Row[]).some((a) => 'sha256' in a), what);
      }
      return mine.length;
    };
    assert.equal(seen((await call('GET', `${base}/folders/${folder}/messages`, t)).json['messages'] as Row[], 'list'), 3);
    const conversations = (await call('GET', `${base}/folders/${folder}/messages?view=conversations`, t)).json['conversations'] as Row[];
    assert.equal(seen(conversations.map((c) => c['latest'] as Row), 'conversations'), 3);
    for (const c of conversations.filter((x) => String(x['threadId']) in want)) assert.equal(c['hasAttachments'], c['threadId'] !== 'p1', `${base} ${String(c['threadId'])}`);
    for (const id of Object.keys(want)) {
      if (folder !== 'f-sm1-trash') assert.equal(seen((await call('GET', `${base}/threads/${id}`, t)).json['messages'] as Row[], 'thread'), 1);
      assert.equal(seen([(await call('GET', `${base}/messages/${id}?markRead=false`, t)).json], 'detail'), 1);
    }
    for (const id of Object.keys(want)) messages.splice(messages.findIndex((m) => m['id'] === id), 1);
  }
});

test('page SQL: sort column and direction only from the fixed map; snooze clause only for INBOX', () => {
  const hostile = conversationPageSql({ sort: 'date"; DROP TABLE messages; --', dir: 'sideways' }, false);
  assert.ok(hostile.includes('ORDER BY p.pinned DESC NULLS LAST, l."date" DESC, l."id" ASC'));
  assert.ok(!hostile.includes('DROP') && !hostile.includes('snoozeUntil'));
  const byFrom = conversationPageSql({ sort: 'from', dir: 'asc' }, true);
  assert.ok(byFrom.includes('l."fromAddr" ASC, l."date" DESC, l."id" ASC'));
  assert.ok(byFrom.includes('"snoozeUntil" IS NULL'));
  assert.ok(conversationPageSql({ sort: 'size' }, false).includes('l."rawSize" DESC'));
  assert.ok(conversationPageSql({ sort: 'subject', dir: 'asc' }, false).includes('l."subject" ASC'));
  assert.ok(/LIMIT \$2::int OFFSET \$3::int$/.test(conversationPageSql({}, false)), 'paging only as bound parameters');
  assert.ok(conversationTotalSql(true).includes('COUNT(DISTINCT COALESCE("threadId", "id"))'));
  assert.ok(!conversationTotalSql(false).includes('snoozeUntil'));
  // Trash / Junk: grouped by the row itself
  assert.ok(conversationPageSql({}, false, true).includes('SELECT "id", "id" AS tid'));
  assert.ok(conversationTotalSql(false, true).includes('COUNT(DISTINCT "id")'));
});
