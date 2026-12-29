/**
 * 12.8: signed and encrypted mail through the routes: send, drafts, undo, scheduled send,
 * and the whole way between two mailboxes and a party outside (openssl).
 * Run: node --import tsx --test --test-force-exit src/routes/smime-mail.test.ts
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { call, db, jobs, live, objects, policies, rawOf, reset, settings, type Job } from '../test-support/smime-mailboxes.js';
import { addKey, smimeModels } from '../test-support/smime-tables.js';
import { NO_OPENSSL, withOpenssl } from '@coremail/storage/smime/testing/openssl';
import { testCertificate, type TestCert } from '@coremail/storage/smime/testing/smime-cert';

const s = await import('@coremail/storage');
type Row = Record<string, unknown>;
type Detail = Row & { smime: Row; attachments: Row[] };

const certs: Record<string, TestCert> = {};
beforeEach(async () => {
  await reset();
  settings.set('alice', { sign: 'off', autoEncrypt: false });
  for (const id of ['alice', 'bob']) certs[id] = await addKey({ kind: 'user', id }, `${id}@x.test`, certs[id]);
});

const SECRET = 'attack at dawn';
const MAIL = { to: ['Bob <bob@x.test>'], subject: 'Plan', bodyHtml: `<p>${SECRET}</p>`, bodyText: SECRET };
const PNG = 'iVBORw0KGgo=';
/** The one job; its message as it leaves. */
const job = (): Job => { assert.equal(jobs.size, 1); return [...jobs.values()][0]!; };
const leaving = (): Buffer => Buffer.from(job().data.rawMessage!, 'base64');
const settle = () => new Promise((r) => setTimeout(r, 60)); // the Sent copy of /send is stored after the answer
/** Waits for that copy: on a busy machine it takes longer and would land in the next test. */
const sentStored = async () => { for (let i = 0; i < 100 && live('alice-Sent').length === 0; i++) await settle(); };
/** Everything the server keeps: rows, objects, queue. */
const kept = (): string => [
  JSON.stringify([db.messages, db.attachments, [...jobs.values()].map((j) => j.data)], (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)),
  ...[...objects.values()].map((o) => o.toString('latin1')), ...[...jobs.values()].map((j) => Buffer.from(j.data.rawMessage ?? '', 'base64').toString('latin1')),
].join('\n');
const nothingKept = async () => { await settle(); assert.deepEqual([jobs.size, live('alice-Sent').length, objects.size], [0, 0, 0]); };
const read = async (user: string, id: unknown): Promise<Detail> => {
  const r = await call(user, 'GET', `/mail/messages/${String(id)}?markRead=false`);
  assert.equal(r.status, 200);
  return r.json as Detail;
};
/** What the delivery does with the message of the job. */
const deliver = async (user: string, raw = leaving()): Promise<Row> => {
  const row = await s.storeRawInFolder({ mailboxId: `mb-${user}`, folderId: `${user}-INBOX`, raw, flags: [] }) as unknown as Row;
  const stored = db.messages.find((m) => m['id'] === row['id'])!;
  stored['smimeMeta'] = JSON.stringify(await s.verifyIncomingSmime(raw, { parsed: await s.parseRawMessage(raw) }));
  return stored;
};

test('ordinary mail: the job as before, with its choice in the answer', async () => {
  const form = new FormData();
  for (const [k, v] of Object.entries({ ...MAIL, to: 'bob@x.test', smime: 'none' })) form.append(k, String(v));
  form.append('attachments', new Blob(['x'], { type: 'text/plain' }), 'a.txt');
  const r = await call('alice', 'POST', '/mail/send', form);
  assert.deepEqual([r.status, r.json['smime']], [200, 'none']);
  const { message, rawMessage } = job().data;
  assert.equal(rawMessage, undefined);
  assert.equal(message!['html'], MAIL.bodyHtml);
  assert.equal((message!['attachments'] as Row[]).length, 1);
  await sentStored();
  assert.equal(live('alice-Sent')[0]!['bodyText'], SECRET);
});

