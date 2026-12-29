/**
 * 12.8: encrypted and opaque signed mail in the message routes (lib/smime-info.ts,
 * lib/message-detail.ts): detail, parts and opened source; own, shared, delegated and
 * folder permissions; what a reader did with the certificate of a contact.
 * Run: node --import tsx --test --test-force-exit src/routes/smime-read.test.ts
 */
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { addMessage, addFolderPerm, call, fakeModels, messages, S, D, OLD, tok, writes, type Row } from '../test-support/foreign-mailbox-fixture.js';
import { addKey, resetSmime, smimeModels } from '../test-support/smime-tables.js';
import { testCertificate, type TestCert } from '@coremail/storage/smime/testing/smime-cert';

Object.assign(fakeModels, smimeModels);
const g = globalThis as Record<string, unknown>;
const counts = new Map<string, number>();
g['__rateLimitRedis'] = { incr: async (k: string) => { counts.set(k, (counts.get(k) ?? 0) + 1); return counts.get(k); }, expire: async () => 1 };
const objects = new Map<string, Buffer>();
g['__objectStore'] = { driver: 'memory', location: 'memory', get: async (k: string) => { const o = objects.get(k); if (!o) throw new Error('missing'); return o; } };
const s = await import('@coremail/storage');

let infected = false;
const filter = createServer((req, res) => { req.resume().on('end', () => res.end(JSON.stringify({ action: infected ? 'reject' : 'accept' }))); });
let base = '';
before(async () => {
  await new Promise<void>((done) => filter.listen(0, '127.0.0.1', done));
  process.env['SECURITY_FILTER_URL'] = `http://127.0.0.1:${(filter.address() as AddressInfo).port}`;
  // the address of the fixture's app: seen through a request of its own
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) => { base ||= String(url).split('/api/')[0]!; return real(url, init); }) as typeof fetch;
  await call('GET', '/api/v1/mail/messages/none', tok('alice'));
  globalThis.fetch = real;
});
after(() => { filter.close(); });

