import { useMemo, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { ArrowUpDown, ChevronDown, ChevronLeft, ChevronRight, List, MoreHorizontal, PanelRight, Plus, Share2, Star, Table2 } from 'lucide-react';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { PaneCard } from '../PaneCard.js';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu.js';
import { tableGrid, TaskRow, type TaskRowProps } from './TaskRow.js';
import { MemberAvatars } from '../sharing/MemberAvatars.js';
import { isOwner, type Shareable } from '../../lib/sharing.js';
import { parseQuickAdd, type QuickAddResult } from '../../lib/taskQuickAdd.js';
import { LIST_COLORS, listTitleColors, TASK_SORT_KEYS, type TaskSortKey, type TaskViewMode } from '../../lib/taskItems.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

/** One row of the list; `meta` is the muted second line the page builds. */
export type RowModel = Omit<TaskRowProps, 'selected' | 'onSelect' | 'onToggle' | 'view' | 'withAssignee'> & { onOpen: () => void; onToggleDone: () => void };

export interface RowSection { key: string; heading?: string; rows: RowModel[] }

/** A real list (not a smart list): the heading shows its colour and the "…" menu edits it. */
export interface ListHeading extends Shareable { id: string; name: string; color: string; isDefault: boolean }

interface Props {
  className: string;
  title: string;
  /** Smart list icon; a real list gets the list icon in its colour. */
  icon: ReactNode;
  list?: ListHeading | undefined;
  onRenameList: (name: string) => void;
  onColorList: (color: string) => void;
  onDeleteList: () => void;
  /** 10.23: owner opens the share dialog; a member leaves the list. */
  onShareList?: (() => void) | undefined;
  onLeaveList?: (() => void) | undefined;
  /** 10.23: filter chips of a shared list ("Alle" / "Mir zugewiesen"). */
  assignedFilter?: { value: 'all' | 'me'; onChange: (v: 'all' | 'me') => void } | undefined;
  /** 10.23: no add card on a READ list. */
  canAdd?: boolean | undefined;
  view: TaskViewMode;
  onView: (v: TaskViewMode) => void;
  sort: TaskSortKey;
  /** Flagged mails have no sort. */
  canSort: boolean;
  onSort: (s: TaskSortKey) => void;
  /** Only with three columns: show or hide the detail pane. */
  detailOn?: boolean | undefined;
  onToggleDetail?: (() => void) | undefined;
  sections: RowSection[];
  /** Completed tasks: a collapsed block at the bottom. */
  done: RowModel[];
  selectedKey: string | null;
  /** Only a list (not a smart list) in manual order is reordered by dragging. */
  canReorder: boolean;
  quickAddRef: RefObject<HTMLInputElement | null>;
  listNames: readonly string[];
  now: () => Date;
  timeZone: string;
  formatDay: (day: string) => string;
  formatInstant: (iso: string) => string;
  onAdd: (parsed: QuickAddResult) => void;
  /** Single pane: back to the lists. */
  onBack?: (() => void) | undefined;
}

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg';
const TOOL = `inline-flex items-center justify-center gap-1.5 h-8 max-md:h-11 min-w-8 max-md:min-w-11 px-2 rounded-lg text-sm text-fg-muted hover:bg-surface-2 hover:text-fg transition-colors ${FOCUS}`;
const SORT_LABEL: Record<TaskSortKey, TranslationKey> = {
  manual: 'tk_sort_manual', due: 'tk_sort_due', title: 'tk_sort_title', important: 'tk_sort_important',
};

function QuickAdd({ quickAddRef, listNames, now, timeZone, formatDay, formatInstant, onAdd }: Pick<Props,
  'quickAddRef' | 'listNames' | 'now' | 'timeZone' | 'formatDay' | 'formatInstant' | 'onAdd'>) {
  const t = useT();
  const [text, setText] = useState('');
  const parsed = useMemo(() => (text.trim() ? parseQuickAdd(text, { now: now(), timeZone, listNames }) : null), [text, now, timeZone, listNames]);
  const chips: string[] = [];
  if (parsed?.dueDate) chips.push(fmt(t('tk_chip_due'), { when: formatDay(parsed.dueDate.slice(0, 10)) }));
  if (parsed?.reminder) chips.push(fmt(t('tk_chip_reminder'), { when: formatInstant(parsed.reminder) }));
  if (parsed?.rrule) chips.push(t('tk_chip_repeat'));
  if (parsed?.priority) chips.push(t('tk_chip_important'));
  if (parsed?.listName) chips.push(fmt(t('tk_chip_list'), { name: parsed.listName }));
  return (
    <div className="shrink-0 p-2">
      <div className="flex items-center gap-3 h-10 max-md:h-11 px-3 rounded-lg bg-surface-2 focus-within:ring-2 focus-within:ring-accent-fg">
        <Plus size={16} strokeWidth={1.5} className="shrink-0 text-fg-subtle" aria-hidden="true" />
        <input
          ref={quickAddRef}
          value={text}
          aria-label={t('tk_add_label')}
          placeholder={t('tk_add_ph')}
          maxLength={500}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && parsed?.subject) {
              e.preventDefault();
              onAdd(parsed);
              setText('');
            }
            if (e.key === 'Escape') { setText(''); e.currentTarget.blur(); }
          }}
          className="flex-1 min-w-0 bg-transparent text-base text-fg placeholder-fg-subtle focus:outline-none"
        />
      </div>
      {chips.length > 0 && (
        <ul className="flex flex-wrap gap-1.5 px-1 pt-2" aria-label={t('tk_add_label')}>
          {chips.map((c) => <li key={c} className="h-6 px-2 inline-flex items-center rounded-md bg-surface-2 text-sm text-fg-muted">{c}</li>)}
        </ul>
      )}
    </div>
  );
}

