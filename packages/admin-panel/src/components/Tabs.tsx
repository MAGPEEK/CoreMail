import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface TabItem<Id extends string> { id: Id; label: ReactNode }

interface TabsProps<Id extends string> {
  /** Accessible name of the tab list. */
  label: string;
  tabs: TabItem<Id>[];
  active: Id;
  onSelect: (id: Id) => void;
  /** The active tab's panel. */
  children: ReactNode;
  /** Extra classes of the panel. */
  panelClassName?: string;
}

/**
 * 10.12: tabs for pages with up to 3 sections — role tablist / tab / tabpanel,
 * arrow keys / Home / End move between tabs (roving tabindex), the panel is
 * labelled by its tab.
 */
export function Tabs<Id extends string>({ label, tabs, active, onSelect, children, panelClassName = 'pt-4' }: TabsProps<Id>) {
  const base = useId();
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const tabId = (id: Id) => `${base}-tab-${id}`;
  const panelId = `${base}-panel`;

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.findIndex((t) => t.id === active);
    const next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const j = (next + tabs.length) % tabs.length;
    onSelect(tabs[j]!.id);
    refs.current[j]?.focus();
  };

  return (
    <div>
      <div role="tablist" aria-label={label} className="flex flex-wrap gap-x-1 border-b border-line" onKeyDown={onKey}>
        {tabs.map((t, i) => {
          const selected = t.id === active;
          return (
            <button key={t.id} ref={(el) => { refs.current[i] = el; }} type="button" role="tab" id={tabId(t.id)}
              aria-selected={selected} aria-controls={panelId} tabIndex={selected ? 0 : -1}
              onClick={() => onSelect(t.id)}
              className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${
                selected ? 'border-accent text-accent-fg' : 'border-transparent text-fg-subtle hover:text-fg-muted active:bg-surface-3'}`}>
              {t.label}
            </button>
          );
        })}
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={tabId(active)} tabIndex={0} className={panelClassName}>
        {children}
      </div>
    </div>
  );
}
