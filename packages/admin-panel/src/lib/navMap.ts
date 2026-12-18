/**
 * 10.12: the BCP sidebar map — one entry per page, grouped. The sidebar shows
 * `labelKey`, and every page's <PageHeader titleKey> uses the same key, so the
 * name in the sidebar and the page title are always the same (navMap.test.ts
 * checks the routes in main.tsx and the page headers against this map).
 * Icons stay in components/Sidebar.tsx (keyed by path). No React.
 */

export interface NavItem { path: string; labelKey: string }
export interface NavGroup { groupKey: string; items: NavItem[] }
export type NavEntry = NavItem | NavGroup;

export const NAV: NavEntry[] = [
  { path: '/dashboard', labelKey: 'nav_overview' },
  { path: '/settings',  labelKey: 'nav_global_settings' },
  { path: '/branding',  labelKey: 'nav_branding' },
  {
    groupKey: 'nav_group_recipients',
    items: [
      { path: '/mailboxes',        labelKey: 'nav_mailboxes' },
      { path: '/shared-mailboxes', labelKey: 'nav_shared_mailboxes' },
      { path: '/domains',          labelKey: 'nav_domains' },
    ],
  },
  {
    groupKey: 'nav_group_mailflow',
    items: [
      { path: '/transport-rules', labelKey: 'nav_transport_rules' },
      { path: '/message-trace',   labelKey: 'nav_message_trace' },
    ],
  },
  {
    groupKey: 'nav_group_protection',
    items: [
      { path: '/protection',        labelKey: 'nav_protection' },
      { path: '/attack-protection', labelKey: 'nav_attack_protection' },
      { path: '/quarantine',        labelKey: 'nav_quarantine' },
    ],
  },
  {
    groupKey: 'nav_group_auth',
    items: [
      { path: '/mfa',                              labelKey: 'nav_mfa' },
      { path: '/passkeys',                         labelKey: 'nav_passkeys' },
      { path: '/password-reset',                   labelKey: 'nav_password_reset' },
      { path: '/authentication/self-registration', labelKey: 'nav_self_registration' },
      { path: '/sso',                              labelKey: 'nav_sso' },
      { path: '/ldap',                             labelKey: 'nav_ldap' },
    ],
  },
  {
    groupKey: 'nav_group_infra',
    items: [
      { path: '/services',         labelKey: 'nav_services' },
      { path: '/webmail-policies', labelKey: 'nav_webmail_policies' },
      { path: '/smtp-config',      labelKey: 'nav_smtp_config' },
      { path: '/certificates',     labelKey: 'nav_certificates' },
      { path: '/mcp',              labelKey: 'nav_mcp' },
    ],
  },
  {
    groupKey: 'nav_group_monitoring',
    items: [
      { path: '/queues',  labelKey: 'nav_queues' },
      { path: '/servers', labelKey: 'nav_servers' },
      { path: '/logs',    labelKey: 'nav_logs' },
    ],
  },
  {
    // 10.12: "Organisation & Compliance" (key kept from the former Compliance group)
    groupKey: 'nav_group_compliance',
    items: [
      { path: '/rbac',            labelKey: 'nav_rbac' },
      { path: '/audit-log',       labelKey: 'nav_audit_log' },
      { path: '/log-forwarding',  labelKey: 'nav_log_forwarding' }, // 10.13
      { path: '/retention',       labelKey: 'nav_retention' },
      { path: '/backups',         labelKey: 'nav_backups' },
      { path: '/compliance-info', labelKey: 'nav_info' },
    ],
  },
];

export const isNavGroup = (e: NavEntry): e is NavGroup => 'groupKey' in e;

/** Every page of the sidebar, in order. */
export function navItems(): NavItem[] {
  return NAV.flatMap((e) => (isNavGroup(e) ? e.items : [e]));
}

/** Sidebar label key of a page path (null = not in the sidebar). */
export function navLabelKey(path: string): string | null {
  return navItems().find((i) => i.path === path)?.labelKey ?? null;
}
