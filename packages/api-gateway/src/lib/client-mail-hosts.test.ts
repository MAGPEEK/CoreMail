/**
 * 10.8.3: imap.<domain> / smtp.<domain> in the client setup data.
 * Run: node --import tsx --test --test-force-exit src/lib/client-mail-hosts.test.ts
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();
const { generateSelfSignedCert } = await import('@coremail/core');

const { clientMailHost, clientWebHost, clearClientHostCache, loginHostIn, mailboxDomain, normalizeDomain, certCoversHost, CLIENT_HOST_TTL_MS, CLIENT_HOST_ERROR_TTL_MS } =
  await import('./client-mail-hosts.js');
type Deps = Parameters<typeof clientMailHost>[4] & object;

// One certificate per name set; generateSelfSignedCert adds DNS:<host>, DNS:localhost.
const certFor = (host: string) => generateSelfSignedCert(host).certPem;
const MAIL_CERT = certFor('mail.example.org');
const IMAP_CERT = certFor('imap.example.org');
const SMTP_CERT = certFor('smtp.example.org');
const WILDCARD_CERT = certFor('*.example.org');

let zone: Record<string, string[]>;
let certs: { imap: string | null; smtp: string | null; pop3?: string | null; https?: string | null };
let clock: number;
let lookups: string[];

const deps = (): Deps => ({
  resolve4: async (name) => {
    lookups.push(name);
    const ips = zone[name];
    if (!ips) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
    return ips;
  },
  serves: async (p, host) => { const pem = certs[p]; return !!pem && certCoversHost(pem, host); },
  now: () => clock,
});

beforeEach(() => {
  clearClientHostCache();
  zone = { 'mail.example.org': ['203.0.113.10'] };
  certs = { imap: MAIL_CERT, smtp: MAIL_CERT };
  clock = 1_000_000;
  lookups = [];
});

test('mailboxDomain: assigned domain first, address domain as fallback, junk rejected', () => {
  assert.equal(mailboxDomain('Example.ORG.', 'sw@other.example'), 'example.org');
  assert.equal(mailboxDomain(null, 'sw@Example.org'), 'example.org');
  assert.equal(mailboxDomain(undefined, 'no-at-sign'), null);
  assert.equal(normalizeDomain('localhost'), null);
  assert.equal(normalizeDomain('a..b'), null);
  assert.equal(normalizeDomain('-x.example.com'), null);
});

test('certCoversHost: exact and wildcard names, garbage is false', () => {
  assert.equal(certCoversHost(IMAP_CERT, 'imap.example.org'), true);
  assert.equal(certCoversHost(MAIL_CERT, 'imap.example.org'), false);
  assert.equal(certCoversHost(WILDCARD_CERT, 'smtp.example.org'), true);
  assert.equal(certCoversHost('not a pem', 'imap.example.org'), false);
});

test('no A records → the configured names stay', async () => {
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org');
  assert.equal(await clientMailHost('smtp', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org');
});

test('A records to this server and a covering certificate → imap.<domain> / smtp.<domain>', async () => {
  zone['imap.example.org'] = ['203.0.113.10'];
  zone['smtp.example.org'] = ['203.0.113.10'];
  certs = { imap: IMAP_CERT, smtp: SMTP_CERT };
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'imap.example.org');
  assert.equal(await clientMailHost('smtp', 'example.org', 'mail.example.org', null, deps()), 'smtp.example.org');
});

test('each protocol on its own: only imap.<domain> set → SMTP keeps the configured name', async () => {
  zone['imap.example.org'] = ['203.0.113.10'];
  certs = { imap: WILDCARD_CERT, smtp: WILDCARD_CERT };
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'imap.example.org');
  assert.equal(await clientMailHost('smtp', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org');
});

test('the domain of the mailbox decides', async () => {
  zone['imap.example.net'] = ['203.0.113.10'];
  certs.imap = certFor('imap.example.net');
  assert.equal(await clientMailHost('imap', 'example.net', 'mail.example.org', null, deps()), 'imap.example.net');
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org');
});

test('A record to another server (e.g. a wildcard to the web host) → configured name', async () => {
  zone['imap.example.org'] = ['198.51.100.7'];
  certs.imap = WILDCARD_CERT;
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org');
});

test('configured name without A record (internal name) → configured name (fail closed)', async () => {
  delete zone['mail.example.org'];
  zone['imap.example.org'] = ['198.51.100.7'];
  certs.imap = WILDCARD_CERT;
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org');
});

test('configured IPv4 literal: the record must point to that address', async () => {
  zone['imap.example.org'] = ['203.0.113.10'];
  certs.imap = IMAP_CERT;
  assert.equal(await clientMailHost('imap', 'example.org', '203.0.113.10', null, deps()), 'imap.example.org');
  assert.equal(await clientMailHost('imap', 'example.org', '203.0.113.99', null, deps()), '203.0.113.99');
});

test('a DNS error is cached for 30 s only, a missing record for 5 minutes', async () => {
  let fail = true;
  const flaky: Deps = { ...deps(), resolve4: async (n) => {
    if (fail && n === 'imap.example.org') throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
    return deps().resolve4(n);
  } };
  zone['imap.example.org'] = ['203.0.113.10'];
  certs.imap = IMAP_CERT;
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, flaky), 'mail.example.org');
  fail = false;
  clock += CLIENT_HOST_ERROR_TTL_MS + 1;
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, flaky), 'imap.example.org');
});

test('concurrent requests share one lookup', async () => {
  zone['imap.example.org'] = ['203.0.113.10'];
  certs.imap = IMAP_CERT;
  const d = deps();
  const r = await Promise.all([1, 2, 3].map(() => clientMailHost('imap', 'example.org', 'mail.example.org', null, d)));
  assert.deepEqual(r, ['imap.example.org', 'imap.example.org', 'imap.example.org']);
  assert.equal(lookups.filter((n) => n === 'imap.example.org').length, 1);
});

test('certificate without the name, or no certificate → configured name (no certificate error in clients)', async () => {
  zone['imap.example.org'] = ['203.0.113.10'];
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org');
  clearClientHostCache();
  certs.imap = null;
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org');
});

test('no usable domain, or the configured name already is <protocol>.<domain> → no DNS lookup', async () => {
  assert.equal(await clientMailHost('imap', null, 'mail.example.org', null, deps()), 'mail.example.org');
  assert.equal(await clientMailHost('imap', 'example.org', 'IMAP.example.org', null, deps()), 'IMAP.example.org');
  assert.deepEqual(lookups, []);
});

test('dynamic: the result is cached for a few minutes, then DNS is asked again', async () => {
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org');
  zone['imap.example.org'] = ['203.0.113.10'];
  certs.imap = IMAP_CERT;
  clock += CLIENT_HOST_TTL_MS - 1;
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org', 'cached');
  clock += 2;
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'imap.example.org', 'record added');
  delete zone['imap.example.org'];
  clock += CLIENT_HOST_TTL_MS + 1;
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', null, deps()), 'mail.example.org', 'record removed');
});

test('10.9.9: loginHostIn accepts only the mailbox domain and names under it', () => {
  assert.equal(loginHostIn('Example.stefan.test:8443', 'stefan.test'), 'example.stefan.test');
  assert.equal(loginHostIn('stefan.test', 'stefan.test'), 'stefan.test');
  assert.equal(loginHostIn('evil-stefan.test', 'stefan.test'), null, 'suffix without a dot');
  assert.equal(loginHostIn('mail.other.test', 'stefan.test'), null, 'another domain');
  assert.equal(loginHostIn('[::1]:443', 'stefan.test'), null);
  assert.equal(loginHostIn(undefined, 'stefan.test'), null);
});

test('10.9.9: POP3 shows pop.<domain>; the login host is the second choice, checked the same way', async () => {
  zone['pop.example.org'] = ['203.0.113.10'];
  certs.pop3 = certFor('pop.example.org');
  assert.equal(await clientMailHost('pop3', 'example.org', 'mail.example.org', null, deps()), 'pop.example.org');
  // imap.<domain> has no record → the login host, which points here and is served
  zone['web.example.org'] = ['203.0.113.10'];
  certs.imap = WILDCARD_CERT;
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', 'web.example.org', deps()), 'web.example.org');
  // a login host outside the mailbox domain is never used
  zone['web.example.net'] = ['203.0.113.10'];
  assert.equal(await clientMailHost('imap', 'example.org', 'mail.example.org', 'web.example.net', deps()), 'mail.example.org');
  // not served on that protocol → configured name
  certs.smtp = MAIL_CERT;
  assert.equal(await clientMailHost('smtp', 'example.org', 'mail.example.org', 'web.example.org', deps()), 'mail.example.org');
});

test('10.9.9: web URLs use the login host only when HTTPS serves a certificate for it', async () => {
  zone['web.example.org'] = ['203.0.113.10'];
  certs.https = null;
  assert.equal(await clientWebHost('example.org', 'mail.example.org', 'web.example.org', deps()), 'mail.example.org');
  clearClientHostCache();
  certs.https = WILDCARD_CERT;
  assert.equal(await clientWebHost('example.org', 'mail.example.org', 'web.example.org', deps()), 'web.example.org');
  assert.equal(await clientWebHost('example.org', 'mail.example.org', null, deps()), 'mail.example.org');
});
