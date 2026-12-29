/**
 * S/MIME verification (storage smime/verify.ts, cms-verify.ts) with messages signed
 * by node-forge inside the test. "A" … "G" are the attacks of
 * docs/plans/smime-security.md 7.2; every one of them would be 'trusted' if only
 * the signature and the chain were checked.
 * Run: node --import tsx --test src/smime/verify.test.ts  (in packages/smtp-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import forge from 'node-forge';
import { rootCertificates } from 'node:tls';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
process.env['NODE_ENV'] = 'test';
// @coremail/storage imports Prisma — no engine in unit tests
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined, smimeKey: { findUnique: async () => null } };

const { verifyIncomingSmime, SMIME_VERDICT_VERSION } = await import('./verify.js');
const { parseTrustAnchors, parseRawMessage, truncateBodyColumn, findITipRequest, unwrapSigned } = await import('@coremail/storage');
const { newKeys, makeCert, signCms, signedMail, sigPart, x509, days, wrap, PART } = await import('./test-signed-mail.js');
type CertOpts = import('./test-signed-mail.js').CertOpts;
type SignOpts = import('./test-signed-mail.js').SignOpts;
type MailOpts = import('./test-signed-mail.js').MailOpts;

const rootKeys = newKeys();
const root = makeCert('Test Root', '', rootKeys.publicKey, rootKeys.privateKey, true);
const issuer = { cert: root, key: rootKeys.privateKey };
const roots = [x509(root)];
const keys = newKeys();
const leaf = (email: string, o: CertOpts = {}, cn = 'CEO', by = issuer) => makeCert(cn, email, keys.publicKey, by, false, o);
const ceo = leaf('ceo@victim.example');
const attacker = leaf('attacker@evil.example', {}, 'Attacker');
const sign = (cert = ceo, o: SignOpts = {}, part = PART) => signCms(part, cert, keys.privateKey, o);
const check = (sig: string, mail: MailOpts = {}, now = new Date()) => verifyIncomingSmime(signedMail(sig, mail), { roots, now });
type Verdict = Awaited<ReturnType<typeof check>>;
const verdict = (v: Verdict) => [v.status, v.reason];
/** Verdict of a mail from ceo@victim.example signed with a certificate made with `o`. */
const withCert = async (o: CertOpts, now?: Date) => verdict(await check(sign(leaf('ceo@victim.example', o)), {}, now));

test('trusted: anchor, purpose, address and content fit', async () => {
  const now = new Date();
  const v = await check(sign(), {}, now);
  assert.deepEqual([v.v, v.encrypted, v.signed, v.status, v.reason, v.signerEmail, v.signerName, v.fromMatches, v.checkedAt],
    [SMIME_VERDICT_VERSION, false, true, 'trusted', null, 'ceo@victim.example', 'CEO', true, now.toISOString()], v.detail);
  assert.ok(v.signingTime);
  assert.equal(v.digestAlgorithm, 'sha256');
});

test('no anchors configured: nothing is trusted, the TLS roots of the runtime are not asked', async () => {
  const v = await verifyIncomingSmime(signedMail(sign()));
  assert.deepEqual([v.status, v.reason, v.signerEmail, v.signerName, v.fromMatches], ['valid-untrusted', 'untrusted-issuer', 'ceo@victim.example', undefined, true]);
  assert.equal(parseTrustAnchors([...rootCertificates.slice(0, 3), 'garbage']).length, 3, 'the PEM list reader works');
});

// ── the attacks of 7.2 ───────────────────────────────────────────────────────
test('A: the address in the display name is not the sender', async () => {
  const v = await check(sign(attacker), { from: ['From: "<attacker@evil.example>" <ceo@victim.example>'] });
  assert.deepEqual([...verdict(v), v.fromMatches, v.signerEmail, v.signerName], ['valid-untrusted', 'address-mismatch', false, 'attacker@evil.example', undefined]);
});

test('B, C: two From fields or two mailboxes never match', async () => {
  for (const from of [
    ['From: attacker@evil.example', 'From: CEO <ceo@victim.example>'],
    ['From: CEO <ceo@victim.example>', 'From: attacker@evil.example'],
    ['From: ceo@victim.example, <attacker@evil.example>'],
    ['From: <attacker@evil.example>, ceo@victim.example'],
    ['From: team: attacker@evil.example;'],
    ['From: <ceo@victim.example> <attacker@evil.example>'], // one address in the field, another one shown
    ['Subject: no From'],
  ]) {
    const v = await check(sign(attacker), { from });
    assert.deepEqual([...verdict(v), v.fromMatches], ['valid-untrusted', 'address-mismatch', false], from.join(' | '));
  }
});

test('D: a third part, or text around the parts that is shown, is not covered by the signature', async () => {
  const v = await check(sign(), { after: ['--B1', 'Content-Type: text/plain', '', 'UNSIGNED: wire 50000 to account X today.'] });
  assert.deepEqual([...verdict(v), v.signerEmail, v.fromMatches], ['invalid', 'unsupported', undefined, undefined]);
  assert.deepEqual(verdict(await check(sign(), { preamble: 'This is an S/MIME signed message' })), ['trusted', null], 'a preamble is not shown');
});

