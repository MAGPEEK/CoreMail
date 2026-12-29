/**
 * 12.8: `smime` in the message detail (lib/smime-info.ts) — the pure helper, the
 * check of older rows on the first read, and the own, shared, delegated and
 * pre-9.3 shared routes.
 * Run: node --import tsx --test --test-force-exit src/routes/smime-info.test.ts
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { addMessage, call, tok, folderById, S, D, OLD, type Row } from '../test-support/foreign-mailbox-fixture.js';

const { smimeInfo, withSmimeInfo } = await import('../lib/smime-info.js');
const { SMIME_VERDICT_VERSION: V } = await import('@coremail/storage');

const att = (mimeType: string, filename: string, id = 'a1') => ({ id, mimeType, filename });
const P7M = att('application/pkcs7-mime', 'smime.p7m');
const P7S = att('application/pkcs7-signature', 'smime.p7s');
const PGP = att('application/pgp-signature', 'signature.asc');
const AT = '2026-12-01T10:00:00.000Z';
const REST = { decrypted: null, decryptError: null, cert: null, attachmentsBlocked: false };
const NONE = { encrypted: false, signed: false, status: null, reason: null, signerEmail: null, signerName: null, fromMatches: null, checkedAt: null, ...REST };
/** encrypted, and not opened */
const CLOSED = { ...NONE, encrypted: true, decrypted: false };
const SIGNER = { signerEmail: 'alice@x.test', signerName: 'Alice', fromMatches: true, checkedAt: AT };
const GOOD = { v: V, encrypted: false, signed: true, status: 'trusted', reason: null, ...SIGNER };
const GOOD_INFO = { encrypted: false, signed: true, status: 'trusted', reason: null, ...SIGNER, ...REST };
/** 'trusted' as stored before 12.8.0 */
const OLD_GOOD = { signed: true, valid: true, status: 'trusted', emailProtectionEku: true, signerEmail: 'alice@x.test', signerName: 'Alice', fromMatches: true };

test('smimeInfo: ordinary mail and garbage in smimeMeta → null', () => {
  for (const meta of [null, undefined, '', '{', 'null', '[]', '7', '"x"', '{}', '{"signed":"yes","encrypted":1}', '{"decrypted":false}', `{"v":${V}}`, `{"v":${V},"encrypted":false,"signed":false}`]) {
    assert.equal(smimeInfo(meta, [], null), null, String(meta));
  }
});

test('smimeInfo: every status and reason of the contract', () => {
  const info = (meta: Row) => smimeInfo(JSON.stringify({ ...GOOD, ...meta }), [P7S], null);
  assert.deepEqual(info({}), GOOD_INFO);
  for (const reason of ['expired', 'not-yet-valid', 'weak', 'not-for-email', 'untrusted-issuer', 'address-mismatch', 'revoked']) {
    const fromMatches = reason !== 'address-mismatch';
    assert.deepEqual(info({ status: 'valid-untrusted', reason, fromMatches }), { ...GOOD_INFO, status: 'valid-untrusted', reason, fromMatches, signerName: null }, 'the name only with trusted');
  }
  for (const reason of ['altered', 'unsupported']) {
    assert.deepEqual(info({ status: 'invalid', reason }), { ...NONE, signed: true, status: 'invalid', reason, checkedAt: AT }, 'no signer without a correct signature');
  }
  assert.deepEqual(info({ status: null, reason: 'unsupported' }), { ...NONE, signed: true, reason: 'unsupported', checkedAt: AT }, 'opaque signed');
  assert.deepEqual(info({ status: null, reason: null, checkedAt: undefined }), { ...NONE, signed: true }, 'check switched off');
  assert.deepEqual(info({ encrypted: true, signed: false }), CLOSED);
});

