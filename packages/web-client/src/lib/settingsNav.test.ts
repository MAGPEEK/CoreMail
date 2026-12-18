import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { settingsNavClass, settingsNavIconSize, SETTINGS_NAV, SETTINGS_ALIASES, resolveSettingsSection } from './settingsNav.ts';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { translations } from '../i18n/translations.ts';

test('a sub-entry is indented; active and inactive entries keep the same left border', () => {
  const top = settingsNavClass({ active: false });
  const sub = settingsNavClass({ active: false, indent: true });
  assert.match(top, /\bpx-4\b/);
  assert.match(sub, /\bpl-9\b/);
  assert.doesNotMatch(sub, /\bpx-4\b/);
  for (const active of [true, false]) for (const indent of [true, false]) assert.match(settingsNavClass({ active, indent }), /\bborder-l-2\b/);
  assert.match(settingsNavClass({ active: true, indent: true }), /\bborder-accent\b/);
  assert.ok(settingsNavIconSize(true) < settingsNavIconSize(false));
});

test('"Gelöschte Elemente" sits right below "Speicher" aligned like the other entries, with its own short label', () => {
  const mail = SETTINGS_NAV.find((g) => g.items.some((i) => i.id === 'storage'))!;
  const ids = mail.items.map((i) => i.id);
  assert.equal(ids.indexOf('recover'), ids.indexOf('storage') + 1, 'nothing between Speicher and Gelöschte Elemente');
  assert.equal(mail.items.find((i) => i.id === 'recover')!.label, 'settings_nav_recover');
  assert.deepEqual(
    [translations.de.settings_nav_recover, translations.en.settings_nav_recover, translations.es.settings_nav_recover, translations.it.settings_nav_recover],
    ['Gelöschte Elemente', 'Deleted items', 'Elementos eliminados', 'Elementi eliminati'],
  );
  assert.equal(translations.de.recover_title, 'Gelöschte Elemente wiederherstellen', 'section heading unchanged');
});

// ── 10.12: four groups, every former section reachable ────────────────────────
const src = join(dirname(fileURLToPath(import.meta.url)), '..');
const page = readFileSync(join(src, 'pages', 'SettingsPage.tsx'), 'utf8');

test('settings navigation: four groups in order, every group and entry label translated in DE and EN', () => {
  assert.deepEqual(SETTINGS_NAV.map((g) => translations.de[g.group as keyof typeof translations.de]),
    ['Konto & Sicherheit', 'E-Mail', 'Kalender & Aufgaben', 'Darstellung']);
  for (const g of SETTINGS_NAV) {
    for (const key of [g.group, ...g.items.map((i) => i.label)]) {
      assert.ok(translations.de[key as keyof typeof translations.de], `de ${key}`);
      assert.ok(translations.en[key as keyof typeof translations.en], `en ${key}`);
    }
  }
  const labels = Object.fromEntries(SETTINGS_NAV.flatMap((g) => g.items.map((i) => [i.id, translations.de[i.label as keyof typeof translations.de]])));
  assert.equal(labels['externalClients'], 'Geräte & Programme');
  assert.equal(labels['reading'], 'Lesen & Lesebereich');
});

test('settings navigation: every former section id still resolves (deep links keep working)', () => {
  const former = ['profile', 'oof', 'signature', 'templates', 'storage', 'recover', 'security', 'password', 'theme', 'language',
    'calendar', 'categories', 'appPasswords', 'inactivity', 'view', 'retention', 'rules', 'externalClients', 'reading',
    'compose', 'regional', 'notifications'];
  for (const id of former) assert.ok(resolveSettingsSection(`#${id}`), `#${id}`);
  for (const [alias, target] of Object.entries(SETTINGS_ALIASES)) assert.equal(resolveSettingsSection(alias), target);
  assert.equal(resolveSettingsSection('#nonsense'), null);
  assert.equal(resolveSettingsSection(''), null);
});

test('settings navigation: every page id has a component and an icon, no icon twice, no entry twice', () => {
  const ids = SETTINGS_NAV.flatMap((g) => g.items.map((i) => i.id));
  assert.equal(new Set(ids).size, ids.length);
  const block = (name: string) => {
    const start = page.indexOf(`const ${name}:`);
    return page.slice(start, page.indexOf('};', start));
  };
  const icons = block('NAV_ICONS');
  const map = block('SECTION_MAP');
  const iconNames: string[] = [];
  for (const id of ids) {
    const icon = new RegExp(`\\n\\s+${id}:\\s+(\\w+),`).exec(icons);
    assert.ok(icon, `icon for ${id}`);
    iconNames.push(icon[1]!);
    assert.match(map, new RegExp(`\\n\\s+${id}:\\s+\\w+,`), `component for ${id}`);
  }
  assert.equal(new Set(iconNames).size, iconNames.length, `duplicate icons: ${iconNames.join(', ')}`);
});

test('every /settings#… link in the webmail resolves to a settings page', () => {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name) && !/\.test\.ts$/.test(name)) {
        for (const m of readFileSync(p, 'utf8').matchAll(/\/settings#(\w+)/g)) if (!resolveSettingsSection(m[1]!)) hits.push(`${name}: #${m[1]}`);
      }
    }
  };
  walk(src);
  assert.deepEqual(hits, []);
});
