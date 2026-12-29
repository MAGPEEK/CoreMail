/**
 * The Prisma binding of the MailStore against the storage in-memory Prisma
 * fake (globalThis.__prisma seam) and the object-store seam: logon
 * resolution (own / shared / no access), message-store writes (read flag,
 * tombstones, move), drafts and sending (sender identity, quota, queue job,
 * Sent copy, draft removal), realtime announcements (message store,
 * folder list) and the mailbox access audit of foreign logons.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { emptyDb, createFake } = await import('../../../storage/src/test-support/mailbox-fake.js');
const db = emptyDb();
const fake = createFake(db) as Record<string, unknown>;
const perms: Array<Record<string, unknown>> = [];
const logs: unknown[] = [];
fake['sharedMailboxPerm'] = { findMany: async () => perms };
fake['mailboxDelegate'] = { findMany: async () => [] };
fake['systemLog'] = { create: async (a: unknown) => { logs.push(a); return a; } };
(globalThis as unknown as { __prisma: unknown }).__prisma = fake;
const objects = new Map<string, Buffer>();
(globalThis as unknown as { __objectStore: unknown }).__objectStore = {
  driver: 'memory', location: 'memory',
  put: async (k: string, b: Buffer) => { objects.set(k, Buffer.from(b)); },
  get: async (k: string) => { const b = objects.get(k); if (!b) throw new Error(`missing ${k}`); return b; },
  exists: async (k: string) => objects.has(k),
  delete: async (k: string) => { objects.delete(k); },
};

const { createPrismaStore } = await import('./prisma-store.js');
const { resetMessageStoreCache, legacyDnFor, setMailboxChangePublisher } = await import('@coremail/storage');
const { MailboxFullError, MAX_ASSOCIATED_PER_FOLDER } = await import('./types.js');
type Job = { messageId: string; from: string; to: string[]; senderUserId: string; rawMessage: string; foreignSendSource?: string; foreignSendAuditOnly?: true };

const USER = { userId: 'u1', email: 'alice@example.test', displayName: 'Alice', domainId: 'd1' };
const OWN = { mailboxId: 'mb1', kind: 'own' as const, email: 'alice@example.test', displayName: 'Alice', readOnly: false, directoryId: 'u1' };
const jobs: Job[] = [];
/** mailbox:changes events (message store + folder announcements). */
const events: Array<Record<string, unknown>> = [];
setMailboxChangePublisher(async (e) => { events.push(e as unknown as Record<string, unknown>); });
const audits: Array<Record<string, unknown>> = [];
const settle = () => new Promise((r) => setTimeout(r, 150));
let writeBlocked = false;
let sendAllowed = true;
let limits = { maxMessageBytes: 1024 * 1024, maxRecipients: 10 };

const { MemoryRedis } = await import('../testing/memory-redis.js');
const { createRedisLocalIdStore, localIdSeed } = await import('./local-ids.js');
const { LOCAL_ID_BASE } = await import('../ics/keys.js');
const redis = new MemoryRedis();
const NOW_MS = Date.parse('2026-11-17T09:00:00Z');

const store = createPrismaStore({
  enqueue: async (j) => { jobs.push(j); },
  now: () => new Date('2026-11-17T09:00:00Z'),
  sendAllowed: async () => sendAllowed,
  allowedSenders: async () => ['alice@example.test', 'team@example.test'],
  writeBlocked: async () => writeBlocked,
  limits: async () => limits,
  audit: async (e) => { audits.push(e as unknown as Record<string, unknown>); },
  localIds: createRedisLocalIdStore(() => redis, () => NOW_MS),
});

beforeEach(() => {
  Object.assign(db, emptyDb());
  perms.length = 0; jobs.length = 0; logs.length = 0; events.length = 0; audits.length = 0; objects.clear();
  writeBlocked = false; sendAllowed = true;
  limits = { maxMessageBytes: 1024 * 1024, maxRecipients: 10 };
  resetMessageStoreCache();
  db.users.push({ id: 'u1', email: 'alice@example.test', active: true }, { id: 'u2', email: 'bob@example.test', active: true });
  db.sharedMailboxes.push({ id: 'sm1', email: 'team@example.test', displayName: 'Team', active: true });
  db.mailboxes.push({ id: 'mb1', userId: 'u1', sharedBoxId: null, uidNext: 10, highestModSeq: 5n });
  db.mailboxes.push({ id: 'mb2', userId: null, sharedBoxId: 'sm1', uidNext: 1, highestModSeq: 0n });
  db.mailboxes.push({ id: 'mb4', userId: 'u1', sharedBoxId: null, uidNext: 1, highestModSeq: 7n });
  db.mailboxes.push({ id: 'mb5', userId: 'u9', sharedBoxId: null, uidNext: 1, highestModSeq: 0n });
  for (const [id, name] of [['inbox', 'INBOX'], ['drafts', 'Drafts'], ['sent', 'Sent'], ['trash', 'Trash'], ['archive', 'Archive']]) {
    db.folders.push({ id, mailboxId: 'mb1', name, displayName: name, parentId: null, totalCount: 0, unreadCount: 0, createdAt: new Date(0), sortOrder: 0 });
  }
});

function addMessage(id: string, folderId: string, uid: number, flags: string[] = []): void {
  db.messages.push({
    id, folderId, uid, modSeq: 3n, flags, subject: `S ${id}`, fromAddr: 'x@example.test', fromName: 'X', toAddrs: ['alice@example.test'],
    ccAddrs: [], bccAddrs: [], messageId: `<${id}@x>`, inReplyTo: null, date: new Date(0), createdAt: new Date(0), rawSize: 100,
    bodyText: 'b', bodyHtml: '', storagePath: null, deletedAt: null, softDeletedAt: null,
  });
  const f = db.folders.find((x) => x['id'] === folderId)!;
  f['totalCount'] = Number(f['totalCount']) + 1;
  if (!flags.includes('\\Seen')) f['unreadCount'] = Number(f['unreadCount']) + 1;
}

const composed = (over: Record<string, unknown> = {}) => ({
  subject: 'Report', bodyText: 'Text', bodyHtml: '', from: null, to: ['bob@example.test'], cc: [], bcc: ['hidden@example.test'],
  inReplyTo: null, attachments: [], ...over,
});

