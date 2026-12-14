/**
 * DKIM key resolution in the outbound worker (10.10.7: always from the database,
 * header-From domain first, encrypted keys).
 * Run: node --import tsx --test src/outbound/dkim.test.ts  (in packages/smtp-server)
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';

interface Row { name: string; dkimSelector: string; dkimPrivateKey: string }
let domains: Row[] = [];
let lookups: string[] = [];
(globalThis as unknown as { __prisma: unknown }).__prisma = {
  $on: () => undefined,
  domain: {
    findUnique: async ({ where }: { where: { name: string } }) => {
      lookups.push(where.name);
      return domains.find((d) => d.name === where.name) ?? null;
    },
  },
};

const { pickDkim, resolveJobDkim, senderDomain, dkimCandidateDomains } = await import('./dkim.js');
const { encryptPrivateKey } = await import('@coremail/storage');

const KEY = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n';
const mail = (from: string) => Buffer.from(`From: ${from}\r\nTo: x@ext.test\r\nSubject: s\r\n\r\nbody\r\n`);

beforeEach(() => { domains = []; lookups = []; });

test('senderDomain lower-cases and handles null sender / malformed', () => {
  assert.equal(senderDomain('Alice@Example.COM'), 'example.com');
  assert.equal(senderDomain(''), '');
  assert.equal(senderDomain('no-at-sign'), '');
  assert.equal(senderDomain('<bob@firma.de>'), 'firma.de');
});

test('pickDkim decrypts the stored key, accepts legacy plain PEM, ignores empty and unreadable keys', () => {
  assert.deepEqual(pickDkim({ name: 'a.test', dkimSelector: 'coremail', dkimPrivateKey: encryptPrivateKey(KEY) }),
    { dkimDomain: 'a.test', dkimSelector: 'coremail', dkimPrivateKey: KEY });
  assert.deepEqual(pickDkim({ name: 'a.test', dkimSelector: 'coremail', dkimPrivateKey: KEY }),
    { dkimDomain: 'a.test', dkimSelector: 'coremail', dkimPrivateKey: KEY });
  assert.deepEqual(pickDkim({ name: 'a.test', dkimSelector: 'coremail', dkimPrivateKey: '  ' }), {});
  assert.deepEqual(pickDkim({ name: 'a.test', dkimSelector: 'coremail', dkimPrivateKey: 'enc:v1:a:b:c' }), {});
  assert.deepEqual(pickDkim(null), {});
});

test('resolveJobDkim signs with the header-From domain (send as a shared mailbox of another domain)', async () => {
  domains = [
    { name: 'firma.de', dkimSelector: 'default', dkimPrivateKey: encryptPrivateKey(KEY) },
    { name: 'shared.test', dkimSelector: 'coremail-202612', dkimPrivateKey: encryptPrivateKey(KEY) },
  ];
  const dkim = await resolveJobDkim({ from: 'Info@Shared.test' }, mail('Info <info@shared.test>'));
  assert.deepEqual(dkim, { dkimDomain: 'shared.test', dkimSelector: 'coremail-202612', dkimPrivateKey: KEY });
  // null envelope sender (read receipt / auto-reply): the header From still signs
  assert.equal((await resolveJobDkim({ from: '' }, mail('u@firma.de'))).dkimDomain, 'firma.de');
});

test('resolveJobDkim falls back to the envelope-from domain; external and null senders stay unsigned', async () => {
  domains = [{ name: 'firma.de', dkimSelector: 'default', dkimPrivateKey: KEY }];
  assert.equal((await resolveJobDkim({ from: 'u@firma.de' }, mail('someone@gmail.com'))).dkimDomain, 'firma.de');
  assert.deepEqual(await resolveJobDkim({ from: 'someone@gmail.com' }, mail('someone@gmail.com')), {});
  assert.deepEqual(await resolveJobDkim({ from: '' }, Buffer.from('Subject: x\r\n\r\n')), {});
});

test('rule forwards / redirects / quarantine releases never sign for a local domain in a foreign From', () => {
  const raw = mail('spoof@firma.de');
  assert.deepEqual(dkimCandidateDomains({ from: 'fwd@list.test', ruleForward: true }, raw), ['list.test']);
  assert.deepEqual(dkimCandidateDomains({ from: 'x@ext.test', ruleRedirect: true }, raw), ['ext.test']);
  assert.deepEqual(dkimCandidateDomains({ from: '', quarantineReleaseId: 'q1' }, raw), []);
  assert.deepEqual(dkimCandidateDomains({ from: 'u@firma.de' }, raw), ['firma.de']);
});
