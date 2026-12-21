/**
 * Transport-rule disclaimer (10.9.6): inserted as ASCII HTML character
 * references, the body bytes around it stay unchanged.
 * Run: node --import tsx --test src/transport-rules-disclaimer.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const { applyOutcomeToBuffer } = await import('./transport-rules.js');

test('the disclaimer is ASCII (character references) and a Latin-1 body keeps its bytes', () => {
  const head = 'Subject: x\r\nContent-Type: text/html; charset=iso-8859-1\r\n\r\n';
  const raw = Buffer.concat([Buffer.from(head), Buffer.from('<html><body>Gr\xfc\xdfe</body></html>', 'latin1')]);
  const out = applyOutcomeToBuffer(raw, {
    rejected: false, quarantined: false, redirectedTo: [], additionalRcpts: [], removedRcpts: [],
    headerAdds: [], headerRemoves: [], subjectPrefix: '', subjectSuffix: '', appliedRuleIds: ['r1'],
    disclaimerHtml: '<p>Diese E-Mail enthält 🔒</p>',
  } as Parameters<typeof applyOutcomeToBuffer>[1]);
  const body = out.subarray(head.length);
  assert.equal(body.toString('latin1'), '<html><body>Gr\xfc\xdfe<p>Diese E-Mail enth&#228;lt &#128274;</p>\r\n</body></html>');
});

// ── 10.24.x audit: byte-safe headers, disclaimer only into decoded body parts ──

const { parseRawMessage } = await import('./mime/index.js');
type Outcome = Parameters<typeof applyOutcomeToBuffer>[1];
const outcome = (o: Partial<Outcome>): Outcome => ({
  rejected: false, quarantined: false, redirectedTo: [], additionalRcpts: [], removedRcpts: [],
  headerAdds: [], headerRemoves: [], subjectPrefix: '', subjectSuffix: '', disclaimerHtml: '', appliedRuleIds: ['r1'], ...o,
});
const DISCLAIMER = '\n<div style="color:#666">Vertraulich: enth&auml;lt Gr\u00fc\u00dfe &amp; mehr</div>';

test('8-bit header bytes (raw latin1 and raw UTF-8) survive a header-adding rule byte-identically', () => {
  const head = Buffer.concat([
    Buffer.from('From: a@x.test\r\nSubject: Gr', 'latin1'), Buffer.from([0xfc, 0xdf]), Buffer.from('e\r\nX-Name: K', 'latin1'),
    Buffer.from([0xc3, 0xb6]), Buffer.from('ln', 'latin1'),
  ]);
  const raw = Buffer.concat([head, Buffer.from('\r\n\r\nbody\r\n')]);
  const out = applyOutcomeToBuffer(raw, outcome({ headerAdds: [{ name: 'X-Rule', value: 'yes' }] }));
  assert.ok(out.equals(Buffer.concat([head, Buffer.from('\r\nX-Rule: yes\r\n\r\nbody\r\n')])));
});

test('a non-ASCII header value and subject prefix are RFC 2047 encoded-words and decode back', async () => {
  const raw = Buffer.from('From: a@x.test\r\nSubject: Hallo\r\n\r\nbody\r\n');
  const out = applyOutcomeToBuffer(raw, outcome({ headerAdds: [{ name: 'X-Note', value: 'Pr\u00fcfung ok' }], subjectPrefix: '[Extern \u2013 gepr\u00fcft] ' }));
  assert.ok(!/[^\x00-\x7f]/.test(out.toString('latin1')), 'header stays ASCII');
  const parsed = await parseRawMessage(out);
  assert.equal(parsed.subject, '[Extern \u2013 gepr\u00fcft] Hallo');
  assert.match(out.toString(), /^X-Note: =\?UTF-8\?Q\?Pr=C3=BCfung\?= ok$/m);
});

test('an empty Subject with a prefix keeps the next header field intact', () => {
  const raw = Buffer.from('Subject:\r\nX-Next: 1\r\n\r\nbody');
  const out = applyOutcomeToBuffer(raw, outcome({ subjectPrefix: '[EXT] ' }));
  assert.equal(out.toString(), 'Subject: [EXT] \r\nX-Next: 1\r\n\r\nbody');
});

test('disclaimer into a base64 text/plain part decodes correctly', async () => {
  const text = 'Hallo Welt, Gr\u00fc\u00dfe.\r\n';
  const raw = Buffer.from('From: a@x.test\r\nSubject: s\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n'
    + Buffer.from(text, 'utf8').toString('base64') + '\r\n');
  const out = applyOutcomeToBuffer(raw, outcome({ disclaimerHtml: DISCLAIMER }));
  const parsed = await parseRawMessage(out);
  assert.equal(parsed.bodyText.replace(/\r\n/g, '\n'), 'Hallo Welt, Gr\u00fc\u00dfe.\n\nVertraulich: enth\u00e4lt Gr\u00fc\u00dfe & mehr\n');
});

test('disclaimer into a latin1 quoted-printable text/plain part: converted to UTF-8, still decodes', async () => {
  const raw = Buffer.from('Subject: s\r\nContent-Type: text/plain; charset="iso-8859-1"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nGr=FC=DFe\r\n');
  const out = applyOutcomeToBuffer(raw, outcome({ disclaimerHtml: DISCLAIMER }));
  assert.match(out.toString(), /charset="?utf-8"?/i);
  const parsed = await parseRawMessage(out);
  assert.equal(parsed.bodyText.replace(/\r\n/g, '\n'), 'Gr\u00fc\u00dfe\n\nVertraulich: enth\u00e4lt Gr\u00fc\u00dfe & mehr\n');
});

test('disclaimer into multipart/alternative reaches both parts; the rest stays byte-identical', async () => {
  const pre = 'From: a@x.test\r\nSubject: s\r\nContent-Type: multipart/alternative; boundary="b1"\r\n\r\npreamble\r\n';
  const raw = Buffer.from(pre
    + '--b1\r\nContent-Type: text/plain; charset=us-ascii\r\n\r\nplain body\r\n'
    + '--b1\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<html><body><p>html =C3=BC body</p></body></html>\r\n'
    + '--b1--\r\nepilogue\r\n');
  const out = applyOutcomeToBuffer(raw, outcome({ disclaimerHtml: DISCLAIMER }));
  const s = out.toString('latin1');
  assert.ok(s.startsWith(pre), 'header + preamble unchanged');
  assert.ok(s.endsWith('\r\n--b1--\r\nepilogue\r\n'), 'close delimiter + epilogue unchanged');
  const parsed = await parseRawMessage(out);
  assert.match(parsed.bodyText, /plain body\r?\n\r?\nVertraulich: enth\u00e4lt Gr\u00fc\u00dfe & mehr/);
  assert.match(parsed.bodyHtml, /html \u00fc body<\/p>\s*<div style="color:#666">Vertraulich: enth(?:&auml;|\u00e4)lt Gr(?:&#252;|\u00fc)(?:&#223;|\u00df)e &amp; mehr<\/div>\s*<\/body>/);
});

test('CR/LF in a header-add value or subject affix cannot start a new header field', () => {
  const raw = Buffer.from('From: a@x.test\r\nSubject: s\r\n\r\nbody');
  const out = applyOutcomeToBuffer(raw, outcome({
    headerAdds: [{ name: 'X-Tag', value: 'a\r\nBcc: evil@x.test' }], subjectPrefix: '[A]\r\nX-Evil: 1\n', subjectSuffix: '\r\nX-Evil2: 2',
  })).toString();
  assert.equal(out, 'From: a@x.test\r\nSubject: [A] X-Evil: 1 s X-Evil2: 2\r\nX-Tag: a Bcc: evil@x.test\r\n\r\nbody');
});

test('HTML disclaimer uses the part\'s LF line ending', () => {
  const raw = Buffer.from('Subject: s\r\nContent-Type: text/html\r\n\r\n<html>\n<body>x\n</body>\n</html>\n');
  const out = applyOutcomeToBuffer(raw, outcome({ disclaimerHtml: '\n<div>d</div>' })).toString();
  assert.ok(out.endsWith('\r\n\r\n<html>\n<body>x\n\n<div>d</div>\n</body>\n</html>\n'));
});

test('ASCII-labelled text/plain with raw UTF-8 bytes: decoded as UTF-8 and relabelled, not mojibake', async () => {
  const raw = Buffer.concat([Buffer.from('Subject: s\r\nContent-Type: text/plain\r\n\r\n'), Buffer.from('Gr\u00fc\u00dfe\r\n', 'utf8')]);
  const out = applyOutcomeToBuffer(raw, outcome({ disclaimerHtml: DISCLAIMER }));
  assert.match(out.toString(), /charset=utf-8/);
  const parsed = await parseRawMessage(out);
  assert.equal(parsed.bodyText.replace(/\r\n/g, '\n'), 'Gr\u00fc\u00dfe\n\nVertraulich: enth\u00e4lt Gr\u00fc\u00dfe & mehr\n');
});

test('ASCII-labelled text/plain with 8-bit bytes that are not UTF-8 is left untouched', () => {
  const raw = Buffer.concat([Buffer.from('Subject: s\r\nContent-Type: text/plain; charset=us-ascii\r\n\r\nGr'), Buffer.from([0xfc, 0xdf]), Buffer.from('e\r\n')]);
  const out = applyOutcomeToBuffer(raw, outcome({ disclaimerHtml: DISCLAIMER }));
  assert.ok(out.equals(raw));
});

test('disclaimer: multipart/signed is left byte-identical', () => {
  const raw = Buffer.from('From: a@x.test\r\nSubject: s\r\nContent-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="s1"\r\n\r\n'
    + '--s1\r\nContent-Type: text/plain; charset=us-ascii\r\n\r\nsigned text\r\n'
    + '--s1\r\nContent-Type: application/pkcs7-signature; name="smime.p7s"\r\nContent-Transfer-Encoding: base64\r\n\r\nMIAGCSqG\r\n'
    + '--s1--\r\n');
  const out = applyOutcomeToBuffer(raw, outcome({ disclaimerHtml: DISCLAIMER }));
  assert.ok(out.equals(raw));
});

test('disclaimer: multipart/mixed only touches the body part, not a text attachment', async () => {
  const att = '--m1\r\nContent-Type: text/plain; name="notes.txt"\r\nContent-Disposition: attachment; filename="notes.txt"\r\n\r\nattached\r\n';
  const raw = Buffer.from('Subject: s\r\nContent-Type: multipart/mixed; boundary="m1"\r\n\r\n'
    + '--m1\r\nContent-Type: text/plain\r\n\r\nmain\r\n' + att + '--m1--\r\n');
  const out = applyOutcomeToBuffer(raw, outcome({ disclaimerHtml: DISCLAIMER }));
  const s = out.toString('latin1');
  assert.ok(s.includes(att), 'attachment unchanged');
  assert.match(s, /Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nmain\r\n\r\nVertraulich: enth=C3=A4lt/);
});