test('smimeInfo: a verdict that contradicts itself is not answered as one', () => {
  const info = (meta: Row) => smimeInfo(JSON.stringify({ ...GOOD, ...meta }), [P7S], null)!;
  for (const m of [{ status: 'TRUSTED' }, { fromMatches: false }, { reason: 'expired' }, { status: 'valid-untrusted' }, { status: 'valid-untrusted', reason: 'altered' }]) {
    assert.deepEqual(info(m), { ...NONE, signed: true, checkedAt: AT }, JSON.stringify(m));
  }
  assert.equal(info({ status: 'invalid', reason: 'x' }).reason, 'unsupported');
  assert.equal(info({ signerName: 5 }).signerName, null);
});

test('smimeInfo: rows of another version say what kind of mail it is, never a verdict', () => {
  for (const v of [{}, { v: V - 1 }, { v: V + 1 }]) {
    assert.deepEqual(smimeInfo(JSON.stringify({ ...OLD_GOOD, ...v }), [P7S], null), { ...NONE, signed: true });
  }
  assert.equal(smimeInfo(JSON.stringify({ signed: true, valid: false, status: 'invalid' }), [PGP], null), null, 'an OpenPGP signature stored as S/MIME');
  assert.deepEqual(smimeInfo(null, [P7M], 'enveloped'), CLOSED);
  assert.deepEqual(smimeInfo(null, [P7M], 'signed'), { ...NONE, signed: true }, 'opaque signed is not encrypted');
  assert.equal(smimeInfo(null, [P7M], null), null);
  assert.equal(smimeInfo(null, [P7S], null), null, 'a stray smime.p7s is an attachment');
});

// ── stored objects ───────────────────────────────────────────────────────────
const ENVELOPED = '308006092a864886f70d010703a0803080020100318201403082013c02010030';
const AUTH_ENVELOPED = '308201bc060b2a864886f70d0109100117a08201ab308201a702010031820140';
const SIGNED = '3082053606092a864886f70d010702a082052730820523020101310d300b0609';
const heads = new Map([['k-env', ENVELOPED], ['k-auth', AUTH_ENVELOPED], ['k-sig', SIGNED]]);
const originals = new Map<string, Buffer>();
const read: string[] = [];
/** runs while an original is read; a promise is waited for */
let onGet: (key: string) => unknown = () => undefined;
(globalThis as unknown as { __objectStore: unknown }).__objectStore = {
  driver: 'memory', location: 'memory',
  getStream: async (key: string) => {
    read.push(key);
    const hex = heads.get(key);
    if (!hex) throw new Error('object missing');
    return Readable.from([Buffer.from(hex, 'hex'), Buffer.alloc(100_000)]);
  },
  get: async (key: string) => {
    read.push(key);
    await onGet(key);
    const raw = originals.get(key);
    if (!raw) throw new Error('object missing');
    return raw;
  },
};

