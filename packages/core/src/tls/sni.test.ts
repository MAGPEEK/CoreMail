/**
 * 10.9.5: SNI certificate selection on the mail ports (MailSni, usableSniCerts).
 * Run: node --import tsx --test src/tls/sni.test.ts (in packages/core)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { MailSni, usableSniCerts, type SniCandidateRow } from './sni.js';

const DAY = 24 * 3600_000;

function mk(cn: string, sans: string[], days = 30): { certPem: string; keyPem: string } {
  const dir = mkdtempSync(join(tmpdir(), 'coremail-sni-'));
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', String(days),
      '-subj', `/CN=${cn}`, '-addext', `subjectAltName=${sans.map((s) => `DNS:${s}`).join(',')}`,
    ], { stdio: 'pipe' });
    return { certPem: readFileSync(join(dir, 'c.pem'), 'utf8'), keyPem: readFileSync(join(dir, 'k.pem'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const imap = mk('imap.example.com', ['imap.example.com']);
const mail = mk('mail.example.com', ['mail.example.com', 'smtp.example.com']);
const wild = mk('*.example.org', ['*.example.org']);
const short = mk('old.example.com', ['old.example.com'], 1);

const row = (id: string, c: { certPem: string; keyPem: string }, extra: Partial<SniCandidateRow> = {}): SniCandidateRow =>
  ({ id, name: id, status: 'ACTIVE', type: 'CUSTOM', acmeStaging: false, domains: [], chainPem: null, ...c, ...extra });

function sniWith(rows: SniCandidateRow[], now = new Date()): MailSni {
  const sni = new MailSni();
  sni.setDefault(imap.certPem);
  const failed = sni.setCandidates(usableSniCerts(rows, now));
  assert.deepEqual(failed, []);
  return sni;
}

test('assigned certificate covers the name → assigned (default)', () => {
  const sni = sniWith([row('mail', mail), row('imap-dup', imap)]);
  assert.equal(sni.pick('imap.example.com'), null);
  assert.equal(sni.pick('IMAP.Example.com'), null);
  assert.equal(sni.pick(undefined), null);
});

test('assigned does not cover, another certificate does → the other one (PEM names only)', () => {
  const sni = sniWith([row('mail', mail), row('extra', imap, { domains: ['pop.example.com'] })]);
  assert.equal(sni.pick('mail.example.com'), 'mail');
  assert.equal(sni.pick('smtp.example.com'), 'mail');
  assert.equal(sni.pick('pop.example.com'), null, 'DB domains alone are no proof of coverage');
});

test('wildcard match covers exactly one label', () => {
  const sni = sniWith([row('wild', wild)]);
  assert.equal(sni.pick('mail.example.org'), 'wild');
  assert.equal(sni.pick('a.b.example.org'), null);
  assert.equal(sni.pick('example.org'), null);
});

test('no certificate matches → assigned (default)', () => {
  assert.equal(sniWith([row('mail', mail)]).pick('unknown.example.net'), null);
});

test('staging, expired and PENDING certificates are never chosen', () => {
  const rows = [
    row('staging', mail, { type: 'LETSENCRYPT', acmeStaging: true }),
    row('pending', mail, { status: 'PENDING' }),
    row('nokey', { certPem: mail.certPem, keyPem: '' }),
    row('expired', short),
  ];
  const sni = sniWith(rows, new Date(Date.now() + 2 * DAY));
  assert.equal(sni.pick('mail.example.com'), null);
  assert.equal(sni.pick('old.example.com'), null);
  // the same short-lived certificate is chosen while it is valid
  assert.equal(sniWith([row('expired', short)]).pick('old.example.com'), 'expired');
});

test('CA-issued before self-signed for the same name', () => {
  const sni = sniWith([row('self', mail, { type: 'SELF_SIGNED' }), row('ca', mail, { type: 'LETSENCRYPT' })]);
  assert.equal(sni.pick('mail.example.com'), 'ca');
});

test('a CA wildcard beats a self-signed exact name; DB domains alone never count as coverage', () => {
  const wildCom = mk('*.example.com', ['*.example.com']);
  const sni = sniWith([row('self', mail, { type: 'SELF_SIGNED' }), row('ca-wild', wildCom, { type: 'LETSENCRYPT' })]);
  assert.equal(sni.pick('mail.example.com'), 'ca-wild');
  assert.equal(sniWith([row('liar', mail, { domains: ['pop.example.com'] })]).pick('pop.example.com'), null);
});

test('callback returns the candidate context, or none for the default', () => {
  const sni = sniWith([row('mail', mail)]);
  const cb = sni.callback(false);
  let ctx: tls.SecureContext | undefined;
  cb('mail.example.com', (err, c) => { assert.equal(err, null); ctx = c; });
  assert.ok(ctx);
  cb('imap.example.com', (err, c) => { assert.equal(err, null); ctx = c; });
  assert.equal(ctx, undefined);
});

test('a certificate whose key does not match is skipped and reported', () => {
  const sni = new MailSni();
  sni.setDefault(imap.certPem);
  const failed = sni.setCandidates([{ id: 'bad', name: 'bad', certPem: mail.certPem, keyPem: imap.keyPem, domains: [] }]);
  assert.equal(failed.length, 1);
  assert.equal(sni.pick('mail.example.com'), null);
});
