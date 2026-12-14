import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CERT_PROTOCOLS, hasMailProtocols, isCertUsable, isStagingCert, protocolBody, protocolHolder, protocolLabel, protocolList,
  protocolLockReason, protocolMoveToast, protocolsOf, protocolSwitchesLocked, sniNameHint, sniOf, sniPreselect, takenFrom, toggleProtocol,
} from './mailProtocols.ts';

test('10.9.9: SNI pre-selection by first label, union over all names', () => {
  assert.deepEqual(sniPreselect(['imap.example.com']), ['IMAP']);
  assert.deepEqual(sniPreselect(['SMTP.example.com']), ['SMTP']);
  assert.deepEqual(sniPreselect(['pop.example.com']), ['POP3']);
  assert.deepEqual(sniPreselect(['pop3.example.com']), ['POP3']);
  assert.deepEqual(sniPreselect(['imap.example.com', 'smtp.example.com']), ['SMTP', 'IMAP']);
  for (const other of ['mail.example.com', 'webmail.example.com', '*.example.com', 'example.com', 'popper.example.com']) {
    assert.deepEqual(sniPreselect([other]), ['SMTP', 'IMAP', 'POP3', 'HTTPS'], other);
  }
  assert.deepEqual(sniPreselect(['imap.example.com', 'mail.example.com']), ['SMTP', 'IMAP', 'POP3', 'HTTPS'], 'one other name means all four');
  assert.deepEqual(sniPreselect([]), []);
  assert.deepEqual(sniPreselect(['', '  ']), []);
});

test('10.9.9: name hint = first name that fits the protocol; sniOf in canonical order', () => {
  assert.equal(sniNameHint(['imap.example.com', 'mail.example.com'], 'SMTP'), 'mail.example.com');
  assert.equal(sniNameHint(['imap.example.com'], 'IMAP'), 'imap.example.com');
  assert.equal(sniNameHint(['imap.example.com'], 'HTTPS'), null);
  assert.equal(sniNameHint(undefined, 'HTTPS'), null);
  assert.deepEqual(sniOf({ sniProtocols: ['HTTPS', 'IMAP'] }), ['IMAP', 'HTTPS']);
  assert.deepEqual(sniOf({}), []);
});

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

const NOW = Date.parse('2026-12-12T00:00:00Z');
const lockable = (over: Partial<Parameters<typeof protocolLockReason>[0]>) => ({
  id: 'x', name: 'x', services: [] as string[], isActiveHttps: false, isActiveProtocol: false,
  type: 'CUSTOM', status: 'ACTIVE', expiresAt: '2027-03-01T00:00:00Z', ...over,
});

test('isCertUsable: valid PEM counts, also while a renewal failed', () => {
  assert.equal(isCertUsable('ACTIVE', null, NOW), true);
  assert.equal(isCertUsable('EXPIRING', '2026-12-20T00:00:00Z', NOW), true);
  assert.equal(isCertUsable('ERROR', '2026-12-20T00:00:00Z', NOW), true);
  assert.equal(isCertUsable('ERROR', '2026-12-01T00:00:00Z', NOW), false);
  assert.equal(isCertUsable('RENEWING', null, NOW), false);
  assert.equal(isCertUsable('EXPIRED', '2027-01-01T00:00:00Z', NOW), false);
  assert.equal(isCertUsable('PENDING', null, NOW), false);
  assert.equal(isStagingCert({ type: 'LETSENCRYPT', acmeStaging: true }), true);
  assert.equal(isStagingCert({ type: 'LETSENCRYPT', acmeStaging: false }, true), true, 'edit dialog override');
  assert.equal(isStagingCert({ type: 'CUSTOM', acmeStaging: true }), false);
});

test('protocolLockReason / protocolSwitchesLocked: same rules as the edit dialog', () => {
  const self = lockable({ type: 'SELF_SIGNED', services: ['SMTP', 'IMAP'], isActiveProtocol: true });
  assert.deepEqual(protocolSwitchesLocked(self, false, NOW), ['SMTP', 'IMAP'], 'the default cannot switch off what it serves');
  assert.match(protocolLockReason(self, 'SMTP', false, NOW)!, /^SMTP braucht immer ein Zertifikat/);
  const idleSelf = lockable({ type: 'SELF_SIGNED', services: ['SMTP'], isActiveProtocol: false });
  assert.equal(protocolLockReason(idleSelf, 'SMTP', false, NOW), null, 'not serving: may switch off');
  const staging = lockable({ type: 'LETSENCRYPT', acmeStaging: true, services: ['SMTP'] });
  assert.deepEqual(protocolSwitchesLocked(staging, true, NOW), ['IMAP', 'POP3'], 'staging can drop SMTP and take HTTPS');
  assert.match(protocolLockReason(staging, 'IMAP', true, NOW)!, /Staging/);
  const expired = lockable({ status: 'EXPIRED', expiresAt: '2026-01-01T00:00:00Z', isActiveHttps: true });
  assert.deepEqual(protocolSwitchesLocked(expired, false, NOW), ['SMTP', 'IMAP', 'POP3']);
  assert.match(protocolLockReason(expired, 'SMTP', false, NOW)!, /nicht gültig/);
  const pending = lockable({ type: 'LETSENCRYPT', status: 'PENDING', expiresAt: null });
  assert.deepEqual(protocolSwitchesLocked(pending, false, NOW), [], 'a pending order can claim protocols');
});

test('protocolMoveToast names the move', () => {
  assert.equal(protocolMoveToast('IMAP', true, 'mail.example.com', 'mail.localhost'), 'IMAP: jetzt „mail.example.com“ (vorher „mail.localhost“)');
  assert.equal(protocolMoveToast('IMAP', true, 'mail.example.com', null), 'IMAP: jetzt „mail.example.com“');
  assert.equal(protocolMoveToast('HTTPS', false, 'mail.example.com', null), 'HTTPS: zurück auf das selbstsignierte Zertifikat');
  assert.equal(protocolMoveToast('SMTP', true, 'neu', 'alt', true), 'SMTP: wird nach der Ausstellung „neu“ zugewiesen');
});

test('certificate list: the protocol badges are the switches; no HTTPS lock / server quick actions', async () => {
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(new URL('../pages/CertificatesPage.tsx', import.meta.url), 'utf8');
  const component = readFileSync(new URL('../components/ServedCert.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /\bLockOpen\b|httpsSwitchLabel|mailSwitchLabel|activate-https|activateProtocolMutation/);
  assert.match(page, /useCertProtocolMutation\(\)/, 'the expanded row shares the badge mutation');
  assert.match(component, /aria-pressed=\{isDefault \|\| badge\.state === 'sni'\}/);
  assert.match(component, /aria-label=\{badge\.actionLabel\}/);
  assert.match(component, /protocolBadges\(cert, allCerts, chips[,)]/);
});
