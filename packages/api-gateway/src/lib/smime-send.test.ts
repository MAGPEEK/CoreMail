/**
 * 12.8: choice, defaults and refusals of a protected send (lib/smime-send.ts).
 * Run: node --import tsx --test --test-force-exit src/lib/smime-send.test.ts
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';
import { addKey, hideFromAddressList, resetSmime, smimeModels } from '../test-support/smime-tables.js';
import { testCertificate } from '@coremail/storage/smime/testing/smime-cert';

setTestEnv();
type Row = Record<string, unknown>;
let settings: Row | null = null;
let quoted: Row[] = [];
let recipientsPerHour = 1000;
installFakePrisma({
  ...smimeModels,
  domain: { findMany: () => [{ name: 'x.test' }, { name: 'two.test' }] },
  smimeSettings: { findUnique: () => settings },
  message: { findMany: (a) => {
    const w = (a as { where: Row }).where;
    const ids: unknown[] = w['id'] ? [w['id']] : (w['messageId'] as { in: string[] }).in;
    return quoted.filter((m) => ids.includes(m['id']) || ids.includes(m['messageId'])).filter((m) => !w['folder'] || m['mine']);
  } },
  folder: { findFirst: () => null, findUnique: () => null },
  serverSettings: { findUnique: () => ({ sendRateRecipientsPerHour: recipientsPerHour }) },
});
const s = await import('@coremail/storage');
const { countLookups, planSmimeSend, applySmimePlan, recipientStates, hasOwnCertificate } = await import('./smime-send.js');

const ME = { kind: 'user', id: 'alice' } as const;
const TEAM = { kind: 'shared', id: 'team' } as const;
const outside = testCertificate({ cn: 'Paul', addresses: ['paul@ext.test'] });
const input = (o: Partial<Parameters<typeof planSmimeSend>[0]> = {}): Parameters<typeof planSmimeSend>[0] => ({
  requested: undefined, confirmPlain: false, userId: 'alice', from: 'alice@x.test', fromOwner: ME, to: ['bob@x.test'], cc: [], bcc: [],
  inReplyTo: undefined, forwardOf: undefined, ...o,
});
/** mode, or the code of the refusal */
const outcome = async (o: Parameters<typeof input>[0] = {}) => { const r = await planSmimeSend(input(o)); return r.ok ? r.plan.mode : r.body.code; };
const acceptPaul = async (over: object = {}) => {
  const [c] = s.candidatesFromFile(outside.certDer);
  await s.saveContactCertificate('alice', 'paul@ext.test', { ...c!, ...over }, 'ACCEPTED');
};

beforeEach(async () => {
  await resetSmime();
  settings = null;
  quoted = [];
  await addKey(ME, 'alice@x.test');
  await addKey({ kind: 'user', id: 'bob' }, 'bob@x.test');
});

test('without a choice: the signing default, user before installation; inside means every recipient', async () => {
  assert.equal(await outcome(), 'sign', 'the default of the installation is "internal"');
  assert.equal(await outcome({ to: ['nobody@two.test'] }), 'sign', 'a hosted domain, with or without a mailbox');
  assert.equal(await outcome({ cc: ['paul@ext.test'] }), 'none');
  assert.equal(await outcome({ bcc: ['paul@ext.test'] }), 'none');
  assert.equal(await outcome({ bcc: ['bob@x.test'] }), 'sign');
  await smimeModels.smimeOrg['create']!({ data: { id: 'singleton', signDefault: 'off', caCertPem: null } });
  assert.equal(await outcome(), 'none');
  settings = { sign: 'all', autoEncrypt: false };
  assert.equal(await outcome({ to: ['paul@ext.test'] }), 'sign');
  settings = { sign: 'off', autoEncrypt: false };
  assert.equal(await outcome(), 'none');
});

