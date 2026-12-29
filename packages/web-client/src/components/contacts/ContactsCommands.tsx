/**
 * 10.7: the contacts commands in their cards (lib/contactsCommands.ts; no ribbon):
 *  - `ContactsNewButton` — "Neu" split button at the top of the folder card
 *    (Neuer Kontakt / Neue Kontaktliste);
 *  - `ContactsSortButton` — the sort order (Vorname / Nachname) in the list header;
 *  - `ContactDetailActions` — the action row of the details card: Bearbeiten,
 *    E-Mail, Anrufen, Kategorisieren, Löschen (shared command bar: roving
 *    focus, disabled commands explain why, overflow "…");
 *  - `contactMenuItems` — the right-click menu of a list row.
 */
import { ArrowDownAZ, Download, Mail, Pencil, Phone, Share2, SquareUser, Tag, Trash2, UserPlus, type LucideIcon } from 'lucide-react';
import { CommandBar, type CommandItem } from '../CommandBar.js';
import type { ContextMenuItem } from '../ContextMenu.js';
import { SplitButton } from '../SplitButton.js';
import {
  NEW_MENU, commandsIn, contactMenu, type ContactsAction, type ContactsCommand, type ContactsIcon, type ContactsSelection,
} from '../../lib/contactsCommands.js';
import type { ContactSortKey } from '../../lib/contactsList.js';
import { translate, useT } from '../../i18n/useT.js';

const ICONS: Record<ContactsIcon, LucideIcon> = { SquareUser, Share2, Download, UserPlus, Pencil, Trash2, Mail, Phone, Tag, ArrowDownAZ };

type Handlers = Record<ContactsAction, () => void>;

const labelOf = (c: Pick<ContactsCommand, 'label' | 'labelKey'>): string => (c.labelKey ? translate(c.labelKey) : c.label);

/** Entries of the right-click menu of a list row; `categories` = the entries of "Kategorisieren". */
export function contactMenuItems(selection: ContactsSelection, run: (action: ContactsAction) => void, categories: () => ContextMenuItem[]): ContextMenuItem[] {
  return contactMenu(selection).flatMap((group, i): ContextMenuItem[] => group.map((cmd, k) => {
    const Icon = ICONS[cmd.icon];
    const state = cmd.enabled(selection);
    return {
      label: labelOf(cmd),
      icon: <Icon size={14} />,
      ...(i > 0 && k === 0 ? { separator: 'before' as const } : {}),
      ...(state.enabled ? {} : { disabled: true, title: state.reason }),
      ...(cmd.action === 'delete' ? { danger: true } : {}),
      ...(cmd.action === 'categorize' ? { children: categories() } : { onClick: () => run(cmd.action) }),
    };
  }));
}

export function ContactsNewButton({ handlers }: { handlers: Handlers }) {
  const t = useT();
  return (
    <SplitButton
      label={t('contacts_new')}
      icon={<UserPlus size={16} />}
      tooltip={t('contacts_new_tip')}
      onClick={handlers.newContact}
      menu={() => NEW_MENU.map((m): ContextMenuItem => ({ label: labelOf(m), onClick: handlers[m.action] }))}
    />
  );
}

export function ContactsSortButton({ sort, handlers }: { sort: ContactSortKey; handlers: Handlers }) {
  const t = useT();
  const item: CommandItem = {
    id: 'sort', label: t('contacts_sort'), icon: <ArrowDownAZ size={15} />, iconOnly: true,
    menu: () => commandsIn('list').map((c): ContextMenuItem => ({
      label: c.label, checked: (c.action === 'sortGiven') === (sort === 'given'), onClick: handlers[c.action],
    })),
  };
  return <CommandBar label={t('contacts_sort')} groups={[{ id: 'sort', items: [item] }]} dividers={false} className="shrink-0" />;
}

export function ContactDetailActions({ selection, handlers, categoryMenu }: {
  selection: ContactsSelection;
  handlers: Handlers;
  /** Entries of the "Kategorisieren" menu (built by the page from the user's categories). */
  categoryMenu: () => ContextMenuItem[];
}) {
  const t = useT();
  const toItem = (cmd: ContactsCommand): CommandItem => {
    const state = cmd.enabled(selection);
    const Icon = ICONS[cmd.icon];
    const label = labelOf(cmd);
    const item: CommandItem = {
      id: cmd.id,
      label,
      icon: <Icon size={16} aria-hidden="true" />,
      tooltip: state.enabled ? label : `${label} – ${state.reason}`,
      ...(cmd.overflow ? { placement: 'overflow' as const } : {}),
      ...(state.enabled ? {} : { disabled: true }),
      ...(cmd.action === 'delete' ? { tone: 'danger' as const } : {}),
    };
    if (cmd.action === 'categorize') return { ...item, menu: categoryMenu };
    return { ...item, onClick: handlers[cmd.action] };
  };
  return (
    <CommandBar
      label={t('contacts_detail_actions')}
      groups={[{ id: 'detail', items: commandsIn('detail').map(toItem) }]}
      dividers={false}
      className="px-2 py-1.5 border-b border-line shrink-0"
    />
  );
}
