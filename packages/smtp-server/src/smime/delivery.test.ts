/**
 * 12.8: what the delivery stores in Message.smimeMeta — encrypted mail and
 * signatures for user and shared mailboxes, also after transport rules; the old "true" settings (signing,
 * encryption, decryption on the server) change nothing.
 * Run: node --import tsx --import ../storage/src/test-support/realtime-off.ts --test src/smime/delivery.test.ts  (in packages/smtp-server)
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import forge from 'node-forge';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

type W = Record<string, unknown>;
const none = async () => null;
const messages: W[] = [];
let settings: W | null = null;
let transportRules: W[] = [];
/** the certificate of this server with a fingerprint */
let own: (fingerprint: string) => W | null = () => null;
beforeEach(() => { messages.length = 0; settings = null; transportRules = []; own = () => null; });
const quota = { active: true, quotaBytes: null, usedBytes: 0n, quotaWarningBytes: null, quotaProhibitSendBytes: null };
const mailbox = { id: 'mb1', folders: [{ id: 'f-in', name: 'INBOX' }] };
const user = { ...quota, id: 'u1', email: 'bob@corp.test', mailbox };
const shared = { ...quota, id: 's1', email: 'team@corp.test', mailbox };

const prisma: W = {
  $on: () => undefined,
  $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
  user: { findFirst: async ({ where }: { where: W }) => (where['email'] === user.email ? user : null), findUnique: async () => user, update: async () => ({}) },
  sharedMailbox: { findFirst: async ({ where }: { where: W }) => (where['email'] === shared.email ? shared : null), findUnique: async () => shared, update: async () => ({}) },
  mailFlowPolicy: { findUnique: none },
  serverSettings: { findUnique: async () => ({ quotaWarningPercent: 80, quotaProhibitSendPercent: 90, publicHostname: 'mail.corp.test' }) },
  mailbox: { update: async () => ({ uidNext: 2, highestModSeq: 1n }), updateMany: async () => ({ count: 0 }) },
  message: {
    aggregate: async () => ({ _sum: { rawSize: 0 }, _max: { modSeq: null, uid: null } }),
    findFirst: none, findMany: async () => [],
    create: async ({ data }: { data: W }) => { const row = { ...data, id: `msg-${messages.length + 1}` }; messages.push(row); return row; },
  },
  folder: { update: async () => ({}) },
  attachment: { create: async ({ data }: { data: W }) => data },
  smimeSettings: { findUnique: async () => settings },
  smimeKey: { findUnique: async ({ where }: { where: { fingerprint: string } }) => own(where.fingerprint) },
  sharedMailboxPerm: { findMany: async () => [] },
  transportRule: { findMany: async () => transportRules },
  mailRule: { findMany: async () => [] },
  blacklist: { findFirst: none },
  userSettings: { findUnique: none },
  systemLog: { create: async () => ({}) },
};
(globalThis as unknown as { __prisma: unknown }).__prisma = prisma;
const objects = new Map<string, Buffer>();
(globalThis as unknown as { __objectStore: unknown }).__objectStore = {
  driver: 'memory', location: 'memory',
  exists: async (k: string) => objects.has(k),
  get: async (k: string) => objects.get(k) ?? Buffer.alloc(0),
  put: async (k: string, b: Buffer) => { objects.set(k, Buffer.from(b)); },
};

// no Redis: the new-mail notification goes nowhere
const redis = (await import('@coremail/core')).getRedisClient();
redis.disconnect();
redis.publish = (async () => 0) as unknown as typeof redis.publish;

const { storeInboundMessage } = await import('../handlers/message.js');
const { SMIME_VERDICT_VERSION } = await import('./verify.js');
const { newKeys, makeCert, signCms, signedMail, wrap, PART } = await import('./test-signed-mail.js');

const mail = (contentType: string, body: string): Buffer => Buffer.from([
  'From: Alice <alice@ext.test>', 'To: bob@corp.test', 'Subject: s', 'Message-ID: <s1@ext.test>', 'MIME-Version: 1.0',
  `Content-Type: ${contentType}`, 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="smime.p7m"', '', body, '',
].join('\r\n'));