/** Icon, name and "…" menu of the list; the name turns into an input while renaming. */
function Heading({ title, icon, list, onRenameList, onColorList, onDeleteList, onShareList, onLeaveList }: Pick<Props, 'title' | 'icon' | 'list' | 'onRenameList' | 'onColorList' | 'onDeleteList' | 'onShareList' | 'onLeaveList'>) {
  const t = useT();
  const [renaming, setRenaming] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const colors = list ? listTitleColors(list.color) : null;
  const style = colors ? ({ '--tk-light': colors.light, '--tk-dark': colors.dark } as CSSProperties) : undefined;
  const nameClass = `min-w-0 text-xl font-medium truncate ${colors ? 'tk-list-title' : 'text-fg'}`;
  const owner = isOwner(list);
  const items: ContextMenuItem[] = !list ? [] : !owner ? [
    { label: t('share_leave'), danger: true, onClick: () => onLeaveList?.() },
  ] : [
    ...(onShareList ? [{ label: t('share_menu'), onClick: onShareList }] : []),
    { label: t('tk_list_rename'), onClick: () => setTimeout(() => setRenaming(true), 0) },
    {
      type: 'color-grid', separator: 'before', colors: LIST_COLORS.map((c) => c.value), current: list.color,
      onPick: (color) => { onColorList(color); setMenu(null); },
    },
    { label: t('tk_list_delete'), danger: true, separator: 'before', disabled: list.isDefault, onClick: onDeleteList },
  ];
  return (
    <div className="min-w-0 flex items-center gap-2" style={style}>
      <span className="shrink-0 flex" style={list ? { color: list.color } : undefined} aria-hidden="true">
        {list ? <List size={20} strokeWidth={1.5} /> : icon}
      </span>
      {renaming && list && owner ? (
        <input
          autoFocus
          defaultValue={list.name}
          aria-label={t('tk_list_name')}
          maxLength={100}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={(e) => { setRenaming(false); const v = e.currentTarget.value.trim(); if (v && v !== list.name) onRenameList(v); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') { e.currentTarget.value = list.name; e.currentTarget.blur(); }
          }}
          className={`${nameClass} flex-1 bg-transparent rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg`}
        />
      ) : <h2 className={nameClass}>{title}</h2>}
      {list && (
        <button
          type="button"
          className={`btn-icon shrink-0 max-md:min-w-11 max-md:min-h-11`}
          aria-label={`${list.name}: ${t('tk_list_menu')}`}
          title={t('tk_list_menu')}
          aria-haspopup="menu"
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom }); }}
        >
          <MoreHorizontal size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} autoFocus />}
    </div>
  );
}

