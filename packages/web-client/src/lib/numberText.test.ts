import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampToRange, normalizeNumberText, parseNumberText, syncNumberText } from './numberText.ts';

test('parseNumberText: empty and invalid text give null', () => {
  assert.equal(parseNumberText(''), null);
  assert.equal(parseNumberText('  '), null);
  assert.equal(parseNumberText('-'), null);
  assert.equal(parseNumberText('abc'), null);
  assert.equal(parseNumberText('Infinity'), null);
});

test('parseNumberText: numbers incl. leading zeros and decimals', () => {
  assert.equal(parseNumberText('0'), 0);
  assert.equal(parseNumberText('0365'), 365);
  assert.equal(parseNumberText('1.5'), 1.5);
  assert.equal(parseNumberText('-3'), -3);
});

test('normalizeNumberText: strips leading zeros, restores value when empty', () => {
  assert.equal(normalizeNumberText('0365', 0), '365');
  assert.equal(normalizeNumberText('', 7), '7');
  assert.equal(normalizeNumberText('-', 7), '7');
});

test('syncNumberText: keeps matching text, replaces otherwise', () => {
  assert.equal(syncNumberText('0365', 365), '0365');
  assert.equal(syncNumberText('', 5), '5');
  assert.equal(syncNumberText('12', 100), '100');
});

test('clampToRange: clamps into [min, max], open bounds allowed', () => {
  assert.equal(clampToRange(5, 10, 100), 10);
  assert.equal(clampToRange(5000, 10, 100), 100);
  assert.equal(clampToRange(15, 10, 100), 15);
  assert.equal(clampToRange(-4, undefined, 100), -4);
  assert.equal(clampToRange(500, 10, undefined), 500);
});
