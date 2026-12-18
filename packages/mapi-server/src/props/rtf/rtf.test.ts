/**
 * 10.11.1: PidTagRtfCompressed (MS-OXRTFCP section 3 examples, byte-exact) and the text of
 * RTF bodies (MS-OXRTFEX 2.2.3: \fromhtml1, \fromtext, plain RTF).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decompressRtf, rtfCrc, RTF_DICTIONARY_INIT } from './compressed.js';
import { readRtf, rtfBodyOf } from './reader.js';

const hex = (s: string): Buffer => Buffer.from(s.replace(/\s+/g, ''), 'hex');

// MS-OXRTFCP 3.1.1.1 and 3.1.2.1
const EXAMPLE_1 = hex(`2d 00 00 00 2b 00 00 00 4c 5a 46 75 f1 c5 c7 a7
  03 00 0a 00 72 63 70 67 31 32 35 42 32 0a f3 20
  68 65 6c 09 00 20 62 77 05 b0 6c 64 7d 0a 80 0f
  a0`);
const EXAMPLE_2 = hex('1a 00 00 00 1c 00 00 00 4c 5a 46 75 e2 d4 4b 51 41 00 04 20 57 58 59 5a 0d 6e 7d 01 0e b0');

/** An UNCOMPRESSED (MELA) PidTagRtfCompressed value. */
function mela(rtf: string | Buffer): Buffer {
  const body = typeof rtf === 'string' ? Buffer.from(rtf, 'latin1') : rtf;
  const header = Buffer.alloc(16);
  header.writeUInt32LE(body.length + 12, 0);
  header.writeUInt32LE(body.length, 4);
  header.writeUInt32LE(0x414c454d, 8);
  return Buffer.concat([header, body]);
}

test('MS-OXRTFCP 2.1.2.1: the initial dictionary is 207 bytes with CRLF at 168/169', () => {
  assert.equal(RTF_DICTIONARY_INIT.length, 207);
  assert.deepEqual([RTF_DICTIONARY_INIT[168], RTF_DICTIONARY_INIT[169]], [0x0d, 0x0a]);
  assert.equal(RTF_DICTIONARY_INIT.toString('latin1', 0, 6), '{\\rtf1');
  assert.ok(RTF_DICTIONARY_INIT.toString('latin1').endsWith('\\tab\\tx'));
});

test('MS-OXRTFCP 3.3.1: the CRC of the example contents', () => {
  assert.equal(rtfCrc(EXAMPLE_1.subarray(16)), 0xa7c7c5f1);
  assert.equal(rtfCrc(EXAMPLE_2.subarray(16)), 0x514bd4e2);
});

test('MS-OXRTFCP 3.1.1: example 1 decompresses byte-exact', () => {
  assert.deepEqual(decompressRtf(EXAMPLE_1), Buffer.from('{\\rtf1\\ansi\\ansicpg1252\\pard hello world}\r\n', 'latin1'));
});

test('MS-OXRTFCP 3.1.2: example 2, a match that crosses the write position, decompresses byte-exact', () => {
  const out = decompressRtf(EXAMPLE_2);
  assert.deepEqual(out, Buffer.from('{\\rtf1 WXYZWXYZWXYZWXYZWXYZ}', 'latin1'));
  assert.equal(out!.length, EXAMPLE_2.readUInt32LE(4), 'RAWSIZE');
});

test('MS-OXRTFCP 2.2: corrupt input is null, never a throw', () => {
  const badCrc = Buffer.from(EXAMPLE_1); badCrc[12] ^= 1;
  assert.equal(decompressRtf(badCrc), null, 'CRC mismatch');
  const badByte = Buffer.from(EXAMPLE_1); badByte[20] ^= 1;
  assert.equal(decompressRtf(badByte), null, 'content changed (CRC)');
  assert.equal(decompressRtf(EXAMPLE_1.subarray(0, EXAMPLE_1.length - 1)), null, 'COMPSIZE beyond the buffer');
  const noEnd = Buffer.from(EXAMPLE_2.subarray(0, 27)); noEnd.writeUInt32LE(23, 0); noEnd.writeUInt32LE(rtfCrc(noEnd.subarray(16)), 12);
  assert.equal(decompressRtf(noEnd), null, 'contents end before the completion reference');
  const badType = Buffer.from(EXAMPLE_1); badType.writeUInt32LE(0x12345678, 8);
  assert.equal(decompressRtf(badType), null, 'unknown COMPTYPE');
  const tooSmall = Buffer.from(EXAMPLE_1); tooSmall.writeUInt32LE(11, 0);
  assert.equal(decompressRtf(tooSmall), null, 'COMPSIZE below 12');
  assert.equal(decompressRtf(Buffer.from([0x10, 0, 0, 0])), null, 'shorter than the header');
  assert.equal(decompressRtf(EXAMPLE_2, 20), null, 'output beyond the limit');
  assert.equal(decompressRtf(mela('{\\rtf1 x}'), 3), null, 'uncompressed beyond the limit');
});