test('encrypted: the queue, the Sent copy and the store hold only what leaves the server', async () => {
  const form = new FormData();
  for (const [k, v] of Object.entries({
    to: 'bob@x.test', subject: 'Plan', bodyHtml: `<p>${SECRET}</p><img src="data:image/png;base64,${PNG}">`, bodyText: SECRET,
    smime: 'encrypt', requestReceipt: 'true', importance: 'high', sensitivity: 'private',
  })) form.append(k, v);
  form.append('attachments', new Blob([`file ${SECRET}`], { type: 'text/plain' }), 'geheim.txt');
  const r = await call('alice', 'POST', '/mail/send', form);
  assert.deepEqual([r.status, r.json['smime']], [200, 'encrypt']);
  await sentStored();
  assert.equal(job().data.message, undefined);
  assert.deepEqual([...objects.keys()].filter((k) => k.startsWith('outbound-queue/')), []);
  for (const plain of [SECRET, 'geheim.txt', Buffer.from(`file ${SECRET}`).toString('base64'), PNG]) assert.ok(!kept().includes(plain), plain);

  const raw = leaving();
  const head = raw.toString('latin1').split('\r\n\r\n')[0]!;
  for (const h of ['From: Alice <alice@x.test>', 'To: bob@x.test', 'Subject: Plan', 'Disposition-Notification-To: alice@x.test', 'Importance: High', 'Sensitivity: Private']) assert.ok(head.includes(h), h);
  const [sent] = live('alice-Sent');
  assert.ok(rawOf(sent!).equals(raw));
  assert.equal(sent!['bodyText'], '');

  for (const [user, id] of [['alice', sent!['id']], ['bob', (await deliver('bob'))['id']]] as const) {
    const m = await read(user, id);
    assert.ok(String(m['bodyHtml']).includes(SECRET), user);
    assert.deepEqual([m.smime['decrypted'], m.smime['status'], m.smime['signerEmail'], m.smime['fromMatches']], [true, 'trusted', 'alice@x.test', true]);
    assert.equal((m.smime['cert'] as Row)['state'], 'organisation');
    assert.deepEqual(m.attachments.map((a) => a['filename']), ['image1.png', 'geheim.txt'], 'the signature inside is not listed');
    assert.ok(String(m['bodyHtml']).includes(`src="data:image/png;base64,${PNG}"`));
    const part = await call(user, 'GET', `/mail/messages/${String(id)}/smime-parts/1`);
    assert.equal(part.body.toString(), `file ${SECRET}`);
  }
});

test('signed with Bcc: hidden from the recipients, kept for the sender', async () => {
  const r = await call('alice', 'POST', '/mail/send', { ...MAIL, bcc: ['carol@ext.test'], smime: 'sign' });
  assert.equal(r.json['smime'], 'sign');
  await settle();
  assert.deepEqual(job().data.to, ['bob@x.test', 'carol@ext.test']);
  assert.ok(!/bcc|carol/i.test(leaving().toString('latin1')));
  const [sent] = live('alice-Sent');
  assert.deepEqual(sent!['bccAddrs'], ['carol@ext.test']);
  assert.deepEqual((await read('alice', sent!['id'])).attachments, [], 'the signature is not listed');
  assert.ok(db.attachments.some((a) => a['messageId'] === sent!['id'] && a['filename'] === 'smime.p7s'), 'its row stays, for the other protocols');
  for (const raw of [leaving(), rawOf(sent!)]) assert.equal((await s.checkSmime(raw)).verdict.status, 'trusted');
  assert.equal(((await read('bob', (await deliver('bob'))['id'])).smime)['status'], 'trusted');
});

test('a choice that cannot be met: 409, nothing queued, stored or counted; an unknown one: 400', async () => {
  const refused = async (extra: object, code: string) => {
    const r = await call('alice', 'POST', '/mail/send', { ...MAIL, ...extra });
    assert.deepEqual([r.status, r.json['code']], [409, code]);
    await nothingKept();
    return r.json;
  };
  await refused({ smime: 'encrypt', bcc: ['bob@x.test'] }, 'SMIME_BCC');
  assert.deepEqual((await refused({ smime: 'encrypt', cc: ['X <x@ext.test>'] }, 'SMIME_RECIPIENT_CERT_MISSING'))['missing'], ['x@ext.test']);
  await smimeModels.smimeKey['updateMany']!({ where: { userId: 'alice' }, data: { keyEnc: 'damaged' } });
  await refused({ smime: 'sign' }, 'SMIME_KEYS_UNREADABLE');
  await smimeModels.smimeKey['deleteMany']!({ where: { userId: 'alice' } });
  await refused({ smime: 'sign' }, 'SMIME_NO_OWN_CERT');

  assert.equal((await call('alice', 'POST', '/mail/send', { ...MAIL, smime: 'both' })).status, 400);
  const form = new FormData();
  for (const [k, v] of Object.entries({ to: 'bob@x.test', subject: '', smime: 'both' })) form.append(k, v);
  assert.equal((await call('alice', 'POST', '/mail/send', form)).status, 400);
  await nothingKept();
});

