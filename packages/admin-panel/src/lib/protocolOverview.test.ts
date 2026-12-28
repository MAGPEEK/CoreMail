import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HTTPS_PROTOCOLS, MAIL_PROTOCOLS, legacyServicesTarget, listenerSlug, overrideLink, protocolAnchorId, usualTls } from './protocolOverview.ts';
import { PROTOCOLS } from './protocolAccess.ts';

test('every protocol has its row', () => {
  assert.deepEqual([...MAIL_PROTOCOLS, ...HTTPS_PROTOCOLS].sort(), [...PROTOCOLS].sort());
});

test('usual encryption of the well-known ports', () => {
  assert.deepEqual([465, 993, 995].map(usualTls), [true, true, true]);
  assert.deepEqual([25, 110, 143, 587].map(usualTls), [false, false, false, false]);
  assert.equal(usualTls(2525), null);
});

test('links and slugs', () => {
  assert.equal(overrideLink('domains', 'one.test'), '/domains?q=one.test');
  assert.equal(overrideLink('users', 'a+b@one.test'), '/mailboxes?q=a%2Bb%40one.test');
  assert.equal(listenerSlug('SMTP_RECEIVE'), 'smtp-receive');
});

test('old /services/<sub> links land on the matching card', () => {
  assert.equal(legacyServicesTarget('imap'), '/services#protocol-imap');
  assert.equal(legacyServicesTarget('POP3'), '/services#protocol-pop3');
  assert.equal(legacyServicesTarget('smtp-receive'), '/services#protocol-smtp');
  assert.equal(legacyServicesTarget('smtp-inbound'), '/services#smtp-inbound');
  assert.equal(legacyServicesTarget('protocols'), '/services');
  assert.equal(legacyServicesTarget('nonsense'), '/services');
  assert.equal(legacyServicesTarget(undefined), '/services');
  assert.equal(protocolAnchorId('mapi'), 'protocol-mapi');
});
