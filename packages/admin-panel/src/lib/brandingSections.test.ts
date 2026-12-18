import test from 'node:test';
import assert from 'node:assert/strict';
import { BRANDING_SECTIONS, activeSectionAt, previewForSection, sectionDomId } from './brandingSections.ts';

test('branding sections: fixed order Logo & Farben, Anmeldeseite, Webmail', () => {
  assert.deepEqual([...BRANDING_SECTIONS], ['brand', 'login', 'webmail']);
  assert.equal(sectionDomId('login'), 'branding-login');
});

test('branding sections: the preview follows the section', () => {
  assert.equal(previewForSection('brand'), 'brand');
  assert.equal(previewForSection('login'), 'login');
  assert.equal(previewForSection('webmail'), 'webmail');
});

test('activeSectionAt: last section whose top passed the line; bottom = last section', () => {
  assert.equal(activeSectionAt([0, 400, 800, 1200], 96, false), 0);
  assert.equal(activeSectionAt([-500, -100, 300, 700], 96, false), 1);
  assert.equal(activeSectionAt([-900, -500, 96, 400], 96, false), 2, 'a top exactly on the line counts');
  assert.equal(activeSectionAt([-900, -500, -100, 400], 96, true), 3, 'scrolled to the bottom');
  assert.equal(activeSectionAt([Infinity, Infinity], 96, false), 0, 'missing sections fall back to the first');
  assert.equal(activeSectionAt([], 96, true), 0);
});