test('10.16.4 listFolders: the newest modSeq among the messages of each folder (tombstones too; 0n: none)', async () => {
  addMessage('m1', 'inbox', 1);
  addMessage('m2', 'inbox', 2);
  Object.assign(db.messages[1]!, { modSeq: 9n, deletedAt: new Date(0) });
  const folders = await store.listFolders('mb1');
  assert.deepEqual(folders.filter((f) => f.id === 'inbox' || f.id === 'sent').map((f) => [f.id, f.modSeq]), [['inbox', 9n], ['sent', 0n]]);
});

test('resolveLogon: own mailbox (empty Essdn or own DN), shared mailbox with access, none without', async () => {
  assert.deepEqual(await store.resolveLogon(USER, ''), OWN);
  assert.deepEqual(await store.resolveLogon(USER, legacyDnFor('u1')), OWN);
  assert.equal(await store.resolveLogon(USER, legacyDnFor('sm1')), null);
  perms.push({ permission: 'READ_ONLY', sharedMailbox: { id: 'sm1', email: 'team@example.test', displayName: 'Team', active: true, mailbox: { id: 'mb2' } } });
  assert.deepEqual(await store.resolveLogon(USER, legacyDnFor('sm1')), {
    mailboxId: 'mb2', kind: 'shared', email: 'team@example.test', displayName: 'Team', readOnly: true, directoryId: 'sm1',
    actor: { userId: 'u1', email: 'alice@example.test' },
  });
  await settle();
  assert.deepEqual(audits.map((a) => [a['action'], a['source'], (a['target'] as Record<string, unknown>)['sharedMailboxId']]),
    [['mailbox.foreign.open', 'mapi', 'sm1']], 'a foreign logon is audited, the own mailbox never');
  assert.equal(await store.resolveLogon(USER, '/o=Other/cn=u1'), null);
});

test('resolveLegacyDn: users and shared mailboxes by their DN', async () => {
  assert.equal(await store.resolveLegacyDn(legacyDnFor('u2')), 'bob@example.test');
  assert.equal(await store.resolveLegacyDn(legacyDnFor('sm1')), 'team@example.test');
  assert.equal(await store.resolveLegacyDn(legacyDnFor('nobody')), null);
});

test('listMessages: live rows only, with the attachment marker; findMessage by folder + uid', async () => {
  addMessage('m1', 'inbox', 1);
  addMessage('m2', 'inbox', 2);
  db.messages[1]!['deletedAt'] = new Date();
  db.attachments.push({ id: 'a1', messageId: 'm1', storagePath: 'k' });
  const list = await store.listMessages('inbox');
  assert.deepEqual(list.map((m) => [m.id, m.hasAttachments]), [['m1', true]]);
  assert.equal((await store.findMessage('inbox', 1))?.id, 'm1');
  assert.equal(await store.findMessage('inbox', 2), null);
  assert.equal(await store.findMessage('archive', 1), null);
});

test('setRead: \\Seen through the message store (new modSeq) and the unread counter', async () => {
  addMessage('m1', 'inbox', 1);
  const m = (await store.findMessage('inbox', 1))!;
  await store.setRead(OWN, m, true);
  assert.deepEqual(db.messages[0]!['flags'], ['\\Seen']);
  assert.equal(db.messages[0]!['modSeq'], 6n);
  assert.equal(db.folders[0]!['unreadCount'], 0);
  await settle();
  assert.deepEqual(events.map((e) => [e['mailboxId'], e['kinds']]), [['mb1', ['flags']]], 'the message store announces the flag change');
  await store.setRead(OWN, { ...m, flags: ['\\Seen'] }, true);
  assert.equal(db.messages[0]!['modSeq'], 6n, 'an unchanged message keeps its modSeq');
  assert.equal(db.folders[0]!['unreadCount'], 0, 'no counter change without a flag change');
  await settle();
  assert.equal(events.length, 1, 'no event without a change');
});

test('deleteMessages tombstones (recoverable) and fixes the counters; moveOrCopy moves with new UIDs', async () => {
  addMessage('m1', 'inbox', 1);
  addMessage('m2', 'inbox', 2, ['\\Seen']);
  assert.equal(await store.deleteMessages(OWN, 'inbox', [1, 99]), 1);
  assert.ok(db.messages[0]!['deletedAt'] instanceof Date);
  assert.deepEqual([db.folders[0]!['totalCount'], db.folders[0]!['unreadCount']], [1, 0]);
  assert.equal(await store.moveOrCopy({ mailbox: OWN, folderId: 'inbox' }, { mailbox: OWN, folderId: 'archive' }, [2], false), 1);
  assert.equal(db.messages[1]!['folderId'], 'archive');
  assert.equal(db.messages[1]!['uid'], 10);
  assert.deepEqual([db.folders[0]!['totalCount'], db.folders.find((f) => f['id'] === 'archive')!['totalCount']], [0, 1]);
  await settle();
  assert.equal(audits.length, 0, 'nothing is audited in the own mailbox');
});

test('moveOrCopy: a message another client moved or expunged after the lookup is skipped, not pulled into the target', async () => {
  addMessage('m1', 'inbox', 1);
  addMessage('m2', 'inbox', 2);
  // the quota check runs between the lookup and the move: IMAP moves m1 to Trash and expunges m2 there
  writeBlocked = false;
  const storeRace = createPrismaStore({
    enqueue: async () => undefined, now: () => new Date(0), sendAllowed: async () => true, allowedSenders: async () => [],
    writeBlocked: async () => {
      db.messages.find((m) => m['id'] === 'm1')!['folderId'] = 'trash';
      db.messages.find((m) => m['id'] === 'm2')!['deletedAt'] = new Date(0);
      return false;
    },
    limits: async () => limits, audit: async () => undefined,
    localIds: createRedisLocalIdStore(() => redis, () => NOW_MS),
  });
  const otherMailbox = { ...OWN, mailboxId: 'mb4' };
  db.folders.push({ id: 'other', mailboxId: 'mb4', name: 'INBOX', displayName: 'INBOX', parentId: null, totalCount: 0, unreadCount: 0, createdAt: new Date(0), sortOrder: 0 });
  assert.equal(await storeRace.moveOrCopy({ mailbox: OWN, folderId: 'inbox' }, { mailbox: otherMailbox, folderId: 'other' }, [1, 2], false), 0);
  assert.deepEqual(db.messages.map((m) => m['folderId']), ['trash', 'inbox']);
  assert.equal(db.folders.find((f) => f['id'] === 'other')!['totalCount'], 0);
  assert.equal(db.folders.find((f) => f['id'] === 'inbox')!['totalCount'], 2, 'source counter untouched by the skipped rows');
});