test('MS-OXRTFCP 2.2.3.1: UNCOMPRESSED is copied as is, its CRC is not checked', () => {
  const value = mela('{\\rtf1 abc}');
  value.writeUInt32LE(0xdeadbeef, 12);
  assert.deepEqual(decompressRtf(value), Buffer.from('{\\rtf1 abc}', 'latin1'));
});

test('hostile input: random and repeating streams never throw and stay bounded', () => {
  let seed = 7;
  const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed & 0xff; };
  for (let i = 0; i < 300; i++) {
    const body = Buffer.from(Array.from({ length: 16 + (i % 64) * 8 }, rnd));
    const value = Buffer.concat([Buffer.alloc(16), body]);
    value.writeUInt32LE(body.length + 12, 0);
    value.writeUInt32LE(0x75465a4c, 8);
    value.writeUInt32LE(rtfCrc(body), 12);
    const out = decompressRtf(value);
    if (out) assert.ok(out.length <= body.length * 9);
    if (out) readRtf(out);
    readRtf(body);
  }
  // only back references (never the completion offset): 136 output bytes per 17 input bytes, capped by the limit
  const refs = Buffer.alloc(17 * 4096);
  for (let i = 0, write = 207; i < refs.length; i += 17) {
    refs[i] = 0xff;
    for (let k = 0; k < 8; k++, write = (write + 17) & 0xfff) refs.writeUInt16BE((((write + 1) & 0xfff) << 4) | 0xf, i + 1 + k * 2);
  }
  const bomb = Buffer.concat([Buffer.alloc(16), refs]);
  bomb.writeUInt32LE(refs.length + 12, 0);
  bomb.writeUInt32LE(0x75465a4c, 8);
  bomb.writeUInt32LE(rtfCrc(refs), 12);
  assert.equal(decompressRtf(bomb, 64 * 1024), null);
  assert.equal(readRtf(Buffer.from(`{\\rtf1 ${'{'.repeat(10_000)}x`, 'latin1')), null, 'nesting beyond the cap');
});

test('MS-OXRTFEX 2.2.3.3: \\fromtext gives the original plain text', () => {
  const rtf = '{\\rtf1\\ansi\\ansicpg1252\\fromtext \\fbidis \\deff0{\\fonttbl\r\n{\\f0\\fswiss\\fcharset0 Arial;}\r\n'
    + '{\\f1\\fmodern Courier New;}}\r\n{\\colortbl\\red0\\green0\\blue255;}\r\n'
    + '\\uc1\\pard\\plain\\deftab360 \\f0\\fs20 Agenda:\\par\r\n\\tab 1. Caf\\\'e9 \\{ok\\} \\\\ x\\par\r\n'
    + 'Price \\u8364\\\'80 10\\line done}';
  const doc = readRtf(Buffer.from(rtf, 'latin1'));
  assert.deepEqual(doc, { kind: 'text', content: 'Agenda:\r\n\t1. Café {ok} \\ x\r\nPrice € 10\r\ndone' });
});

test('plain RTF: tables and \\* destinations skipped, fonts select the code page, \\bin and fields', () => {
  const rtf = Buffer.concat([
    Buffer.from('{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman\\fcharset0 Times;}{\\f1\\fswiss\\fcharset204 Arial Cyr;}'
      + '{\\f2\\fnil\\fcharset128 MS Mincho;}}{\\stylesheet{\\s0 Normal;}}{\\info{\\title Secret}{\\author A}}'
      + '{\\*\\generator Riched20;}\\viewkind4\\pard ', 'latin1'),
    Buffer.from('Hi {\\f1\\\'cf\\\'f0\\\'e8\\\'e2\\\'e5\\\'f2} {\\f2\\\'93\\\'fa\\\'96\\\'7b} ', 'latin1'),
    Buffer.from('{\\*\\bkmkstart x}{\\field{\\*\\fldinst HYPERLINK "http://a.example"}{\\fldrslt link}} ', 'latin1'),
    Buffer.from('{\\pict\\bin4 {{{{}{after}\\par\r\n\\uc2 \\u-3913\\\'3f\\\'3fend\\~x}', 'latin1'),
  ]);
  const doc = readRtf(rtf);
  assert.deepEqual(doc, { kind: 'rtf', content: 'Hi Привет 日本 link after\r\n\uf0b7end\u00a0x' });
});

