/**
 * 12.8: /api/v1/smime — settings, the own certificate and its export, recipient states,
 * certificates of people outside.
 * Run: node --import tsx --test --test-force-exit src/routes/smime.test.ts
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { call, db, auditRows, models, objects, reset, settings, type Answer } from '../test-support/smime-mailboxes.js';
import { addKey, smimeModels } from '../test-support/smime-tables.js';
import { testCertificate, type TestCert } from '@coremail/storage/smime/testing/smime-cert';
import { createFakeRedis } from '@coremail/storage/auth/testing';

const g = globalThis as Record<string, unknown>;
const s = await import('@coremail/storage');
const core = await import('@coremail/core');
type Row = Record<string, unknown>;

const paul = testCertificate({ cn: 'Paul', addresses: ['paul@ext.test'] });
const other = testCertificate({ cn: 'Paul', addresses: ['paul@ext.test'] });
const ca = testCertificate({ cn: 'X mail', ca: true, keyUsage: 0x60, eku: null });
const issued = testCertificate({ cn: 'Alice', addresses: ['alice@x.test'], issuer: ca });
const fp = (c: TestCert) => s.certificateFingerprint(c.certDer);
const published: Row[] = [];
const PASSWORD = 'own password 1';
const passwordHash = await core.hashPassword(PASSWORD);

beforeEach(async () => {
  await reset();
  g['__authRedis'] = createFakeRedis();
  published.length = 0;
  g['__realtimeRedis'] = { publish: async (channel: string, message: string) => { published.push({ channel, ...JSON.parse(message) as Row }); } };
  Object.assign(db.users.find((u) => u['id'] === 'alice')!, { passwordHash, authSource: 'LOCAL', passwordLoginDisabled: false });
  await addKey({ kind: 'user', id: 'alice' }, 'alice@x.test', issued);
  await smimeModels.smimeOrg['create']!({ data: { id: 'singleton', caCertPem: new (await import('node:crypto')).X509Certificate(ca.certDer).toString(), signDefault: 'all' } });
});

const answers = (r: Answer) => [r.status, r.json['code']];
const post = (path: string, body: object, user = 'alice') => call(user, 'POST', `/smime${path}`, body);
const settle = () => new Promise((r) => setTimeout(r, 20));
const upload = (cert: Buffer, fields: Record<string, string> = {}): FormData => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([new Uint8Array(cert)]), 'paul.cer');
  return form;
};

test('settings: defaults, change, other tabs learn of it; a wrong value changes nothing', async () => {
  assert.deepEqual((await call('alice', 'GET', '/smime/settings')).json, { sign: 'default', signDefault: 'all', autoEncrypt: false, verifyIncoming: true });
  assert.deepEqual((await call('alice', 'PUT', '/smime/settings', { sign: 'internal', autoEncrypt: true })).json, { sign: 'internal', signDefault: 'all', autoEncrypt: true, verifyIncoming: true });
  assert.deepEqual((await call('alice', 'PUT', '/smime/settings', { sign: 'default', verifyIncoming: false })).json, { sign: 'default', signDefault: 'all', autoEncrypt: true, verifyIncoming: false });
  assert.equal(settings.get('alice')!['sign'], null);
  await settle();
  assert.deepEqual(published.map((p) => [p['channel'], p['section']]), Array(2).fill([core.userEventsChannel('alice'), 'security']));
  assert.deepEqual(auditRows.map((a) => a['action']), ['smime.preferences.update', 'smime.preferences.update']);
  for (const bad of [{ sign: 'always' }, { autoEncrypt: 'yes' }, { autoSign: true }]) assert.equal((await call('alice', 'PUT', '/smime/settings', bad)).status, 400);
  await settle();
  assert.equal(published.length, 2);
});

test('the own certificate: present, earlier, as a file; none; the old write routes', async () => {
  await addKey({ kind: 'user', id: 'alice' }, 'alice@x.test', testCertificate({ addresses: ['alice@x.test'] }), { status: 'SUPERSEDED' });
  const { json } = await call('alice', 'GET', '/smime/certificate');
  assert.equal((json['active'] as Row)['fingerprint'], fp(issued));
  assert.deepEqual((json['earlier'] as Row[]).map((c) => c['status']), ['SUPERSEDED']);
  assert.equal((json['ca'] as Row)['fingerprint'], fp(ca));
  assert.ok(!/keyEnc|certDer|privateKey/.test(JSON.stringify(json)));
  const file = await call('alice', 'GET', '/smime/certificate.cer');
  assert.deepEqual([file.headers.get('content-type'), file.body.equals(issued.certDer)], ['application/pkix-cert', true]);

  assert.deepEqual((await call('bob', 'GET', '/smime/certificate')).json['active'], null);
  assert.deepEqual(answers(await call('bob', 'GET', '/smime/certificate.cer')), [404, 'SMIME_NO_OWN_CERT']);
  assert.equal((await call('alice', 'GET', '/smime/certificates')).status, 200);
  for (const [method, path] of [['POST', ''], ['PUT', '/x'], ['DELETE', '/x']] as const) {
    assert.deepEqual(answers(await call('alice', method, `/smime/certificates${path}`)), [409, 'SMIME_MANAGED_BY_SERVER']);
  }
});

test('export: with the password once more, audited, marked, with the CA certificate', async () => {
  const r = await post('/certificate/export', { password: 'a long password', currentPassword: PASSWORD });
  assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('cache-control')], [200, 'application/x-pkcs12', 'no-store']);
  const p12 = s.readP12(r.body, 'a long password');
  assert.ok(p12.certDer.equals(issued.certDer));
  assert.ok(p12.chainDer[0]!.equals(ca.certDer));
  assert.ok(((await call('alice', 'GET', '/smime/certificate')).json['active'] as Row)['exportedAt']);
  assert.deepEqual(auditRows.map((a) => [a['action'], a['success'], a['targetId']]), [['smime.key.export', true, 'alice']]);
  assert.ok(!JSON.stringify(auditRows).includes('password'));
});

test('export refused: weak password, no confirmation, no certificate, no way to confirm, locked, unreadable key, no audit log', async () => {
  const run = async (body: object, user = 'alice') => answers(await post('/certificate/export', { password: 'a long password', ...body }, user));
  assert.deepEqual(await run({ password: 'short', currentPassword: PASSWORD }), [400, 'WEAK_PASSWORD']);
  assert.deepEqual(await run({ password: 12, currentPassword: PASSWORD }), [400, 'INVALID_REQUEST']);
  assert.deepEqual(await run({}), [403, 'STEP_UP_REQUIRED']);
  assert.deepEqual(await run({ currentPassword: 'wrong' }), [403, 'STEP_UP_REQUIRED']);
  assert.deepEqual(await run({ currentPassword: 'x' }, 'bob'), [404, 'SMIME_NO_OWN_CERT']);
  assert.deepEqual(auditRows.map((a) => [a['success'], a['errorMsg']]), Array(2).fill([false, 'STEP_UP_REQUIRED']));

  const alice = db.users.find((u) => u['id'] === 'alice')!;
  Object.assign(alice, { authSource: 'OIDC', passwordHash: null });
  assert.deepEqual(await run({}), [409, 'STEP_UP_UNAVAILABLE']);
  models['userMfa'] = { ...models['userMfa'], findUnique: () => ({ totpEnabled: true, backupCodes: [] }) };
  try { assert.deepEqual(await run({}), [403, 'STEP_UP_REQUIRED']); } finally { delete models['userMfa']; }

  Object.assign(alice, { authSource: 'LOCAL', passwordHash });
  const auditLog = models['auditLog']!;
  models['auditLog'] = { create: () => { throw new Error('database down'); } };
  try { assert.equal((await post('/certificate/export', { password: 'a long password', currentPassword: PASSWORD })).status, 500); } finally { models['auditLog'] = auditLog; }
  assert.equal(((await call('alice', 'GET', '/smime/certificate')).json['active'] as Row)['exportedAt'], null);

  await smimeModels.smimeKey['updateMany']!({ where: { userId: 'alice' }, data: { keyEnc: 'damaged' } });
  assert.deepEqual(await run({ currentPassword: PASSWORD }), [409, 'SMIME_KEYS_UNREADABLE']);
  let last: unknown[] = [];
  for (let i = 0; i < 12 && last[0] !== 429; i++) last = await run({ currentPassword: 'wrong' });
  assert.deepEqual(last, [429, 'REAUTH_LOCKED']);
});

test('export with a passkey: once for each assertion, and only of the own account', async () => {
  const wa = await import('@coremail/storage/auth/webauthn');
  const { SoftAuthenticator } = await import('@coremail/storage/auth/webauthn/testing');
  const { createFakePrisma } = await import('@coremail/storage/auth/testing');
  const tables = createFakePrisma() as unknown as typeof models;
  Object.assign(db.users.find((u) => u['id'] === 'alice')!, { authSource: 'OIDC', passwordHash: null });
  models['webAuthnCredential'] = tables['webAuthnCredential']!;
  const serverSettings = models['serverSettings'];
  models['serverSettings'] = { ...serverSettings, findUnique: () => ({ id: 'singleton', publicHostname: 'mail.x.test', useHttps: true, httpPort: 443, passkeysEnabled: true, passkeyRelatedOrigins: [] }) };
  wa.invalidateRpConfigCache();
  try {
    const key = new SoftAuthenticator({ rpId: 'mail.x.test', origin: 'https://mail.x.test' });
    const o = await wa.passkeyRegistrationOptions({ id: 'alice', email: 'alice@x.test' }, { purpose: 'register' });
    assert.equal((await wa.verifyPasskeyRegistration({ userId: 'alice', flowId: o.flowId, response: key.register(o.publicKey as unknown as Row), name: 'Key' })).ok, true);
    const { id } = (await call('alice', 'GET', '/smime/certificate')).json['active'] as Row;
    const confirm = async (action: string | undefined = `smime-export:${id}`) => {
      const r = (await wa.passkeyReauthOptions('alice', null, action || undefined))!;
      return { password: 'a long password', webauthnFlowId: r.flowId, webauthnResponse: key.assert(r.publicKey as unknown as Row) };
    };
    const body = await confirm();
    assert.equal((await post('/certificate/export', body)).status, 200);
    assert.deepEqual(answers(await post('/certificate/export', body)), [403, 'STEP_UP_REQUIRED'], 'used up');
    for (const action of ['', 'smime-export:other']) assert.deepEqual(answers(await post('/certificate/export', await confirm(action))), [403, 'STEP_UP_REQUIRED'], 'started for something else');
    await addKey({ kind: 'user', id: 'bob' }, 'bob@x.test');
    assert.deepEqual(answers(await post('/certificate/export', await confirm(), 'bob')), [409, 'STEP_UP_UNAVAILABLE'], 'the passkey of somebody else');
  } finally {
    delete models['webAuthnCredential'];
    if (serverSettings) models['serverSettings'] = serverSettings; else delete models['serverSettings'];
    wa.invalidateRpConfigCache();
  }
});

test('recipients: at most as many addresses an hour as a user may write to', async () => {
  const many = (from: number) => ({ addresses: Array.from({ length: 100 }, (_, i) => `n${from + i}@x.test`) });
  for (let n = 0; n < 1000; n += 100) assert.equal((await post('/recipients', many(n), 'team')).status, 200);
  const r = await post('/recipients', many(1000), 'team');
  assert.deepEqual([...answers(r), r.headers.get('retry-after')], [429, 'SMIME_LOOKUP_LIMIT', String(r.json['retryAfter'])]);
  assert.equal((await post('/recipients', many(0), 'team')).status, 200);
});

test('recipients: the sender\'s certificate also for a shared mailbox, and what is known of each address', async () => {
  await addKey({ kind: 'shared', id: 'team' }, 'team@x.test');
  await s.saveContactCertificate('alice', 'paul@ext.test', s.candidatesFromFile(paul.certDer)[0]!, 'ACCEPTED');
  const { json } = await post('/recipients', { addresses: ['Alice@x.test', 'bob@x.test', 'paul@ext.test', 'eve@ext.test'] });
  assert.deepEqual(json, { own: true, recipients: [
    { address: 'Alice@x.test', state: 'organisation', internal: true }, { address: 'bob@x.test', state: 'missing', internal: true },
    { address: 'paul@ext.test', state: 'accepted', internal: false }, { address: 'eve@ext.test', state: 'missing', internal: false },
  ] });
  const own = async (user: string, from?: string) => (await post('/recipients', { addresses: [], ...(from ? { from } : {}) }, user)).json['own'];
  assert.deepEqual([await own('alice', 'team@x.test'), await own('alice', 'alice@x.test'), await own('bob'), await own('bob', 'team@x.test'), await own('bob', 'alice@x.test')], [true, true, false, false, false]);
  for (const bad of [{}, { addresses: ['no address'] }, { addresses: Array(101).fill('a@b.test') }]) assert.equal((await post('/recipients', bad)).status, 400);
});

test('a certificate from a file: looked at, accepted, replaced, removed; every refusal', async () => {
  const seen = await post('/contacts/inspect', upload(paul.certDer));
  const [c] = seen.json['candidates'] as Row[];
  assert.deepEqual([c!['fingerprint'], c!['addresses'], c!['problem'], c!['current'], c!['certDer']], [fp(paul), ['paul@ext.test'], null, null, undefined]);

  const accept = (cert: TestCert, fields: Record<string, string> = {}) => post('/contacts', upload(cert.certDer, { fingerprint: fp(cert), address: 'Paul@ext.test', ...fields }));
  assert.deepEqual(answers(await accept(paul, { fingerprint: fp(other) })), [409, 'FINGERPRINT_MISMATCH']);
  assert.deepEqual(answers(await accept(paul, { address: 'eve@ext.test' })), [422, 'ADDRESS_MISMATCH']);
  assert.equal((await accept(paul, { address: 'nobody' })).status, 400);
  const expired = await accept(testCertificate({ addresses: ['paul@ext.test'], from: new Date(1e12), to: new Date(1.1e12) }));
  assert.deepEqual([...answers(expired), expired.json['problem']], [422, 'CERT_NOT_USABLE', 'expired']);
  assert.deepEqual(answers(await post('/contacts/inspect', upload(Buffer.from('text')))), [422, 'NO_CERTIFICATE']);
  assert.deepEqual(answers(await post('/contacts/inspect', upload(Buffer.alloc(70_000)))), [422, 'NO_CERTIFICATE']);
  assert.equal((await post('/contacts/inspect', {})).status, 400);
  assert.equal(auditRows.length, 0);

  const saved = await accept(paul);
  assert.deepEqual([saved.status, saved.json['address'], saved.json['trust'], saved.json['fingerprint']], [200, 'paul@ext.test', 'ACCEPTED', fp(paul)]);
  const current = async (cert: TestCert) => ((await post('/contacts/inspect', upload(cert.certDer))).json['candidates'] as Row[])[0]!['current'];
  assert.deepEqual(await current(other), { fingerprint: fp(paul), trust: 'ACCEPTED' });
  await accept(other);
  const list = (await call('alice', 'GET', '/smime/contacts')).json as unknown as Row[];
  assert.deepEqual(list.map((x) => x['fingerprint']), [fp(other)]);
  assert.deepEqual((await call('bob', 'GET', '/smime/contacts')).json, []);
  assert.deepEqual(auditRows.map((a) => a['changes']), [{ fingerprint: fp(paul) }, { fingerprint: fp(other), replaced: fp(paul) }], 'without the address');

  // confirmed by a public authority: accepting the same one does not make it less
  await s.saveContactCertificate('alice', 'paul@ext.test', s.candidatesFromFile(other.certDer)[0]!, 'VERIFIED');
  assert.equal((await accept(other)).json['trust'], 'VERIFIED');

  assert.equal((await call('bob', 'DELETE', `/smime/contacts/${String(list[0]!['id'])}`)).status, 404);
  assert.equal((await call('alice', 'DELETE', `/smime/contacts/${String(list[0]!['id'])}`)).status, 204);
  assert.deepEqual((await call('alice', 'GET', '/smime/contacts')).json, []);
});

test('a certificate from a mail or its attachment: only from what the user can read', async () => {
  const entity = (key: TestCert) => s.signEntity(Buffer.from('Content-Type: text/plain\r\n\r\nhello\r\n'), { ...s.candidatesFromFile(key.certDer)[0]!, chainDer: [], privateKey: key.privateKey } as never, [], new Date());
  const head = 'From: paul@ext.test\r\nTo: alice@x.test\r\nSubject: x\r\nMessage-ID: <1@ext.test>\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n';
  const store = async (raw: Buffer) => String((await s.storeRawInFolder({ mailboxId: 'mb-alice', folderId: 'alice-INBOX', raw, flags: [] }) as unknown as Row)['id']);
  const signed = await store(s.replaceEntity(Buffer.from(`${head}\r\n`), entity(paul)));
  assert.equal(((await post('/contacts/inspect', { messageId: signed })).json['candidates'] as Row[])[0]!['fingerprint'], fp(paul));
  assert.equal((await post('/contacts', { messageId: signed, fingerprint: fp(paul), address: 'paul@ext.test' })).status, 200);
  // the certificate that was shown must be the one of this mail
  assert.deepEqual(answers(await post('/contacts', { messageId: signed, fingerprint: fp(other), address: 'paul@ext.test' })), [409, 'FINGERPRINT_MISMATCH']);

  const raw = objects.get(String(db.messages.find((m) => m['id'] === signed)!['storagePath']))!;
  assert.deepEqual(answers(await post('/contacts/inspect', { messageId: await store(Buffer.from(raw.toString('latin1').replace('hello', 'hallo'), 'latin1')) })), [422, 'NO_CERTIFICATE']);
  const plain = await store(Buffer.from(`${head}Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: application/pkix-cert; name=p.cer\r\nContent-Disposition: attachment; filename=p.cer\r\nContent-Transfer-Encoding: base64\r\n\r\n${paul.certDer.toString('base64')}\r\n--b--\r\n`));
  assert.deepEqual(answers(await post('/contacts/inspect', { messageId: plain })), [422, 'NO_CERTIFICATE']);
  const attachmentId = db.attachments.find((a) => a['messageId'] === plain)!['id'];
  assert.equal(((await post('/contacts/inspect', { attachmentId })).json['candidates'] as Row[])[0]!['fingerprint'], fp(paul));

  // encrypted for somebody else: it cannot be opened, so there is nothing to look at
  const closed = await store(s.replaceEntity(Buffer.from(`${head}\r\n`), s.encryptEntity(entity(paul), [{ certDer: other.certDer, gcm: false, oaep: false }])));
  assert.deepEqual(answers(await post('/contacts/inspect', { messageId: closed })), [409, 'SMIME_NOT_OPEN']);

  // the fake database does not know the grants: the filter is what must be asked with
  for (const id of [{ messageId: 'none' }, { attachmentId: 'none' }]) assert.equal((await post('/contacts/inspect', id)).status, 404);
  const [message, attachment] = [models['message']!['findFirst']!, models['attachment']!['findFirst']!];
  const asked: string[] = [];
  const only = (fn: typeof message) => async (a: unknown) => {
    const where = JSON.stringify((a as { where: Row }).where);
    asked.push(where);
    return where.includes('"userId":"alice"') ? fn(a) : where.includes('"userId":"bob"') ? null : fn(a);
  };
  models['message']!['findFirst'] = only(message);
  models['attachment']!['findFirst'] = only(attachment);
  try {
    assert.equal((await post('/contacts/inspect', { messageId: signed }, 'bob')).status, 404);
    assert.equal((await post('/contacts/inspect', { attachmentId }, 'bob')).status, 404);
  } finally {
    models['message']!['findFirst'] = message;
    models['attachment']!['findFirst'] = attachment;
  }
  assert.ok(asked.some((w) => w.includes('"userId":"bob"')));
});

test('certificate of an address: only for the caller\'s domain, like the address list', async () => {
  const get = (email: string) => call('bob', 'GET', `/smime/public-key/${email}`);
  let where: Row = {};
  let found: Row | null = { id: 'alice' };
  const { findFirst } = models['user']!;
  models['user']!['findFirst'] = (a) => { where = (a as { where: Row }).where; return found; };
  try {
    assert.equal((await get('Alice@x.test')).json['certificate'], issued.certDer.toString('base64'));
    found = null;
    assert.deepEqual(answers(await get('alice@x.test')), [404, 'NOT_FOUND']);
  } finally { models['user']!['findFirst'] = findFirst!; }
  assert.deepEqual([where['domainId'], where['active'], where['OR']], ['d1', true, [{ id: 'bob' }, s.GAL_VISIBLE_WHERE]]);
});