test('a message that cannot be built is not sent in the clear', async () => {
  await smimeModels.smimeKey['updateMany']!({ where: { userId: 'bob' }, data: { certDer: Buffer.from('30030201', 'hex') } });
  const r = await call('alice', 'POST', '/mail/send', { ...MAIL, smime: 'encrypt' });
  assert.deepEqual([r.status, r.json['code']], [500, 'SMIME_FAILED']);
  await nothingKept();
});

test('the size limit holds for the finished message', async () => {
  policies.set('alice', { maxSendSizeMb: 1 });
  const body = { ...MAIL, bodyText: 'a'.repeat(900_000), bodyHtml: '' };
  assert.equal((await call('alice', 'POST', '/mail/send', { ...body, smime: 'encrypt' })).status, 413);
  await nothingKept();
  assert.equal((await call('alice', 'POST', '/mail/send', { ...body, smime: 'none' })).status, 200);
});

const draftOf = async (body: object): Promise<string> => {
  const r = await call('alice', 'POST', '/mail/drafts', body);
  assert.equal(r.status, 201);
  return String(r.json['id']);
};

test('draft: choice and forwarded message are kept until changed, and never leave the server', async () => {
  const id = await draftOf({ ...MAIL, smime: 'encrypt', forwardOf: 'm-orig' });
  assert.match(rawOf(live('alice-Drafts')[0]!).toString(), /^X-CoreMail-Smime: encrypt\r\nX-CoreMail-Forward-Of: m-orig/im);
  const second = await call('alice', 'PUT', `/mail/drafts/${id}`, { ...MAIL, subject: 'Plan 2' });
  const fields = async (d: unknown) => { const { json } = await call('alice', 'GET', `/mail/drafts/${String(d)}`); return [json['smime'], json['forwardOf']]; };
  assert.deepEqual(await fields(second.json['id']), ['encrypt', 'm-orig']);
  const third = await call('alice', 'PUT', `/mail/drafts/${String(second.json['id'])}`, { ...MAIL, smime: 'sign' });
  assert.deepEqual(await fields(third.json['id']), ['sign', 'm-orig']);
  assert.equal((await call('alice', 'POST', '/mail/drafts', { ...MAIL, forwardOf: 'a\r\nBcc: x@y.test' })).status, 400);
  assert.equal((await call('alice', 'POST', '/mail/drafts', { ...MAIL, smime: 'x' })).status, 400);

  assert.equal((await call('alice', 'POST', `/mail/drafts/${String(third.json['id'])}/send`, {})).json['smime'], 'sign');
  assert.ok(!/x-coremail/i.test(leaving().toString('latin1')));
});

test('draft of a forward of an encrypted mail: asked for once more, the draft stays usable', async () => {
  await call('alice', 'POST', '/mail/send', { ...MAIL, smime: 'encrypt' });
  const got = await deliver('bob');
  jobs.clear();
  settings.set('bob', { sign: 'off', autoEncrypt: false });
  const created = await call('bob', 'POST', '/mail/drafts', { to: ['paul@ext.test'], subject: 'Fwd', bodyText: `> ${SECRET}`, smime: 'none', forwardOf: got['id'] });
  const path = `/mail/drafts/${String(created.json['id'])}/send`;
  const send = async (body: object) => { const r = await call('bob', 'POST', path, body); return r.json['code'] ?? r.json['smime']; };
  assert.equal(await send({}), 'SMIME_REPLY_PLAIN');
  assert.equal(await send({ smime: 'encrypt' }), 'SMIME_RECIPIENT_CERT_MISSING');
  assert.equal(jobs.size, 0);
  assert.equal((await call('bob', 'GET', `/mail/drafts/${String(created.json['id'])}`)).status, 200);
  assert.equal(await send({ smime: 'sign' }), 'SMIME_REPLY_PLAIN');
  assert.equal(await send({ confirmPlain: true }), 'none');
});