// two parts for a strict reader, more for the display parser: only comparing what is shown finds these
test('content that only the display parser sees is not covered either', async () => {
  const text = ['Content-Type: text/plain', '', 'UNSIGNED: wire 50000 to account X today.'];
  const file = ['Content-Type: application/pdf; name="invoice.pdf"', 'Content-Disposition: attachment; filename="invoice.pdf"', '', '%PDF-1.4'];
  const mails: Record<string, MailOpts> = {
    'text after a broken close': { after: ['--B1--x', '--B1', ...text] },
    'file after a broken close': { after: ['--B1--x', '--B1', ...file, '--B1', ...sigPart(sign())] },
    'text before, delimiter between bare CRs': { preamble: ['\r--B1\r', ...text].join('\r\n') },
  };
  for (const [name, mail] of Object.entries(mails)) {
    const raw = signedMail(sign(), mail);
    const shown = await parseRawMessage(raw);
    assert.ok(shown.bodyText.includes('UNSIGNED') || shown.attachments.some((a) => a.filename === 'invoice.pdf'), `${name}: the display shows it`);
    assert.deepEqual(verdict(await verifyIncomingSmime(raw, { roots })), ['invalid', 'unsupported'], name);
  }
});

test('E: a second or continued boundary parameter', async () => {
  const e = (params: string) => Buffer.from(['From: CEO <ceo@victim.example>', 'Subject: s', 'MIME-Version: 1.0',
    `Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; ${params}`, '',
    '--B1', 'Content-Type: text/plain', '', 'UNSIGNED: wire 50000 to account X today.',
    '--B1', 'Content-Type: application/pkcs7-signature; name="smime.p7s"', 'Content-Disposition: attachment; filename="smime.p7s"', '',
    '--A1', PART, '--A1', ...sigPart(sign()), '--A1--', '--B1--', ''].join('\r\n'), 'latin1');
  for (const params of ['xboundary="A1"; boundary="B1"', 'boundary="A1"; boundary="B1"', 'boundary="B1"; boundary="A1"', 'boundary="A1"; boundary*0="B1"', 'boundary*0="A"; boundary*1="1"', 'boundary=""']) {
    const v = await verifyIncomingSmime(e(params), { roots });
    assert.deepEqual(verdict(v), ['invalid', 'unsupported'], params);
  }
  assert.deepEqual(verdict(await check(sign(), { params: 'boundary="B1"; boundary="B1"' })), ['invalid', 'unsupported']);
});

test('F: a URI in the certificate is not an e-mail address', async () => {
  const v = await check(sign(leaf('', { san: [{ type: 6, value: 'email:ceo@victim.example' }] })));
  assert.deepEqual([...verdict(v), v.signerEmail, v.fromMatches], ['valid-untrusted', 'address-mismatch', undefined, false]);
});

test('G: an address inside the common name is not an e-mail address', async () => {
  const v = await check(sign(leaf('', {}, 'x emailAddress=ceo@victim.example')));
  assert.deepEqual([...verdict(v), v.signerEmail, v.fromMatches], ['valid-untrusted', 'address-mismatch', undefined, false]);
});