test('not RTF: null', () => {
  assert.equal(readRtf(Buffer.from('hello')), null);
  assert.equal(rtfBodyOf(Buffer.from([0x10, 0, 0, 0])), null);
});

test('MS-OXRTFEX 3.1: \\fromhtml1 gives the encapsulated HTML', () => {
  // the section 3.1 example (its line breaks are not part of RTF)
  const rtf = `{\\rtf1\\ANSI\\ansicpg1251\\fromhtml1 \\deff0
{\\fonttbl {\\f0\\fmodern Courier New;}{\\f1\\fswiss Arial;}{\\f2\\fswiss\\fcharset0 Arial;}}
{\\colortbl\\red0\\green0\\blue0;\\red0\\green0\\blue255;}
{\\*\\htmltag64}
\\uc1\\pard\\plain\\deftab360 \\f0\\fs24
{\\*\\htmltag <HTML><head>\\par
<style>\\par
<!--\\par
 /* Style Definitions */\\par
 p.MsoNormal, li.MsoNormal \\{font-family:Arial;\\}\\par
-->\\par
</style>\\par
\\tab <!-- This is a HTML comment.\\par
and some new lines inside the comment. -->\\par
</head>\\par
<body>\\par
<p\\par
class="MsoNormal">}
{\\htmlrtf \\f1 \\htmlrtf0 Note the line break inside a P tag. {\\*\\htmltag <b>}{\\htmlrtf \\b
\\htmlrtf0 This is a bold text{\\*\\htmltag </b>}} \\htmlrtf\\par\\htmlrtf0}
\\htmlrtf \\par \\htmlrtf0
{\\*\\htmltag </p>\\par
<p class="MsoNormal">\\par}
{\\htmlrtf \\f1 \\htmlrtf0 This is a normal text with a character references:
{\\*\\htmltag &nbsp;}\\htmlrtf \\'a0\\htmlrtf0 {\\*\\htmltag &lt;}\\htmlrtf <\\htmlrtf0 {\\*\\htmltag
&uml;}\\htmlrtf {\\f2\\'a8}\\htmlrtf0{\\*\\htmltag <br>\\par}\\htmlrtf\\line\\htmlrtf0
characters which have special meaning in RTF: \\{\\}\\\\{\\*\\htmltag
<br>\\par}\\htmlrtf\\line\\htmlrtf0\\htmlrtf\\par\\htmlrtf0}
{\\*\\htmltag </p>\\par
<ol>\\par
<li class="MsoNormal">}{\\htmlrtf
{{\\*\\pn\\pnlvlbody\\pndec\\pnstart1\\pnindent360{\\pntxta.}}\\li360\\fi-360{\\pntext 1.\\tab} \\f1
\\htmlrtf0 This is a list item}\\htmlrtf\\par\\htmlrtf0}
{\\*\\htmltag \\par
</ol>\\par
</body>\\par
</HTML>\\par }}`;
  const doc = readRtf(Buffer.from(rtf, 'latin1'));
  assert.equal(doc?.kind, 'html');
  assert.equal(doc!.content, '<HTML><head>\r\n<style>\r\n<!--\r\n /* Style Definitions */\r\n p.MsoNormal, li.MsoNormal {font-family:Arial;}\r\n'
    + '-->\r\n</style>\r\n\t<!-- This is a HTML comment.\r\nand some new lines inside the comment. -->\r\n</head>\r\n<body>\r\n<p\r\n'
    + 'class="MsoNormal">Note the line break inside a P tag. <b>This is a bold text</b> </p>\r\n<p class="MsoNormal">\r\n'
    + 'This is a normal text with a character references:&nbsp;&lt;&uml;<br>\r\ncharacters which have special meaning in RTF: {}\\<br>\r\n'
    + '</p>\r\n<ol>\r\n<li class="MsoNormal">This is a list item\r\n</ol>\r\n</body>\r\n</HTML>\r\n');
  const body = rtfBodyOf(mela(rtf));
  assert.equal(body?.html, doc!.content);
  assert.match(body!.text, /This is a bold text/);
  assert.doesNotMatch(body!.text, /MsoNormal|<b>/);
});

test('rtfBodyOf: the compressed example 1 gives its text', () => {
  assert.deepEqual(rtfBodyOf(EXAMPLE_1), { html: null, text: 'hello world' });
});
