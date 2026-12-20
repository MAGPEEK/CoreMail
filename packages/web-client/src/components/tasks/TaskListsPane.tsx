import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { CalendarDays, Flag, List, Mail, MoreHorizontal, Plus, Sun, Users } from 'lucide-react';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { TaskList } from '../../api/types.js';
import { PaneCard } from '../PaneCard.js';
import { Avatar } from '../Avatar.js';
import { isOwner, isShared } from '../../lib/sharing.js';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu.js';
import { LIST_COLORS, type SmartListId } from '../../lib/taskItems.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

export type Selection = { kind: 'smart'; id: SmartListId } | { kind: 'list'; id: string };

const SMART: Array<{ id: SmartListId; label: TranslationKey; icon: typeof Sun }> = [
  { id: 'myday', label: 'tk_smart_myday', icon: Sun },
  { id: 'planned', label: 'tk_smart_planned', icon: CalendarDays },
  { id: 'important', label: 'tk_smart_important', icon: Flag },
  { id: 'flagged', label: 'tk_smart_flagged', icon: Mail },
];

const ROW = 'group flex items-center gap-3 h-9 max-md:h-11 px-3 rounded-lg text-base transition-colors focus-within:ring-2 focus-within:ring-accent-fg';
const rowTone = (active: boolean) => (active ? 'bg-accent/10 text-fg font-medium' : 'text-fg-muted hover:bg-surface-2');

interface Props {
  className: string;
  lists: TaskList[];
  smartCounts: Record<SmartListId, number>;
  listCounts: Map<string, number>;
  selection: Selection;
  onSelect: (s: Selection) => void;
  onCreate: (name: string) => void;
  onRename: (id: string, name: string) => void;
  onColor: (id: string, color: string) => void;
  onDelete: (list: TaskList) => void;
  /** 10.23: owner opens the share dialog, a member leaves. */
  onShare: (list: TaskList) => void;
  onLeave: (list: TaskList) => void;
}

/**
 * Fixed trailing slot of a row: the open count, right aligned in one column for every row.
 * A list row swaps the count for its "…" menu button on hover, focus and while selected.
 */
function Trailing({ n, label, menu }: { n: number; label: string; menu?: ReactNode }) {
  return (
    <span className="relative w-8 h-8 shrink-0 flex items-center justify-end">
      {n > 0 && (
        <span
          className={`pr-2 text-sm text-fg-subtle tabular-nums ${menu ? 'group-hover:invisible group-focus-within:invisible [@media(hover:none)]:invisible group-aria-[current=true]:invisible' : ''}`}
          aria-label={label}
        >{n}</span>
      )}
      {menu}
    </span>
  );
}

function SortableList({ list, active, count, renaming, onSelect, onRenameDone, onMenu }: {
  list: TaskList; active: boolean; count: number; renaming: boolean;
  onSelect: () => void; onRenameDone: (name: string | null) => void; onMenu: (x: number, y: number) => void;
}) {
  const t = useT();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging, isOver, active: dragging } = useSortable({
    id: `list:${list.id}`,
    data: { type: 'list' },
    // a list of someone else is not ordered by me, but a task may be dropped on it
    disabled: isOwner(list) ? false : { draggable: true },
    transition: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? null : { duration: 150, easing: 'ease' },
  });
  const style: CSSProperties = { transform: CSS.Transform.toString(transform), transition };
  // a task dragged over the row: the row shows where it would land
  const dropTarget = isOver && String(dragging?.id).startsWith('task:');
  return (
    <li ref={setNodeRef} style={style} className={isDragging ? 'opacity-40' : ''}>
      <div
        aria-current={active ? 'true' : undefined}
        className={`${ROW} ${dropTarget ? 'bg-accent/10 ring-2 ring-accent-fg' : rowTone(active)}`}
        onContextMenu={(e) => { e.preventDefault(); onMenu(e.clientX, e.clientY); }}
      >
        {isOwner(list) ? (
          <List size={16} strokeWidth={1.5} className="shrink-0" style={{ color: list.color }} aria-hidden="true" />
        ) : (
          <span className="w-4 h-4 shrink-0 flex items-center justify-center" title={list.owner?.name}>
            <Avatar seed={list.owner?.email ?? list.id} name={list.owner?.name} size="chip" />
          </span>
        )}
        {renaming ? (
          <input
            autoFocus
            defaultValue={list.name}
            aria-label={t('tk_list_name')}
            maxLength={100}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => onRenameDone(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') { e.currentTarget.value = list.name; e.currentTarget.blur(); }
            }}
            className="flex-1 min-w-0 bg-transparent text-fg focus:outline-none"
          />
        ) : (
          <button
            type="button"
            onClick={onSelect}
            aria-current={active ? 'true' : undefined}
            {...attributes}
            {...listeners}
            className="flex-1 min-w-0 text-left truncate focus-visible:outline-none"
          >
            {list.name}
          </button>
        )}
        {isOwner(list) && isShared(list) && <Users size={16} strokeWidth={1.5} className="shrink-0 text-fg-subtle" role="img" aria-label={t('share_shared_list')} />}
        <Trailing
          n={count}
          label={t('tk_list_open_count').replace('{n}', String(count))}
          menu={(
            <button
              type="button"
              aria-label={`${list.name}: ${t('cmdbar_more')}`}
              onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); onMenu(r.left, r.bottom); }}
              className={`absolute inset-0 flex items-center justify-center rounded-md text-fg-subtle hover:bg-surface-3 hover:text-fg transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg ${active ? 'opacity-100' : ''}`}
            >
              <MoreHorizontal size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
        />
      </div>
    </li>
  );
}