test('draft sent encrypted: its unencrypted text and attachments are gone', async () => {
  const form = new FormData();
  form.append('draft', JSON.stringify({ ...MAIL, smime: 'encrypt' }));
  form.append('attachments', new Blob([`file ${SECRET}`]), 'geheim.txt');
  const { json } = await call('alice', 'POST', '/mail/drafts', form);
  assert.ok(kept().includes(SECRET));
  const r = await call('alice', 'POST', `/mail/drafts/${String(json['id'])}/send`, {});
  assert.deepEqual([r.status, r.json['smime'], r.json['sentFolderId']], [200, 'encrypt', 'alice-Sent']);
  assert.equal(live('alice-Drafts').length, 0);
  assert.ok(!kept().includes(SECRET) && !kept().includes('geheim.txt'));
  const m = await read('alice', live('alice-Sent')[0]!['id']);
  assert.ok(String(m['bodyText']).includes(SECRET));
  assert.equal(m.attachments[0]!['filename'], 'geheim.txt');
});

for (const [name, when, delay] of [
  ['undo', { undoDelaySec: 20 }, 20_000], ['scheduled', { scheduledAt: new Date(Date.now() + 3_600_000).toISOString() }, 3_600_000],
] as const) {
  test(`${name}: only the finished message waits; taking it back restores the draft with Bcc, attachments and choice`, async () => {
    const form = new FormData();
    form.append('draft', JSON.stringify({ ...MAIL, bcc: ['carol@ext.test'], smime: 'sign', forwardOf: 'm-orig' }));
    form.append('attachments', new Blob(['file'.repeat(40_000)]), 'a.txt'); // too long for the job itself
    const id = String((await call('alice', 'POST', '/mail/drafts', form)).json['id']);
    const sent = await call('alice', 'POST', `/mail/drafts/${id}/send`, when);
    assert.equal(sent.status, 200);
    assert.ok(Math.abs(Number(job().opts['delay']) - delay) < 5000);
    const waiting = () => [...objects.keys()].filter((k) => k.startsWith('outbound-queue/'));
    assert.deepEqual(waiting(), [job().data['rawKey']]);
    assert.equal(live('alice-Drafts').length, 0);
    const [copy] = live('alice-Sent');
    assert.deepEqual([copy!['scheduledStatus'], copy!['scheduledJobId']], ['PENDING', job().id]);
    assert.equal(db.messages.filter((m) => m['scheduledJobId']).length, 1, 'the worker looks the row up by the job');
    // no recoverable item, and purged after the time of sending
    assert.equal((await s.listRecoverableItems('mb-alice', {})).total, 0);
    const hidden = db.messages.find((m) => m['id'] === id)!;
    assert.ok(Math.abs((hidden['deletedAt'] as Date).getTime() - Date.now() - delay) < 5000);

    // by the draft (undo in the compose window) and by the Sent copy (its banner)
    const back = await call('alice', 'POST', `/mail/drafts/${name === 'undo' ? id : String(copy!['id'])}/unsend`);
    assert.deepEqual([back.status, back.json['id']], [200, id]);
    assert.deepEqual([jobs.size, live('alice-Sent').length, waiting().length], [0, 0, 0]);
    const draft = (await call('alice', 'GET', `/mail/drafts/${id}`)).json;
    assert.deepEqual([draft['bcc'], draft['smime'], draft['forwardOf'], (draft['attachments'] as Row[])[0]!['filename']], [['carol@ext.test'], 'sign', 'm-orig', 'a.txt']);
    assert.deepEqual(live('alice-Drafts')[0]!['flags'], ['\\Draft', '\\Seen']);
    assert.equal((await call('bob', 'POST', `/mail/drafts/${id}/unsend`)).status, 404);
    assert.equal((await call('alice', 'POST', `/mail/drafts/${id}/send`, {})).status, 200, 'and can be sent again');
  });
}

