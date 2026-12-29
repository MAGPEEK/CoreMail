import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventTextHtml, eventTextParts, hasFormattedEventText, isHtmlEventText } from './eventText.ts';

const links = (s: string) => eventTextParts(s).flatMap((p) => (p.kind === 'link' ? [[p.text, p.href]] : []));
const plain = (s: string) => eventTextParts(s).map((p) => (p.kind === 'rule' ? '[rule]' : p.text)).join('');

test('12.7.0: label<address> becomes a link and the address disappears', () => {
  assert.deepEqual(links('Hilfe?<https://a.example/x?y=1> | Systemreferenz<https://b.example/z>'), [
    ['Hilfe?', 'https://a.example/x?y=1'], ['Systemreferenz', 'https://b.example/z'],
  ]);
  assert.equal(plain('Hilfe?<https://a.example/x> | Systemreferenz<https://b.example/z>'), 'Hilfe? | Systemreferenz');
  assert.deepEqual(links('Für Organisatoren: Optionen<https://a.example/o>'), [['Optionen', 'https://a.example/o']]);
  assert.deepEqual(links('+49 69 1234,,567#<tel:+49691234,,567#> Frankfurt'), [['+49 69 1234,,567#', 'tel:+49691234,,567#']]);
  assert.equal(plain('+49 69 1234,,567#<tel:+49691234,,567#> Frankfurt'), '+49 69 1234,,567# Frankfurt');
});

test('12.7.0: bare addresses are links, the sentence mark behind them is not', () => {
  assert.deepEqual(links('Teilnehmen: https://m.example/j/1?pwd=a.b.'), [['https://m.example/j/1?pwd=a.b', 'https://m.example/j/1?pwd=a.b']]);
  assert.equal(plain('Siehe https://m.example/j.'), 'Siehe https://m.example/j.');
  assert.deepEqual(links('https://m.example<https://m.example/>'), [['https://m.example', 'https://m.example/']]);
  assert.deepEqual(links('<https://m.example/a>'), [['https://m.example/a', 'https://m.example/a']]);
});

test('12.7.0: underscore lines are dividers, line breaks stay, other schemes stay text', () => {
  assert.equal(plain('A\n__________\nB\n\nC'), 'A[rule]B\n\nC');
  assert.deepEqual(links('x<javascript:alert(1)> y<data:text/html,1>'), []);
  assert.equal(hasFormattedEventText('Nur eine Notiz\nzweite Zeile <3'), false);
  assert.equal(hasFormattedEventText('Raum<https://a.example>'), true);
});

test('12.7.0: HTML text is recognised; breaks are kept once', () => {
  assert.equal(isHtmlEventText('<b>Join</b><br>x'), true);
  assert.equal(isHtmlEventText('a < b > c <https://a.example>'), false);
  assert.equal(eventTextHtml('<b>a</b>\nb'), '<b>a</b><br>b');
  assert.equal(eventTextHtml('<p>a</p>\n<p>b</p>'), '<p>a</p>\n<p>b</p>');
});

test('a crafted address with very many full stops does not freeze the page', () => {
  const t0 = performance.now();
  eventTextParts(`https://a${'.'.repeat(200_000)}x`);
  assert.ok(performance.now() - t0 < 1000);
});