export function TaskListsPane({ className, lists, smartCounts, listCounts, selection, onSelect, onCreate, onRename, onColor, onDelete, onShare, onLeave }: Props) {
  const t = useT();
  const [menu, setMenu] = useState<{ list: TaskList; x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const addRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (adding) addRef.current?.focus(); }, [adding]);

  const own = lists.filter(isOwner);
  const shared = lists.filter((l) => !isOwner(l));
  const menuItems = (list: TaskList): ContextMenuItem[] => !isOwner(list) ? [
    { label: t('share_leave'), danger: true, onClick: () => onLeave(list) },
  ] : [
    { label: t('share_menu'), onClick: () => onShare(list) },
    { label: t('tk_list_rename'), onClick: () => setTimeout(() => setRenaming(list.id), 0) },
    {
      type: 'color-grid', separator: 'before', colors: LIST_COLORS.map((c) => c.value), current: list.color,
      onPick: (color) => { onColor(list.id, color); setMenu(null); },
    },
    { label: t('tk_list_delete'), danger: true, separator: 'before', disabled: list.isDefault, onClick: () => onDelete(list) },
  ];

  const smartRow = (s: typeof SMART[number]): ReactNode => {
    const active = selection.kind === 'smart' && selection.id === s.id;
    const n = smartCounts[s.id];
    return (
      <li key={s.id}>
        <button type="button" onClick={() => onSelect({ kind: 'smart', id: s.id })} aria-current={active ? 'true' : undefined}
          className={`${ROW} w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg ${rowTone(active)}`}>
          <s.icon size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
          <span className="flex-1 min-w-0 truncate">{t(s.label)}</span>
          <Trailing n={n} label={t('tk_list_open_count').replace('{n}', String(n))} />
        </button>
      </li>
    );
  };

  return (
    <PaneCard label={t('tk_lists_label')} className={className}>
      <nav aria-label={t('tk_lists_label')} className="flex-1 min-h-0 overflow-y-auto p-2 flex flex-col gap-4">
        <ul className="flex flex-col gap-0.5">{SMART.map(smartRow)}</ul>
        <div>
          <h2 className="px-3 pb-1 text-sm font-medium text-fg-subtle">{t('tk_lists_heading')}</h2>
          <SortableContext items={own.map((l) => `list:${l.id}`)} strategy={verticalListSortingStrategy}>
            <ul className="flex flex-col gap-0.5">
              {own.map((l) => (
                <SortableList
                  key={l.id}
                  list={l}
                  active={selection.kind === 'list' && selection.id === l.id}
                  count={listCounts.get(l.id) ?? 0}
                  renaming={renaming === l.id}
                  onSelect={() => onSelect({ kind: 'list', id: l.id })}
                  onRenameDone={(name) => {
                    setRenaming(null);
                    if (name !== null && name.trim() && name.trim() !== l.name) onRename(l.id, name.trim());
                  }}
                  onMenu={(x, y) => setMenu({ list: l, x, y })}
                />
              ))}
            </ul>
          </SortableContext>
          <div className="mt-0.5">
            {adding ? (
              <div className={`${ROW} bg-surface-2`}>
                <Plus size={16} strokeWidth={1.5} className="shrink-0 text-fg-subtle" aria-hidden="true" />
                <input
                  ref={addRef}
                  aria-label={t('tk_list_name')}
                  placeholder={t('tk_list_name')}
                  maxLength={100}
                  onBlur={(e) => { const name = e.currentTarget.value.trim(); setAdding(false); if (name) onCreate(name); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                    if (e.key === 'Escape') { e.currentTarget.value = ''; e.currentTarget.blur(); }
                  }}
                  className="flex-1 min-w-0 bg-transparent text-fg placeholder-fg-subtle focus:outline-none"
                />
              </div>
            ) : (
              <button type="button" onClick={() => setAdding(true)}
                className={`${ROW} w-full text-fg-muted hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg`}>
                <Plus size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                {t('tk_list_new')}
              </button>
            )}
          </div>
        </div>
        {shared.length > 0 && (
          <div>
            <h2 className="px-3 pb-1 text-sm font-medium text-fg-subtle">{t('share_with_me')}</h2>
            <SortableContext items={[]} strategy={verticalListSortingStrategy}>
              <ul className="flex flex-col gap-0.5">
                {shared.map((l) => (
                  <SortableList
                    key={l.id}
                    list={l}
                    active={selection.kind === 'list' && selection.id === l.id}
                    count={listCounts.get(l.id) ?? l.openCount}
                    renaming={false}
                    onSelect={() => onSelect({ kind: 'list', id: l.id })}
                    onRenameDone={() => undefined}
                    onMenu={(x, y) => setMenu({ list: l, x, y })}
                  />
                ))}
              </ul>
            </SortableContext>
          </div>
        )}
      </nav>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.list)} onClose={() => setMenu(null)} autoFocus />}
    </PaneCard>
  );
}