const keys = newKeys();
const cert = makeCert('CEO', 'ceo@victim.example', keys.publicKey, keys.privateKey);

function enveloped(): string {
  const p7 = forge.pkcs7.createEnvelopedData();
  p7.addRecipient(cert);
  p7.content = forge.util.createBuffer('Content-Type: text/plain\r\n\r\nsecret');
  p7.encrypt();
  return wrap(forge.util.encode64(forge.asn1.toDer(p7.toAsn1()).getBytes()));
}
// head of an authEnvelopedData object written by OpenSSL
const AUTH_ENVELOPED = Buffer.from('308201bc060b2a864886f70d0109100117a08201ab308201a702010031820140', 'hex').toString('base64');

async function deliver(raw: Buffer, rcptTo: string): Promise<{ row: W; meta: W | null }> {
  assert.equal(await storeInboundMessage(raw, { fromAddr: 'alice@ext.test', rcptTo, toJunk: false }), 'stored');
  const row = messages.at(-1)!;
  return { row, meta: row['smimeMeta'] ? JSON.parse(String(row['smimeMeta'])) as W : null };
}
/** An encrypted mail keeps its arrival time for the signature inside. */
function isEncrypted(meta: W | null, what?: string): void {
  const { checkedAt, ...rest } = meta!;
  assert.deepEqual(rest, ENCRYPTED, what);
  assert.ok(Date.now() - Date.parse(String(checkedAt)) < 60_000);
}

const ENCRYPTED = { v: SMIME_VERDICT_VERSION, encrypted: true, signed: false, status: null, reason: null };

test('encrypted mail is recorded for user and shared mailboxes, with and without the smime-type parameter', async () => {
  for (const rcpt of ['bob@corp.test', 'team@corp.test']) {
    isEncrypted((await deliver(mail('application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"', enveloped()), rcpt)).meta, rcpt);
    isEncrypted((await deliver(mail('application/x-pkcs7-mime; name="smime.p7m"', enveloped()), rcpt)).meta, rcpt);
    isEncrypted((await deliver(mail('application/pkcs7-mime; smime-type=authEnveloped-data; name="smime.p7m"', AUTH_ENVELOPED), rcpt)).meta, rcpt);
    isEncrypted((await deliver(mail('application/pkcs7-mime; smime-type=authEnveloped-data; name="smime.p7m"', 'AAAA'), rcpt)).meta, 'unknown bytes: the declared type');
    assert.equal((await deliver(Buffer.from('From: alice@ext.test\r\nSubject: s\r\n\r\nhi\r\n'), rcpt)).meta, null, 'ordinary mail');
  }
});

test('an opaque signed mail is signed, not encrypted, and checked — also in a shared mailbox', async () => {
  const raw = mail('application/pkcs7-mime; smime-type=signed-data; name="smime.p7m"', signCms(PART, cert, keys.privateKey, { embedded: true }));
  for (const rcpt of ['bob@corp.test', 'team@corp.test']) {
    const { meta } = await deliver(raw, rcpt);
    assert.deepEqual([meta!['encrypted'], meta!['signed'], meta!['status'], meta!['reason']], [false, true, 'valid-untrusted', 'untrusted-issuer'], rcpt);
  }
  settings = { verifyIncoming: false };
  const { skippedAt, ...off } = (await deliver(raw, 'bob@corp.test')).meta!;
  assert.deepEqual(off, { ...ENCRYPTED, encrypted: false, signed: true }, 'check switched off: still a signed mail');
  assert.ok(Date.now() - Date.parse(String(skippedAt)) < 60_000, 'marked for a later check');
  assert.equal((await deliver(raw, 'team@corp.test')).meta!['reason'], 'untrusted-issuer', 'a user setting does not reach the shared mailbox');
});

