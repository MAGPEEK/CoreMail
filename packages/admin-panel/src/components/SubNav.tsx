import { Link, useNavigate } from 'react-router-dom';
import type { MouseEvent } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { useT } from '../i18n/useT.js';
import { clearUnsaved, hasUnsaved } from '../lib/unsaved.js';
import { useConfirm } from './ConfirmDialog.js';

export interface SubNavItem<Id extends string> {
  id: Id;
  label: string;
  icon?: React.ElementType;
  /** A reference to another page (rendered as a link, never active). */
  to?: string;
}
export interface SubNavGroup<Id extends string> { label?: string; items: SubNavItem<Id>[] }

interface SubNavProps<Id extends string> {
  /** Accessible name of the navigation (e.g. the page name). */
  label: string;
  groups: SubNavGroup<Id>[];
  active: Id;
  onSelect: (id: Id) => void;
}

/**
 * 10.12: the left sub-navigation of a page with 4 or more sections (fewer: use
 * components/Tabs.tsx). The active item has a petrol left border and
 * aria-current="page"; groups may carry a label ("Häufig", "Erweitert",
 * "Verweise"); items with `to` link to the page where that setting lives.
 */
export function SubNav<Id extends string>({ label, groups, active, onSelect }: SubNavProps<Id>) {
  const t = useT();
  const navigate = useNavigate();
  const confirm = useConfirm();
  // a reference link leaves the page: ask first when an editor holds unsaved changes
  const guard = (to: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (!hasUnsaved() || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    void confirm({ title: t('unsaved_leave_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_leave_confirm') })
      .then((ok) => { if (ok) { clearUnsaved(); navigate(to); } });
  };
  return (
    <nav aria-label={label} className="w-48 shrink-0 bg-surface-2 border-r border-line h-full overflow-y-auto py-2">
      {groups.map((g, gi) => (
        <div key={g.label ?? gi} className={gi > 0 ? 'mt-2' : ''}>
          {g.label && (
            <p className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-widest text-fg-subtle">{g.label}</p>
          )}
          <ul className="space-y-0.5">
            {g.items.map(({ id, label: itemLabel, icon: Icon, to }) => {
              const base = 'w-full flex items-center gap-2 pl-2.5 pr-3 py-2 text-sm text-left border-l-2 transition-colors';
              if (to) {
                return (
                  <li key={id}>
                    <Link to={to} onClick={guard(to)} className={`${base} border-transparent text-fg-muted hover:bg-surface-3 hover:text-fg`}>
                      {Icon && <Icon size={13} className="shrink-0" aria-hidden="true" />}
                      <span className="flex-1">{itemLabel}</span>
                      <ArrowUpRight size={12} className="shrink-0" aria-hidden="true" />
                    </Link>
                  </li>
                );
              }
              const isActive = id === active;
              return (
                <li key={id}>
                  <button type="button" onClick={() => onSelect(id)}
                    {...(isActive ? { 'aria-current': 'page' as const } : {})}
                    className={`${base} ${isActive
                      ? 'border-accent bg-surface-3 text-fg font-medium'
                      : 'border-transparent text-fg-muted hover:bg-surface-3 hover:text-fg'}`}>
                    {Icon && <Icon size={13} className="shrink-0" aria-hidden="true" />}
                    {itemLabel}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}
