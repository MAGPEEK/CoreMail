import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { changeCount, changedKeys, clearUnsaved, hasUnsaved, setUnsaved, subscribeUnsaved, unsavedText } from './unsaved.ts';

test('changedKeys: only differing fields, arrays and objects compared by value', () => {
  const saved = { a: 1, b: 'x', list: ['1', '2'], nested: { on: true } };
  assert.deepEqual(changedKeys(saved, { ...saved }), []);
  assert.deepEqual(changedKeys(saved, { ...saved, a: 2, list: ['1', '2'] }), ['a']);
  assert.deepEqual(changedKeys(saved, { ...saved, list: ['1'], nested: { on: false } }).sort(), ['list', 'nested']);
});

test('changeCount: nothing loaded yet = 0', () => {
  assert.equal(changeCount(null, { a: 1 }), 0);
  assert.equal(changeCount({ a: 1, b: 2 }, { a: 1, b: 3 }), 1);
});

test('unsavedText: singular and plural templates', () => {
  assert.equal(unsavedText(1, '1 ungespeicherte Änderung', '{n} ungespeicherte Änderungen'), '1 ungespeicherte Änderung');
  assert.equal(unsavedText(3, '1 ungespeicherte Änderung', '{n} ungespeicherte Änderungen'), '3 ungespeicherte Änderungen');
});

test('registry: marks per editor, listeners only on real changes, clear forgets all', () => {
  let calls = 0;
  const off = subscribeUnsaved(() => { calls++; });
  assert.equal(hasUnsaved(), false);
  setUnsaved('a', true);
  setUnsaved('a', true);
  setUnsaved('b', true);
  assert.equal(hasUnsaved(), true);
  assert.equal(calls, 2);
  setUnsaved('a', false);
  assert.equal(hasUnsaved(), true, 'b still dirty');
  clearUnsaved();
  assert.equal(hasUnsaved(), false);
  off();
  setUnsaved('c', true);
  assert.equal(calls, 4, 'unsubscribed listener is not called');
  clearUnsaved();
});

test('SaveBar: shown only with changes, guards leaving the page, offers Verwerfen and Speichern', () => {
  const src = readFileSync(new URL('../components/SaveBar.tsx', import.meta.url), 'utf8');
  assert.match(src, /if \(count === 0 && !error\) return null;/);
  assert.match(src, /useUnsavedChanges\(count > 0\)/);
  assert.match(src, /sticky bottom-0/);
  assert.match(src, /savebar_discard/);
  assert.match(src, /action_save/);
});

// Pages that save settings use the one SaveBar (10.12 item 2).
const SAVEBAR_PAGES = [
  'SettingsPage', 'MfaPolicyPage', 'SmtpConfigPage', 'ProtectionPage', 'QueuesPage', 'ServersPage',
  'LdapPage', 'SsoPage', 'SsprPage', 'PasskeysPage', 'McpPage', 'BrandingPage',
];

test('settings pages use the shared SaveBar', () => {
  for (const page of SAVEBAR_PAGES) {
    const src = readFileSync(new URL(`../pages/${page}.tsx`, import.meta.url), 'utf8');
    assert.match(src, /<SaveBar\b/, `${page} renders <SaveBar>`);
  }
});