test('a large mail finds no place to be built: 429 after the wait, nothing queued, the draft stays; a small one does not wait', async () => {
  const { takeSlot } = await import('../lib/smime-open.js');
  const release = await Promise.all(['a', 'b', 'c', 'd'].map((u, i) => takeSlot(u, i ? 1 : 11e6)));
  try {
    assert.equal((await call('alice', 'POST', '/mail/send', { ...MAIL, smime: 'encrypt' })).status, 200);
    jobs.clear();
    const form = new FormData();
    form.append('draft', JSON.stringify({ ...MAIL, smime: 'encrypt' }));
    form.append('attachments', new Blob([Buffer.alloc(11e6)]), 'a.bin');
    const id = String((await call('alice', 'POST', '/mail/drafts', form)).json['id']);
    const r = await call('alice', 'POST', `/mail/drafts/${id}/send`, {});
    assert.deepEqual([r.status, r.json['code'], r.json['retryAfter']], [429, 'SMIME_BUSY', 5]);
    assert.deepEqual([jobs.size, live('alice-Drafts').length], [0, 1]);
    release[0]!();
    assert.equal((await call('alice', 'POST', `/mail/drafts/${id}/send`, {})).status, 200);
  } finally { release.forEach((done) => done?.()); }
});

test('too late to take back: the draft stays hidden', async () => {
  const id = await draftOf({ ...MAIL, smime: 'encrypt' });
  await call('alice', 'POST', `/mail/drafts/${id}/send`, { undoDelaySec: 5 });
  job().state = 'active';
  assert.equal((await call('alice', 'POST', `/mail/drafts/${id}/unsend`)).status, 409);
  assert.deepEqual([live('alice-Drafts').length, live('alice-Sent').length], [0, 1]);
  live('alice-Sent')[0]!['scheduledStatus'] = 'SENT';
  assert.equal((await call('alice', 'POST', `/mail/drafts/${id}/unsend`)).status, 404);
});

