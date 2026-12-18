import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GLASS_EDGE, ON_PICTURE, PANE_CARD_CLASS, paneAttr } from './paneLayout.ts';

test('10.15.0 paneAttr: the level only while a picture is shown; unknown values and reduced transparency → subtle', () => {
  assert.equal(paneAttr(false, 'strong'), 'off');
  assert.equal(paneAttr(true, 'subtle'), 'subtle');
  assert.equal(paneAttr(true, 'medium'), 'medium');
  assert.equal(paneAttr(true, 'strong'), 'strong');
  assert.equal(paneAttr(true, 'huge'), 'subtle');
  assert.equal(paneAttr(true, 'strong', true), 'subtle');
  assert.equal(paneAttr(false, 'strong', true), 'off');
});

test('10.15.0 pane classes: subtle keeps the 10.1 look, medium / strong are literal glass classes', () => {
  assert.match(ON_PICTURE, /group-data-\[pane=subtle\]\/app:bg-surface\/\[0\.92\] group-data-\[pane=subtle\]\/app:backdrop-blur-sm/);
  assert.doesNotMatch(ON_PICTURE, /pane=subtle\]\/app:backdrop-saturate/);
  for (const c of ['bg-surface/[0.72]', 'backdrop-blur-xl', 'backdrop-saturate-150']) assert.ok(ON_PICTURE.includes(`group-data-[pane=medium]/app:${c}`), c);
  for (const c of ['bg-surface/[0.55]', 'backdrop-blur-2xl', 'backdrop-saturate-[1.8]']) assert.ok(ON_PICTURE.includes(`group-data-[pane=strong]/app:${c}`), c);
  assert.doesNotMatch(GLASS_EDGE, /pane=subtle/, 'subtle has no glass edge');
  assert.ok(PANE_CARD_CLASS.includes(GLASS_EDGE));
});
