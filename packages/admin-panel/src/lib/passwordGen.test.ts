import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { generatePassword, PASSWORD_ALPHABET, suggestedLength } from './passwordGen.ts';

const rnd = (a: Uint8Array) => webcrypto.getRandomValues(a);

test('10.25.0: generated passwords have 8 characters, all three classes, no look-alikes', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const p = generatePassword(rnd);
    assert.equal(p.length, 8);
    assert.match(p, /[a-z]/); assert.match(p, /[A-Z]/); assert.match(p, /[0-9]/);
    for (const c of p) assert.ok(PASSWORD_ALPHABET.includes(c), c);
    assert.doesNotMatch(p, /[0O1lI]/);
    seen.add(p);
  }
  assert.equal(seen.size, 2000);
});

test('12.6: the suggestion follows a higher server minimum, up to the longest one (64)', () => {
  assert.equal(suggestedLength(undefined), 8);
  assert.equal(suggestedLength(6), 8);
  assert.equal(suggestedLength(12), 12);
  for (let i = 0; i < 200; i++) assert.equal(generatePassword(rnd, 64).length, 64);
});

test('10.25.0: bytes outside the unbiased range are dropped, a draw without all classes is repeated', () => {
  let call = 0;
  const p = generatePassword((a) => {
    if (call++ === 0) { a.fill(0); return; }       // "aaaaaaaa": no upper-case letter, no digit
    a.fill(255); a.set([0, 25, 49, 0, 0, 0, 0, 228, 1]); // 228 is the first byte outside the range: skipped
  });
  assert.equal(p, 'aA2aaaab');
  assert.equal(call, 2);
});