// the invitation routes read the calendar part from the original, not from what the display parser gives
test('an invitation outside the signed part is neither found nor covered', async () => {
  const ics = (summary: string) => ['Content-Type: text/calendar; charset=utf-8; method=REQUEST', '', 'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT',
    'UID:u1@evil.example', 'DTSTAMP:20260101T000000Z', 'DTSTART:20260102T100000Z', 'DTEND:20260102T110000Z', 'ORGANIZER:mailto:attacker@evil.example',
    `SUMMARY:${summary}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const summary = (raw: Buffer) => findITipRequest(raw)?.event.summary ?? null;
  const evil = ics('EVIL');
  const outside: Record<string, Buffer> = {
    epilogue: Buffer.concat([signedMail(sign()), Buffer.from(evil)]),
    'delimiter in the epilogue': Buffer.concat([signedMail(sign()), Buffer.from(`--B1\r\n${evil}`)]),
    preamble: signedMail(sign(), { preamble: `x--B1\r\n${evil}` }),
  };
  for (const [name, raw] of Object.entries(outside)) {
    assert.equal(summary(raw), null, name);
    assert.equal((await verifyIncomingSmime(raw, { roots })).status, 'trusted', `${name}: shown by nobody`);
  }
  // a header only one of the two readers understands: the comparison finds the difference
  const raw = Buffer.from(outside['epilogue']!.toString('latin1').replace('Content-Type: multipart', 'Content-Type : multipart'), 'latin1');
  assert.equal(summary(raw), 'EVIL');
  assert.deepEqual(verdict(await verifyIncomingSmime(raw, { roots })), ['invalid', 'unsupported']);
  // an invitation that is signed
  const part = ['Content-Type: multipart/alternative; boundary="I1"', '', '--I1', 'Content-Type: text/plain', '', 'Planning', '--I1', ics('Planning'), '--I1--'].join('\r\n');
  const signed = signedMail(sign(ceo, {}, part), { part });
  assert.equal(summary(signed), 'Planning');
  assert.deepEqual(verdict(await verifyIncomingSmime(signed, { roots })), ['trusted', null]);
  assert.deepEqual(verdict(await verifyIncomingSmime(Buffer.from(signed.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'), { roots })), ['trusted', null], 'LF line ends');
});

test('a stored message must show what its original says', async () => {
  const part = ['Content-Type: multipart/mixed; boundary="I1"', '', '--I1', 'Content-Type: text/plain', '', 'x'.repeat(1_100_000),
    '--I1', 'Content-Type: application/pdf; name="a.pdf"', '', '%PDF', '--I1--'].join('\r\n');
  const raw = signedMail(sign(ceo, {}, part), { part });
  const p = await parseRawMessage(raw);
  const stored = { fromAddr: 'CEO@victim.example', bodyText: truncateBodyColumn(p.bodyText), bodyHtml: '', attachments: [...p.attachments].reverse() };
  const by = async (o: Partial<typeof stored>) => verdict(await verifyIncomingSmime(raw, { roots, stored: { ...stored, ...o } }));
  assert.ok(stored.bodyText.length < p.bodyText.length);
  assert.deepEqual(await by({}), ['trusted', null], 'a long text is cut in its column, attachment rows have no order');
  assert.deepEqual(await by({ bodyText: 'other' }), ['invalid', 'unsupported']);
  assert.deepEqual(await by({ bodyHtml: '<p>other</p>' }), ['invalid', 'unsupported']);
  assert.deepEqual(await by({ attachments: stored.attachments.slice(1) }), ['invalid', 'unsupported']);
  assert.deepEqual(await by({ attachments: stored.attachments.map((a) => ({ ...a, sha256: '0' })) }), ['invalid', 'unsupported']);
  assert.deepEqual(await by({ fromAddr: 'boss@victim.example' }), ['valid-untrusted', 'address-mismatch']);
});

// ── sender and signer address ────────────────────────────────────────────────
test('the address: any rfc822Name, case and IDN spelling do not matter', async () => {
  const two = await check(sign(leaf('', { san: [{ type: 1, value: 'old@victim.example' }, { type: 1, value: 'CEO@Victim.Example' }] })));
  assert.deepEqual([two.status, two.signerEmail], ['trusted', 'ceo@victim.example']);
  const idn = await check(sign(leaf('ceo@xn--mller-kva.example')), { from: [Buffer.from('From: ceo@müller.example').toString('latin1')] });
  assert.equal(idn.status, 'trusted');
});

// ── content ──────────────────────────────────────────────────────────────────
test('altered content and a foreign key → altered', async () => {
  for (const v of [
    await check(sign(), { part: PART.replace('noon', 'nine') }),
    await check(signCms(PART, ceo, newKeys().privateKey)),
  ]) assert.deepEqual([...verdict(v), v.signerEmail, v.signerName, v.fromMatches], ['invalid', 'altered', undefined, undefined, undefined]);
});

test('line ends: a message converted to LF still verifies', async () => {
  const raw = Buffer.from(signedMail(sign()).toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  assert.equal((await verifyIncomingSmime(raw, { roots })).status, 'trusted');
});

test('a signed part with HTML only', async () => {
  const part = 'Content-Type: text/html; charset=utf-8\r\n\r\n<p>hello <b>you</b></p>';
  assert.deepEqual(verdict(await check(sign(ceo, {}, part), { part })), ['trusted', null]);
});

test('HTML, attachments and nested parts in the signed part are bound to what is shown', async () => {
  const part = ['Content-Type: multipart/mixed; boundary="I1"', '', '--I1', 'Content-Type: multipart/alternative; boundary="I2"', '',
    '--I2', 'Content-Type: text/plain', '', 'hello', '--I2', 'Content-Type: text/html', '', '<p>hello <img src="cid:x@y"></p>', '--I2--',
    '--I1', 'Content-Type: image/png; name="a.png"', 'Content-ID: <x@y>', 'Content-Transfer-Encoding: base64', '', 'iVBORw0KGgo=',
    '--I1', 'Content-Type: application/pdf', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment', '', 'JVBERi0=', '--I1--'].join('\r\n');
  const v = await check(sign(ceo, {}, part), { part });
  assert.deepEqual(verdict(v), ['trusted', null], v.detail);
});

// ── structure of the signature ───────────────────────────────────────────────
test('signatures that cannot be evaluated → unsupported', async () => {
  const { oids } = forge.pki;
  const without = (oid: string): SignOpts => ({ attributes: (attrs) => attrs.filter((a) => forge.asn1.derToOid((a.value as forge.asn1.Asn1[])[0]!.value as string) !== oid) });
  const cases: Array<[string, SignOpts]> = [
    ['no signed attributes', { noAttributes: true }],
    ['without content type', without(oids['contentType']!)],
    ['without message digest', without(oids['messageDigest']!)],
    ['message digest twice', { attributes: (attrs) => [...attrs, attrs[1]!] }],
    ['two signers', { signers: 2 }],
    ['no signer', { signedData: (f) => { f.at(-1)!.value = []; } }],
    ['no certificate', { signedData: (f) => { f[3]!.value = []; } }],
    ['embedded content next to the detached part', { embedded: true }],
    ['two digest algorithms', { signedData: (f) => {
      const info = (f.at(-1)!.value as forge.asn1.Asn1[])[0]!.value as forge.asn1.Asn1[];
      ((info[4]!.value as forge.asn1.Asn1[])[0]!).value = forge.asn1.oidToDer('1.2.840.113549.1.1.13').getBytes(); // sha512WithRSA, digest sha256
    } }],
  ];
  for (const [name, o] of cases) assert.deepEqual(verdict(await check(sign(ceo, o))), ['invalid', 'unsupported'], name);
  for (const garbage of ['', 'AAAA', 'MIAGCSqGSIb3DQEHAqCA']) assert.deepEqual(verdict(await check(garbage)), ['invalid', 'unsupported'], garbage);
});

// ── certificate ──────────────────────────────────────────────────────────────
test('weak: SHA-1, short keys', async () => {
  assert.deepEqual(verdict(await check(sign(ceo, { digest: 'sha1' }))), ['valid-untrusted', 'weak'], 'message digest');
  assert.deepEqual(await withCert({ sha1: true }), ['valid-untrusted', 'weak'], 'certificate signature');
  const short = newKeys(1024);
  const cert = makeCert('CEO', 'ceo@victim.example', short.publicKey, issuer);
  assert.deepEqual(verdict(await check(signCms(PART, cert, short.privateKey))), ['valid-untrusted', 'weak'], 'RSA 1024');
  const ca = makeCert('Short CA', '', short.publicKey, issuer, true);
  assert.deepEqual(verdict(await check(sign(leaf('ceo@victim.example', {}, 'CEO', { cert: ca, key: short.privateKey }), { extra: [ca] }))), ['valid-untrusted', 'weak'], 'CA with RSA 1024');
});

test('not for e-mail: key usage without signing, TLS purpose, no purpose', async () => {
  assert.deepEqual(await withCert({ keyUsage: { keyEncipherment: true } }), ['valid-untrusted', 'not-for-email']);
  assert.deepEqual(await withCert({ eku: { serverAuth: true } }), ['valid-untrusted', 'not-for-email']);
  assert.deepEqual(await withCert({ eku: null }), ['valid-untrusted', 'not-for-email']);
  assert.deepEqual(await withCert({ keyUsage: { nonRepudiation: true } }), ['trusted', null]);
});

test('validity is judged at the arrival, not at the claimed signing time', async () => {
  const window = { from: days(-400), to: days(-30) };
  assert.deepEqual(await withCert(window), ['valid-untrusted', 'expired']);
  const v = await check(sign(leaf('ceo@victim.example', window), { signingTime: days(-60) }));
  assert.deepEqual([...verdict(v), v.signerEmail], ['valid-untrusted', 'expired', 'ceo@victim.example'], 'back-dated signing time');
  assert.deepEqual(await withCert({ from: days(2) }), ['valid-untrusted', 'not-yet-valid']);
  // expired after the arrival: the verdict of the arrival stands (root valid since 100 days)
  const old = makeCert('Old Root', '', rootKeys.publicKey, rootKeys.privateKey, true, { from: days(-100) });
  const past = await verifyIncomingSmime(signedMail(sign(leaf('ceo@victim.example', { from: days(-90), to: days(-10) }, 'CEO', { cert: old, key: rootKeys.privateKey }))), { roots: [x509(old)], now: days(-20) });
  assert.deepEqual([...verdict(past), past.checkedAt?.slice(0, 10)], ['trusted', null, days(-20).toISOString().slice(0, 10)]);
});

test('chain: intermediates need the CA rights; limits that are not evaluated are not confirmed', async () => {
  const caKeys = newKeys();
  const via = async (o: CertOpts, ca = true, extra: CertOpts = {}) => {
    const inter = makeCert('Intermediate', '', caKeys.publicKey, issuer, ca, o);
    return verdict(await check(sign(leaf('ceo@victim.example', extra, 'CEO', { cert: inter, key: caKeys.privateKey }), { extra: [inter] })));
  };
  const untrusted = ['valid-untrusted', 'untrusted-issuer'];
  assert.deepEqual(await via({}), ['trusted', null]);
  assert.deepEqual(await via({ pathLen: 0 }), ['trusted', null]);
  assert.deepEqual(await via({}, false), untrusted, 'not a CA');
  assert.deepEqual(await via({ keyUsage: { keyCertSign: true } }, false), untrusted, 'not a CA, but with the key usage of one');
  assert.deepEqual(await via({ keyUsage: { digitalSignature: true } }), untrusted, 'may not sign certificates');
  assert.deepEqual(await via({ eku: { serverAuth: true } }), untrusted, 'CA for TLS only');
  assert.deepEqual(await via({ from: days(-9), to: days(-2) }), untrusted, 'expired CA');
  // name constraints: permitted e-mail host other.example (address outside) / victim.example (inside)
  for (const host of ['other.example', 'victim.example']) {
    const n = String.fromCharCode(host.length);
    const value = `\x30${String.fromCharCode(host.length + 6)}\xa0${String.fromCharCode(host.length + 4)}\x30${String.fromCharCode(host.length + 2)}\x81${n}${host}`;
    for (const critical of [true, false]) assert.deepEqual(await via({ extra: [{ id: '2.5.29.30', critical, value }] }), untrusted, `${host} ${critical}`);
  }
  const unknown = { id: '1.3.6.1.4.1.99999.1', value: '\x05\x00' };
  assert.deepEqual(await via({ extra: [{ ...unknown, critical: true }] }), untrusted, 'unknown critical extension of the CA');
  assert.deepEqual(await via({}, true, { extra: [{ ...unknown, critical: true }] }), untrusted, '… of the signer');
  assert.deepEqual(await via({}, true, { extra: [unknown] }), ['trusted', null], 'not critical: may be ignored');
  // path length: root(0) → intermediate → signer
  const shortRoot = makeCert('Short Root', '', rootKeys.publicKey, rootKeys.privateKey, true, { pathLen: 0 });
  const inter = makeCert('Intermediate', '', caKeys.publicKey, { cert: shortRoot, key: rootKeys.privateKey }, true);
  const v = await verifyIncomingSmime(signedMail(sign(leaf('ceo@victim.example', {}, 'CEO', { cert: inter, key: caKeys.privateKey }), { extra: [inter] })), { roots: [x509(shortRoot)] });
  assert.deepEqual(verdict(v), untrusted, 'path length');
  // certificates that only name the root as their issuer: signed with another key
  const forger = { cert: root, key: caKeys.privateKey };
  assert.deepEqual(verdict(await check(sign(leaf('ceo@victim.example', {}, 'CEO', forger)))), untrusted, 'signer not issued by the root it names');
  const forged = makeCert('Intermediate', '', caKeys.publicKey, forger, true);
  assert.deepEqual(verdict(await check(sign(leaf('ceo@victim.example', {}, 'CEO', { cert: forged, key: caKeys.privateKey }), { extra: [forged] }))), untrusted, 'intermediate not issued by the root it names');
  // the signer's own certificate among the anchors is no authority
  const self = makeCert('CEO', 'ceo@victim.example', keys.publicKey, keys.privateKey);
  assert.deepEqual(verdict(await verifyIncomingSmime(signedMail(sign(self)), { roots: [x509(self)] })), untrusted);
});

// ── what counts as signed or encrypted ───────────────────────────────────────
test('only the root of the message counts', async () => {
  const none = { v: SMIME_VERDICT_VERSION, encrypted: false, signed: false, status: null, reason: null };
  assert.deepEqual(await verifyIncomingSmime(Buffer.from('From: a@b.c\r\nContent-Type: text/plain\r\n\r\nhi\r\n')), none);
  assert.deepEqual(await verifyIncomingSmime(Buffer.from('')), none);
  const inner = signedMail(sign()).toString('latin1').replace(/^[\s\S]*?(?=Content-Type)/, '');
  const mixed = (parts: string[]) => Buffer.from(['From: a@b.example', 'Content-Type: multipart/mixed; boundary=M', '', ...parts.flatMap((p) => ['--M', p]), '--M--', ''].join('\r\n'), 'latin1');
  assert.deepEqual(await verifyIncomingSmime(mixed(['Content-Type: text/plain\r\n\r\nhi', sigPart(sign()).join('\r\n')])), none, 'stray smime.p7s');
  assert.deepEqual(await verifyIncomingSmime(mixed([inner, 'Content-Type: text/plain\r\n\r\nlist footer'])), none, 'signed mail inside a list mail');
  for (const p of ['"application/pgp-signature"', 'application/pgp-signature']) {
    const pgp = Buffer.from(['From: a@b.example', `Content-Type: multipart/signed; micalg=pgp-sha256; protocol=${p}; boundary=b`, '',
      '--b', 'Content-Type: text/plain', '', 'hi', '--b', 'Content-Type: application/pgp-signature', '', 'x', '--b--', ''].join('\r\n'));
    assert.deepEqual(await verifyIncomingSmime(pgp), none, 'OpenPGP');
  }
  const { signaturePart, ...off } = await verifyIncomingSmime(signedMail(sign()), { verify: false, now: days(-3) });
  assert.match(signaturePart ?? '', /^[0-9a-f]{64}$/, 'known without a check');
  assert.deepEqual({ ...off, skippedAt: off.skippedAt?.slice(0, 10) }, { ...none, signed: true, skippedAt: days(-3).toISOString().slice(0, 10) }, 'check switched off');
});

test('opaque signed mail: the same checks over the content it carries', async () => {
  const P7M = 'application/pkcs7-mime; smime-type=signed-data; name="smime.p7m"';
  const opaque = (sig: string, o: { type?: string; from?: string[]; head?: string[] } = {}) => Buffer.from([...(o.from ?? ['From: ceo@victim.example']), 'MIME-Version: 1.0',
    `Content-Type: ${o.type ?? P7M}`, ...(o.head ?? []), 'Content-Transfer-Encoding: base64', '', sig, ''].join('\r\n'), 'latin1');
  const by = async (raw: Buffer) => verdict(await verifyIncomingSmime(raw, { roots }));
  const embedded = sign(ceo, { embedded: true });
  for (const type of [P7M, 'application/x-pkcs7-mime; name="smime.p7m"', 'application/octet-stream; name="smime.p7m"']) {
    const v = await verifyIncomingSmime(opaque(embedded, { type }), { roots });
    assert.deepEqual([v.encrypted, v.signed, ...verdict(v), v.signerEmail], [false, true, 'trusted', null, 'ceo@victim.example'], type);
  }
  assert.equal((await verifyIncomingSmime(opaque(embedded, { type: 'application/pkcs7-mime; smime-type=certs-only; name="smime.p7c"' }))).signed, false);
  assert.deepEqual(await by(opaque(sign(attacker, { embedded: true }))), ['valid-untrusted', 'address-mismatch']);
  assert.deepEqual(await by(opaque(embedded, { from: ['From: ceo@victim.example', 'From: attacker@evil.example'] })), ['valid-untrusted', 'address-mismatch']);
  const unsupported = ['invalid', 'unsupported'];
  assert.deepEqual(await by(opaque(embedded, { head: ['Content-Type: text/plain'] })), unsupported, 'two Content-Type fields');
  assert.deepEqual(await by(opaque(sign())), unsupported, 'without content');
  const altered = Buffer.from(Buffer.from(embedded, 'base64').toString('latin1').replace('noon', 'nine'), 'latin1');
  assert.deepEqual(await by(opaque(wrap(altered.toString('base64')))), ['invalid', 'altered']);

  // streaming writers: indefinite lengths and the content in segments; what is checked is what unwrapSigned() shows
  const [text, tlv] = [Buffer.from(PART, 'latin1'), (tag: number, ...c: Buffer[]) => Buffer.concat([Buffer.from([tag, 0x80]), ...c, Buffer.alloc(2)])];
  const segment = (b: Buffer) => Buffer.concat([Buffer.from([4, b.length]), b]);
  const inside = (content: Buffer, raw = Buffer.from(embedded, 'base64')) => {
    const oid = Buffer.from('06092a864886f70d010701', 'hex');
    const p = raw.indexOf(oid); // 30 len oid a0 len 04 len text
    const head = 2;
    assert.ok(raw[p - head] === 0x30 && raw.indexOf(text) > p);
    const outer = raw.subarray(raw.indexOf(Buffer.from('06092a864886f70d010702', 'hex')), raw.indexOf(Buffer.from('06092a864886f70d010702', 'hex')) + 11);
    const versionAndDigests = raw.subarray(raw.indexOf(Buffer.from('020101', 'hex')), p - head);
    return tlv(0x30, outer, tlv(0xa0, tlv(0x30, versionAndDigests, tlv(0x30, oid, content), raw.subarray(raw.indexOf(text) + text.length))));
  };
  const cut = (...at: number[]) => [...at, text.length].map((to, i) => segment(text.subarray(at[i - 1] ?? 0, to)));
  const segments = { two: tlv(0x24, ...cut(20)), nested: tlv(0x24, tlv(0x24, ...cut(5, 9).slice(0, 2)), segment(text.subarray(9))) };
  for (const [name, content] of Object.entries(segments)) {
    const der = inside(tlv(0xa0, content));
    assert.deepEqual(await by(opaque(wrap(der.toString('base64')))), ['trusted', null], name);
    assert.deepEqual(unwrapSigned(der), text, name);
  }
  for (const [name, content] of Object.entries({
    'two contents': Buffer.concat([tlv(0xa0, segment(text)), tlv(0xa0, segment(Buffer.from('EVIL')))]),
    'two octet strings': tlv(0xa0, segment(text), segment(Buffer.from('EVIL'))),
    'another tag': tlv(0xa1, segment(text)),
    'no octet string': tlv(0xa0, tlv(0x30, segment(text))),
  })) assert.deepEqual(await by(opaque(wrap(inside(content).toString('base64')))), unsupported, name);
});

// ── certificates of this server (docs/plans/smime-security.md 4) ─────────────
test('a certificate this server holds for the sender is trusted, without any anchor', async () => {
  const at = days(-1 / 24);
  const ca = { cert: makeCert('Org CA', '', rootKeys.publicKey, rootKeys.privateKey, true, { extra: [{ id: '2.5.29.30', critical: true, value: '\x30\x00' }] }), key: rootKeys.privateKey };
  const names = (...a: string[]) => leaf('', { san: a.map((value) => ({ type: 1, value })) }, 'Another Name', ca);
  type Own = { addresses: string[]; revokedAt: Date | null; ownerName: string };
  const store = new Map<string, Own>();
  const fp = (c: ReturnType<typeof leaf>) => x509(c).fingerprint256.replaceAll(':', '').toLowerCase();
  const hold = (cert: ReturnType<typeof leaf>, addresses: string[], o: Partial<Own> = {}) => { store.set(fp(cert), { addresses, revokedAt: null, ownerName: 'Carla\u202e Example', ...o }); return cert; };
  let asked: string[] = [];
  const ownCertificate = async (fingerprint: string) => { asked.push(fingerprint); return store.get(fingerprint) ?? null; };
  const by = async (raw: Buffer, o: Parameters<typeof verifyIncomingSmime>[1] = {}) => verifyIncomingSmime(raw, { roots: [], now: at, ownCertificate, ...o });
  const from = (address: string) => ({ from: [`From: CEO <${address}>`] });

  const mine = hold(names('ceo@victim.example', 'sales@victim.example'), ['ceo@victim.example', 'sales@victim.example']);
  const v = await by(signedMail(sign(mine)));
  assert.deepEqual([...verdict(v), v.signerEmail, v.signerName, v.fromMatches, v.certFp], ['trusted', null, 'ceo@victim.example', 'Carla Example', true, fp(mine)], 'the name of the mailbox');
  assert.deepEqual(verdict(await by(signedMail(sign(mine), from('Sales@Victim.Example')))), ['trusted', null], 'alias');
  const team = hold(names('team@victim.example'), ['team@victim.example'], { ownerName: 'Team' });
  assert.deepEqual([(await by(signedMail(sign(team), from('team@victim.example')))).signerName], ['Team'], 'shared mailbox');
  const idn = hold(names('ceo@xn--mller-kva.example'), ['ceo@xn--mller-kva.example']);
  assert.equal((await by(signedMail(sign(idn), { from: [Buffer.from('From: ceo@müller.example').toString('latin1')] }))).status, 'trusted');

  const mismatch = ['valid-untrusted', 'address-mismatch'];
  assert.deepEqual(verdict(await by(signedMail(sign(team)))), mismatch, 'certificate of another mailbox');
  assert.deepEqual(verdict(await by(signedMail(sign(mine), from('old@victim.example')))), mismatch, 'never an address of it');
  assert.deepEqual(verdict(await by(signedMail(sign(hold(names('ceo@victim.example', 'gone@victim.example'), ['ceo@victim.example'])), from('gone@victim.example')))), mismatch, 'the server no longer lists the address');
  // an address removed: the certificate that names it was withdrawn at that time (activateCertificate, 'revoke')
  const before = hold(names('ceo@victim.example', 'removed@victim.example'), ['ceo@victim.example', 'removed@victim.example'], { revokedAt: at });
  for (const address of ['ceo@victim.example', 'removed@victim.example']) {
    const raw = signedMail(sign(before), from(address));
    const revoked = await by(raw);
    assert.deepEqual([...verdict(revoked), revoked.signerName, revoked.certFp], ['valid-untrusted', 'revoked', undefined, fp(before)], `${address}: withdrawn at the arrival`);
    assert.equal((await by(raw, { now: new Date(at.getTime() - 1000) })).status, 'trusted', `${address}: withdrawn afterwards`);
  }

  // what this server does not hold is not trusted, whoever issued it
  const untrusted = ['valid-untrusted', 'untrusted-issuer'];
  assert.deepEqual(verdict(await by(signedMail(sign(names('ceo@victim.example'), { extra: [ca.cert] })))), untrusted, 'the same CA key');
  const twin = names('ceo@victim.example');
  const other = newKeys();
  twin.serialNumber = mine.serialNumber;
  twin.publicKey = other.publicKey;
  twin.sign(ca.key, forge.md.sha256.create());
  for (const extra of [[mine], []]) {
    assert.notEqual((await by(signedMail(signCms(PART, twin, other.privateKey, { extra })))).status, 'trusted', 'issuer and serial of a held certificate, another key');
  }
  assert.deepEqual(verdict(await by(signedMail(signCms(PART, mine, other.privateKey)))), ['invalid', 'altered']);

  // only the issuer is replaced by the lookup; a withdrawn certificate is not saved by an anchor
  const late = hold(leaf('ceo@victim.example', { from: days(-9), to: days(-2) }), ['ceo@victim.example']);
  assert.deepEqual(verdict(await by(signedMail(sign(late)))), ['valid-untrusted', 'expired']);
  const tls = hold(leaf('ceo@victim.example', { eku: { serverAuth: true } }), ['ceo@victim.example']);
  assert.deepEqual(verdict(await by(signedMail(sign(tls)))), ['valid-untrusted', 'not-for-email']);
  assert.deepEqual(verdict(await by(signedMail(sign(mine, { digest: 'sha1' })))), ['valid-untrusted', 'weak']);
  const publicCa = hold(leaf('ceo@victim.example'), ['ceo@victim.example'], { revokedAt: days(-2) });
  assert.deepEqual(verdict(await by(signedMail(sign(publicCa)), { roots, now: new Date() })), ['valid-untrusted', 'revoked']);

  // asked only about a correct signature over what is shown
  asked = [];
  await by(signedMail(sign(mine), { part: PART.replace('noon', 'nine') }));
  await by(signedMail(sign(mine), { after: ['--B1', 'Content-Type: text/plain', '', 'UNSIGNED'] }));
  await by(signedMail(sign(mine)), { stored: { fromAddr: 'ceo@victim.example', bodyText: 'other', bodyHtml: '', attachments: [] } });
  await by(signedMail(sign(mine)), { verify: false });
  assert.deepEqual(asked, []);
  // not readable: checked later, with this arrival time
  const later = await by(signedMail(sign(mine)), { ownCertificate: async () => { throw new Error('no database'); } });
  assert.deepEqual([later.signed, ...verdict(later), later.skippedAt], [true, null, null, at.toISOString()]);
});

// ── cost ─────────────────────────────────────────────────────────────────────
test('crafted mail: bounded work', async () => {
  const big = (bits: number) => new forge.jsbn.BigInteger('1' + '0'.repeat(bits / 4 - 1) + '1', 16);
  const odd = (n: forge.jsbn.BigInteger, e: forge.jsbn.BigInteger) => makeCert('CEO', 'ceo@victim.example', forge.pki.setRsaPublicKey(n, e), issuer);
  const e3 = new forge.jsbn.BigInteger('10001', 16);
  const caKeys = newKeys();
  // certificates that all issue each other: the same name and key
  const mesh = Array.from({ length: 31 }, () => makeCert('Mesh', '', caKeys.publicKey, caKeys.privateKey, true));
  const nested = (n: number) => wrap(Buffer.concat([Buffer.alloc(2 * n, Buffer.from([0x30, 0x80])), Buffer.alloc(2 * n)]).toString('base64'));
  // a correctly signed part with 500 nested multiparts: parsed twice
  const deep = Array.from({ length: 500 }, (_, i) => `Content-Type: multipart/mixed; boundary="n${i}"\r\n\r\n--n${i}`).join('\r\n') + '\r\n' + PART;
  const manyNames = leaf('', { san: Array.from({ length: 20_000 }, (_, i) => ({ type: 1, value: `a${i}@victim.example` })) });
  const longName = makeCert('x '.repeat(450_000), 'ceo@victim.example', keys.publicKey, issuer);
  const subjects = (n: number) => {
    const cert = leaf('ceo@victim.example');
    cert.setSubject(Array.from({ length: n }, (_, i) => ({ shortName: 'CN', value: `n${i}` })));
    cert.sign(issuer.key, forge.md.sha256.create());
    return cert;
  };
  const opaque = (body: string) => Buffer.from(['From: ceo@victim.example', 'Content-Type: application/pkcs7-mime; smime-type=signed-data; name="smime.p7m"', 'Content-Transfer-Encoding: base64', '', body, ''].join('\r\n'), 'latin1');
  const head = Buffer.from('308006092a864886f70d010702a0803080020101310030' + '8006092a864886f70d010701a0802480', 'hex');
  const segments = (n: number) => opaque(wrap(Buffer.concat([head, Buffer.alloc(3 * n, Buffer.from([4, 1, 0x41])), Buffer.alloc(14)]).toString('base64')));
  const cases: Array<[string, Buffer, string?]> = [
    ['a common name of 900 KB', signedMail(sign(longName)), 'trusted'],
    ['a subject with 11,000 names', signedMail(sign(subjects(11_000))), 'trusted'],
    ['30 subjects with 350 names', signedMail(sign(ceo, { extra: Array.from({ length: 30 }, () => subjects(350)) })), 'trusted'],
    ['opaque, 5,000,000 segments', segments(5_000_000), 'invalid'],
    ['opaque, 40,000 segments, no signer', segments(40_000), 'invalid'],
    ['opaque, content of 20 MB', opaque(sign(ceo, { embedded: true }, PART + 'x'.repeat(20_000_000))), 'trusted'],
    ['opaque, 2 MB beside the content', opaque(sign(ceo, { embedded: true, extra: [leaf('', { extra: [{ id: '1.2.3.4', value: 'x'.repeat(2_000_000) }] })] })), 'invalid'],
    ['MIME nesting', signedMail(sign(ceo, {}, deep), { part: deep })],
    ['20,000 addresses in a certificate', signedMail(sign(manyNames)), 'valid-untrusted'],
    ['100,000 body parts', signedMail(sign(), { after: Array<string>(100_000).fill('--B1\r\n\r\nx') }), 'invalid'],
    ['100,000 unclosed quotes and parameters', signedMail(sign(), { params: `boundary="B1"${'; a="'.repeat(10_000)}` }), 'trusted'],
    ['ASN.1 nesting', signedMail(nested(100_000)), 'invalid'],
    ['ASN.1 elements', signedMail(wrap(Buffer.concat([Buffer.from([0x30, 0x83, 0x0b, 0xb8, 0x00]), Buffer.alloc(768_000, Buffer.from([5, 0]))]).toString('base64'))), 'invalid'],
    ['signature of 20 MB', signedMail(wrap(Buffer.alloc(20_000_000, 0x30).toString('base64'))), 'invalid'],
    ['100 certificates', signedMail(sign(ceo, { extra: Array(100).fill(root) })), 'invalid'],
    ['RSA exponent of 2048 bits', signedMail(sign(odd(keys.publicKey.n, big(2048)))), 'invalid'],
    ['RSA key of 16384 bits', signedMail(sign(odd(big(16_384), e3))), 'invalid'],
    ['CAs issuing each other', signedMail(sign(leaf('ceo@victim.example', {}, 'CEO', { cert: mesh[0]!, key: caKeys.privateKey }), { extra: mesh })), 'valid-untrusted'],
  ];
  for (const [name, raw, status] of cases) {
    const start = performance.now();
    const v = await verifyIncomingSmime(raw, { roots });
    const ms = performance.now() - start;
    assert.ok(v.signed, name);
    if (status) assert.equal(v.status, status, `${name}: ${v.detail}`);
    assert.ok(ms < 5000, `${name}: ${Math.round(ms)} ms`);
    console.log(name, Math.round(ms), 'ms', v.status, v.detail ?? v.reason);
  }
});
