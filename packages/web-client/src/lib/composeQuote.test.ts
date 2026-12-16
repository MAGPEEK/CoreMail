import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LONG_QUOTE_CHARS, QUOTE_ATTR, buildQuoteHtml, composeBodyText, initialBodyHtml, isLongQuote, isReplyMode, quoteHeaderLines,
  forwardsSingleAttachments, originalEmlName, prefixQuoteLines, quotePrefFor, quoteStartsFolded, quoteStyleFor, quoteStyleOf,
  quotedPart, subjectFor, textToParagraphsHtml,
} from './composeQuote.ts';
import { ownText } from './attachmentReminder.ts';

const LABELS = { from: 'Von', sent: 'Gesendet', to: 'An', cc: 'Cc', subject: 'Betreff' };
const fmtDate = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');

test('subject: Re:/Fwd: prefixes, existing prefixes (also German AW:/WG:) are kept', () => {
  assert.equal(subjectFor('reply', 'Angebot'), 'Re: Angebot');
  assert.equal(subjectFor('replyAll', 'Angebot'), 'Re: Angebot');
  assert.equal(subjectFor('forward', 'Angebot'), 'Fwd: Angebot');
  assert.equal(subjectFor('new', 'Angebot'), 'Angebot');
  for (const s of ['Re: x', 'AW: x', 'WG: x', 'fwd: x', 'FW: x']) assert.equal(subjectFor('reply', s), s);
  assert.equal(subjectFor('reply', undefined), '');
  assert.ok(isReplyMode('replyAll') && !isReplyMode('forward') && !isReplyMode(undefined));
});

test('quote header: Von / Gesendet / An / Cc / Betreff, empty lines left out', () => {
  const lines = quoteHeaderLines({
    fromAddr: 'anna@example.test', fromName: 'Anna', date: '2026-11-18T09:15:00.000Z',
    toAddrs: ['me@example.test', 'b@example.test'], ccAddrs: [], subject: 'Angebot',
  }, LABELS, fmtDate);
  assert.deepEqual(lines, [
    ['Von', 'Anna <anna@example.test>'],
    ['Gesendet', '2026-11-18 09:15'],
    ['An', 'me@example.test; b@example.test'],
    ['Betreff', 'Angebot'],
  ]);
  assert.deepEqual(quoteHeaderLines({ fromAddr: 'a@example.test', date: 'not a date' }, LABELS, fmtDate), [['Von', 'a@example.test']]);
});

test('quote html: separator + header + body in one marked blockquote; values are escaped', () => {
  const html = buildQuoteHtml(
    { fromAddr: 'x@example.test', fromName: '<img src=x onerror=alert(1)>', subject: 'a & b <script>' },
    '<p>original</p>', LABELS, fmtDate,
  );
  assert.ok(html.startsWith(`<blockquote ${QUOTE_ATTR}=""><hr><p><strong>Von:</strong> `));
  assert.ok(html.endsWith('<p>original</p></blockquote>'));
  assert.ok(!html.includes('<img'), 'name escaped');
  assert.ok(!html.includes('<script>'), 'subject escaped');
  assert.ok(html.includes('a &amp; b &lt;script&gt;'));
  assert.ok(buildQuoteHtml({ fromAddr: 'x@example.test' }, '', LABELS, fmtDate).endsWith('<p></p></blockquote>'));
});

test('the forgotten-attachment check ignores the quoted original (incl. its header)', () => {
  const quote = buildQuoteHtml({ fromAddr: 'x@example.test', subject: 'Anhang anbei' }, '<p>siehe Anhang</p>', LABELS, fmtDate);
  const body = initialBodyHtml('', quote);
  assert.doesNotMatch(ownText(body), /Anhang|anbei/);
  // a quoted reply chain nests blockquotes: text after the inner one is still quoted
  const nested = buildQuoteHtml({ fromAddr: 'x@example.test' }, '<p>Hi</p><blockquote><p>alt</p></blockquote><p>Datei kommt im Anhang</p>', LABELS, fmtDate);
  const reply = `<p>Danke, passt.</p>${nested}`;
  assert.doesNotMatch(ownText(reply), /Anhang|Datei/);
  assert.match(ownText(reply), /Danke, passt\./);
});

test('initial body: line to type in, signature block, then the quote', () => {
  assert.equal(initialBodyHtml('', ''), '');
  assert.equal(initialBodyHtml('<div data-cm-signature="">S</div>', ''), '<p></p><div data-cm-signature="">S</div>');
  assert.equal(initialBodyHtml('', '<blockquote>Q</blockquote>'), '<p></p><p></p><blockquote>Q</blockquote>');
  assert.equal(initialBodyHtml('<div>S</div>', '<blockquote>Q</blockquote>'), '<p></p><div>S</div><p></p><blockquote>Q</blockquote>');
});

test('long quotes: by text length or block count; only replies start folded', () => {
  const short = '<p>kurz</p>';
  const long = `<p>${'x'.repeat(LONG_QUOTE_CHARS + 1)}</p>`;
  const manyBlocks = '<p>a</p>'.repeat(13);
  assert.equal(isLongQuote(short), false);
  assert.ok(isLongQuote(long));
  assert.ok(isLongQuote(manyBlocks));
  assert.equal(isLongQuote(`<p>${'&nbsp;'.repeat(700)}</p>`), false, 'whitespace does not count');
  assert.ok(quoteStartsFolded('reply', long));
  assert.ok(quoteStartsFolded('replyAll', long));
  assert.equal(quoteStartsFolded('forward', long), false);
  assert.equal(quoteStartsFolded('reply', short), false);
  assert.equal(quoteStartsFolded('reply', ''), false);
});

