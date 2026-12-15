import { test } from 'node:test';
import assert from 'node:assert/strict';
import { icsImportMessage, isIcsFile, sumIcsImports } from './icsImport.ts';

test('isIcsFile: by name or by text/calendar type', () => {
  assert.equal(isIcsFile({ name: 'Termine.ICS', type: '' }), true);
  assert.equal(isIcsFile({ name: 'invite', type: 'text/calendar; method=REQUEST' }), true);
  assert.equal(isIcsFile({ name: 'bild.png', type: 'image/png' }), false);
  assert.equal(isIcsFile({ name: 'notes.ics.txt', type: 'text/plain' }), false);
  assert.equal(isIcsFile({}), false);
});

test('icsImportMessage: counts, skipped and at most three errors', () => {
  assert.deepEqual(icsImportMessage({ imported: 1, skipped: 0, errors: [] }), { text: '1 Termin importiert', ok: true });
  assert.deepEqual(icsImportMessage({ imported: 3, skipped: 2, errors: [] }), { text: '3 Termine importiert, 2 schon vorhanden', ok: true });
  const r = icsImportMessage({ imported: 0, skipped: 0, errors: ['a', 'b', 'c', 'd'] });
  assert.equal(r.ok, false);
  assert.equal(r.text, '0 Termine importiert, 4 fehlerhaft: a; b; c …');
});

test('sumIcsImports adds up several files', () => {
  assert.deepEqual(
    sumIcsImports([{ imported: 1, skipped: 1, errors: ['x'] }, { imported: 2, skipped: 0, errors: [] }]),
    { imported: 3, skipped: 1, errors: ['x'] },
  );
});
