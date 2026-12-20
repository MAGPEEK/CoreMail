import test from 'node:test';
import assert from 'node:assert/strict';
import { isNoteId, linkTargets, noteLinkHtml, wikiQuery } from './noteLinks.ts';

test('[[ opens the picker with what is typed after it', () => {
  assert.equal(wikiQuery('siehe [['), '');
  assert.equal(wikiQuery('siehe [[Pro'), 'Pro');
  assert.equal(wikiQuery('siehe [[Projekt Plan'), 'Projekt Plan');
  assert.equal(wikiQuery('kein link'), null);
  assert.equal(wikiQuery('[[fertig]] danach'), null);
  assert.equal(wikiQuery('[a'), null);
});

test('note link html carries the id and an escaped title', () => {
  assert.equal(noteLinkHtml('cm0abc123def', 'Plan <b> & "x"'), '<span data-note-id="cm0abc123def">Plan &lt;b&gt; &amp; &quot;x&quot;</span>');
});

test('note ids: the same shape the server accepts', () => {
  assert.equal(isNoteId('cm0abc123def'), true);
  assert.equal(isNoteId('short'), false);
  assert.equal(isNoteId('has space1234'), false);
  assert.equal(isNoteId(null), false);
});

test('picker hits: no trash, not the note itself, title match, capped', () => {
  const notes = [
    { id: 'a', subject: 'Projekt Alpha' }, { id: 'b', subject: 'projekt beta' }, { id: 'c', subject: 'Projekt Gamma', deletedAt: '2026-12-01T00:00:00Z' },
    { id: 'd', subject: 'Einkauf' }, { id: 'e', subject: 'Projekt Eigen' },
  ];
  assert.deepEqual(linkTargets(notes, 'proj', 'e').map((n) => n.id), ['a', 'b']);
  assert.deepEqual(linkTargets(notes, '', 'e', 2).map((n) => n.id), ['a', 'b']);
  assert.deepEqual(linkTargets(notes, 'zzz', 'e'), []);
});
