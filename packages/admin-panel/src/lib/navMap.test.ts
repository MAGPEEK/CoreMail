import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { NAV, isNavGroup, navItems } from './navMap.ts';
import { translations } from '../i18n/translations.ts';

const main = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8');

// component name → page file (import { XPage } from './pages/XPage.js')
const files = new Map<string, string>();
for (const m of main.matchAll(/import \{ ([^}]+) \} from '\.\/pages\/(\w+)\.js';/g)) {
  for (const name of m[1]!.split(',').map((s) => s.trim())) files.set(name, m[2]!);
}
// <Route path="/x" element={<XPage />} /> inside the admin layout
const routes = new Map<string, string>();
for (const m of main.matchAll(/<Route path="([^"]+)"\s+element=\{<(\w+) \/>\} \/>/g)) routes.set(m[1]!, m[2]!);

/** Routes that are no sidebar page: auth pages, redirects. */
const NOT_IN_SIDEBAR = new Set(['/login', '/mfa-required', '/sso/callback', '/services/:sub', '/backups/settings/:tab?', '/reports', '/connectors', '/', '/*']);

test('every sidebar entry has a route, every page route is in the sidebar', () => {
  for (const { path } of navItems()) assert.ok(routes.has(path), `route for ${path}`);
  for (const [path, comp] of routes) {
    if (NOT_IN_SIDEBAR.has(path) || comp === 'Navigate') continue;
    assert.ok(navItems().some((i) => i.path === path), `${path} (${comp}) is reachable from the sidebar`);
  }
});

test('every sidebar label and group has a German and an English text', () => {
  const de = translations.de as Record<string, string>;
  const en = translations.en as Record<string, string>;
  const keys = [...navItems().map((i) => i.labelKey), ...NAV.filter(isNavGroup).map((g) => g.groupKey)];
  for (const k of keys) {
    assert.ok(de[k], `de ${k}`);
    assert.ok(en[k], `en ${k}`);
  }
  assert.equal(de['nav_global_settings'], 'Globale Einstellungen');
});

test('the page title is the sidebar name: <PageHeader titleKey> == sidebar label key', () => {
  for (const { path, labelKey } of navItems()) {
    const comp = routes.get(path)!;
    const file = files.get(comp);
    assert.ok(file, `${comp} is imported from ./pages`);
    const url = new URL(`../pages/${file}.tsx`, import.meta.url);
    assert.ok(existsSync(url), `${file}.tsx`);
    const src = readFileSync(url, 'utf8');
    const keys = [...src.matchAll(/<PageHeader[^>]*?titleKey="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(keys)], [labelKey], `${file}: PageHeader titleKey must be ${labelKey}`);
  }
});

test('Organisation & Compliance holds permissions, audit, retention, backups and system information', () => {
  const group = NAV.filter(isNavGroup).find((g) => g.groupKey === 'nav_group_compliance')!;
  assert.deepEqual(group.items.map((i) => i.path), ['/rbac', '/audit-log', '/log-forwarding', '/retention', '/backups', '/compliance-info']);
  const monitoring = NAV.filter(isNavGroup).find((g) => g.groupKey === 'nav_group_monitoring')!;
  assert.ok(monitoring.items.some((i) => i.path === '/logs'), 'Systemprotokolle under Status & Monitoring');
});