test('10.9.6 moveOrCopy: over the hard quota a copy is refused (MailboxFullError), a move inside the mailbox is not', async () => {
  addMessage('m1', 'inbox', 1);
  writeBlocked = true;
  await assert.rejects(store.moveOrCopy({ mailbox: OWN, folderId: 'inbox' }, { mailbox: OWN, folderId: 'archive' }, [1], true), MailboxFullError);
  assert.equal(db.messages.length, 1, 'nothing copied');
  assert.equal(await store.moveOrCopy({ mailbox: OWN, folderId: 'inbox' }, { mailbox: OWN, folderId: 'archive' }, [1], false), 1);
});

test('foreign mailbox (delegated): deletes and moves are audited with counts, copies are not', async () => {
  addMessage('m1', 'inbox', 1);
  addMessage('m2', 'inbox', 2);
  addMessage('m3', 'inbox', 3);
  const delegated = { ...OWN, kind: 'delegated' as const, directoryId: 'u9', actor: { userId: 'u2', email: 'bob@example.test' } };
  assert.equal(await store.deleteMessages(delegated, 'inbox', [1]), 1);
  assert.equal(await store.moveOrCopy({ mailbox: delegated, folderId: 'inbox' }, { mailbox: delegated, folderId: 'archive' }, [2], false), 1);
  assert.equal(await store.moveOrCopy({ mailbox: delegated, folderId: 'inbox' }, { mailbox: delegated, folderId: 'archive' }, [3], true), 1);
  await settle();
  assert.deepEqual(audits.map((a) => [a['action'], a['actorId'], (a['target'] as Record<string, unknown>)['kind'], (a['changes'] as Record<string, unknown>)['count']]), [
    ['mailbox.foreign.message.delete', 'u2', 'delegated', 1],
    ['mailbox.foreign.message.move', 'u2', 'delegated', 1],
  ]);
});

test('createFolder: subfolders get "Parent.Name", default names and duplicates are refused', async () => {
  const inbox = (await store.listFolders('mb1')).find((f) => f.name === 'INBOX')!;
  const sub = await store.createFolder(OWN, inbox, 'Projects');
  assert.equal(typeof sub === 'object' && sub.name, 'INBOX.Projects');
  assert.equal(await store.createFolder(OWN, inbox, 'Projects'), 'exists');
  assert.equal(await store.createFolder(OWN, null, 'sent'), 'exists');
  assert.equal(await store.createFolder(OWN, null, 'recoverable items'), 'invalid-name', 'quota/retention skip this tree');
  assert.equal(typeof (await store.createFolder(OWN, null, 'Clients')), 'object');
  await settle();
  assert.ok(events.some((e) => e['mailboxId'] === 'mb1' && (e['kinds'] as string[]).includes('folders')), 'the folder list change is announced');
});

test('saveDraft: raw MIME stored, \\Draft row via the message store, the previous version tombstoned', async () => {
  const first = await store.saveDraft(OWN, 'drafts', composed(), null);
  assert.deepEqual(first.flags, ['\\Draft', '\\Seen']);
  assert.equal(first.subject, 'Report');
  const row = db.messages.find((m) => m['id'] === first.id)!;
  const raw = objects.get(String(row['storagePath']))!.toString();
  assert.match(raw, /^From: "Alice" <alice@example\.test>/m);
  assert.doesNotMatch(raw, /hidden@example\.test/, 'Bcc is not part of the header');
  assert.deepEqual(row['bccAddrs'], ['hidden@example.test']);
  const second = await store.saveDraft(OWN, 'drafts', composed({ subject: 'Report v2' }), first);
  assert.ok(db.messages.find((m) => m['id'] === first.id)!['deletedAt'] instanceof Date);
  assert.equal(second.subject, 'Report v2');
  assert.equal(db.folders.find((f) => f['id'] === 'drafts')!['totalCount'], 1);
  await settle();
  assert.ok(events.every((e) => e['mailboxId'] === 'mb1'), 'draft writes are announced through the message store');
  assert.ok(events.length >= 1);
  writeBlocked = true;
  await assert.rejects(store.saveDraft(OWN, 'drafts', composed(), null), MailboxFullError);
});

test('submit: refused without recipients, over the send quota, for a foreign From, for read-only mailboxes', async () => {
  assert.deepEqual(await store.submit(USER, OWN, composed({ to: [], bcc: [] }), { saveCopy: true, draft: null }), { ok: false, reason: 'no-recipients' });
  sendAllowed = false;
  assert.deepEqual(await store.submit(USER, OWN, composed(), { saveCopy: true, draft: null }), { ok: false, reason: 'over-quota' });
  sendAllowed = true;
  assert.deepEqual(await store.submit(USER, OWN, composed({ from: 'ceo@example.test' }), { saveCopy: true, draft: null }), { ok: false, reason: 'sender-not-allowed' });
  assert.deepEqual(await store.submit(USER, { ...OWN, readOnly: true }, composed(), { saveCopy: true, draft: null }), { ok: false, reason: 'read-only' });
  assert.equal(jobs.length, 0);
});

test('submit: the submission limits of the user apply (recipient count after de-duplication, raw size)', async () => {
  limits = { maxMessageBytes: 4096, maxRecipients: 2 };
  const three = composed({ to: ['a@example.test', 'b@example.test'], cc: ['c@example.test'], bcc: [] });
  assert.deepEqual(await store.submit(USER, OWN, three, { saveCopy: true, draft: null }), { ok: false, reason: 'too-many-recipients' });
  const twoDup = composed({ to: ['a@example.test', 'A@Example.test'], cc: ['b@example.test'], bcc: [] });
  assert.equal((await store.submit(USER, OWN, twoDup, { saveCopy: false, draft: null })).ok, true, 'duplicates count once');
  const big = composed({ bcc: [], bodyText: 'x'.repeat(5000) });
  assert.deepEqual(await store.submit(USER, OWN, big, { saveCopy: true, draft: null }), { ok: false, reason: 'too-large' });
  assert.equal(jobs.length, 1);
  assert.deepEqual(await store.submissionLimits(USER), limits);
});

