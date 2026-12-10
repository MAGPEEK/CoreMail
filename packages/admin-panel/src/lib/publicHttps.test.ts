/**
 * 10.8.2: HTTPS warning, status line and HTTPS chip from the public HTTPS check.
 * Run: node --test src/lib/publicHttps.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { httpsProblemView, publicHttpsChip, publicHttpsLine, dnName, type PublicHttpsFields, type PublicHttpsResult } from './publicHttps.ts';
import type { ServedReport } from './servedCert.ts';
import { translations } from '../i18n/translations.ts';

const tDe = (k: string) => (translations.de as Record<string, string>)[k] ?? `!${k}`;
const tEn = (k: string) => (translations.en as Record<string, string>)[k] ?? `!${k}`;

const HOST = 'mail.example.test';
const peer = { subject: `CN=${HOST}`, issuer: 'C=XX, O=Test CA, CN=Test Issuing CA', commonName: HOST, validTo: '2027-03-15T12:00:00.000Z', selfSigned: false };
const pub = (over: Partial<PublicHttpsResult>): PublicHttpsResult => ({
  hostname: HOST, port: 443, checkedAt: '2026-12-10T10:00:00.000Z', outcome: 'valid', reason: null, detail: null,
  peer, servedBy: 'coremail', certId: 'le1', certName: HOST, ...over,
});
const report = (over: PublicHttpsFields & Partial<ServedReport> = {}): ServedReport & PublicHttpsFields => ({
  hostname: HOST, ports: [], problem: false, suggestedCert: null, https: null, ...over,
});

test('no warning unless HTTPS is known to be broken for clients', () => {
  assert.equal(httpsProblemView(report({ httpsTrust: 'ok', publicHttps: pub({}) }), tDe, 'de'), null);
  assert.equal(httpsProblemView(report({ httpsTrust: 'unknown', publicHttps: pub({ outcome: 'unverifiable', reason: 'timeout', peer: null }) }), tDe, 'de'), null);
  assert.equal(httpsProblemView(report({}), tDe, 'de'), null, 'server before 10.8.2: the legacy banner decides');
});

test('invalid: real reason, presented certificate, and a hint that fits the topology', () => {
  const selfSigned = pub({ outcome: 'invalid', reason: 'self-signed', peer: { ...peer, issuer: `CN=${HOST}`, selfSigned: true }, certId: 'ss', certName: HOST });
  const switchedOn = httpsProblemView(report({
    httpsTrust: 'problem', publicHttps: selfSigned, httpsHint: 'not-served-yet', httpsSuggestedCert: { id: 'le1', name: HOST, isActiveHttps: true },
  }), tDe, 'de')!;
  assert.match(switchedOn.reason, /selbstsigniert/);
  assert.match(switchedOn.presented, new RegExp(`CN=${HOST.replace(/\./g, '\\.')}`));
  assert.match(switchedOn.presented, /15\.03\.2027/);
  assert.doesNotMatch(switchedOn.hint, /Schloss-Schalter/, 'never "switch on" a certificate that is already switched on');
  assert.match(switchedOn.hint, /eingeschaltet/);

  const off = httpsProblemView(report({
    httpsTrust: 'problem', publicHttps: selfSigned, httpsHint: 'switch-on', httpsSuggestedCert: { id: 'le1', name: HOST, isActiveHttps: false },
  }), tDe, 'de')!;
  assert.match(off.hint, /Schloss-Schalter/);

  const itself = httpsProblemView(report({
    httpsTrust: 'problem', publicHttps: pub({ outcome: 'invalid', reason: 'incomplete-chain' }), httpsHint: 'replace',
    httpsSuggestedCert: { id: 'le1', name: HOST, isActiveHttps: true },
  }), tEn, 'en')!;
  assert.match(itself.reason, /chain incomplete/);
  assert.match(itself.hint, /is presented but is not valid itself/);

  const ingress = httpsProblemView(report({
    httpsTrust: 'problem', publicHttps: pub({ outcome: 'invalid', reason: 'expired', servedBy: 'upstream', certId: null, certName: null }),
    httpsHint: 'upstream', httpsSuggestedCert: { id: 'le1', name: HOST, isActiveHttps: true },
  }), tEn, 'en')!;
  assert.match(ingress.reason, /expired/);
  assert.match(ingress.hint, /ingress/);
  assert.doesNotMatch(ingress.hint, /lock switch/);
  assert.match(ingress.presented, /Test Issuing CA/);
});

test('invalid via the in-process fallback (public check unverifiable, integrated server is the public endpoint)', () => {
  const v = httpsProblemView(report({
    httpsTrust: 'problem', publicHttps: pub({ outcome: 'unverifiable', reason: 'timeout', peer: null, servedBy: null }), httpsHint: 'order',
    https: { protocol: 'https', port: 443, implicitTls: true, mode: 'tls', ok: true, problem: 'hostname-mismatch', certId: null, certName: null,
      cert: { subject: 'CN=other.example.test', issuer: 'CN=CA', commonName: 'other.example.test', altNames: [], validFrom: '', validTo: '2027-01-01T00:00:00Z',
        fingerprint256: '', selfSigned: false, hostnameMatch: false, trusted: false, trustError: null, expired: false } },
  }), tEn, 'en')!;
  assert.match(v.reason, /another name/);
  assert.match(v.presented, /other\.example\.test/);
  assert.match(v.hint, /Let’s Encrypt/);
});

test('status line: valid (with the proxy remark), unverifiable (neutral), checking, nothing on old servers', () => {
  const valid = publicHttpsLine(report({ httpsTrust: 'ok', publicHttps: pub({}) }), tDe, 'de')!;
  assert.equal(valid.kind, 'valid');
  assert.match(valid.text, /Test Issuing CA/);
  assert.match(valid.text, /15\.03\.2027/);
  assert.doesNotMatch(valid.text, /Ingress/);
  const upstream = publicHttpsLine(report({ httpsTrust: 'ok', publicHttps: pub({ servedBy: 'upstream' }) }), tEn, 'en')!;
  assert.match(upstream.text, /terminated in front of CoreMail/);
  const unv = publicHttpsLine(report({ httpsTrust: 'unknown', publicHttps: pub({ outcome: 'unverifiable', reason: 'no-hostname', peer: null }) }), tDe, 'de')!;
  assert.equal(unv.kind, 'unverifiable');
  assert.match(unv.text, /kein öffentlicher Hostname/);
  assert.equal(publicHttpsLine(report({ httpsTrust: 'problem', publicHttps: null }), tDe, 'de')?.kind, 'pending');
  assert.equal(publicHttpsLine(report({}), tDe, 'de'), null);
  assert.equal(publicHttpsLine(report({ httpsTrust: 'problem', publicHttps: pub({ outcome: 'invalid', reason: 'expired' }) }), tDe, 'de'), null, 'invalid = the banner');
});

test('HTTPS chip: no amber while HTTPS works for clients', () => {
  const ok = publicHttpsChip('le1', report({ httpsTrust: 'ok', publicHttps: pub({}) }), tDe, 'de')!;
  assert.equal(ok.state, 'ok');
  const upstream = publicHttpsChip('le1', report({ httpsTrust: 'ok', publicHttps: pub({ servedBy: 'upstream', certId: null }) }), tDe, 'de')!;
  assert.equal(upstream.state, 'unknown', 'behind an ingress the row is not what clients see — neutral, not amber');
  assert.match(upstream.stateText ?? '', /Proxy/);
  const unknown = publicHttpsChip('le1', report({ httpsTrust: 'unknown', publicHttps: pub({ outcome: 'unverifiable', reason: 'dns', peer: null }) }), tDe, 'de')!;
  assert.equal(unknown.state, 'unknown');
  const bad = publicHttpsChip('le1', report({ httpsTrust: 'problem', publicHttps: pub({ outcome: 'invalid', reason: 'wrong-name' }), httpsHint: 'order' }), tDe, 'de')!;
  assert.equal(bad.state, 'warning');
  assert.ok(bad.details.length >= 2);
  // keep the integrated server's chip: old server, not checked yet, another CoreMail row presented
  assert.equal(publicHttpsChip('le1', report({}), tDe, 'de'), null);
  assert.equal(publicHttpsChip('le1', report({ httpsTrust: 'ok', publicHttps: null }), tDe, 'de'), null);
  assert.equal(publicHttpsChip('le2', report({ httpsTrust: 'ok', publicHttps: pub({}) }), tDe, 'de'), null);
  assert.equal(publicHttpsChip('le1', report({ httpsTrust: 'problem', publicHttps: pub({ outcome: 'unverifiable', reason: 'timeout', peer: null }) }), tDe, 'de'), null);
});

test('every text exists in DE and EN; unverifiable reasons all have a text', () => {
  for (const k of Object.keys(translations.de).filter((k) => k.startsWith('https_'))) {
    assert.ok((translations.en as Record<string, string>)[k], k);
    assert.notEqual((translations.en as Record<string, string>)[k], (translations.de as Record<string, string>)[k], k);
  }
  for (const r of ['no-hostname', 'dns', 'timeout', 'refused', 'unreachable', 'handshake']) {
    assert.ok(tDe(`https_unverifiable_${r.replace(/-/g, '_')}`).length > 0 && !tDe(`https_unverifiable_${r.replace(/-/g, '_')}`).startsWith('!'), r);
  }
  assert.equal(dnName('C=XX, O=Test CA, CN=Test Issuing CA'), 'Test Issuing CA');
  assert.equal(dnName('CN=a.example.test\nO=Org'), 'a.example.test');
});
