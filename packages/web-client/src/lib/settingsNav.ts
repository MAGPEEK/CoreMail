/**
 * 9.4: look of the Settings navigation entries. A sub-entry (e.g. "Gelöschte
 * Elemente" under "Speicher") is indented; active and inactive entries keep
 * the same 2 px left border, so the active marker lines up for both.
 * Pure — unit-tested with `node --test`.
 */

export interface SettingsNavLook {
  active: boolean;
  /** Sub-entry of the entry above it. */
  indent?: boolean | undefined;
}

export function settingsNavClass({ active, indent }: SettingsNavLook): string {
  const pad = indent ? 'pl-9 pr-4' : 'px-4';
  const state = active
    ? 'bg-accent/10 text-accent-fg font-semibold border-l-2 border-accent'
    : 'text-fg-muted hover:bg-surface-2 border-l-2 border-transparent';
  return `w-full flex items-center gap-2.5 ${pad} py-2 text-sm transition-colors ${state}`;
}

/** Icon size: sub-entries get a slightly smaller icon. */
export const settingsNavIconSize = (indent: boolean | undefined): number => (indent ? 12 : 14);

// ── 10.12: the four groups of the Settings navigation ─────────────────────────

/** Entries of the Settings navigation (one page each; some pages stack several former sections). */
export type SettingsSection =
  | 'profile' | 'signin' | 'appPasswords' | 'inactivity' | 'security'
  | 'reading' | 'compose' | 'templates' | 'categories' | 'rules' | 'oof' | 'retention' | 'storage' | 'recover'
  | 'calendar'
  | 'appearance' | 'regional' | 'notifications' | 'externalClients';

export interface SettingsNavGroup {
  /** Translation key of the group heading. */
  group: string;
  items: { id: SettingsSection; label: string }[];
}

/** Groups and entries in display order; `label` = translation key. */
export const SETTINGS_NAV: readonly SettingsNavGroup[] = [
  {
    group: 'set_group_account',
    items: [
      { id: 'profile',         label: 'section_profile' },
      { id: 'signin',          label: 'set_nav_signin' },
      { id: 'appPasswords',    label: 'app_passwords' },
      { id: 'inactivity',      label: 'set_nav_sessions' },
      { id: 'security',        label: 'section_security' },
    ],
  },
  {
    group: 'set_group_mail',
    items: [
      { id: 'reading',         label: 'set_nav_reading' },
      { id: 'compose',         label: 'set_nav_compose' },
      { id: 'templates',       label: 'section_templates' },
      { id: 'categories',      label: 'categories' },
      { id: 'rules',           label: 'section_rules' },
      { id: 'oof',             label: 'section_oof' },
      { id: 'retention',       label: 'retention_section_title' },
      { id: 'storage',         label: 'section_storage' },
      // 9.4: "Gelöschte Elemente" right below "Speicher"
      { id: 'recover',         label: 'settings_nav_recover' },
    ],
  },
  {
    group: 'set_group_calendar',
    items: [
      { id: 'calendar',        label: 'calendar' },
    ],
  },
  {
    group: 'set_group_appearance',
    items: [
      { id: 'appearance',      label: 'set_nav_appearance' },
      { id: 'regional',        label: 'section_regional' },
      { id: 'notifications',   label: 'section_notifications' },
      { id: 'externalClients', label: 'set_nav_devices' },
    ],
  },
];

/** Former section ids (deep links such as /settings#theme) → the page that shows them now. */
export const SETTINGS_ALIASES: Readonly<Record<string, SettingsSection>> = {
  view: 'reading',
  signature: 'compose',
  theme: 'appearance',
  language: 'appearance',
  password: 'signin',
  mfa: 'signin',
  sessions: 'inactivity',
  devices: 'externalClients',
};

const IDS = new Set<string>(SETTINGS_NAV.flatMap((g) => g.items.map((i) => i.id)));

/** The page of a URL hash ('#rules', 'theme', …); null for unknown values. */
export function resolveSettingsSection(hash: string): SettingsSection | null {
  const key = hash.replace(/^#/, '');
  if (IDS.has(key)) return key as SettingsSection;
  return Object.prototype.hasOwnProperty.call(SETTINGS_ALIASES, key) ? SETTINGS_ALIASES[key]! : null;
}