test('10.5: submit refused by the hourly send rate (rate-limited → ecQuotaExceeded), counted with the de-duplicated recipients', async () => {
  const counted: Array<[string, number]> = [];
  let allow = false;
  const limited = createPrismaStore({
    enqueue: async (j) => { jobs.push(j); },
    now: () => new Date('2026-11-17T09:00:00Z'),
    sendAllowed: async () => true,
    allowedSenders: async () => ['alice@example.test'],
    writeBlocked: async () => false,
    limits: async () => limits,
    audit: async () => undefined,
    localIds: createRedisLocalIdStore(() => redis, () => NOW_MS),
    sendRate: async (u, n) => { counted.push([u, n]); return allow ? { allowed: true } : { allowed: false, reason: 'messages', limit: 200, retryAfterSec: 60 }; },
  });
  const msg = composed({ to: ['a@example.test', 'A@Example.test'], cc: ['b@example.test'], bcc: [] });
  assert.deepEqual(await limited.submit(USER, OWN, msg, { saveCopy: true, draft: null }), { ok: false, reason: 'rate-limited' });
  assert.equal(jobs.length, 0);
  assert.deepEqual(counted, [['u1', 2]]);
  // other refusals come first and are not counted
  assert.deepEqual(await limited.submit(USER, OWN, composed({ to: [], bcc: [] }), { saveCopy: true, draft: null }), { ok: false, reason: 'no-recipients' });
  assert.equal(counted.length, 1);
  allow = true;
  assert.equal((await limited.submit(USER, OWN, msg, { saveCopy: false, draft: null })).ok, true);
  assert.equal(jobs.length, 1);
});

test('submit: queue job (envelope incl. Bcc, raw without Bcc), Sent copy, draft removed, MAIL_FLOW log', async () => {
  const draft = await store.saveDraft(OWN, 'drafts', composed(), null);
  const r = await store.submit(USER, OWN, composed({ cc: ['Carol@Example.test'] }), { saveCopy: true, draft });
  assert.equal(r.ok, true);
  assert.equal(jobs.length, 1);
  const job = jobs[0]!;
  assert.match(job.messageId, /^mapi-/);
  assert.equal(job.from, 'alice@example.test');
  assert.deepEqual(job.to.sort(), ['bob@example.test', 'carol@example.test', 'hidden@example.test']);
  assert.equal(job.senderUserId, 'u1');
  assert.equal(job.foreignSendSource, undefined, 'own address: no foreign send step');
  const raw = Buffer.from(job.rawMessage, 'base64').toString();
  assert.match(raw, /^Subject: Report/m);
  assert.doesNotMatch(raw, /hidden@example\.test/);
  const sentRows = db.messages.filter((m) => m['folderId'] === 'sent');
  assert.equal(sentRows.length, 1);
  assert.deepEqual(sentRows[0]!['flags'], ['\\Seen']);
  assert.ok(db.messages.find((m) => m['id'] === draft.id)!['deletedAt'] instanceof Date);
  assert.equal(logs.length, 1);
  // 10.13: ECS-like MAIL_FLOW row correlated with the queue job by trace.id
  const meta = (logs[0] as { data: { metadata: Record<string, any> } }).data.metadata;
  assert.equal(meta['schema'], 2);
  assert.match(String(job.traceId), /^[0-9a-f-]{36}$/);
  assert.equal(meta['trace']['id'], job.traceId);
  assert.deepEqual([meta['queue']['id'], meta['protocol']], [job.messageId, 'MAPI']);
});

test('10.16.0 submit: a failed draft clean-up after queueing is retried once; failing twice still reports the mail sent', async () => {
  const transaction = fake['$transaction'] as (...a: unknown[]) => Promise<unknown>;
  let failures = 0;
  fake['$transaction'] = async (...a: unknown[]) => { if (failures > 0) { failures--; throw new Error('db down'); } return transaction(...a); };
  try {
    // the queue job arms the failures: only the clean-up runs after it (no Sent copy)
    const failing = (n: number) => createPrismaStore({
      enqueue: async (j) => { jobs.push(j); failures = n; },
      now: () => new Date('2026-11-17T09:00:00Z'), sendAllowed: async () => true,
      allowedSenders: async () => ['alice@example.test'], writeBlocked: async () => false, limits: async () => limits,
    });
    const once = await store.saveDraft(OWN, 'drafts', composed(), null);
    assert.equal((await failing(1).submit(USER, OWN, composed(), { saveCopy: false, draft: once })).ok, true);
    assert.ok(db.messages.find((m) => m['id'] === once.id)!['deletedAt'] instanceof Date, 'removed on the retry');
    const twice = await store.saveDraft(OWN, 'drafts', composed(), null);
    assert.equal((await failing(2).submit(USER, OWN, composed(), { saveCopy: false, draft: twice })).ok, true);
    assert.equal(db.messages.find((m) => m['id'] === twice.id)!['deletedAt'], null, 'the draft stays (logged)');
  } finally {
    fake['$transaction'] = transaction;
  }
});