test('encrypt automatically: only when everybody has a certificate; otherwise the signing default, quietly', async () => {
  settings = { sign: 'all', autoEncrypt: true };
  assert.equal(await outcome(), 'encrypt');
  assert.equal(await outcome({ to: ['bob@x.test', 'paul@ext.test'] }), 'sign');
  assert.equal(await outcome({ bcc: ['bob@x.test'] }), 'sign');
  await acceptPaul();
  assert.equal(await outcome({ to: ['bob@x.test', 'paul@ext.test'] }), 'encrypt');
});

test('an unmet default sends without protection, an explicit choice is refused', async () => {
  const cases = [
    ['SMIME_NO_OWN_CERT', () => smimeModels.smimeKey['deleteMany']!({ where: { userId: 'alice' } })],
    ['SMIME_KEYS_UNREADABLE', async () => { await addKey(ME, 'alice@x.test'); await smimeModels.smimeKey['updateMany']!({ where: { userId: 'alice' }, data: { keyEnc: 'x' } }); }],
  ] as const;
  for (const [code, given] of cases) {
    await given();
    assert.equal(await outcome(), 'none');
    settings = { sign: 'all', autoEncrypt: true };
    assert.equal(await outcome(), 'none');
    settings = null;
    assert.equal(await outcome({ requested: 'sign' }), code);
    assert.equal(await outcome({ requested: 'encrypt' }), code);
    assert.equal(await outcome({ requested: 'none' }), 'none');
  }
});

test('encryption asked for: Bcc and missing certificates are refused', async () => {
  assert.equal(await outcome({ requested: 'encrypt', bcc: ['bob@x.test'] }), 'SMIME_BCC');
  assert.equal(await outcome({ requested: 'sign', bcc: ['bob@x.test'] }), 'sign');
  assert.deepEqual(await planSmimeSend(input({ requested: 'encrypt', cc: ['Paul@ext.test', 'carol@x.test'] })),
    { ok: false, status: 409, body: { error: 'Some recipients have no certificate', code: 'SMIME_RECIPIENT_CERT_MISSING', missing: ['paul@ext.test', 'carol@x.test'] } });
  await acceptPaul();
  assert.equal(await outcome({ requested: 'encrypt', to: ['PAUL@ext.test'] }), 'encrypt');
  await smimeModels.smimeContactCert['updateMany']!({ where: {}, data: { notAfter: new Date(0) } });
  assert.equal(await outcome({ requested: 'encrypt', to: ['paul@ext.test'] }), 'SMIME_RECIPIENT_CERT_MISSING', 'expired');
});

test('reply and forward of encrypted mail: encrypted, or the user says so', async () => {
  const mail = (id: string, encrypted: boolean, extra: Row = {}): Row => ({
    id, messageId: `<${id}@ext.test>`, folderId: 'f', mine: true, bodyText: '', bodyHtml: '', attachments: [],
    smimeMeta: JSON.stringify({ v: s.SMIME_VERDICT_VERSION, encrypted, signed: false }), ...extra,
  });
  quoted = [mail('enc', true), mail('plain', false), mail('foreign', true, { mine: false })];
  settings = { sign: 'off', autoEncrypt: false };
  for (const ref of [{ inReplyTo: 'enc' }, { inReplyTo: '<enc@ext.test>' }, { inReplyTo: 'enc@ext.test' }, { forwardOf: 'enc' }, { inReplyTo: 'plain', forwardOf: 'enc' }]) {
    assert.equal(await outcome(ref), 'encrypt', JSON.stringify(ref));
    assert.equal(await outcome({ ...ref, requested: 'none' }), 'SMIME_REPLY_PLAIN');
    assert.equal(await outcome({ ...ref, requested: 'sign' }), 'SMIME_REPLY_PLAIN');
    assert.equal(await outcome({ ...ref, requested: 'sign', confirmPlain: true }), 'sign');
    assert.equal(await outcome({ ...ref, confirmPlain: true }), 'none');
    assert.equal(await outcome({ ...ref, to: ['paul@ext.test'] }), 'SMIME_RECIPIENT_CERT_MISSING', 'never quietly lowered');
    assert.equal(await outcome({ ...ref, bcc: ['bob@x.test'] }), 'SMIME_BCC');
  }
  for (const ref of [{ inReplyTo: 'plain' }, { inReplyTo: 'gone' }, { inReplyTo: '@' }, { inReplyTo: 'foreign' }, { forwardOf: ' ' }]) {
    assert.equal(await outcome(ref), 'none', JSON.stringify(ref));
  }
});