test('a certificate of this server confirms the sender; when they cannot be read the check is made up for later', async () => {
  const raw = signedMail(signCms(PART, cert, keys.privateKey));
  let active = true;
  own = (fingerprint) => (fingerprint === new X509Certificate(forge.pki.certificateToPem(cert)).fingerprint256.replaceAll(':', '').toLowerCase()
    ? { addresses: ['ceo@victim.example'], revokedAt: null, notAfter: new Date(Date.now() + 86_400_000), inactive: [], user: { displayName: 'Carla Example', active, deactivatedAt: null }, shared: null } : null);
  const { meta } = await deliver(raw, 'bob@corp.test');
  assert.deepEqual([meta!['status'], meta!['signerName']], ['trusted', 'Carla Example']);
  active = false;
  const meanwhile = (await deliver(raw, 'bob@corp.test')).meta!;
  assert.deepEqual([meanwhile['status'], meanwhile['reason']], ['valid-untrusted', 'revoked'], 'signed with an exported key while the mailbox is deactivated');
  own = () => { throw new Error('no database'); };
  const later = (await deliver(raw, 'bob@corp.test')).meta!;
  assert.deepEqual([later['signed'], later['status'], later['reason'], typeof later['skippedAt']], [true, null, null, 'string']);
});

test('old settings with everything on: the mail arrives as received', async () => {
  settings = { autoSign: true, autoEncrypt: true, decryptIncoming: true, verifyIncoming: true };
  const raw = mail('application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"', enveloped());
  const { row, meta } = await deliver(raw, 'bob@corp.test');
  isEncrypted(meta);
  assert.equal(objects.get(String(row['storagePath']))!.toString(), `Return-Path: <alice@ext.test>\r\n${raw.toString()}`);
});

test('transport rules never change the body of signed or encrypted mail; the verdict is about the stored octets', async () => {
  const signed = signedMail(signCms(PART, cert, keys.privateKey));
  const encrypted = mail('application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"', enveloped());
  const opaque = mail('application/pkcs7-mime; smime-type=signed-data; name="smime.p7m"', signCms(PART, cert, keys.privateKey, { embedded: true }));
  const bodyOf = (b: Buffer) => b.subarray(b.indexOf('\r\n\r\n')).toString('latin1');
  const actions = [
    { type: 'addHeader', value: 'X-Rule: yes' }, { type: 'removeHeader', value: 'Message-ID' }, { type: 'setSubjectPrefix', value: '[EXT] ' },
    { type: 'setSubjectSuffix', value: ' [ü]' }, { type: 'addDisclaimer', value: '<p>external</p>' }, { type: 'quarantine', value: '' },
  ];
  const verdicts: unknown[] = [];
  for (const list of [...actions.map((a) => [a]), actions.filter((a) => a.type !== 'quarantine')]) {
    transportRules = [{ id: 'r1', name: 'r', conditions: [], actions: list, priority: 0, enabled: true }];
    for (const raw of [signed, encrypted, opaque]) {
      messages.length = 0;
      await storeInboundMessage(raw, { fromAddr: 'alice@ext.test', rcptTo: 'bob@corp.test', toJunk: false });
      const row = messages[0];
      if (!row) continue; // quarantined: no message in the mailbox
      assert.equal(bodyOf(objects.get(String(row['storagePath']))!), bodyOf(raw), list.map((a) => a.type).join());
      const meta = JSON.parse(String(row['smimeMeta'])) as W;
      if (raw === signed) verdicts.push([meta['status'], meta['reason'], meta['fromMatches']]);
    }
  }
  assert.ok(verdicts.length >= 6);
  for (const v of verdicts) assert.deepEqual(v, ['valid-untrusted', 'untrusted-issuer', true]);
  // a rule that rewrites the sender: checked is what is stored and shown, not what arrived
  transportRules = [{ id: 'r1', name: 'r', conditions: [], actions: [{ type: 'removeHeader', value: 'From' }, { type: 'addHeader', value: 'From: boss@corp.test' }], priority: 0, enabled: true }];
  const { row, meta } = await deliver(signed, 'bob@corp.test');
  assert.deepEqual([row['fromAddr'], meta!['reason'], meta!['fromMatches']], ['boss@corp.test', 'untrusted-issuer', false]);
});