test('submit with DeleteAfterSubmit (saveCopy false) files no Sent copy; send as a shared mailbox', async () => {
  const shared = { mailboxId: 'mb1', kind: 'shared' as const, email: 'team@example.test', displayName: 'Team', readOnly: false, directoryId: 'sm1' };
  assert.equal((await store.submit(USER, shared, composed(), { saveCopy: false, draft: null })).ok, true);
  assert.equal(jobs[0]!.from, 'team@example.test');
  assert.match(Buffer.from(jobs[0]!.rawMessage, 'base64').toString(), /^From: "Team" <team@example\.test>/m);
  assert.equal(db.messages.filter((m) => m['folderId'] === 'sent').length, 0);
  // the worker audits the send as and files the Shared Mailbox Sent copy (none kept here)
  assert.equal(jobs[0]!.foreignSendSource, 'mapi');
  assert.equal(jobs[0]!.foreignSendAuditOnly, undefined);
  assert.equal((await store.submit(USER, shared, composed(), { saveCopy: true, draft: null })).ok, true);
  assert.equal(jobs[1]!.foreignSendAuditOnly, true, 'the logon box keeps the Sent copy itself: audit only');
  // send as the shared mailbox from the own logon: full foreign send step
  assert.equal((await store.submit(USER, OWN, composed({ from: 'team@example.test' }), { saveCopy: true, draft: null })).ok, true);
  assert.deepEqual([jobs[2]!.foreignSendSource, jobs[2]!.foreignSendAuditOnly], ['mapi', undefined]);
});

test('loadContent: bodies from the raw original, Bcc from the row, attachment records', async () => {
  const saved = await store.saveDraft(OWN, 'drafts', composed({
    bodyHtml: '<p>Hi</p>', attachments: [{ filename: 'a.txt', mimeType: 'text/plain', contentId: null, inline: false, content: Buffer.from('att') }],
  }), null);
  const content = await store.loadContent(saved);
  assert.equal(content.bodyText.trim(), 'Text');
  assert.equal(content.bodyHtml.trim(), '<p>Hi</p>');
  assert.deepEqual(content.bccAddrs, ['hidden@example.test']);
  assert.equal(content.attachments.length, 1);
  assert.equal(content.attachments[0]!.filename, 'a.txt');
  assert.equal((await store.loadAttachment(content.attachments[0]!.id)).toString(), 'att');
});

// ── Cached mode (ICS upload) ─────────────────────────────────────────────────

test('importMessage: raw MIME through the message store, a regular row (no \\Draft) with the uploaded read state and date', async () => {
  const date = new Date('2026-10-01T08:00:00Z');
  const saved = await store.importMessage(OWN, 'archive', composed({ from: 'carol@example.test', subject: 'Copied offline' }), { read: true, date });
  assert.deepEqual(saved.flags, ['\\Seen']);
  const row = db.messages.find((m) => m['id'] === saved.id)!;
  assert.equal(row['folderId'], 'archive');
  const raw = objects.get(String(row['storagePath']))!.toString();
  assert.match(raw, /^From: carol@example\.test/m);
  assert.match(raw, /^Date: Thu, 01 Oct 2026 08:00:00/m);
  const unread = await store.importMessage(OWN, 'archive', composed(), { read: false, date: null });
  assert.deepEqual(unread.flags, []);
  assert.equal(db.folders.find((f) => f['id'] === 'archive')!['unreadCount'], 1);
  writeBlocked = true;
  await assert.rejects(store.importMessage(OWN, 'archive', composed(), { read: false, date: null }), MailboxFullError);
});

test('12.6.3 hideClientFolders: only the named folders of this mailbox are marked, and the folder list change is announced', async () => {
  const at = { displayName: 'Settings', parentId: null, clientHidden: false };
  db.folders.push({ id: 'quick', mailboxId: 'mb1', name: 'Settings', ...at }, { id: 'other', mailboxId: 'mb1', name: 'Projects', ...at }, { id: 'foreign', mailboxId: 'mb2', name: 'Settings', ...at });
  await store.hideClientFolders('mb1', ['quick', 'foreign']);
  await settle();
  assert.deepEqual(['quick', 'other', 'foreign'].map((id) => db.folders.find((f) => f['id'] === id)!['clientHidden']), [true, false, false]);
  assert.ok(events.some((e) => e['mailboxId'] === 'mb1' && (e['kinds'] as string[]).includes('folders')), 'an open webmail reloads its folders');
});

test('renameFolder: the folder and its subfolders follow; collisions, default names and moves into itself are refused', async () => {
  const inbox = (await store.listFolders('mb1')).find((f) => f.name === 'INBOX')!;
  const projects = await store.createFolder(OWN, inbox, 'Projects');
  assert.equal(typeof projects, 'object');
  const p = projects as Exclude<typeof projects, string>;
  const sub = await store.createFolder(OWN, p, 'Q4') as Exclude<typeof projects, string>;
  events.length = 0;
  assert.equal(await store.renameFolder(OWN, p.id, null, 'Clients'), 'ok');
  assert.deepEqual(db.folders.filter((f) => [p.id, sub.id].includes(f['id'] as string)).map((f) => [f['name'], f['parentId']]),
    [['Clients', null], ['Clients.Q4', p.id]]);
  assert.equal(db.folders.find((f) => f['id'] === p.id)!['displayName'], 'Clients');
  await settle();
  assert.ok(events.some((e) => (e['kinds'] as string[]).includes('folders')), 'the folder list change is announced');
  assert.equal(await store.renameFolder(OWN, p.id, null, 'Archive'), 'exists');
  assert.equal(await store.renameFolder(OWN, p.id, null, 'sent'), 'exists', 'default names stay reserved');
  assert.equal(await store.renameFolder(OWN, p.id, null, 'Recoverable Items'), 'invalid-name', 'quota/retention skip this tree');
  assert.equal(await store.renameFolder(OWN, p.id, { ...sub, name: 'Clients.Q4' }, 'Loop'), 'invalid-name');
  assert.equal(await store.renameFolder(OWN, 'nope', null, 'X'), 'not-found');
});

test('foreignAccess: the current permission of a logon to a shared mailbox (read-only change, revocation), no audit entry', async () => {
  const shared = { mailboxId: 'mb2', kind: 'shared' as const, email: 'team@example.test', displayName: 'Team', readOnly: false, directoryId: 'sm1' };
  perms.push({ permission: 'READ_ONLY', sharedMailbox: { id: 'sm1', email: 'team@example.test', displayName: 'Team', active: true, mailbox: { id: 'mb2' } } });
  assert.deepEqual(await store.foreignAccess(USER, shared), { ...shared, readOnly: true });
  perms.length = 0;
  assert.equal(await store.foreignAccess(USER, shared), null);
  await settle();
  assert.deepEqual(audits, []);
});

