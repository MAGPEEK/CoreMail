import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DISPLAY_SCALE, SCALE_ROOT_PX, parseScale, rememberScale, storedScale } from './displayScale.ts';

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
}

test('10.13 display scale: small is today\'s 14 px and the default; medium 112.5 %, large 125 %', () => {
  assert.equal(DEFAULT_DISPLAY_SCALE, 'small');
  assert.equal(SCALE_ROOT_PX.small, 14);
  assert.equal(SCALE_ROOT_PX.medium / 14, 1.125);
  assert.equal(SCALE_ROOT_PX.large / 14, 1.25);
});

test('10.13 display scale: only known steps parse', () => {
  assert.equal(parseScale('large'), 'large');
  for (const bad of ['huge', '', null, undefined, 1]) assert.equal(parseScale(bad), null);
});

test('10.13 display scale: per-user value wins over the browser\'s last used value', () => {
  const s = memStore();
  assert.equal(storedScale(null, s), 'small');
  assert.equal(storedScale(null, null), 'small');
  rememberScale('large', 'u1', s);
  assert.equal(storedScale(null, s), 'large', 'last used for the first paint');
  rememberScale('medium', 'u2', s);
  assert.equal(storedScale('u1', s), 'large');
  assert.equal(storedScale('u2', s), 'medium');
  assert.equal(storedScale('u3', s), 'medium', 'unknown user falls back to the last used value');
  s.setItem('coremail-bcp-scale:u1', 'bogus');
  assert.equal(storedScale('u1', s), 'medium');
});
