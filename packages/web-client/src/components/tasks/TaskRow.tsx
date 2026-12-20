import type { CSSProperties, ReactNode } from 'react';
import { Check, Star } from 'lucide-react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { TaskViewMode } from '../../lib/taskItems.js';

/**
 * 10.19: round check of a task in the colour of its list (filled when done) —
 * shared by the task rows and the steps of the detail pane. The hit area reaches
 * 12 px past the circle (44 px in total) without moving the layout.
 */
export function RoundCheck({ checked, color, label, onToggle, className = '', disabled = false }: {
  checked: boolean; color: string; label: string; onToggle: () => void; className?: string; disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onToggle}
      className={`relative shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center text-white transition-colors enabled:hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg after:absolute after:-inset-3 after:content-[''] ${className}`}
      style={{ borderColor: color, ...(checked ? { backgroundColor: color } : {}) }}
    >
      {checked && <Check size={16} strokeWidth={1.5} aria-hidden="true" />}
    </button>
  );
}

export interface TaskRowProps {
  /** Key used by the keyboard selection (`task:<id>` / `mail:<id>`). */
  rowKey: string;
  /** Sortable id (`task:<id>`); omitted for rows that cannot be dragged (flagged mails). */
  dragId?: string;
  title: string;
  done: boolean;
  color: string;
  selected: boolean;
  toggleLabel: string;
  /** List view: muted second line (due date, steps, bell, repeat, categories). */
  meta: ReactNode;
  /** Table view: due date column. */
  due?: { text: string; overdue: boolean } | undefined;
  /** Table view: "1 von 3" after the title. */
  steps?: string | undefined;
  /** Table view: muted extras after the title (list name, bell, repeat, categories). */
  extra?: ReactNode;
  /** Star column; omitted for rows without a priority (flagged mails). */
  important?: boolean | undefined;
  importantLabel?: string | undefined;
  onToggleImportant?: (() => void) | undefined;
  /** 10.23: shared list — who the task is assigned to (the cell the page builds). */
  assignee?: ReactNode;
  /** 10.23: the table has the assignee column (some row of the pane is in a shared list). */
  withAssignee?: boolean | undefined;
  /** 10.23: READ access — no check, no star, no drag. */
  readOnly?: boolean | undefined;
  view: TaskViewMode;
  onSelect: () => void;
  onToggle: () => void;
}

const reduceMotion = (): boolean => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** Columns of the table view; the header row of TaskListPane uses the same. */
export const TABLE_GRID = 'grid grid-cols-[1.25rem_minmax(0,1fr)_6.5rem_2rem] max-md:grid-cols-[1.25rem_minmax(0,1fr)_5rem_2.75rem] items-center gap-3';
/** With the assignee column (10.23). */
export const TABLE_GRID_SHARED = 'grid grid-cols-[1.25rem_minmax(0,1fr)_6.5rem_2rem_2rem] max-md:grid-cols-[1.25rem_minmax(0,1fr)_5rem_2.75rem_2.75rem] items-center gap-3';
export const tableGrid = (withAssignee: boolean | undefined): string => (withAssignee ? TABLE_GRID_SHARED : TABLE_GRID);

export function TaskRow({
  rowKey, dragId, title, done, color, selected, toggleLabel, meta, due, steps, extra, important, importantLabel, onToggleImportant, assignee, withAssignee, readOnly, view, onSelect, onToggle,
}: TaskRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: dragId ?? rowKey,
    disabled: !dragId || !!readOnly,
    data: { type: 'task', id: dragId?.slice('task:'.length) },
    transition: reduceMotion() ? null : { duration: 150, easing: 'ease' },
  });
  const style: CSSProperties = { transform: CSS.Transform.toString(transform), transition };
  const tone = `${isDragging ? 'opacity-40' : ''} ${selected ? 'bg-accent/10' : 'hover:bg-surface-2'}`;
  const titleClass = done ? 'line-through text-fg-subtle' : 'text-fg';
  const open = {
    type: 'button' as const,
    'data-row-key': rowKey,
    'aria-current': selected ? ('true' as const) : undefined,
    onClick: onSelect,
    ...attributes,
    ...listeners,
  };
  const focus = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg';

  if (view === 'table') {
    return (
      <li ref={setNodeRef} style={style} className={`${tableGrid(withAssignee)} px-3 min-h-10 max-md:min-h-11 rounded-lg transition-colors ${tone}`}>
        <RoundCheck checked={done} color={color} label={toggleLabel} onToggle={onToggle} disabled={!!readOnly} />
        <button {...open} className={`min-w-0 text-left py-2 rounded flex items-baseline gap-2 ${focus}`}>
          <span className={`text-base truncate ${titleClass}`}>{title}</span>
          {steps && <span className="shrink-0 text-sm text-fg-subtle tabular-nums">{steps}</span>}
          {extra && <span className="shrink-0 inline-flex items-center gap-2 text-sm text-fg-subtle">{extra}</span>}
        </button>
        <span className={`text-sm truncate ${due?.overdue ? 'text-danger-fg' : done ? 'text-fg-subtle' : 'text-fg-muted'}`}>{due?.text}</span>
        {onToggleImportant ? (
          <button
            type="button"
            aria-pressed={!!important}
            aria-label={importantLabel}
            title={importantLabel}
            onClick={onToggleImportant}
            className={`justify-self-center w-8 h-8 max-md:w-11 max-md:h-11 inline-flex items-center justify-center rounded-lg text-fg-subtle hover:bg-surface-3 hover:text-fg transition-colors ${focus}`}
          >
            <Star size={16} strokeWidth={1.5} className={important ? 'fill-current text-accent-fg' : ''} aria-hidden="true" />
          </button>
        ) : <span />}
        {withAssignee && (assignee ?? <span />)}
      </li>
    );
  }
  return (
    <li ref={setNodeRef} style={style} className={`flex items-start gap-3 px-3 rounded-lg transition-colors ${tone}`}>
      <RoundCheck checked={done} color={color} label={toggleLabel} onToggle={onToggle} className="mt-2.5" disabled={!!readOnly} />
      <button {...open} className={`flex-1 min-w-0 text-left py-2 rounded ${focus}`}>
        <span className={`block text-base truncate ${titleClass}`}>{title}</span>
        {meta}
      </button>
      {assignee && <span className="shrink-0 mt-1.5 flex">{assignee}</span>}
    </li>
  );
}
