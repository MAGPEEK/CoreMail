import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CERT_PROTOCOLS, hasMailProtocols, protocolBody, protocolHolder, protocolLabel, protocolList, protocolsOf, takenFrom,
  toggleProtocol,
} from './mailProtocols.ts';

test('10.9: four switches, the HTTPS one labelled just "HTTPS"', () => {
  assert.deepEqual([...CERT_PROTOCOLS], ['SMTP', 'IMAP', 'POP3', 'HTTPS']);
  assert.equal(protocolLabel('HTTPS'), 'HTTPS');
});

test('protocolBody: mail protocols as services, HTTPS as its own flag', () => {
  assert.deepEqual(protocolBody(['HTTPS', 'IMAP']), { services: ['IMAP'], https: true });
  assert.deepEqual(protocolBody(['SMTP', 'IMAP', 'POP3']), { services: ['SMTP', 'IMAP', 'POP3'], https: false });
  assert.deepEqual(protocolBody([]), { services: [], https: false });
});

test('toggleProtocol: one switch at a time, canonical order', () => {
  assert.deepEqual(toggleProtocol(['HTTPS'], 'SMTP', true), ['SMTP', 'HTTPS']);
  assert.deepEqual(toggleProtocol(['SMTP', 'IMAP', 'POP3'], 'IMAP', false), ['SMTP', 'POP3']);
  assert.deepEqual(toggleProtocol(['SMTP'], 'SMTP', true), ['SMTP']);
});

test('protocolsOf: services + isActiveHttps, or the server\'s protocols field', () => {
  assert.deepEqual(protocolsOf({ services: ['POP3', 'SMTP'], isActiveHttps: true }), ['SMTP', 'POP3', 'HTTPS']);
  assert.deepEqual(protocolsOf({ services: [], isActiveHttps: false }), []);
  assert.deepEqual(protocolsOf({ services: ['SMTP'], protocols: ['IMAP'] }), ['IMAP'], 'protocols field wins');
  assert.equal(hasMailProtocols(['HTTPS']), false);
  assert.equal(hasMailProtocols(['IMAP']), true);
});

test('protocolHolder / takenFrom: the other certificate per protocol, the serving one first', () => {
  const certs = [
    { id: 'a', name: 'pending LE', services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: false },
    { id: 'b', name: 'mail.example.com', services: ['SMTP', 'POP3'], isActiveProtocol: true },
    { id: 'c', name: 'imap', services: ['IMAP'], isActiveProtocol: true, isActiveHttps: true },
  ];
  assert.equal(protocolHolder(certs, 'SMTP'), 'mail.example.com');
  assert.equal(protocolHolder(certs, 'IMAP'), 'imap');
  assert.equal(protocolHolder(certs, 'HTTPS'), 'imap');
  assert.equal(protocolHolder(certs, 'SMTP', 'b'), 'pending LE', 'the edited cert itself is not a holder');
  assert.equal(protocolHolder(undefined, 'SMTP'), null);
  assert.deepEqual(takenFrom(certs, ['SMTP', 'IMAP', 'HTTPS'], 'a'), [
    { holder: 'mail.example.com', protocols: ['SMTP'] },
    { holder: 'imap', protocols: ['IMAP', 'HTTPS'] },
  ]);
});

test('protocolList', () => {
  assert.equal(protocolList(['SMTP']), 'SMTP');
  assert.equal(protocolList(['SMTP', 'IMAP', 'HTTPS']), 'SMTP, IMAP und HTTPS');
});

test('SSL/TLS page: four switches in the expanded row and the edit dialog; no long HTTPS wording', async () => {
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(new URL('../pages/CertificatesPage.tsx', import.meta.url), 'utf8');
  assert.ok((page.match(/<ProtocolSwitches/g) ?? []).length >= 5, 'expanded row, edit, Let\'s Encrypt, upload, self-signed');
  assert.doesNotMatch(page, /Webmail\/BCP\/ActiveSync\/Autodiscover/);
  assert.doesNotMatch(page, /MailProtocolSwitch|mailServicesFor/);
});