test('scheduled without a draft: can be cancelled, not edited', async () => {
  await call('alice', 'POST', '/mail/send', { ...MAIL, smime: 'encrypt', scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
  await settle();
  const [copy] = live('alice-Sent');
  assert.equal(copy!['scheduledStatus'], 'PENDING');
  const r = await call('alice', 'POST', `/mail/drafts/${String(copy!['id'])}/unsend`);
  assert.deepEqual([r.status, r.json['code'], jobs.size], [409, 'SMIME_NOT_EDITABLE', 1]);
  assert.equal((await call('alice', 'POST', `/mail/messages/${String(copy!['id'])}/cancel-scheduled`)).status, 200);
  assert.equal(jobs.size, 0);
  assert.ok(String((await read('alice', copy!['id']))['bodyText']).includes(SECRET));
});

test('a large finished message waits in the object store, only its key in the queue', async () => {
  const send = async (): Promise<string> => {
    const form = new FormData();
    for (const [k, v] of Object.entries({ ...MAIL, to: 'bob@x.test', smime: 'sign', scheduledAt: new Date(Date.now() + 3_600_000).toISOString() })) form.append(k, v);
    form.append('attachments', new Blob(['big '.repeat(50_000)], { type: 'text/plain' }), 'big.txt');
    assert.equal((await call('alice', 'POST', '/mail/send', form)).status, 200);
    await settle();
    return String(live('alice-Sent')[0]!['id']);
  };
  const id = await send();
  const { rawKey, rawMessage, message } = job().data as Row;
  assert.deepEqual([rawMessage, message], [undefined, undefined]);
  assert.ok(JSON.stringify(job().data).length < 2000);
  const waiting = () => [...objects.keys()].filter((k) => k.startsWith('outbound-queue/'));
  assert.deepEqual(waiting(), [rawKey]);
  assert.equal((await s.verifyIncomingSmime(objects.get(String(rawKey))!)).status, 'trusted');
  assert.equal((await call('alice', 'POST', `/mail/drafts/${id}/unsend`)).json['code'], 'SMIME_NOT_EDITABLE');
  assert.equal((await call('alice', 'POST', `/mail/messages/${id}/cancel-scheduled`)).status, 200);
  assert.deepEqual([jobs.size, waiting()], [0, []]);
});

test('read receipt: automatic only when the signer asked for it', async () => {
  db.userSettings.push({ userId: 'bob', preferences: { reading: { answerReceipts: 'always' } } });
  const ask = async (raw: Buffer, mode = 'automatic') => {
    jobs.clear();
    const { status, json } = await call('bob', 'POST', `/mail/messages/${String((await deliver('bob', raw))['id'])}/receipt`, { action: 'send', mode });
    return [status, json['code'], jobs.size];
  };
  for (const smime of ['sign', 'encrypt']) {
    jobs.clear();
    await call('alice', 'POST', '/mail/send', { ...MAIL, smime, requestReceipt: true });
    const raw = leaving();
    const copy = Buffer.from(raw.toString('latin1').replace('Disposition-Notification-To: alice@x.test', 'Disposition-Notification-To: eve@x.test'), 'latin1');
    assert.ok(!copy.equals(raw));
    assert.deepEqual(await ask(copy), [409, 'RECEIPT_NOT_AUTOMATIC', 0], smime);
    assert.deepEqual(await ask(raw), [200, undefined, 1], smime);
    assert.deepEqual(await ask(copy, 'manual'), [200, undefined, 1], smime);
  }
});

test('imported with a date before the withdrawal of the certificate: judged by the server clock', async () => {
  const DAY = 86_400_000;
  for (const smime of ['sign', 'encrypt']) {
    jobs.clear();
    await call('alice', 'POST', '/mail/send', { ...MAIL, smime });
    await s.prisma.smimeKey.updateMany({ where: { userId: 'alice' }, data: { revokedAt: null } });
    const at = new Date(Date.now() - 7 * DAY);
    const add = async () => (await read('bob', (await s.storeRawInFolder({ mailboxId: 'mb-bob', folderId: 'bob-INBOX', raw: leaving(), flags: [], createdAt: at })).id)).smime;
    assert.equal((await add())['status'], 'trusted', smime);
    await s.prisma.smimeKey.updateMany({ where: { userId: 'alice' }, data: { revokedAt: new Date(Date.now() - DAY) } });
    const now = await add();
    assert.deepEqual([now['status'], now['reason'], now['signerName']], ['valid-untrusted', 'revoked', null], smime);
    assert.ok(Date.now() - Date.parse(String(now['checkedAt'])) < 60_000);
    await s.prisma.smimeKey.updateMany({ where: { userId: 'alice' }, data: { revokedAt: null } });
  }
});

test('as a shared mailbox: its certificate signs, both Sent copies open', async () => {
  const mail = { ...MAIL, sendAs: 'team@x.test', smime: 'encrypt' };
  assert.equal((await call('alice', 'POST', '/mail/send', mail)).json['code'], 'SMIME_NO_OWN_CERT');
  await addKey({ kind: 'shared', id: 'team' }, 'team@x.test');
  assert.equal((await call('alice', 'POST', '/mail/send', mail)).status, 200);
  await settle();
  const m = await read('alice', live('alice-Sent')[0]!['id']);
  assert.deepEqual([m['fromAddr'], m.smime['signerEmail'], m.smime['decrypted']], ['team@x.test', 'team@x.test', true]);
  const cms = s.smimeEntity(await s.parseRawMessage(leaving()))!.buffer;
  assert.ok(await s.decryptionKey({ kind: 'shared', id: 'team' }, s.recipientIds(cms)));
});

test('encrypted between two mailboxes and a party outside, and still readable after a renewal', { skip: NO_OPENSSL }, async () => {
  const paul = testCertificate({ cn: 'Paul', addresses: ['paul@ext.test'] });
  const pem = (type: string, der: Buffer) => `-----BEGIN ${type}-----\n${der.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END ${type}-----\n`;
  await withOpenssl(async (o) => {
    o.write('paul.pem', pem('CERTIFICATE', paul.certDer));
    o.write('paul.key', paul.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
    const [candidate] = s.candidatesFromFile(paul.certDer);
    await s.saveContactCertificate('alice', 'paul@ext.test', candidate!, 'ACCEPTED');

    assert.equal((await call('alice', 'POST', '/mail/send', { ...MAIL, to: ['bob@x.test', 'paul@ext.test'], smime: 'encrypt' })).json['smime'], 'encrypt');
    const old = await deliver('bob');
    assert.ok(String((await read('bob', old['id']))['bodyText']).includes(SECRET));

    // Paul's program: opens it, checks the signature against the certificate inside
    o.write('mail.eml', leaving());
    const opened = o.run('cms', '-decrypt', '-in', 'mail.eml', '-recip', 'paul.pem', '-inkey', 'paul.key', '-out', 'signed.eml');
    assert.ok(opened.ok, opened.output);
    const verified = o.run('cms', '-verify', '-in', 'signed.eml', '-noverify', '-signer', 'alice.pem', '-out', 'text.txt');
    assert.ok(verified.ok, verified.output);
    assert.ok(o.read('text.txt').toString().includes(SECRET));
    assert.ok((await import('node:crypto')).X509Certificate && new (await import('node:crypto')).X509Certificate(o.read('alice.pem')).raw.equals(certs['alice']!.certDer));

    // and answers to Alice and Bob, signed and encrypted
    o.write('answer.txt', 'Content-Type: text/plain\r\n\r\nagreed, at noon\r\n');
    o.write('bob.pem', pem('CERTIFICATE', certs['bob']!.certDer));
    assert.ok(o.run('cms', '-sign', '-in', 'answer.txt', '-signer', 'paul.pem', '-inkey', 'paul.key', '-md', 'sha256', '-out', 'answer.p7').ok);
    const enc = o.run('cms', '-encrypt', '-aes256', '-in', 'answer.p7', '-from', 'paul@ext.test', '-to', 'bob@x.test', '-subject', 'Re: Plan', '-out', 'answer.eml', 'alice.pem', 'bob.pem');
    assert.ok(enc.ok, enc.output);
    const answer = await deliver('bob', Buffer.from(o.read('answer.eml').toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1'));
    const m = await read('bob', answer['id']);
    assert.match(String(m['bodyText']), /agreed, at noon/);
    assert.deepEqual([m.smime['signerEmail'], m.smime['status'], (m.smime['cert'] as Row)['state']], ['paul@ext.test', 'valid-untrusted', 'new']);

    // Bob's reply needs Paul's certificate: taken over from the opened mail, then it goes out encrypted
    const reply = { to: ['paul@ext.test'], subject: 'Re: Plan', bodyText: '> agreed', inReplyTo: answer['id'] };
    assert.equal((await call('bob', 'POST', '/mail/send', reply)).json['code'], 'SMIME_RECIPIENT_CERT_MISSING');
    const found = await call('bob', 'POST', '/smime/contacts/inspect', { messageId: answer['id'] });
    const { fingerprint } = (found.json['candidates'] as Row[])[0]!;
    assert.equal((await call('bob', 'POST', '/smime/contacts', { messageId: answer['id'], fingerprint, address: 'paul@ext.test' })).status, 200);
    jobs.clear();
    assert.equal((await call('bob', 'POST', '/mail/send', reply)).json['smime'], 'encrypt');
    o.write('reply.eml', leaving());
    assert.ok(o.run('cms', '-decrypt', '-in', 'reply.eml', '-recip', 'paul.pem', '-inkey', 'paul.key', '-out', 'reply.txt').ok);

    // Bob gets a new certificate: old mail opens with the old key, new mail uses the new one
    await smimeModels.smimeKey['updateMany']!({ where: { userId: 'bob' }, data: { status: 'SUPERSEDED' } });
    const renewed = await addKey({ kind: 'user', id: 'bob' }, 'bob@x.test', testCertificate({ cn: 'Bob', addresses: ['bob@x.test'] }));
    assert.ok(String((await read('bob', old['id']))['bodyText']).includes(SECRET));
    jobs.clear();
    await call('alice', 'POST', '/mail/send', { ...MAIL, smime: 'encrypt' });
    const cms = s.smimeEntity(await s.parseRawMessage(leaving()))!.buffer;
    const { key } = (await s.decryptionKey({ kind: 'user', id: 'bob' }, s.recipientIds(cms)))!;
    assert.equal(key.privateKey.export({ type: 'pkcs8', format: 'der' }).equals(renewed.privateKey.export({ type: 'pkcs8', format: 'der' })), true);
    assert.equal((await read('bob', (await deliver('bob'))['id'])).smime['decrypted'], true);
  });
});