test('local replica IDs: consecutive ranges above every UID, seeded from the clock, shared through Redis; replaced IDs remembered', async () => {
  const first = await store.reserveLocalIds('mb1', 10);
  assert.equal(first, localIdSeed(NOW_MS));
  assert.equal(await store.reserveLocalIds('mb1', 5), first + 10n);
  assert.equal(await store.reserveLocalIds('mb2', 1), localIdSeed(NOW_MS), 'per mailbox');
  await store.addReplacedLocalIds('mb1', [first, first + 1n]);
  assert.deepEqual([...await store.replacedLocalIds('mb1')], [first, first + 1n]);
  assert.deepEqual([...await store.replacedLocalIds('mb2')], []);
});

test('client IDs (MapiObject): a kept ID names its row in listings and lookups, moves to a draft saved again, retires with its object; reservations start above kept IDs', async () => {
  addMessage('m1', 'drafts', 1, ['\\Draft', '\\Seen']);
  addMessage('m2', 'drafts', 2);
  const L = LOCAL_ID_BASE + 7n;
  await store.bindMapiObject('mb1', { messageId: 'm1' }, { clientId: L, pcl: Buffer.from([0x18]) });
  const list = await store.listMessages('drafts');
  assert.deepEqual(list.map((m) => [m.id, m.clientId, m.pcl?.toString('hex') ?? null]), [['m1', L, '18'], ['m2', null, null]]);
  const found = await store.findMessagesByCounters('drafts', [L, 2n, 99n]);
  assert.deepEqual([...found].map(([c, m]) => [c, m.id]), [[2n, 'm2'], [L, 'm1']], 'by UID and by client ID; unknown left out');
  assert.equal((await store.findMessagesByCounters('inbox', [L])).size, 0, 'only in its folder');
  assert.deepEqual(await store.clientIdOwner('mb1', L), { kind: 'message', messageId: 'm1' });
  assert.equal(await store.clientIdOwner('mb2', L), null, 'IDs are per mailbox');

  const saved = await store.saveDraft(OWN, 'drafts', composed(), list[0]!);
  await store.bindMapiObject('mb1', { messageId: saved.id }, { clientId: L });
  assert.equal((await store.findMessagesByCounters('drafts', [L])).get(L)?.id, saved.id, 'the draft saved again keeps the ID');
  assert.equal((await store.messageByRowId(saved.id))?.clientId, L);

  db.mapiObjects.find((o) => o['clientId'] === L)!['messageId'] = null; // the row was purged (onDelete SetNull)
  assert.deepEqual(await store.clientIdOwner('mb1', L), { kind: 'retired' });
  assert.deepEqual(await store.assignedClientIds('mb1', [{ low: LOCAL_ID_BASE, high: LOCAL_ID_BASE + 100n }]), [L], 'a retired ID stays assigned');

  await store.bindMapiObject('mb1', { messageId: 'm2' }, { clientId: L + 1n });
  await store.bindMapiObject('mb1', { messageId: 'm2' }, { clientId: L + 2n });
  assert.deepEqual(await store.clientIdOwner('mb1', L + 1n), { kind: 'retired' }, 'a row\'s previous client ID retires');
  assert.equal((await store.listMessages('drafts')).find((m) => m.id === 'm2')?.clientId, L + 2n);

  await store.bindMapiObject('mb1', { folderId: 'archive' }, { clientId: L + 3n });
  assert.equal((await store.listFolders('mb1')).find((f) => f.id === 'archive')?.clientId, L + 3n);

  db.mapiObjects.push({ id: 'kept', mailboxId: 'mb3', clientId: localIdSeed(NOW_MS) + 1_000_000n, messageId: null, folderId: null, pcl: null });
  assert.equal(await store.reserveLocalIds('mb3', 4), localIdSeed(NOW_MS) + 1_000_001n, 'a new counter starts above every kept ID');
  assert.equal(await store.localIdsHandedOutBelow('mb3'), localIdSeed(NOW_MS) + 1_000_005n);
  assert.equal(await store.localIdsHandedOutBelow('mb9'), null);
});

test('10.11 FAI messages: saved per folder with a fresh client-range ID, updated in place, listed, counted, deleted; the per-folder cap answers folder-full', async () => {
  const MB4 = { ...OWN, mailboxId: 'mb4' };
  const a = await store.saveAssociated(MB4, 11n, null, Buffer.from('[1]'));
  assert.ok(a !== 'folder-full' && a.counter >= LOCAL_ID_BASE);
  if (a === 'folder-full') return;
  assert.deepEqual(await store.associatedCounts('mb4'), new Map([[11n, 1]]));
  assert.equal(a.changeNumber, 8n, 'change number from the mailbox modSeq counter');
  const again = await store.saveAssociated(MB4, 11n, a.counter, Buffer.from('[2]'));
  assert.ok(again !== 'folder-full' && again.counter === a.counter, 'same row');
  assert.equal(again.changeNumber, 9n, 'a new change number per write');
  assert.deepEqual((await store.listAssociated('mb4', 11n)).map((r) => [r.counter, r.props.toString()]), [[a.counter, '[2]']]);
  assert.deepEqual(await store.listAssociated('mb4', 12n), [], 'per folder');
  const next = await store.reserveLocalIds('mb4', 1);
  assert.ok(next > a.counter, 'reservations start above stored FAI IDs');
  assert.equal(await store.deleteAssociated(MB4, 11n, [a.counter, 5n]), 1);
  assert.deepEqual(await store.listAssociated('mb4', 11n), []);
  assert.deepEqual(await store.clientIdOwner('mb4', a.counter), { kind: 'retired' }, 'a deleted FAI ID stays known');
  for (let i = 0; i < MAX_ASSOCIATED_PER_FOLDER; i++) db.mapiAssociatedMessages.push({ id: `f${i}`, mailboxId: 'mb4', folderCounter: 13n, counter: BigInt(i), props: Buffer.alloc(0) });
  assert.equal(await store.saveAssociated(MB4, 13n, null, Buffer.from('[]')), 'folder-full');
  await settle();
  assert.deepEqual(audits, [], 'own mailbox: no access audit');
});

