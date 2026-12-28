import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { usePopoverDismiss } from './usePopoverDismiss.js';

export interface ActionItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
}

/** A button that opens a small menu (Escape, arrow keys, outside click). */
export function ActionMenu({ label, items, className, children }: {
  /** Accessible name of the button and the menu. */
  label: string;
  items: readonly ActionItem[];
  className: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  usePopoverDismiss(open, () => setOpen(false), triggerRef, menuRef);
  const arrows = (e: KeyboardEvent) => {
    if (e.key === 'Tab') { setOpen(false); return; }
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const all = [...menuRef.current!.querySelectorAll<HTMLElement>('button:not([disabled])')];
    all[(all.indexOf(document.activeElement as HTMLElement) + step + all.length) % all.length]?.focus();
  };
  return (
    // clicks stay inside: a menu may sit in a clickable row
    <div className="relative" onClick={(e) => e.stopPropagation()}>
      <button ref={triggerRef} type="button" className={className} aria-label={label} title={label}
        aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {children}
      </button>
      {open && <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} aria-hidden="true" />}
      {open && (
        <div ref={menuRef} role="menu" aria-label={label} onKeyDown={arrows}
          className="absolute right-0 top-full z-20 mt-1 w-max max-w-[16rem] rounded-lg border border-line bg-surface py-1 shadow-lg">
          {items.map((item) => (
            <button key={item.label} type="button" role="menuitem" disabled={item.disabled}
              onClick={() => { setOpen(false); triggerRef.current?.focus(); item.onSelect(); }}
              className={`block w-full px-4 py-2 text-left text-sm outline-none hover:bg-surface-2 focus-visible:bg-surface-2 disabled:opacity-40 ${item.danger ? 'text-danger-fg' : 'text-fg'}`}>
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
