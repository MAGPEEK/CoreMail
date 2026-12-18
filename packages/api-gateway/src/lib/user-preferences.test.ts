/**
 * 9.4 roaming preferences: tolerant read, strict patch, merge rules.
 * Run: node --import tsx --test src/lib/user-preferences.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PREFERENCES, PreferencesPatchSchema, applyPreferencesPatch, isTimeZone, readPreferences, withoutSignature,
  BUILTIN_BACKGROUNDS, MAX_FAVORITE_FOLDERS,
} from './user-preferences.js';

test('readPreferences: never written → defaults, not migrated', () => {
  const p = readPreferences({});
  assert.deepEqual(p, DEFAULT_PREFERENCES);
  assert.equal(p.migratedAt, null);
  assert.deepEqual(readPreferences(null), DEFAULT_PREFERENCES);
  assert.deepEqual(readPreferences('garbage'), DEFAULT_PREFERENCES);
});

test('readPreferences: invalid fields fall back one by one, unknown keys dropped', () => {
  const p = readPreferences({
    migratedAt: '2026-01-01T00:00:00.000Z',
    view: { density: 'compact', readingPane: 'sideways', extra: 1 },
    theme: 'dark',
    calendar: { workDays: [1, 1], weekStart: 6 },
    unknown: { a: 1 },
  });
  assert.equal(p.migratedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(p.view.density, 'compact');
  assert.equal(p.view.readingPane, 'right');
  assert.equal('extra' in p.view, false);
  assert.deepEqual(p.theme, DEFAULT_PREFERENCES.theme);
  assert.deepEqual(p.calendar.workDays, [1, 2, 3, 4, 5]);
  assert.equal(p.calendar.weekStart, 6);
  assert.equal('unknown' in p, false);
});

test('readPreferences does not share array/object instances with the defaults', () => {
  const p = readPreferences({});
  p.calendar.workDays.push(6);
  assert.deepEqual(DEFAULT_PREFERENCES.calendar.workDays, [1, 2, 3, 4, 5]);
});

test('PreferencesPatchSchema: strict — unknown sections/fields and bad values refused', () => {
  assert.equal(PreferencesPatchSchema.safeParse({ view: { density: 'compact' } }).success, true);
  assert.equal(PreferencesPatchSchema.safeParse({ nope: {} }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ view: { nope: 1 } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ view: { sendDelaySec: 7 } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ theme: { accentRgb: '0 120 212' } }).success, true);
  assert.equal(PreferencesPatchSchema.safeParse({ theme: { accentRgb: '#0078d4' } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ regional: { timeZone: 'Europe/Berlin' } }).success, true);
  assert.equal(PreferencesPatchSchema.safeParse({ regional: { timeZone: 'Mars/Olympus' } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ calendar: { workStart: '25:00' } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ calendar: { hiddenCalendarIds: ['a b'] } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ reading: { markReadDelaySec: 0 } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ signatures: { defaults: { 'delegated:x': { newId: null, replyId: null } } } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ signatures: { defaults: { 'shared:abc': { newId: 's1', replyId: null } } } }).success, true);
});

test('compose.composeFormatBar: default on, a boolean only, roams through a patch', () => {
  assert.equal(DEFAULT_PREFERENCES.compose.composeFormatBar, true);
  assert.equal(readPreferences({ compose: { format: 'plain' } }).compose.composeFormatBar, true, 'stored before the field existed');
  assert.equal(readPreferences({ compose: { composeFormatBar: false } }).compose.composeFormatBar, false);
  assert.equal(readPreferences({ compose: { composeFormatBar: 'off' } }).compose.composeFormatBar, true);
  assert.equal(PreferencesPatchSchema.safeParse({ compose: { composeFormatBar: false } }).success, true);
  assert.equal(PreferencesPatchSchema.safeParse({ compose: { composeFormatBar: 'off' } }).success, false);
  const p = applyPreferencesPatch(readPreferences({}), { compose: { composeFormatBar: false } }, new Date('2026-02-03T04:05:06Z'));
  assert.equal(p.compose.composeFormatBar, false);
  assert.equal(p.compose.format, 'html');
});

test('applyPreferencesPatch: fields replace, other sections stay, migratedAt set once', () => {
  const now = new Date('2026-02-03T04:05:06Z');
  const a = applyPreferencesPatch(readPreferences({}), { view: { density: 'compact' }, regional: { language: 'en' } }, now);
  assert.equal(a.view.density, 'compact');
  assert.equal(a.view.readingPane, 'right');
  assert.equal(a.regional.language, 'en');
  assert.equal(a.migratedAt, now.toISOString());
  const b = applyPreferencesPatch(a, { view: { readingPane: 'bottom' } }, new Date('2027-01-01T00:00:00Z'));
  assert.equal(b.view.density, 'compact');
  assert.equal(b.migratedAt, now.toISOString());
});

test('applyPreferencesPatch: signature defaults merge per identity; empty entry removed', () => {
  let p = applyPreferencesPatch(readPreferences({}), { signatures: { defaults: { own: { newId: 's1', replyId: 's2' } } } });
  p = applyPreferencesPatch(p, { signatures: { defaults: { 'shared:t1': { newId: 's3', replyId: null } } } });
  assert.deepEqual(p.signatures.defaults, { own: { newId: 's1', replyId: 's2' }, 'shared:t1': { newId: 's3', replyId: null } });
  p = applyPreferencesPatch(p, { signatures: { defaults: { 'shared:t1': { newId: null, replyId: null } } } });
  assert.deepEqual(p.signatures.defaults, { own: { newId: 's1', replyId: 's2' } });
});

test('withoutSignature clears only the references to the deleted signature', () => {
  const p = applyPreferencesPatch(readPreferences({}), {
    signatures: { defaults: { own: { newId: 's1', replyId: 's2' }, 'shared:t': { newId: 's2', replyId: null } } },
  });
  assert.deepEqual(withoutSignature(p, 's2'), {
    signatures: { defaults: { own: { newId: 's1', replyId: null }, 'shared:t': { newId: null, replyId: null } } },
  });
  assert.equal(withoutSignature(p, 'zzz'), null);
});

test('isTimeZone', () => {
  assert.equal(isTimeZone(''), true);
  assert.equal(isTimeZone('UTC'), true);
  assert.equal(isTimeZone('America/New_York'), true);
  assert.equal(isTimeZone('Not/AZone'), false);
});

// ── 10.1: webmail layout (background, ribbon, favourite folders) ───────────────

test('10.1 appearance.background: null = organisation default; none / custom / known built-ins only', () => {
  assert.equal(DEFAULT_PREFERENCES.appearance.background, null);
  for (const ok of ['none', 'custom', null, ...BUILTIN_BACKGROUNDS.map((id) => `builtin:${id}`)]) {
    assert.equal(PreferencesPatchSchema.safeParse({ appearance: { background: ok } }).success, true, String(ok));
  }
  for (const bad of ['builtin:', 'builtin:photo', 'url(https://x)', 'custom ', '', 1]) {
    assert.equal(PreferencesPatchSchema.safeParse({ appearance: { background: bad } }).success, false, String(bad));
  }
  assert.equal(readPreferences({ appearance: { background: 'builtin:evil' } }).appearance.background, null);
  assert.equal(readPreferences({ appearance: { background: 'builtin:forest' } }).appearance.background, 'builtin:forest');
});

test('10.13 appearance.bcpScale: small (default) | medium | large only', () => {
  assert.equal(DEFAULT_PREFERENCES.appearance.bcpScale, 'small');
  for (const ok of ['small', 'medium', 'large']) {
    assert.equal(PreferencesPatchSchema.safeParse({ appearance: { bcpScale: ok } }).success, true, ok);
  }
  for (const bad of ['huge', '', null, 1.25]) {
    assert.equal(PreferencesPatchSchema.safeParse({ appearance: { bcpScale: bad } }).success, false, String(bad));
  }
  assert.equal(readPreferences({ appearance: { bcpScale: 'huge' } }).appearance.bcpScale, 'small');
  assert.equal(readPreferences({ appearance: { background: 'none', bcpScale: 'large' } }).appearance.bcpScale, 'large');
});

test('10.1 ribbon: collapsed boolean only (the layout choice was removed in 10.2)', () => {
  assert.deepEqual(DEFAULT_PREFERENCES.ribbon, { collapsed: false });
  assert.equal(PreferencesPatchSchema.safeParse({ ribbon: { collapsed: true } }).success, true);
  assert.equal(PreferencesPatchSchema.safeParse({ ribbon: { layout: 'classic' } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ ribbon: { collapsed: 'yes' } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ ribbon: { zoom: 1 } }).success, false);
});

test('10.2 ribbon: an old stored layout value is ignored on read and dropped on the next write', () => {
  const read = readPreferences({ ribbon: { collapsed: true, layout: 'classic' } });
  assert.deepEqual(read.ribbon, { collapsed: true });
  const next = applyPreferencesPatch(read, { ribbon: { collapsed: false } });
  assert.deepEqual(next.ribbon, { collapsed: false });
});

test('10.1 folders.favorites: default folders by default; ids or default-folder names, unique, bounded', () => {
  assert.deepEqual(DEFAULT_PREFERENCES.folders.favorites, ['INBOX', 'Sent', 'Drafts', 'Trash']);
  assert.equal(PreferencesPatchSchema.safeParse({ folders: { favorites: [] } }).success, true);
  assert.equal(PreferencesPatchSchema.safeParse({ folders: { favorites: ['INBOX', 'cm1abc'] } }).success, true);
  assert.equal(PreferencesPatchSchema.safeParse({ folders: { favorites: ['INBOX', 'INBOX'] } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ folders: { favorites: ['a/b'] } }).success, false);
  const many = Array.from({ length: MAX_FAVORITE_FOLDERS + 1 }, (_, i) => `f${i}`);
  assert.equal(PreferencesPatchSchema.safeParse({ folders: { favorites: many } }).success, false);
  const p = applyPreferencesPatch(readPreferences({}), { folders: { favorites: ['Sent'] } });
  assert.deepEqual(p.folders.favorites, ['Sent']);
});

test('10.1 both preference tables stay in step (api-gateway ↔ web-client) and the built-in ids match storage', async () => {
  // outside this package (no compile-time import): the web client's pure modules
  const webDir = '../../../web-client/src/lib/';
  const web = (await import(`${webDir}preferences.ts`)) as { DEFAULT_PREFERENCES: unknown; SECTIONS: readonly string[] };
  assert.deepEqual(web.DEFAULT_PREFERENCES, DEFAULT_PREFERENCES);
  assert.deepEqual([...web.SECTIONS].sort(), Object.keys(DEFAULT_PREFERENCES).filter((k) => k !== 'version' && k !== 'migratedAt').sort());
  // storage's list is checked against the web client in storage user-background.test.ts
  const backgrounds = (await import(`${webDir}backgroundPrefs.ts`)) as { BUILTIN_BACKGROUND_IDS: readonly string[] };
  assert.deepEqual([...backgrounds.BUILTIN_BACKGROUND_IDS], [...BUILTIN_BACKGROUNDS]);
});

test('compose.replyQuote / forwardQuote: include by default, missing field gets it, only the allowed values', () => {
  assert.equal(DEFAULT_PREFERENCES.compose.replyQuote, 'include');
  assert.equal(DEFAULT_PREFERENCES.compose.forwardQuote, 'include');
  const old = readPreferences({ compose: { format: 'plain' } });
  assert.equal(old.compose.replyQuote, 'include', 'stored before the field existed');
  assert.equal(old.compose.forwardQuote, 'include');
  assert.equal(readPreferences({ compose: { replyQuote: 'none', forwardQuote: 'attach' } }).compose.replyQuote, 'none');
  assert.equal(readPreferences({ compose: { forwardQuote: 'none' } }).compose.forwardQuote, 'include', 'none is not a forward option');
  assert.equal(readPreferences({ compose: { replyQuote: 'bogus' } }).compose.replyQuote, 'include');
  for (const v of ['include', 'indent', 'prefix', 'attach', 'none']) {
    assert.equal(PreferencesPatchSchema.safeParse({ compose: { replyQuote: v } }).success, true, v);
  }
  assert.equal(PreferencesPatchSchema.safeParse({ compose: { forwardQuote: 'none' } }).success, false);
  assert.equal(PreferencesPatchSchema.safeParse({ compose: { replyQuote: 'bogus' } }).success, false);
  const p = applyPreferencesPatch(readPreferences({}), { compose: { forwardQuote: 'prefix' } }, new Date('2026-02-03T04:05:06Z'));
  assert.equal(p.compose.forwardQuote, 'prefix');
  assert.equal(p.compose.replyQuote, 'include');
});

test('10.15.0 appearance.paneTranslucency: subtle (default) | medium | strong only', () => {
  assert.equal(DEFAULT_PREFERENCES.appearance.paneTranslucency, 'subtle');
  for (const ok of ['subtle', 'medium', 'strong']) {
    assert.equal(PreferencesPatchSchema.safeParse({ appearance: { paneTranslucency: ok } }).success, true, ok);
  }
  for (const bad of ['glass', '', null, 0.8]) {
    assert.equal(PreferencesPatchSchema.safeParse({ appearance: { paneTranslucency: bad } }).success, false, String(bad));
  }
  assert.equal(readPreferences({ appearance: { paneTranslucency: 'opaque' } }).appearance.paneTranslucency, 'subtle');
  assert.equal(readPreferences({ appearance: { background: 'none' } }).appearance.paneTranslucency, 'subtle');
  assert.equal(readPreferences({ appearance: { paneTranslucency: 'strong' } }).appearance.paneTranslucency, 'strong');
});