test('10.11 FAI writes in a delegated mailbox are mailbox access audit events', async () => {
  const delegated = { ...OWN, mailboxId: 'mb5', kind: 'delegated' as const, directoryId: 'u9', actor: { userId: 'u2', email: 'bob@example.test' } };
  const a = await store.saveAssociated(delegated, 11n, null, Buffer.from('[1]'));
  assert.ok(a !== 'folder-full');
  if (a === 'folder-full') return;
  assert.equal(await store.deleteAssociated(delegated, 11n, [a.counter]), 1);
  await settle();
  assert.deepEqual(audits.map((x) => [x['action'], x['actorId'], x['changes']]), [
    ['mailbox.foreign.folder.update', 'u2', { associated: true, count: 1 }],
    ['mailbox.foreign.folder.update', 'u2', { associated: true, count: 1 }],
  ]);
});

test('10.12 calendar writes: never in a shared mailbox (no calendars) or through a read-only delegation', async () => {
  const delegated = { ...OWN, kind: 'delegated' as const, directoryId: 'u9', readOnly: true, actor: { userId: 'u2', email: 'bob@example.test' } };
  const shared = { ...OWN, kind: 'shared' as const, directoryId: 'sm1', actor: { userId: 'u2', email: 'bob@example.test' } };
  assert.deepEqual(await store.listCalendars(shared), []);
  assert.deepEqual(await store.createCalendarEvent(shared, 'c1', 'BEGIN:VCALENDAR', null), { ok: false, reason: 'not-found' });
  assert.equal(await store.deleteCalendarEvents(shared, ['e1']), 0);
  assert.deepEqual(await store.createCalendar(shared, 'X'), { ok: false, reason: 'not-found' });
  assert.deepEqual(await store.createCalendarEvent(delegated, 'c1', 'BEGIN:VCALENDAR', null), { ok: false, reason: 'not-found' });
  assert.deepEqual(await store.updateCalendarEvent(delegated, 'e1', null, null), { ok: false, reason: 'not-found' });
  assert.deepEqual(await store.moveCalendarEvent(delegated, 'e1', 'c2', false), { ok: false, reason: 'not-found' });
  assert.equal(await store.deleteCalendarEvents(delegated, ['e1']), 0);
  assert.deepEqual(await store.createCalendar(delegated, 'X'), { ok: false, reason: 'not-found' });
  assert.deepEqual(await store.renameCalendar(delegated, 'c1', 'X'), { ok: false, reason: 'not-found' });
  assert.deepEqual(await store.deleteCalendar(delegated, 'c1'), { ok: false, reason: 'not-found' });
  // calendars themselves: the owner's own logon only, a full-access delegate neither (no storage call)
  const full = { ...delegated, readOnly: false };
  assert.deepEqual(await store.createCalendar(full, 'X'), { ok: false, reason: 'not-found' });
  assert.deepEqual(await store.renameCalendar(full, 'c1', 'X'), { ok: false, reason: 'not-found' });
  assert.deepEqual(await store.deleteCalendar(full, 'c1'), { ok: false, reason: 'not-found' });
});

