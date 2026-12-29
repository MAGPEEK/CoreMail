import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isVcardFile, vcardFileName, vcardImportMessage } from './vcardFile.ts';
import { translations, type TranslationKey } from '../i18n/translations.ts';

test('isVcardFile: by name or by one of the vCard types', () => {
  for (const f of [{ name: 'Karte.VCF' }, { name: 'x', type: 'text/x-vcard; charset=utf-8' }, { type: 'text/vcard' }, { type: 'text/directory' }]) assert.equal(isVcardFile(f), true);
  for (const f of [{ name: 'karte.vcf.exe', type: 'application/octet-stream' }, { type: 'text/plain' }, {}]) assert.equal(isVcardFile(f), false);
});

test('vcardFileName: no path, no control or direction characters', () => {
  assert.equal(vcardFileName('Jörg Müller'), 'Jörg Müller.vcf');
  assert.equal(vcardFileName('../a\r\nb'), 'a b.vcf');
  assert.equal(vcardFileName('\u202Efdp'), 'fdp.vcf');
  assert.equal(vcardFileName(''), 'Kontakt.vcf');
  assert.equal(vcardFileName('a'.repeat(79) + '😀b'), 'a'.repeat(79) + '😀.vcf');
});

test('vcardImportMessage names only what happened', () => {
  const de = (k: TranslationKey) => translations.de[k];
  const none = { created: 0, updated: 0, unchanged: 0, unreadable: 0, failed: 0, groups: 0 };
  assert.deepEqual(vcardImportMessage({ ...none, created: 12, updated: 3, unreadable: 1 }, de), { text: '12 neu, 3 aktualisiert, 1 nicht lesbar', ok: false });
  assert.deepEqual(vcardImportMessage({ ...none, created: 1 }, de), { text: '1 neu', ok: true });
});
