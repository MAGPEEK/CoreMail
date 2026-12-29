/** Reading .vcf files of every version, merging, and the export (pure). All data is invented. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();
const { parseVcf, mergeContactCard, ContactIndex, VCF_MAX_CARDS } = await import('./vcard-import.js');
const { contentDisposition } = await import('./attachment-download.js');
const { exportContacts, vcardFileName } = await import('./vcard-export.js');
const { applyContactCard, contactCardFromVcard, setVcardPhoto, vcardPhoto } = await import('@coremail/storage');
const { countVcards, parseVcard } = await import('@coremail/core/vcard');

const file = (...lines: string[]) => Buffer.from([...lines, ''].join('\r\n'), 'latin1');
const utf8 = (...lines: string[]) => Buffer.from([...lines, ''].join('\r\n'), 'utf8');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(90, 7)]);

function read(buf: Buffer) {
  const r = parseVcf(buf);
  assert.ok(r && r !== 'too-large');
  return r;
}
const one = (buf: Buffer) => { const r = read(buf); assert.equal(r.cards.length, 1); return r.cards[0]!; };

test('2.1: quoted-printable with charsets and soft breaks, bare types, folded base64 photo', () => {
  const b64 = JPEG.toString('base64');
  const c = one(file(
    'BEGIN:VCARD', 'VERSION:2.1',
    'N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=B6rg;;;',
    'FN;CHARSET=ISO-8859-1;ENCODING=QUOTED-PRINTABLE:J=F6rg M=FC=', 'ller',
    'TEL;CELL;PREF:+49 170 5550101', 'EMAIL;INTERNET;WORK:joerg@example.test',
    'ORG:Meier, Schulz;Einkauf', 'NOTE;QUOTED-PRINTABLE:Zeile 1=0D=0AZeile 2; C:\\temp',
    'PHOTO;JPEG;ENCODING=BASE64:', ` ${b64.slice(0, 60)}`, ` ${b64.slice(60)}`, '',
    'URL:https://example.test', 'END:VCARD',
  ));
  assert.equal(c.card.displayName, 'Jörg Müller');
  assert.deepEqual([c.card.name.family, c.card.name.given], ['Müller', 'Jörg']);
  assert.deepEqual(c.card.phones, [{ type: 'mobile', value: '+49 170 5550101' }]);
  assert.deepEqual(c.card.emails, [{ type: 'work', value: 'joerg@example.test' }]);
  assert.deepEqual([c.card.company, c.card.department], ['Meier, Schulz', 'Einkauf']);
  assert.equal(c.card.notes, 'Zeile 1\nZeile 2; C:\\temp');
  assert.deepEqual(vcardPhoto(c.vcard)?.data, JPEG);
  assert.equal(c.card.urls[0]?.value, 'https://example.test');
  assert.match(c.vcard, /^BEGIN:VCARD\r\nVERSION:3\.0\r\n/);
  assert.doesNotMatch(c.vcard, /QUOTED|CHARSET|BASE64/);
});

test('3.0 and 4.0: a fold inside a UTF-8 character, BOM, unknown properties stay, 4.0 stays 4.0', () => {
  const name = Buffer.from('FN:Zoë Beispiel');
  const cut = name.indexOf(0xc3) + 1;
  const c = one(Buffer.concat([
    Buffer.from('\uFEFFBEGIN:VCARD\r\nVERSION:3.0\r\n'), name.subarray(0, cut), Buffer.from('\r\n '), name.subarray(cut),
    Buffer.from('\r\nitem1.EMAIL;TYPE=INTERNET:zoe@example.test\r\nitem1.X-ABLabel:Verein\r\nX-SPIEL:Schach\r\nEND:VCARD\r\n'),
  ]));
  assert.equal(c.card.displayName, 'Zoë Beispiel');
  assert.match(c.vcard, /item1\.X-ABLabel:Verein\r\nX-SPIEL:Schach/);
  const v4 = one(utf8('BEGIN:VCARD', 'VERSION:4.0', 'FN:Kai Probe', 'TEL;VALUE=uri;TYPE="voice,home":tel:+49-30-555', 'BDAY:--0412', 'END:VCARD'));
  assert.match(v4.vcard, /VERSION:4\.0/);
  assert.deepEqual(v4.card.phones, [{ type: 'home', value: '+49-30-555' }]);
  assert.equal(v4.card.birthday, '--04-12');
});

test('UTF-16 and Windows-1252 files without a charset', () => {
  const text = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Günther Test\r\nEND:VCARD\r\n';
  assert.equal(one(Buffer.from(`\uFEFF${text}`, 'utf16le')).card.displayName, 'Günther Test');
  assert.equal(one(Buffer.from(text, 'latin1')).card.displayName, 'Günther Test');
});

test('several cards: a broken one, a group and a nested AGENT card do not stop the rest', () => {
  const r = read(utf8(
    'BEGIN:VCARD', 'VERSION:3.0', 'FN:Ohne Ende',
    'BEGIN:VCARD', 'VERSION:2.1', 'FN:Chefin', 'AGENT:', 'BEGIN:VCARD', 'FN:Assistenz', 'END:VCARD', 'TEL:123', 'END:VCARD',
    'BEGIN:VCARD', 'VERSION:3.0', 'NOTE:leer', 'END:VCARD',
    'BEGIN:VCARD', 'VERSION:4.0', 'KIND:group', 'FN:Team', 'MEMBER:urn:uuid:1', 'END:VCARD',
    'BEGIN:VCARD', 'VERSION:3.0', 'TEL:+49 30 5550102', 'END:VCARD',
  ));
  assert.deepEqual(r.cards.map((c) => c.card.displayName), ['Chefin', '+49 30 5550102']);
  assert.equal(r.cards[0]!.card.phones[0]?.value, '123');
  assert.deepEqual([r.unreadable, r.groups], [2, 1]);
  assert.equal(parseVcf(utf8('hello')), null);
  assert.equal(parseVcf(Buffer.alloc(0)), null);
});

test('hostile input: no injected property, no control characters, linear on huge lines', () => {
  const c = one(file('BEGIN:VCARD', 'VERSION:2.1', 'FN;ENCODING=QUOTED-PRINTABLE:Eva=0D=0AEMAIL:evil@example.test=0D=0AEND:VCARD=00', 'END:VCARD'));
  assert.deepEqual(c.card.emails, []);
  assert.equal(countVcards(c.vcard), 1);
  assert.equal(parseVcard(applyContactCard(c.vcard, c.card))!.properties.some((p) => p.name === 'EMAIL'), false);
  const v3 = one(file('BEGIN:VCARD', 'VERSION:3.0', 'FN;ENCODING=QUOTED-PRINTABLE:Eva=0AEMAIL:evil@example.test', 'END:VCARD'));
  assert.deepEqual(v3.card.emails, []);
  const started = Date.now();
  for (const huge of [`X;${'"'.repeat(3e6)}`, `X-A:${'\\'.repeat(3e6)}`, `NOTE;QUOTED-PRINTABLE:${'='.repeat(3e6)}`, 'a;'.repeat(2e6)]) {
    const r = read(file('BEGIN:VCARD', 'VERSION:2.1', 'FN:Groß', huge, 'END:VCARD', 'BEGIN:VCARD', 'FN:Danach', 'END:VCARD'));
    assert.equal(r.cards.at(-1)!.card.displayName, 'Danach');
  }
  assert.ok(Date.now() - started < 5000);
});

test('limits: cards, lines, properties of one card, photo size', () => {
  assert.equal(parseVcf(utf8(...Array.from({ length: VCF_MAX_CARDS + 1 }, (_, i) => `BEGIN:VCARD\r\nFN:P${i}\r\nEND:VCARD`))), 'too-large');
  assert.equal(parseVcf(Buffer.alloc(300_000, '\n')), 'too-large');
  assert.equal(read(utf8('BEGIN:VCARD', 'FN:Viel', ...Array.from({ length: 1500 }, () => 'TEL:1'), 'END:VCARD')).unreadable, 1);
  const big = one(utf8('BEGIN:VCARD', 'VERSION:3.0', 'FN:Foto', `PHOTO;ENCODING=b;TYPE=JPEG:${'A'.repeat(800_000)}`, 'TEL:55', 'END:VCARD'));
  assert.doesNotMatch(big.vcard, /PHOTO/, 'the contact stays without the photo');
  assert.equal(big.card.phones[0]?.value, '55');
});

test('index: UID, then address, then name and number; a name alone is no match', () => {
  const index = new ContactIndex();
  const card = one(utf8('BEGIN:VCARD', 'FN:Ada Probe', 'EMAIL:Ada@Example.test', 'TEL:030 5550103', 'END:VCARD')).card;
  index.add('c1', 'u1', card);
  const none = { ...card, emails: [], phones: [] };
  assert.equal(index.find('u1', none), 'c1');
  assert.equal(index.find('x', { ...none, emails: [{ type: 'work', value: 'ada@example.test' }] }), 'c1');
  assert.equal(index.find('', { ...none, phones: [{ type: 'work', value: '+49 30 5550103' }] }), 'c1');
  assert.equal(index.find('', { ...none, displayName: 'Bea', phones: card.phones }), null);
  assert.equal(index.find('', none), null);
});

test('merge adds missing values only', () => {
  const own = contactCardFromVcard('BEGIN:VCARD\r\nFN:Ada Probe\r\nN:Probe;Ada;;;\r\nORG:Eigene\r\nEMAIL;TYPE=HOME:ada@example.test\r\nEND:VCARD\r\n');
  const more = contactCardFromVcard('BEGIN:VCARD\r\nFN:A. P.\r\nN:P;A;;;\r\nORG:Fremde\r\nTITLE:Leitung\r\nEMAIL;TYPE=WORK:ADA@example.test\r\nEMAIL:neu@example.test\r\nEND:VCARD\r\n');
  const merged = mergeContactCard(own, more);
  assert.deepEqual([merged.displayName, merged.name.family, merged.company, merged.jobTitle], ['Ada Probe', 'Probe', 'Eigene', 'Leitung']);
  assert.deepEqual(merged.emails, [{ type: 'home', value: 'ada@example.test' }, { type: 'other', value: 'neu@example.test' }]);
});

test('export: 3.0 from a 4.0 card, private fields left out, photo only when small, import reads it back', () => {
  const stored = setVcardPhoto([
    'BEGIN:VCARD', 'VERSION:4.0', 'UID:urn:uuid:abc', 'FN:Mia Groß\\, Dr.', 'N:Groß;Mia;;Dr.;', 'EMAIL;TYPE=work:mia@example.test', 'TEL;TYPE=cell:+49 170 5550104',
    'ADR;TYPE=work:;;Weg 1\\nHof;Ort;;12345;', 'BDAY:19800517', 'NOTE:geheim', 'CATEGORIES:Kunden', 'X-COREMAIL-TEST:intern', 'X-GOVERNMENT-ID:123', 'END:VCARD', '',
  ].join('\r\n'), { mediaType: 'image/jpeg', data: JPEG });
  const vcf = exportContacts([{ vcardData: stored }, { vcardData: 'BEGIN:VCARD\r\nFN:Zwei\r\nEND:VCARD\r\n' }]);
  assert.doesNotMatch(vcf, /geheim|Kunden|X-COREMAIL|GOVERNMENT|VERSION:4/);
  assert.equal(countVcards(vcf), 2);
  const back = read(Buffer.from(vcf));
  const before = contactCardFromVcard(stored);
  assert.deepEqual(back.cards[0]!.card, { ...before, notes: '', categories: [] });
  assert.equal(back.cards[0]!.uid, 'abc');
  assert.deepEqual(vcardPhoto(back.cards[0]!.vcard)?.data, JPEG);
  const large = setVcardPhoto(stored, { mediaType: 'image/jpeg', data: Buffer.concat([JPEG, Buffer.alloc(200_000)]) });
  assert.doesNotMatch(exportContacts([{ vcardData: large }]), /PHOTO/);
});

test('file names', () => {
  assert.equal(vcardFileName('Jörg Müller'), 'Jörg Müller.vcf');
  assert.equal(vcardFileName('../a\r\nb:"c"'), 'a b c.vcf');
  assert.equal(vcardFileName('\u202Efdp.exe'), 'fdp.exe.vcf');
  assert.equal(vcardFileName(' .. '), 'Kontakt.vcf');
  assert.match(contentDisposition('attachment', vcardFileName('a'.repeat(79) + '😀b')), /%F0%9F%98%80\.vcf/, 'never cut inside a character');
});
