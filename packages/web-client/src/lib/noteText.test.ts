import test from 'node:test';
import assert from 'node:assert/strict';
import { isFocusShortcut, parseFlag, flagToStore, readingMinutes, tocOf, tocVisible, wordCount, TOC_MIN_WIDTH } from './noteText.ts';

test('word count: letters and digits, hyphen and apostrophe inside a word, any script', () => {
  assert.equal(wordCount(''), 0);
  assert.equal(wordCount('  \n '), 0);
  assert.equal(wordCount('Eins zwei  drei\nvier'), 4);
  assert.equal(wordCount('E-Mail don\'t Straße 42 – ok!'), 5);
  assert.equal(wordCount('Größe ändern Überschrift'), 3);
});

test('reading time: 200 words a minute, rounded up, at least one minute', () => {
  assert.equal(readingMinutes(0), 1);
  assert.equal(readingMinutes(200), 1);
  assert.equal(readingMinutes(201), 2);
  assert.equal(readingMinutes(1000), 5);
});

const node = (type: string, text: string, level = 0) => ({ type: { name: type }, attrs: { level }, textContent: text });
const docOf = (items: [ReturnType<typeof node>, number][]) => ({
  descendants(cb: (n: ReturnType<typeof node>, pos: number) => boolean | void) { for (const [n, pos] of items) cb(n, pos); },
});

test('table of contents: h1-h3 in order with their position, empty headings skipped', () => {
  const doc = docOf([[node('paragraph', 'x'), 0], [node('heading', 'Anfang', 1), 3], [node('heading', '  ', 2), 12], [node('heading', 'Detail', 3), 20], [node('heading', 'Tief', 4), 30]]);
  assert.deepEqual(tocOf(doc), [{ level: 1, text: 'Anfang', pos: 3 }, { level: 3, text: 'Detail', pos: 20 }]);
});

test('table of contents shows with two headings, switched on and wide enough', () => {
  const two = [{ level: 1 as const, text: 'a', pos: 0 }, { level: 2 as const, text: 'b', pos: 5 }];
  assert.equal(tocVisible(two, true, TOC_MIN_WIDTH), true);
  assert.equal(tocVisible(two, true, TOC_MIN_WIDTH - 1), false);
  assert.equal(tocVisible(two, false, 2000), false);
  assert.equal(tocVisible(two.slice(0, 1), true, 2000), false);
});

test('stored flags: only "1" and "0" count', () => {
  assert.equal(parseFlag('1', false), true);
  assert.equal(parseFlag('0', true), false);
  assert.equal(parseFlag(null, true), true);
  assert.equal(parseFlag('yes', false), false);
  assert.equal(flagToStore(true), '1');
  assert.equal(flagToStore(false), '0');
});

test('focus shortcut: Ctrl+. (Cmd+. on a Mac), no other modifier', () => {
  const k = (o: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }>) => ({ key: '.', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o });
  assert.equal(isFocusShortcut(k({ ctrlKey: true }), false), true);
  assert.equal(isFocusShortcut(k({ metaKey: true }), false), false);
  assert.equal(isFocusShortcut(k({ metaKey: true }), true), true);
  assert.equal(isFocusShortcut(k({ ctrlKey: true }), true), false);
  assert.equal(isFocusShortcut(k({ ctrlKey: true, shiftKey: true }), false), false);
  assert.equal(isFocusShortcut(k({ ctrlKey: true, key: ',' }), false), false);
});
