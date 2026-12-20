import { useMemo, useState, type ReactNode, type RefObject } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { PaneCard } from '../PaneCard.js';
import { TaskRow, type TaskRowProps } from './TaskRow.js';
import { parseQuickAdd, type QuickAddResult } from '../../lib/taskQuickAdd.js';
import { fmt, useT } from '../../i18n/useT.js';

/** One row of the list; `meta` is the muted second line the page builds. */
export type RowModel = Omit<TaskRowProps, 'selected' | 'onSelect' | 'onToggle'> & { onOpen: () => void; onToggleDone: () => void };

export interface RowSection { key: string; heading?: string; rows: RowModel[] }

interface Props {
  className: string;
  title: string;
  /** "3 open" under the title. */
  subtitle: string;
  sections: RowSection[];
  /** Completed tasks of a list: a collapsible block at the bottom. */
  done: RowModel[];
  selectedKey: string | null;
  /** Only a list (not a smart list) is reordered by dragging. */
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
    <div className="shrink-0 px-3 pb-2">
      <div className="flex items-center gap-3 h-10 px-3 rounded-lg bg-surface-2 focus-within:ring-2 focus-within:ring-accent-fg">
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
        <ul className="flex flex-wrap gap-1.5 pt-2" aria-label={t('tk_add_label')}>
          {chips.map((c) => <li key={c} className="h-6 px-2 inline-flex items-center rounded-md bg-surface-2 text-sm text-fg-muted">{c}</li>)}
        </ul>
      )}
    </div>
  );
}

export function TaskListPane(props: Props) {
  const { className, title, subtitle, sections, done, selectedKey, canReorder, onBack } = props;
  const t = useT();
  const [showDone, setShowDone] = useState(false);
  const rowOf = (r: RowModel): ReactNode => {
    const { onOpen, onToggleDone, ...rest } = r;
    return <TaskRow key={r.rowKey} {...rest} selected={selectedKey === r.rowKey} onSelect={onOpen} onToggle={onToggleDone} />;
  };
  const dragIds = sections.flatMap((s) => s.rows).flatMap((r) => (r.dragId ? [r.dragId] : []));
  const empty = sections.every((s) => s.rows.length === 0) && done.length === 0;

  return (
    <PaneCard label={t('tk_tasks_label')} className={className}>
      <header className="shrink-0 flex items-center gap-2 px-4 pt-4 pb-3">
        {onBack && (
          <button type="button" className="btn-icon" onClick={onBack} aria-label={t('tk_back')}>
            <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        )}
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-fg truncate">{title}</h2>
          <p className="text-sm text-fg-subtle">{subtitle}</p>
        </div>
      </header>
      <QuickAdd {...props} />
      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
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
              className="flex items-center gap-2 h-9 px-3 rounded-lg text-sm font-medium text-fg-subtle hover:bg-surface-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg"
            >
              {showDone ? <ChevronDown size={16} strokeWidth={1.5} aria-hidden="true" /> : <ChevronRight size={16} strokeWidth={1.5} aria-hidden="true" />}
              {fmt(t('tk_done_section'), { n: done.length })}
            </button>
            {showDone && <ul className="flex flex-col gap-0.5">{done.map(rowOf)}</ul>}
          </section>
        )}
      </div>
    </PaneCard>
  );
}