test('a mailbox hidden from the address list looks like an unknown address until the mail goes out', async () => {
  await hideFromAddressList('bob');
  const state = async (user: string, a: string) => (await recipientStates(user, [a]))[0]!.state;
  assert.deepEqual([await state('alice', 'bob@x.test'), await state('alice', 'nobody@x.test'), await state('bob', 'bob@x.test')], ['missing', 'missing', 'organisation']);
  const missing = async (to: string[]) => { const r = await planSmimeSend(input({ requested: 'encrypt', to })); return r.ok ? r.plan.mode : r.body.missing; };
  assert.deepEqual(await missing(['bob@x.test', 'carol@x.test']), ['bob@x.test', 'carol@x.test']);
  assert.equal(await missing(['bob@x.test']), 'encrypt', 'a real mail reaches him encrypted');
});

test('lookups: as many different addresses an hour as the send limit has recipients', async () => {
  s.clearSendRateSettingsCache();
  recipientsPerHour = 5;
  try {
    const four = ['a@x.test', 'b@x.test', 'c@x.test', 'd@x.test'];
    assert.equal(await countLookups('eve', four), 0);
    assert.equal(await countLookups('eve', [...four, 'E@x.test']), 0, 'the same ones again are free');
    const wait = await countLookups('eve', ['f@x.test']);
    assert.ok(wait > 3500 && wait <= 3600);
    assert.equal(await countLookups('eve', ['e@x.test']), 0);
    assert.equal(await countLookups('mallory', four), 0, 'each user on its own');

    // a send tells the same as the lookup and counts like it, also when everybody has a certificate
    const outcomes: string[] = [];
    for (let n = 0; n < 7; n++) outcomes.push(await outcome({ userId: 'trudy', requested: 'encrypt', to: [`n${n}@x.test`] }));
    assert.deepEqual(outcomes, [...Array<string>(5).fill('SMIME_RECIPIENT_CERT_MISSING'), 'SMIME_LOOKUP_LIMIT', 'SMIME_LOOKUP_LIMIT']);
    assert.equal(await outcome({ userId: 'trudy', requested: 'encrypt' }), 'SMIME_LOOKUP_LIMIT', 'the answer does not depend on the address');
    assert.equal(await outcome({ userId: 'trudy', requested: 'sign' }), 'sign');
  } finally {
    recipientsPerHour = 1000;
    s.clearSendRateSettingsCache();
  }
});

const plan = async (o: Parameters<typeof input>[0]) => { const r = await planSmimeSend(input(o)); assert.ok(r.ok && r.plan.mode !== 'none'); return r.plan; };

test('recipients: own certificates, never exported ones in the modern form, the sender and who sends for a shared mailbox', async () => {
  await addKey(TEAM, 'team@x.test');
  await acceptPaul({ capabilities: ['2.16.840.1.101.3.4.1.46'] });
  await smimeModels.smimeKey['updateMany']!({ where: { userId: 'bob' }, data: { exportedAt: new Date() } });
  const p = await plan({ requested: 'encrypt', from: 'team@x.test', fromOwner: TEAM, to: ['bob@x.test', 'paul@ext.test', 'team@x.test'] });
  assert.deepEqual(p.signer.addresses, ['team@x.test']);
  const names = await Promise.all(p.recipients.map(async (r) => [(await s.findOwnCertificate(s.certificateFingerprint(r.certDer)))?.addresses[0] ?? 'paul', r.gcm, r.oaep]));
  assert.deepEqual(names, [['bob@x.test', false, false], ['paul', true, false], ['team@x.test', true, true], ['team@x.test', true, true], ['alice@x.test', true, true]]);
  await smimeModels.smimeKey['updateMany']!({ where: { userId: 'bob' }, data: { exportedAt: null, source: 'IMPORTED' } });
  assert.equal((await plan({ requested: 'encrypt' })).recipients[0]!.gcm, false, 'an imported key lives elsewhere too');
});