const get = (path: string, user = 'alice') => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${tok(user)}` } });

let alice: TestCert, team: TestCert, erin: TestCert;
const outsider = testCertificate({ cn: 'Paul Partner', addresses: ['paul@ext.test'] });
beforeEach(async () => {
  await resetSmime();
  objects.clear();
  infected = false;
  alice = await addKey({ kind: 'user', id: 'alice' }, 'alice@ex.com', alice);
  team = await addKey({ kind: 'shared', id: 'sm1' }, 'team@ex.com', team);
  erin = await addKey({ kind: 'user', id: 'erin' }, 'erin@ex.com', erin);
});

const MAIL = [
  'From: Paul <paul@ext.test>', 'To: alice@ex.com', 'Subject: outside', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '',
  '--b', 'Content-Type: text/html', '', '<p>secret</p><img src="http://ext.test/pixel"><img src="cid:i1">',
  '--b', 'Content-Type: image/png; name="i.png"', 'Content-ID: <i1>', 'Content-Transfer-Encoding: base64', 'Content-Disposition: inline; filename="i.png"', '', 'iVBORw0KGgo=',
  '--b', 'Content-Type: application/x-msdownload; name="run.exe"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="run.exe"', '', 'TVo=', '--b--', ''].join('\r\n');
const signedBy = (cert: TestCert, raw = Buffer.from(MAIL)) =>
  s.replaceEntity(raw, s.signEntity(s.messageEntity(raw), { ...cert, chainDer: [] } as never, [], new Date()));
const encryptedFor = (cert: TestCert, raw = signedBy(outsider)) =>
  s.replaceEntity(raw, s.encryptEntity(s.messageEntity(raw), [{ certDer: cert.certDer, gcm: true, oaep: true }]));

/** As the delivery stores it: columns and attachment rows of the outer message. */
async function deliver(raw: Buffer, folder = 'f-alice-inbox', extra: Row = {}): Promise<Row> {
  objects.set('raw', raw);
  const parsed = await s.parseRawMessage(raw);
  return addMessage('m1', folder, {
    storagePath: 'raw', rawSize: raw.length, createdAt: new Date(), fromAddr: parsed.fromAddr, subject: parsed.subject,
    bodyText: parsed.bodyText, bodyHtml: parsed.bodyHtml, smimeMeta: JSON.stringify(await s.verifyIncomingSmime(raw, { parsed })),
    attachments: parsed.attachments.map((a, i) => ({ id: `a${i}`, ...a, buffer: undefined })), ...extra,
  });
}

/** another byte in the encrypted content: the tag does not fit */
const damaged = (raw: Buffer): Buffer => { const out = Buffer.from(raw); const at = out.length - 100; out[at] = out[at] === 65 ? 66 : 65; return out; };

const ROUTES: Array<[folder: string, path: string, user: string, key: () => TestCert]> = [
  ['f-alice-inbox', '/api/v1/mail/messages/m1', 'alice', () => alice],
  ['f-sm1-inbox', `${S('sm1')}/messages/m1`, 'alice', () => team],
  ['f-erin-inbox', `${D('mb-erin')}/messages/m1`, 'dave', () => erin],
  ['f-erin-inbox', `${D('mb-erin')}/messages/m1`, 'frank', () => erin],
];

test('detail: the decrypted text and attachments, nothing external, not cached, nothing written', async () => {
  for (const [folder, path, user, key] of [...ROUTES, ['f-sm1-inbox', `${OLD('sm1')}/messages/m1`, 'alice', () => team] as typeof ROUTES[0]]) {
    const row = await deliver(encryptedFor(key()), folder);
    const stored = JSON.stringify(row, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
    writes.length = 0;
    const r = await get(`${path}?markRead=false`, user);
    assert.equal(r.status, 200, path);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const m = await r.json() as Row & { smime: Row; attachments: Row[] };
    assert.match(String(m['bodyHtml']), /secret/);
    assert.equal(m['externalImages'], 'never');
    assert.equal(m['subject'], 'outside');
    assert.deepEqual(m.attachments.map((a) => [a['id'], a['filename'], a['contentId'], a['inline'], Object.keys(a).length]),
      [['smime:0', 'i.png', '<i1>', true, 6], ['smime:1', 'run.exe', null, false, 6], ['smime:2', 'smime.p7s', null, false, 6]]);
    const fingerprint = s.certificateFingerprint(outsider.certDer);
    assert.deepEqual({ ...m.smime, checkedAt: '' }, {
      encrypted: true, decrypted: true, decryptError: null, signed: true, status: 'valid-untrusted', reason: 'untrusted-issuer',
      signerEmail: 'paul@ext.test', signerName: null, fromMatches: true, checkedAt: '', cert: { fingerprint, state: 'new' }, attachmentsBlocked: false,
    });
    assert.equal(JSON.stringify(row, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)), stored, 'the row is as it was');
    assert.deepEqual(writes, []);
    row['id'] = 'gone';
  }
});

test('lists show the stored columns, never the decrypted text', async () => {
  await deliver(encryptedFor(alice));
  for (const path of ['/api/v1/mail/folders/f-alice-inbox/messages', '/api/v1/mail/folders/f-alice-inbox/threads']) {
    assert.ok(!JSON.stringify((await call('GET', path, tok('alice'))).json).includes('secret'), path);
  }
});

test('not opened: why, with the outer message; the parts route says the same', async () => {
  const cases: Array<[string, Buffer, Row]> = [
    ['no-key', encryptedFor(erin), {}],
    ['failed', damaged(encryptedFor(alice)), {}],
    ['too-large', encryptedFor(alice), { rawSize: 1e10 }],
  ];
  for (const [reason, raw, extra] of cases) {
    const row = await deliver(raw, 'f-alice-inbox', extra);
    const m = (await call('GET', '/api/v1/mail/messages/m1?markRead=false', tok('alice'))).json as unknown as Row & { smime: Row; attachments: Row[] };
    assert.deepEqual([m.smime['encrypted'], m.smime['decrypted'], m.smime['decryptError']], [true, false, reason]);
    assert.deepEqual([m['bodyText'], m['bodyHtml'], m.attachments[0]!['filename'], m['externalImages']], ['', '', 'smime.p7m', 'never']);
    const part = await call('GET', '/api/v1/mail/messages/m1/smime-parts/0', tok('alice'));
    assert.deepEqual([part.status, part.json['code'], part.json['decryptError']], [409, 'SMIME_NOT_OPEN', reason]);
    row['id'] = 'gone';
  }
});

test('parts: the bytes for whoever may read the message, the attachment policy, no other index', async () => {
  for (const [folder, path, user, key] of ROUTES) {
    const row = await deliver(encryptedFor(key()), folder);
    const r = await get(`${path}/smime-parts/0?inline=1`, user);
    assert.equal(r.status, 200, path);
    assert.equal(Buffer.from(await r.arrayBuffer()).toString('base64'), 'iVBORw0KGgo=');
    assert.match(r.headers.get('cache-control')!, /no-store/);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.match(r.headers.get('content-disposition')!, /^inline/);
    assert.match((await get(`${path}/smime-parts/2`, user)).headers.get('content-disposition')!, /^attachment/);
    for (const index of ['3', '-1', '1e0', 'x', '0000000']) assert.equal((await get(`${path}/smime-parts/${index}`, user)).status, 404, index);
    for (const other of ['bob', 'carol', 'hank']) {
      assert.ok([403, 404].includes((await get(`${path}/smime-parts/0`, other)).status), `${path} ${other}`);
      assert.ok([403, 404].includes((await get(`${path}/raw?opened=1`, other)).status), `${path} ${other}`);
    }
    row['id'] = 'gone';
  }
  await deliver(Buffer.from('From: a@ext.test\r\n\r\nplain'));
  assert.equal((await get('/api/v1/mail/messages/m1/smime-parts/0')).status, 404, 'an ordinary message has no such parts');
});

test('a folder shared by itself: its encrypted mail opens, the other folders stay closed', async () => {
  addFolderPerm('f-erin-inbox', 'user:hank', s.ROLE_RIGHTS.reviewer);
  await deliver(encryptedFor(erin), 'f-erin-inbox');
  const m = await call('GET', `${D('mb-erin')}/messages/m1?markRead=false`, tok('hank'));
  assert.equal(m.status, 200);
  assert.match(String(m.json['bodyHtml']), /secret/);
  messages.find((x) => x['id'] === 'm1')!['folderId'] = 'f-erin-trash';
  for (const path of ['', '/smime-parts/0', '/raw?opened=1']) assert.ok([403, 404].includes((await call('GET', `${D('mb-erin')}/messages/m1${path}`, tok('hank'))).status), path);
});

test('malware in an attachment: the text is shown, no attachment, also not on a direct call', async () => {
  await deliver(encryptedFor(alice));
  infected = true;
  const m = (await call('GET', '/api/v1/mail/messages/m1?markRead=false', tok('alice'))).json as unknown as Row & { smime: Row; attachments: Row[] };
  assert.match(String(m['bodyHtml']), /secret/);
  assert.deepEqual([m.smime['attachmentsBlocked'], m.attachments], [true, []]);
  for (const path of ['smime-parts/0', 'raw?opened=1']) {
    const r = await call('GET', `/api/v1/mail/messages/m1/${path}`, tok('alice'));
    assert.deepEqual([r.status, r.json['code']], [403, 'ATTACHMENT_BLOCKED'], path);
  }
});

test('source: as stored; opened only when asked for', async () => {
  await deliver(encryptedFor(alice));
  assert.ok(!(await (await get('/api/v1/mail/messages/m1/raw')).text()).includes('secret'));
  const r = await get('/api/v1/mail/messages/m1/raw?opened=1');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const raw = await r.text();
  assert.match(raw, /^From: Paul/);
  assert.match(raw, /secret/);
});

test('certificate of a contact: new, accepted, changed; one of this server', async () => {
  const state = async (raw: Buffer, extra: Row = {}) => {
    const row = await deliver(raw, 'f-alice-inbox', extra);
    const { json } = await call('GET', '/api/v1/mail/messages/m1?markRead=false', tok('alice'));
    row['id'] = 'gone';
    return (json['smime'] as { cert: { state: string } | null }).cert?.state;
  };
  assert.equal(await state(signedBy(outsider)), 'new');
  assert.equal((await s.listContactCertificates('alice')).length, 0, 'never kept without asking');
  const candidate = (await s.candidateFromSignedMessage(signedBy(outsider)))!;
  await s.saveContactCertificate('alice', 'paul@ext.test', candidate, 'ACCEPTED');
  assert.equal(await state(signedBy(outsider)), 'accepted');
  const other = testCertificate({ addresses: ['paul@ext.test'], to: new Date(Date.now() + 900 * 86_400_000) });
  assert.equal(await state(signedBy(other)), 'changed');
  assert.equal(await state(Buffer.from(signedBy(outsider).toString('latin1').replace('secret', 'sekret'), 'latin1')), undefined, 'altered: no certificate');

  const own = Buffer.from(MAIL.replace('Paul <paul@ext.test>', 'erin@ex.com'));
  assert.equal(await state(signedBy(erin, own)), 'organisation');

  // confirmed by a public trust anchor (as a stored verdict says it): kept, in place of the accepted one
  const trusted = (cert: TestCert) => ({ smimeMeta: JSON.stringify({ v: s.SMIME_VERDICT_VERSION, encrypted: false, signed: true, status: 'trusted', reason: null, signerEmail: 'paul@ext.test', fromMatches: true, certFp: s.certificateFingerprint(cert.certDer) }) });
  assert.equal(await state(signedBy(other), trusted(other)), 'verified');
  const [row] = await s.listContactCertificates('alice');
  assert.deepEqual([row!.trust, row!.fingerprint], ['VERIFIED', s.certificateFingerprint(other.certDer)]);
  assert.equal(await state(signedBy(outsider), trusted(outsider)), 'changed', 'an older mail does not bring the older certificate back');
  assert.equal((await s.listContactCertificates('alice'))[0]!.fingerprint, row!.fingerprint);
});

test('a certificate state that cannot be read does not fail the mail', async () => {
  const model = fakeModels['smimeContactCert']!;
  fakeModels['smimeContactCert'] = { ...model, findMany: async () => { throw new Error('down'); } };
  try {
    await deliver(encryptedFor(alice));
    const { status, json } = await call('GET', '/api/v1/mail/messages/m1?markRead=false', tok('alice'));
    assert.deepEqual([status, (json['smime'] as Row)['cert'], (json['smime'] as Row)['decrypted']], [200, null, true]);
  } finally { fakeModels['smimeContactCert'] = model; }
});