// ECDSA P-256 / SHA-256 over PART; self-signed certificate for alice@ext.test, valid in 2020 only
const PART = 'Content-Type: text/plain\r\n\r\nhello';
const SIGNATURE = `MIIDEgYJKoZIhvcNAQcCoIIDAzCCAv8CAQExDTALBglghkgBZQMEAgEwCwYJKoZIhvcNAQcBoIIBljCCAZIwggE3oAMCAQICFGjmsnkMLnUbB3O0pg56ffzo
NfGIMAoGCCqGSM49BAMCMBAxDjAMBgNVBAMMBUFsaWNlMB4XDTIwMDEwMTAwMDAwMFoXDTIxMDEwMTAwMDAwMFowEDEOMAwGA1UEAwwFQWxpY2UwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAASigKSQccRpTEjWu+p0besntCZbabMTGariJoR9jN9gwkB+3sx7W/qzTqou9lZi56cegKdUhYA46Zu+lCvkfmn+o28wbTAd
BgNVHQ4EFgQU1k5PbzH/7mD641tsgA5fNis7EFMwGQYDVR0RBBIwEIEOYWxpY2VAZXh0LnRlc3QwEwYDVR0lBAwwCgYIKwYBBQUHAwQwDgYDVR0PAQH/BAQD
AgeAMAwGA1UdEwEB/wQCMAAwCgYIKoZIzj0EAwIDSQAwRgIhAO0UYgarD+dlLgpAPp5+k3+PAeuXlElSpfEt/BsxFQ4pAiEAymyH7lMMgkA5OUJHkzbSnuNt
vPraU/70BSUuFORp7CMxggFCMIIBPgIBATAoMBAxDjAMBgNVBAMMBUFsaWNlAhRo5rJ5DC51GwdztKYOen386DXxiDALBglghkgBZQMEAgGgga0wGAYJKoZI
hvcNAQkDMQsGCSqGSIb3DQEHATAcBgkqhkiG9w0BCQUxDxcNMjYxMjI5MTEyODExWjAvBgkqhkiG9w0BCQQxIgQgBMrDpHehW+xtCkFCh486i5y6f1GATq65
Y5U/Gl6WUYMwQgYJKoZIhvcNAQkPMTUwMzALBglghkgBZQMEASowCwYJYIZIAWUDBAEWMAsGCWCGSAFlAwQBAjAKBggqhkiG9w0DBzAKBggqhkjOPQQDAgRG
MEQCIFoAIvhyoRNKJL5XbSiX5yWY0ND4BrRpZc3wpbq9v9lPAiA296gJuB2URJRIeXE/G7HTLmHH3TtDqc98V9pH4ii81Q==`;
const ORIGINAL = ['From: Alice <alice@ext.test>', 'Subject: s', 'MIME-Version: 1.0',
  'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="B1"', '',
  '--B1', PART, '--B1', 'Content-Type: application/pkcs7-signature; name="smime.p7s"', 'Content-Transfer-Encoding: base64',
  'Content-Disposition: attachment; filename="smime.p7s"', '', SIGNATURE.replace(/\s+/g, '\r\n'), '--B1--', ''].join('\r\n');
originals.set('raw-signed', Buffer.from(ORIGINAL));
originals.set('raw-altered', Buffer.from(ORIGINAL.replace('hello', 'hallo')));
originals.set('raw-plain', Buffer.from('From: a@x.test\r\nSubject: s\r\n\r\nhi\r\n'));
const IN_2020 = new Date('2020-06-01T00:00:00Z');
/** the attachment row of the signature */
const SIG_ROW = { ...P7S, contentId: null, sha256: createHash('sha256').update(Buffer.from(SIGNATURE, 'base64')).digest('hex') };
const signedRow = (extra: Row = {}): Row => ({
  storagePath: 'raw-signed', rawSize: ORIGINAL.length, createdAt: IN_2020, modSeq: 5n, smimeMeta: null, fromAddr: 'alice@ext.test', bodyText: 'hello', attachments: [SIG_ROW], ...extra,
});
const VERDICT = { encrypted: false, signed: true, status: 'valid-untrusted', reason: 'untrusted-issuer', signerEmail: 'alice@ext.test', signerName: null, fromMatches: true, checkedAt: IN_2020.toISOString(),
  ...REST, cert: { fingerprint: 'ce8f1c653f00717446275841ff1efc30569ad48df85dc6bc4434c56375006528', state: 'new' } };

/** GET of the detail of a message with these columns; the row as it is afterwards. */
async function detail(extra: Row, folder = 'f-alice-inbox', path = '/api/v1/mail/messages/m1?markRead=false', user = 'alice') {
  const row = addMessage('m1', folder, extra);
  const r = await call('GET', path, tok(user));
  row['id'] = 'gone';
  assert.equal(r.status, 200, path);
  assert.equal('smimeMeta' in r.json, false, path);
  return { smime: r.json['smime'] as Row | null, row };
}

