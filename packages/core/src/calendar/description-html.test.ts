/** 12.7.1: the formatted text of an event (X-ALT-DESC) beside DESCRIPTION. Run: npm test (core) */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVCalendar, granteeView, MAX_DESCRIPTION_HTML, patchVEvent } from './ical.js';
import { eventDescriptionHtml, upsertOccurrence, withKnownDescriptionHtml } from './exceptions.js';

const HTML = '<div style="font-size:20px; color:#242424">Besprechung, Raum\\A;</div>\r\n<a href="https://m.example.test/?a=1&amp;b=2">Teilnehmen</a> ' + 'ä'.repeat(200);
const base = (rrule?: string) => buildVCalendar({
  uid: 'u1', summary: 'S', description: 'Zeile 1\nZeile 2', start: '2027-01-11T10:00:00Z', end: '2027-01-11T11:00:00Z', ...(rrule ? { rrule } : {}),
});
const stored = (rrule?: string) => patchVEvent(base(rrule), { descriptionHtml: HTML })!;

test('kept escaped and folded, read back unchanged (line ends as \\n)', () => {
  const ical = stored();
  assert.match(ical, /X-ALT-DESC;FMTTYPE=text\/html:/);
  assert.ok(ical.split('\r\n').every((l) => Buffer.byteLength(l) <= 75));
  assert.equal(eventDescriptionHtml(ical), HTML.replace('\r\n', '\n'));
});

test('stays while the description stays (also with other line ends), goes with a changed or cleared one', () => {
  for (const patch of [{ summary: 'Neu' }, { description: 'Zeile 1\nZeile 2' }, { description: 'Zeile 1\r\nZeile 2\r\n' }]) assert.ok(eventDescriptionHtml(patchVEvent(stored(), patch)!), JSON.stringify(patch));
  for (const patch of [{ description: 'Anders' }, { description: '' }, { descriptionHtml: null }]) assert.doesNotMatch(patchVEvent(stored(), patch)!, /X-ALT-DESC/);
});

test('too long: not stored, and not read from an object that brings it', () => {
  const long = 'x'.repeat(MAX_DESCRIPTION_HTML + 1);
  assert.doesNotMatch(patchVEvent(stored(), { descriptionHtml: long })!, /X-ALT-DESC/);
  assert.equal(eventDescriptionHtml(base().replace('SUMMARY:S', `SUMMARY:S\r\nX-ALT-DESC;FMTTYPE=text/html:${long}`)), null);
});

test('a changed occurrence has its own text only; a grantee sees no formatted text, also not of a changed occurrence', () => {
  const series = stored('FREQ=WEEKLY;COUNT=4');
  const at = new Date('2027-01-18T10:00:00Z');
  assert.ok(eventDescriptionHtml(upsertOccurrence(series, at, { summary: 'Neu' })!, at));
  const changed = upsertOccurrence(series, at, { description: 'Anders' })!;
  assert.equal(eventDescriptionHtml(changed, at), null);
  assert.ok(eventDescriptionHtml(changed));
  assert.doesNotMatch(granteeView(patchVEvent(series, { classification: 'PRIVATE' })!, 'PRIVATE', false)!.data, /X-ALT-DESC/);
  const own = upsertOccurrence(series, at, { description: 'Anders', descriptionHtml: '<b>Anders</b>' })!;
  const view = granteeView(own, 'PUBLIC', false)!;
  assert.doesNotMatch(view.data, /X-ALT-DESC/);
  assert.equal(view.data.match(/DESCRIPTION:/g)?.length, 2);
  assert.equal(view.masked, false, 'the grantee may still change it');
  assert.equal(granteeView(own, 'PUBLIC', true)!.data, own);
});

test('CalDAV: a grantee, who was not shown the formatted text, keeps it unless the description changed', () => {
  const at = new Date('2027-01-18T10:00:00Z');
  const old = upsertOccurrence(stored('FREQ=WEEKLY;COUNT=4'), at, { description: 'Anders', descriptionHtml: '<b>Anders</b>' })!;
  const seen = granteeView(old, 'PUBLIC', false)!.data;
  const moved = withKnownDescriptionHtml(old, seen.replace('SUMMARY:S', 'SUMMARY:Neu'), true);
  assert.equal(eventDescriptionHtml(moved), eventDescriptionHtml(old));
  assert.equal(eventDescriptionHtml(moved, at), '<b>Anders</b>');
  const edited = withKnownDescriptionHtml(old, seen.replace('DESCRIPTION:Anders', 'DESCRIPTION:Neu'), true);
  assert.equal(eventDescriptionHtml(edited, at), null);
  assert.ok(eventDescriptionHtml(edited));
  assert.equal(withKnownDescriptionHtml(old, seen), seen, 'the owner removed it');
});

test('CalDAV: the old formatted text sent back with a new description is dropped, everything else stays as sent', () => {
  const old = stored('FREQ=WEEKLY;COUNT=4');
  const edited = old.replace(/DESCRIPTION:[^\r]*/, 'DESCRIPTION:Neu');
  assert.doesNotMatch(withKnownDescriptionHtml(old, edited), /X-ALT-DESC/);
  assert.equal(withKnownDescriptionHtml(old, old), old);
  const ownHtml = patchVEvent(edited, { descriptionHtml: '<b>Neu</b>' })!;
  assert.equal(withKnownDescriptionHtml(old, ownHtml), ownHtml);
  // a new override cloned from the master, with another text
  const override = upsertOccurrence(old, new Date('2027-01-18T10:00:00Z'), { summary: 'x' })!.replace(/(RECURRENCE-ID[\s\S]*?)DESCRIPTION:[^\r]*/, '$1DESCRIPTION:Neu');
  assert.equal(withKnownDescriptionHtml(old, override).match(/X-ALT-DESC/g)?.length, 1);
});