test('the shared mailbox signs with its own key, not with the one of the member', async () => {
  await addKey(TEAM, 'team@x.test', undefined, { status: 'REVOKED' });
  assert.equal(await outcome({ requested: 'sign', from: 'team@x.test', fromOwner: TEAM }), 'SMIME_NO_OWN_CERT');
  assert.equal(await hasOwnCertificate(TEAM, 'team@x.test'), false);
  assert.equal(await hasOwnCertificate(ME, 'Alice@x.test'), true);
  assert.equal(await hasOwnCertificate(ME, 'other@x.test'), false);
});

test('applySmimePlan: the finished message; the CA certificate goes with an issued one', async () => {
  const raw = Buffer.from('From: alice@x.test\r\nTo: bob@x.test\r\nSubject: s\r\nContent-Type: text/plain\r\n\r\nsecret\r\n');
  assert.equal(applySmimePlan(raw, { mode: 'none' }, new Date()), raw);

  const ca = await s.generateCaCertificate({ name: 'X', domains: ['x.test'] });
  const issued = await s.issueCertificate({ ...ca, previous: [] }, { addresses: ['alice@x.test'], displayName: 'Alice', organisation: 'X', crlUrl: 'http://x.test/crl' });
  await resetSmime();
  await smimeModels.smimeOrg['create']!({ data: { id: 'singleton', signDefault: 'off', caCertPem: `-----BEGIN CERTIFICATE-----\n${ca.certDer.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n` } });
  await addKey(ME, 'alice@x.test', issued);
  await addKey({ kind: 'user', id: 'bob' }, 'bob@x.test');
  const p = await plan({ requested: 'encrypt' });
  assert.deepEqual(p.signer.chainDer, [ca.certDer]);

  const done = applySmimePlan(raw, p, new Date());
  assert.ok(!done.includes('secret') && done.includes('Subject: s'));
  const cms = s.smimeEntity(await s.parseRawMessage(done))!.buffer;
  for (const owner of [ME, { kind: 'user', id: 'bob' } as const]) {
    const found = (await s.decryptionKey(owner, s.recipientIds(cms)))!;
    const open = s.replaceEntity(done, s.openEnveloped(cms, found.key, found.id));
    assert.equal((await s.checkSmime(open)).verdict.status, 'trusted');
    assert.equal((await s.parseRawMessage(open)).bodyText.trim(), 'secret');
  }
  assert.throws(() => applySmimePlan(raw, { ...p, recipients: [] }, new Date()), 'never in the clear instead');
});

test('recipientStates', async () => {
  await acceptPaul();
  const states = await recipientStates('alice', ['bob@x.test', 'carol@x.test', 'PAUL@ext.test', 'eve@ext.test']);
  assert.deepEqual(states, [
    { address: 'bob@x.test', state: 'organisation', internal: true }, { address: 'carol@x.test', state: 'missing', internal: true },
    { address: 'PAUL@ext.test', state: 'accepted', internal: false }, { address: 'eve@ext.test', state: 'missing', internal: false },
  ]);
  await smimeModels.smimeContactCert['updateMany']!({ where: {}, data: { trust: 'VERIFIED' } });
  assert.equal((await recipientStates('alice', ['paul@ext.test']))[0]!.state, 'verified');
  await smimeModels.smimeContactCert['updateMany']!({ where: {}, data: { notAfter: new Date(0) } });
  assert.equal((await recipientStates('alice', ['paul@ext.test']))[0]!.state, 'expired');
  assert.equal((await recipientStates('bob', ['paul@ext.test']))[0]!.state, 'missing', 'the list belongs to one user');
});