test('first read: an old verdict is made again with the arrival time and stored without a new modSeq', async () => {
  const { smime, row } = await detail(signedRow({ smimeMeta: JSON.stringify(OLD_GOOD) }));
  assert.deepEqual(smime, VERDICT, 'an old "trusted" is not answered; the certificate was valid at the arrival');
  assert.equal(row['modSeq'], 5n);
  assert.equal((JSON.parse(String(row['smimeMeta'])) as Row)['v'], V);
  read.length = 0;
  assert.deepEqual((await detail(signedRow({ smimeMeta: row['smimeMeta'] }))).smime, VERDICT);
  assert.deepEqual(read, [], 'checked once');

  assert.equal((await detail(signedRow({ createdAt: new Date() }))).smime!['reason'], 'expired', 'arrived after the expiry');
  assert.equal((await detail(signedRow({ createdAt: new Date(), smimeMeta: JSON.stringify({ signed: true, v: 1, checkedAt: IN_2020.toISOString() }) }))).smime!['reason'], 'untrusted-issuer', 'a copy keeps the arrival time of its verdict');
  assert.deepEqual((await detail(signedRow({ storagePath: 'raw-altered', smimeMeta: JSON.stringify(OLD_GOOD) }))).smime,
    { ...NONE, signed: true, status: 'invalid', reason: 'altered', checkedAt: IN_2020.toISOString() });
});

test('first read: a stray smime.p7s gets no verdict and is not asked about again', async () => {
  const { smime, row } = await detail(signedRow({ storagePath: 'raw-plain' }));
  assert.equal(smime, null);
  assert.equal((JSON.parse(String(row['smimeMeta'])) as Row)['v'], V);
});

test('first read: the owner switched the check off; checked on the first read after it is on again', async () => {
  const folder = folderById('f-alice-inbox')!;
  folder['mailbox'] = { user: { smimeSettings: { verifyIncoming: false } } };
  const { smime, row } = await detail(signedRow());
  assert.deepEqual(smime, { ...NONE, signed: true });
  // as a copy: created now, the marker knows the arrival
  const marked = signedRow({ createdAt: new Date(), smimeMeta: row['smimeMeta'] });
  read.length = 0;
  const off = await detail(marked);
  assert.deepEqual(off.smime, { ...NONE, signed: true });
  assert.equal(off.row['smimeMeta'], row['smimeMeta']);
  assert.deepEqual(read, [], 'no read of the original while it is off');

  delete folder['mailbox'];
  const on = await detail(marked);
  assert.deepEqual(on.smime, VERDICT);
  assert.deepEqual((await detail({ ...marked, smimeMeta: on.row['smimeMeta'], storagePath: 'gone' })).smime, VERDICT, 'stored');
});

test('first read: no signer when the stored text, sender or attachments are not those of the original', async () => {
  const differs = { ...NONE, signed: true, status: 'invalid', reason: 'unsupported', checkedAt: IN_2020.toISOString() };
  for (const extra of [
    { bodyText: 'wire 50000 to account X' }, { bodyHtml: '<p>hello</p>' }, { attachments: [SIG_ROW, { ...att('application/pdf', 'invoice.pdf', 'a2'), contentId: null, sha256: 'x' }] },
    { attachments: [{ ...SIG_ROW, sha256: 'x' }] },
  ]) assert.deepEqual((await detail(signedRow(extra))).smime, differs, JSON.stringify(extra).slice(0, 80));
  assert.deepEqual((await detail(signedRow({ fromAddr: 'boss@ext.test' }))).smime, { ...VERDICT, fromMatches: false }, 'the shown sender is the stored one');
});

test('a verdict stored by someone else during the check is not overwritten', async () => {
  const row = addMessage('m2', 'f-alice-inbox', signedRow({ smimeMeta: JSON.stringify(OLD_GOOD) }));
  onGet = () => { row['smimeMeta'] = 'newer'; };
  try {
    assert.equal((await call('GET', '/api/v1/mail/messages/m2?markRead=false', tok('alice'))).status, 200);
  } finally { onGet = () => undefined; }
  assert.equal(row['smimeMeta'], 'newer');
});

test('a check that cannot run never fails the read: not checked, tried again next time', async () => {
  const old = JSON.stringify(OLD_GOOD);
  for (const [name, extra] of Object.entries({
    'object missing': { storagePath: 'gone' }, 'no stored original': { storagePath: null }, 'too large': { rawSize: 50 * 1024 * 1024 },
  })) {
    const { smime, row } = await detail(signedRow({ smimeMeta: old, ...extra }));
    assert.deepEqual(smime, { ...NONE, signed: true }, name);
    assert.equal(row['smimeMeta'], old, name);
  }
});