test('quotedPart finds the marked quote of a saved body; text to paragraphs is escaped', () => {
  const quote = buildQuoteHtml({ fromAddr: 'x@example.test' }, '<p>alt</p>', LABELS, fmtDate);
  assert.equal(quotedPart(`<p>neu</p><blockquote>eigenes Zitat</blockquote>${quote}`), quote);
  assert.equal(quotedPart('<p>ohne</p><blockquote>x</blockquote>'), '');
  assert.equal(textToParagraphsHtml('a <b>\nzwei'), '<p>a &lt;b&gt;</p><p>zwei</p>');
});

test('quote styles: attribute value and inline style per style, header block stays', () => {
  const src = { fromAddr: 'x@example.test', subject: 'S' };
  const include = buildQuoteHtml(src, '<p>o</p>', LABELS, fmtDate);
  assert.equal(include, buildQuoteHtml(src, '<p>o</p>', LABELS, fmtDate, 'include'));
  assert.ok(include.startsWith('<blockquote data-cm-quote=""><hr>'));
  const indent = buildQuoteHtml(src, '<p>o</p>', LABELS, fmtDate, 'indent');
  assert.ok(indent.startsWith('<blockquote data-cm-quote="indent" style="margin:0 0 0 2em"><hr><p><strong>Von:</strong>'));
  const prefix = buildQuoteHtml(src, '<p>o</p>', LABELS, fmtDate, 'prefix');
  assert.ok(prefix.startsWith('<blockquote data-cm-quote="prefix" style="margin:0;padding-left:1em;border-left:2px solid #b5c4df"><hr>'));
  for (const q of [indent, prefix]) {
    assert.ok(q.endsWith('<p>o</p></blockquote>'));
    // everything that finds the quote by its marker still does
    assert.equal(quotedPart(`<p>neu</p>${q}`), q);
    assert.doesNotMatch(ownText(`<p>neu</p>${q}`), /Von|\bo\b/);
    assert.ok(quoteStartsFolded('reply', q.replace('<p>o</p>', `<p>${'x'.repeat(LONG_QUOTE_CHARS + 1)}</p>`)));
  }
  assert.deepEqual(['include', 'indent', 'prefix', 'x', null].map((a) => quoteStyleOf(a)), ['include', 'indent', 'prefix', 'include', 'include']);
});

test('plain text: "> " in front of every line, empty lines get ">"', () => {
  assert.equal(prefixQuoteLines('a\n\nb'), '> a\n>\n> b');
  assert.equal(prefixQuoteLines('a\r\nb'), '> a\n> b');
  assert.equal(prefixQuoteLines('> alt'), '> > alt');
});

test('preference by mode; none / attach put no quote in the text', () => {
  const prefs = { replyQuote: 'none', forwardQuote: 'attach' } as const;
  assert.equal(quotePrefFor('reply', prefs), 'none');
  assert.equal(quotePrefFor('replyAll', prefs), 'none');
  assert.equal(quotePrefFor('forward', prefs), 'attach');
  assert.equal(quotePrefFor('new', prefs), 'include');
  assert.deepEqual((['include', 'indent', 'prefix', 'attach', 'none'] as const).map(quoteStyleFor), ['include', 'indent', 'prefix', null, null]);
});

test('attach: .eml name is sanitised; a forward does not add single attachments', () => {
  assert.equal(originalEmlName('Angebot 2026'), 'Angebot 2026.eml');
  assert.equal(originalEmlName('a/b\\c:d*e?"<f>|g\r\nh'), 'a b c d e f g h.eml');
  assert.equal(originalEmlName('../../etc/passwd'), 'etc passwd.eml');
  assert.equal(originalEmlName('inv\u202eFDP.exe\u200e\u2066x\u2069'), 'inv FDP.exe x.eml');
  assert.equal(originalEmlName(''), 'message.eml');
  assert.equal(originalEmlName(undefined), 'message.eml');
  assert.equal(originalEmlName('x'.repeat(300)).length, 104);
  assert.equal(forwardsSingleAttachments('forward', 'attach'), false);
  assert.equal(forwardsSingleAttachments('forward', 'include'), true);
  assert.equal(forwardsSingleAttachments('forward', 'prefix'), true);
  assert.equal(forwardsSingleAttachments('reply', 'include'), false);
});

test('body text: a prefix quote gets "> " in either format, without leading empty lines', () => {
  const blocks = [
    { type: 'paragraph', quote: undefined, text: 'Hallo' },
    { type: 'paragraph', quote: undefined, text: '' },
    { type: 'blockquote', quote: 'prefix', text: '\n\n \nVon: a@b.test\nText\n\nEnde' },
  ];
  assert.equal(composeBodyText(blocks), 'Hallo\n\n> Von: a@b.test\n> Text\n>\n> Ende');
  // include / indent quotes and other blocks stay as they are
  assert.equal(composeBodyText([{ type: 'blockquote', quote: '', text: '\nx' }, { type: 'blockquote', quote: 'indent', text: 'y' }]), '\nx\ny');
  assert.equal(composeBodyText([{ type: 'paragraph', quote: 'prefix', text: 'p' }]), 'p');
  assert.equal(composeBodyText([]), '');
});
