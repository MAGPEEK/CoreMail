import { NavLink, useNavigate } from 'react-router-dom';
import type { MouseEvent } from 'react';
import {
  LayoutDashboard, Globe, ListOrdered, ScrollText, Shield, Server, LayoutGrid,
  Mail, Settings2, ShieldCheck, Inbox, Workflow,
  ShieldAlert, ShieldBan, Search,
  ShieldHalf, Archive,
  ClipboardList, Activity, Info, Terminal,
  Fingerprint, ServerCog, HardDriveDownload, Palette, Bot, KeyRound, UserPlus, Smartphone, LockKeyhole, Forward,
} from 'lucide-react';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { areaForPath } from '../lib/adminAreas.js';
import { NAV, isNavGroup } from '../lib/navMap.js';
import { clearUnsaved, hasUnsaved } from '../lib/unsaved.js';
import { useConfirm } from './ConfirmDialog.js';

/** Sidebar icon per page (the page map itself is lib/navMap.ts). */
const ICONS: Record<string, React.ElementType> = {
  '/dashboard': LayoutDashboard, '/settings': Settings2, '/branding': Palette,
  '/mailboxes': Mail, '/shared-mailboxes': Inbox, '/domains': Globe,
  '/transport-rules': Workflow, '/message-trace': Search,
  '/protection': Shield, '/attack-protection': ShieldBan, '/quarantine': ShieldAlert,
  '/mfa': Smartphone, '/passkeys': KeyRound, '/password-reset': LockKeyhole,
  '/authentication/self-registration': UserPlus, '/sso': Fingerprint, '/ldap': ServerCog,
  '/services': Server, '/webmail-policies': LayoutGrid, '/smtp-config': Terminal,
  '/certificates': ShieldCheck, '/mcp': Bot,
  '/queues': ListOrdered, '/servers': Activity, '/logs': ScrollText,
  '/rbac': ShieldHalf, '/audit-log': ClipboardList, '/retention': Archive, '/log-forwarding': Forward,
  '/backups': HardDriveDownload, '/compliance-info': Info,
};

const linkClass = (pad: string) => ({ isActive }: { isActive: boolean }) =>
  `flex items-center gap-3 pl-3 pr-4 ${pad} text-sm transition-colors ${
    isActive ? 'bg-surface-3 text-fg font-semibold border-l-2 border-accent' : 'border-l-2 border-transparent hover:bg-surface-2 hover:text-fg active:bg-surface-3'
  }`;

export function Sidebar() {
  const t = useT();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const { canSeePath, ready } = usePermissions();
  // Only areas the role may at least read (EAC: features without rights are not shown).
  // Until the permissions are known only the always-visible entries are shown.
  const visible = (path: string) => {
    const area = areaForPath(path);
    if (area === null || area === undefined) return true;
    // 9.1: or a page action (COMPLIANCE_MANAGEMENT → Backups via backupMailboxData)
    return ready && canSeePath(path);
  };

  // 10.12: leaving a page with unsaved changes asks first (the browser's own
  // navigation is covered by beforeunload in useUnsavedChanges).
  const guard = (path: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (!hasUnsaved() || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    void confirm({
      title: t('unsaved_leave_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_leave_confirm'),
    }).then((ok) => { if (ok) { clearUnsaved(); navigate(path); } });
  };

  const nav = NAV
    .map((entry) => (isNavGroup(entry) ? { ...entry, items: entry.items.filter((i) => visible(i.path)) } : entry))
    .filter((entry) => (isNavGroup(entry) ? entry.items.length > 0 : visible(entry.path)));

  const link = (path: string, labelKey: string, pad: string, size: number) => {
    const Icon = ICONS[path] ?? Info;
    return (
      <NavLink key={path} to={path} onClick={guard(path)} className={linkClass(pad)}>
        <Icon size={size} className="shrink-0" aria-hidden="true" />
        {t(labelKey as TranslationKey)}
      </NavLink>
    );
  };

  return (
    <aside className="w-52 shrink-0 bg-surface border-r border-line text-fg-muted flex flex-col h-full">
      <nav className="flex-1 overflow-y-auto py-2">
        {nav.map((entry) => isNavGroup(entry) ? (
          <div key={entry.groupKey}>
            <p className="px-4 pt-6 pb-2 text-xs font-medium text-fg-subtle">
              {t(entry.groupKey as TranslationKey)}
            </p>
            <div className="space-y-0.5">
              {entry.items.map(({ path, labelKey }) => link(path, labelKey, 'py-2', 16))}
            </div>
          </div>
        ) : link(entry.path, entry.labelKey, 'py-2', 16))}
      </nav>
    </aside>
  );
}