test('10.12 calendar grants: own calendars, a READ share (masked, CONFIDENTIAL hidden in column or object), the delegator\'s; writes refused where not writable', async () => {
  const { invalidateWebmailPolicyCache } = await import('@coremail/storage');
  invalidateWebmailPolicyCache();
  for (const u of db.users as Array<Record<string, unknown>>) u['domainId'] = 'd1';
  const at = new Date('2026-03-01T00:00:00Z');
  const cal = (id: string, userId: string, name: string) => ({ id, userId, name, isDefault: name === 'Calendar', sortOrder: 0, createdAt: at });
  const calendars = [cal('c1', 'u1', 'Calendar'), cal('c2', 'u2', 'Calendar'), cal('c3', 'u2', 'Private')];
  const ev = (id: string, calendarId: string, classification: string, extra = '') => ({
    id, calendarId, classification, createdAt: at, updatedAt: at,
    icalData: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:${id}\r\nDTSTART:20260310T090000Z\r\nSUMMARY:${id}\r\n${extra}END:VEVENT\r\nEND:VCALENDAR\r\n`,
  });
  const rows = [ev('e1', 'c2', 'PUBLIC'), ev('e2', 'c2', 'PUBLIC', 'CLASS:CONFIDENTIAL\r\n'), ev('e3', 'c2', 'CONFIDENTIAL'), ev('e4', 'c2', 'PRIVATE', 'CLASS:PRIVATE\r\n'), ev('e5', 'c3', 'PUBLIC')];
  // storage listAccessibleCalendars reads the share with its calendar and owner (u1 also holds a self-share of c1: never a second entry)
  const shares = [
    { id: 's1', calendarId: 'c2', granteeId: 'u1', permission: 'READ', localColor: null, sortOrder: 0, calendar: { ...calendars[1]!, user: { displayName: 'u2', email: 'u2@example.test' } } },
    { id: 's0', calendarId: 'c1', granteeId: 'u1', permission: 'WRITE', localColor: null, sortOrder: 0, calendar: { ...calendars[0]!, user: { displayName: 'u1', email: 'u1@example.test' } } },
  ];
  type Where = Record<string, any>;
  const match = (e: Record<string, any>, w: Where): boolean => Object.entries(w).every(([k, v]) => {
    if (k === 'OR') return (v as Where[]).some((x) => match(e, x));
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(e[k]);
    if (v && typeof v === 'object' && 'not' in v) return e[k] !== v.not;
    if (v && typeof v === 'object' && 'contains' in v) return String(e[k]).toLowerCase().includes(v.contains.toLowerCase());
    return e[k] === v;
  });
  fake['webmailPolicy'] = { findMany: async () => [] };
  fake['calendar'] = {
    findFirst: async ({ where }: { where: Where }) => calendars.find((c) => match(c, where)) ?? null,
    findMany: async ({ where }: { where: Where }) => calendars.filter((c) => match(c, where)).map((c) => ({
      ...c, _count: { events: rows.filter((e) => e.calendarId === c.id).length }, mapiObject: null, user: { email: `${c.userId}@example.test`, displayName: c.userId },
    })),
  };
  fake['calendarShare'] = { findMany: async ({ where }: { where: Where }) => shares.filter((s) => s.granteeId === where['granteeId']) };
  fake['calendarEvent'] = {
    findMany: async ({ where }: { where: Where }) => rows.filter((e) => match(e, where)).map((e) => ({ ...e, mapiObject: null })),
    findUnique: async ({ where }: { where: Where }) => rows.find((e) => e.id === where['id']) ?? null,
    // 10.16.2: newest change per calendar (commit values of the calendar folders)
    groupBy: async ({ where }: { where: Where }) => [...new Set(rows.filter((e) => match(e, where)).map((e) => e.calendarId))]
      .map((calendarId) => ({ calendarId, _max: { updatedAt: at } })),
  };
  const tombstones = [{ collection: 'cal:c2', hidden: true, deletedAt: new Date('2026-03-05T00:00:00Z') }];
  fake['davTombstone'] = {
    groupBy: async ({ where }: { where: Where }) => {
      const hit = tombstones.filter((t) => match(t, where));
      return [...new Set(hit.map((t) => t.collection))].map((collection) => ({ collection, _count: { _all: hit.length }, _max: { deletedAt: hit[0]!.deletedAt } }));
    },
  };
  try {
    const own = await store.listCalendars(OWN);
    assert.deepEqual(own.map((c) => [c.id, c.access, c.masked, c.sharedBy?.userId ?? null, c.eventCount]), [['c1', 'owner', false, null, 0], ['c2', 'read', true, 'u2', 2]],
      'never the owner\'s unshared calendar');
    assert.deepEqual(own.map((c) => c.commit), [{ at: null, deleted: 0 }, { at, deleted: 0 }], '10.16.2: a grantee never sees the deletion of a hidden event');
    assert.deepEqual((await store.calendarEventKeys(OWN)).map((k) => k.id), ['e1', 'e4'], 'CONFIDENTIAL hidden by column and by object');
    assert.deepEqual(await store.createCalendarEvent(OWN, 'c2', rows[0]!.icalData, null), { ok: false, reason: 'not-found' }, 'READ share');
    assert.deepEqual(await store.updateCalendarEvent(OWN, 'e1', null, null), { ok: false, reason: 'not-found' });
    assert.equal(await store.deleteCalendarEvents(OWN, ['e1', 'e5']), 0);
    assert.deepEqual(await store.moveCalendarEvent(OWN, 'e1', 'c1', false), { ok: false, reason: 'not-found' });
    assert.deepEqual(await store.renameCalendar(OWN, 'c2', 'Mine'), { ok: false, reason: 'not-found' }, 'only the mailbox\'s own calendars');

    shares[0]!.permission = 'WRITE';
    assert.deepEqual((await store.listCalendars(OWN)).map((c) => [c.id, c.access]), [['c1', 'owner'], ['c2', 'write']], 'storage calendar-access: a WRITE share writes, a self-share stays owner');
    assert.deepEqual(await store.updateCalendarEvent(OWN, 'e4', null, null), { ok: false, reason: 'not-found' }, 'a masked (PRIVATE) event is never written');
    assert.deepEqual(await store.updateCalendarEvent(OWN, 'e5', null, null), { ok: false, reason: 'not-found' }, 'an unshared calendar of the owner');
    assert.deepEqual(await store.moveCalendarEvent(OWN, 'e1', 'c1', false), { ok: false, reason: 'not-found' }, 'never out of the shared calendar');

    const delegated = { ...OWN, mailboxId: 'mb9', kind: 'delegated' as const, directoryId: 'u2', actor: { userId: 'u1', email: 'alice@example.test' } };
    const theirs = await store.listCalendars(delegated);
    assert.deepEqual(theirs.map((c) => [c.id, c.access, c.masked]), [['c2', 'write', true], ['c3', 'write', true]]);
    assert.deepEqual((await store.listCalendars({ ...delegated, readOnly: true })).map((c) => c.access), ['read', 'read']);
  } finally {
    for (const k of ['webmailPolicy', 'calendar', 'calendarShare', 'calendarEvent', 'davTombstone']) delete fake[k];
  }
});

test('10.16.1 named properties: stored by name key, LIDs above 0x7FFFFFFF round-trip, a batch saved again is fine, a clash fails', async () => {
  type Row = { mailboxId: string; propId: number; nameKey: string; guid: Buffer; lid?: number; name?: string };
  const rows: Row[] = [];
  fake['mapiNamedProperty'] = {
    findMany: async ({ where }: { where: { mailboxId: string } }) => rows.filter((r) => r.mailboxId === where.mailboxId).map((r) => ({ propId: r.propId, guid: r.guid, lid: r.lid ?? null, name: r.name ?? null })),
    createMany: async ({ data, skipDuplicates }: { data: Row[]; skipDuplicates: boolean }) => {
      for (const d of data) {
        const dup = rows.some((r) => r.mailboxId === d.mailboxId && (r.propId === d.propId || r.nameKey === d.nameKey));
        if (dup && !skipDuplicates) throw new Error('P2002');
        if (!dup) rows.push(d);
      }
    },
    count: async ({ where }: { where: { mailboxId: string; OR: Array<{ propId: number; nameKey: string }> } }) =>
      rows.filter((r) => r.mailboxId === where.mailboxId && where.OR.some((o) => o.propId === r.propId && o.nameKey === r.nameKey)).length,
  };
  try {
    const guid = Buffer.from('0820060000000000c000000000000046', 'hex');
    const entries = [{ id: 0x8001, name: { kind: 0, guid, lid: 0x8516 } }, { id: 0x8002, name: { kind: 0, guid, lid: 0xfffffffe } }, { id: 0x8003, name: { kind: 1, guid, name: 'x-custom' } }];
    await store.addNamedProperties('mb1', entries);
    await store.addNamedProperties('mb1', entries); // the same batch again (a lost reply)
    assert.deepEqual(await store.namedProperties('mb1'), entries);
    await assert.rejects(store.addNamedProperties('mb1', [{ id: 0x8004, name: { kind: 1, guid, name: 'x-custom' } }]), /another entry/);
    await assert.rejects(store.addNamedProperties('mb1', [{ id: 0x8001, name: { kind: 1, guid, name: 'other' } }]), /another entry/);
  } finally {
    delete fake['mapiNamedProperty'];
  }
});