export function TaskListPane(props: Props) {
  const { className, view, onView, sort, canSort, onSort, detailOn, onToggleDetail, sections, done, selectedKey, canReorder, onBack } = props;
  const t = useT();
  const [showDone, setShowDone] = useState(false);
  const [sortMenu, setSortMenu] = useState<{ x: number; y: number } | null>(null);
  const rowOf = (r: RowModel): ReactNode => {
    const { onOpen, onToggleDone, ...rest } = r;
    return <TaskRow key={r.rowKey} {...rest} withAssignee={withAssignee} view={view} selected={selectedKey === r.rowKey} onSelect={onOpen} onToggle={onToggleDone} />;
  };
  const dragIds = sections.flatMap((s) => s.rows).flatMap((r) => (r.dragId ? [r.dragId] : []));
  const withAssignee = [...sections.flatMap((x) => x.rows), ...done].some((r) => r.assignee !== undefined);
  const empty = sections.every((s) => s.rows.length === 0) && done.length === 0;
  const sortItems: ContextMenuItem[] = TASK_SORT_KEYS.map((k) => ({ label: t(SORT_LABEL[k]), checked: sort === k, onClick: () => onSort(k) }));
  const viewButton = (v: TaskViewMode, label: string, Icon: typeof List) => (
    <button
      type="button"
      aria-pressed={view === v}
      aria-label={label}
      title={label}
      onClick={() => onView(v)}
      className={`${TOOL} ${view === v ? 'bg-surface-3 text-fg' : ''}`}
    >
      <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
      <span className="max-lg:sr-only">{label}</span>
    </button>
  );

  return (
    <div className={`flex flex-col min-h-0 min-w-0 md:gap-2 ${className}`}>
      <PaneCard label={props.title} className="shrink-0">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
          {onBack && (
            <button type="button" className="btn-icon max-md:min-w-11 max-md:min-h-11" onClick={onBack} aria-label={t('tk_back')}>
              <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
          <div className="flex-1 min-w-[8rem]"><Heading {...props} /></div>
          {props.list && (props.list.members?.length ?? 0) > 1 && (
            <div className="flex items-center gap-2">
              <MemberAvatars members={props.list.members} />
              {props.list.access === 'read' && <span className="text-sm text-fg-subtle">{t('share_readonly')}</span>}
            </div>
          )}
          {props.list && isOwner(props.list) && props.onShareList && (
            <button type="button" className={TOOL} onClick={props.onShareList}>
              <Share2 size={16} strokeWidth={1.5} aria-hidden="true" />
              <span>{t('share_button')}</span>
            </button>
          )}
          <div className="flex items-center gap-1">
            <div role="group" aria-label={t('tk_view_label')} className="flex items-center gap-0.5">
              {viewButton('table', t('tk_view_table'), Table2)}
              {viewButton('list', t('tk_view_list'), List)}
            </div>
            {canSort && (
              <button
                type="button"
                className={TOOL}
                aria-haspopup="menu"
                aria-label={`${t('tk_sort')}: ${t(SORT_LABEL[sort])}`}
                title={t('tk_sort')}
                onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setSortMenu({ x: r.left, y: r.bottom }); }}
              >
                <ArrowUpDown size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="max-lg:sr-only">{t('tk_sort')}</span>
              </button>
            )}
            {onToggleDetail && (
              <button
                type="button"
                className={`${TOOL} ${detailOn ? 'bg-surface-3 text-fg' : ''}`}
                aria-pressed={!!detailOn}
                aria-label={t('tk_detail_toggle')}
                title={t('tk_detail_toggle')}
                onClick={onToggleDetail}
              >
                <PanelRight size={16} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          </div>
        </header>
        {sortMenu && <ContextMenu x={sortMenu.x} y={sortMenu.y} items={sortItems} onClose={() => setSortMenu(null)} autoFocus />}
      </PaneCard>

      {props.canAdd !== false && (
        <PaneCard label={t('tk_add_label')} className="shrink-0">
          <QuickAdd {...props} />
        </PaneCard>
      )}

      <PaneCard label={t('tk_tasks_label')} className="flex-1">
        <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2">
          {props.assignedFilter && (
            <div role="group" aria-label={t('as_filter')} className="flex items-center gap-1 px-1 pb-2">
              {(['all', 'me'] as const).map((v) => (
                <button key={v} type="button" aria-pressed={props.assignedFilter!.value === v} onClick={() => props.assignedFilter!.onChange(v)}
                  className={`h-8 max-md:h-11 px-3 rounded-full text-sm transition-colors ${FOCUS} ${props.assignedFilter!.value === v ? 'bg-accent/10 text-fg font-medium' : 'bg-surface-2 text-fg-muted hover:bg-surface-3'}`}>
                  {t(v === 'all' ? 'as_filter_all' : 'as_filter_me')}
                </button>
              ))}
            </div>
          )}
          {view === 'table' && !empty && (
            <div aria-hidden="true" className={`${tableGrid(withAssignee)} px-3 pb-1 border-b border-line text-sm text-fg-subtle`}>
              <span />
              <span>{t('tk_col_title')}</span>
              <span>{t('tk_col_due')}</span>
              <Star size={16} strokeWidth={1.5} className="justify-self-center" aria-hidden="true" />
              {withAssignee && <span />}
            </div>
          )}
          <SortableContext items={dragIds} strategy={canReorder ? verticalListSortingStrategy : () => null}>
            {sections.map((s) => s.rows.length > 0 && (
              <section key={s.key} aria-label={s.heading}>
                {s.heading && <h3 className="px-3 pt-3 pb-1 text-sm font-medium text-fg-subtle">{s.heading}</h3>}
                <ul className="flex flex-col gap-0.5">{s.rows.map(rowOf)}</ul>
              </section>
            ))}
          </SortableContext>
          {empty && <p role="status" className="px-3 py-8 text-center text-base text-fg-subtle">{t('tk_empty')}</p>}
          {done.length > 0 && (
            <section className="pt-3">
              <button
                type="button"
                aria-expanded={showDone}
                onClick={() => setShowDone((v) => !v)}
                className={`flex items-center gap-2 h-9 max-md:h-11 px-3 rounded-lg text-sm font-medium text-fg-subtle hover:bg-surface-2 transition-colors ${FOCUS}`}
              >
                {showDone ? <ChevronDown size={16} strokeWidth={1.5} aria-hidden="true" /> : <ChevronRight size={16} strokeWidth={1.5} aria-hidden="true" />}
                {fmt(t('tk_done_section'), { n: done.length })}
              </button>
              {showDone && <ul className="flex flex-col gap-0.5 opacity-80">{done.map(rowOf)}</ul>}
            </section>
          )}
        </div>
      </PaneCard>
    </div>
  );
}