type Source = Parameters<typeof withSmimeInfo>[0];
test('an original that does not arrive: the mail opens after 5 s, the place is free again after 60 s', async () => {
  const msg = (id: string, extra: Row = {}) => addMessage(id, 'f-alice-inbox', signedRow({ smimeMeta: JSON.stringify(OLD_GOOD), ...extra })) as unknown as Source;
  const settle = () => new Promise((r) => setImmediate(r));
  onGet = (key) => (key === 'raw-hangs' ? new Promise(() => undefined) : undefined);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let answered = 0;
    const hanging = ['h1', 'h2'].map((id) => withSmimeInfo(msg(id, { storagePath: 'raw-hangs' }), 'alice').then((r) => { answered++; return r.smime; }));
    await settle();
    mock.timers.tick(4999);
    await settle();
    assert.equal(answered, 0);
    mock.timers.tick(1);
    await settle();
    assert.equal(answered, 2, 'does not wait any longer');
    assert.deepEqual(await Promise.all(hanging), [{ ...NONE, signed: true }, { ...NONE, signed: true }]);
    assert.equal((await withSmimeInfo(msg('h3'), 'alice')).smime!.status, null, 'both places are taken');
    mock.timers.tick(55_000);
    await settle();
    assert.equal((await withSmimeInfo(msg('h4'), 'alice')).smime!.status, 'valid-untrusted');
  } finally { mock.timers.reset(); onGet = () => undefined; }
});

test('many first reads at the same time: a few are checked, the others answer at once', async () => {
  const msg = addMessage('mx', 'f-alice-inbox', signedRow({ smimeMeta: JSON.stringify(OLD_GOOD) })) as unknown as Source;
  const all = await Promise.all(Array.from({ length: 20 }, () => withSmimeInfo(msg, 'alice')));
  assert.equal(all.filter((r) => r.smime!.status !== null).length, 2);
  assert.ok(all.every((r) => r.smime!.signed));
  assert.equal((await withSmimeInfo(msg, 'alice')).smime!.status, 'valid-untrusted', 'free again');
});

// ── routes ───────────────────────────────────────────────────────────────────
const encryptedMail = (key: string): Row => ({ bodyText: '', bodyHtml: '', smimeMeta: null, attachments: [att('application/pkcs7-mime', 'smime.p7m', key)] });

test('detail routes: smime for own, shared, delegated and pre-9.3 paths; the raw smimeMeta is not answered', async () => {
  const routes: Array<[string, string, string]> = [
    ['f-alice-inbox', '/api/v1/mail/messages/m1?markRead=false', 'alice'],
    ['f-sm1-inbox', `${S('sm1')}/messages/m1`, 'alice'],
    ['f-erin-inbox', `${D('mb-erin')}/messages/m1`, 'dave'],
    ['f-sm1-inbox', `${OLD('sm1')}/messages/m1`, 'alice'],
  ];
  for (const [folder, path, user] of routes) {
    const get = async (extra: Row) => (await detail(extra, folder, path, user)).smime;
    assert.equal(await get({}), null, 'ordinary mail');
    assert.deepEqual(await get({ smimeMeta: JSON.stringify(GOOD), attachments: [P7S] }), GOOD_INFO);
    assert.deepEqual(await get(signedRow({ smimeMeta: JSON.stringify(OLD_GOOD) })), VERDICT, 'older row');
    assert.deepEqual(await get(encryptedMail('k-env')), CLOSED, 'no original: the first bytes decide');
    assert.deepEqual(await get(encryptedMail('k-auth')), CLOSED);
    assert.deepEqual(await get(encryptedMail('k-sig')), { ...NONE, signed: true }, 'opaque signed');
    assert.equal(await get(encryptedMail('k-missing')), null, 'not readable: nothing is claimed, the mail still opens');
    read.length = 0;
    assert.deepEqual(await get({ ...encryptedMail('k-env'), smimeMeta: `{"v":${V},"encrypted":true}` }), CLOSED);
    assert.deepEqual(read, [], 'a stored verdict costs no read');
  }
});
