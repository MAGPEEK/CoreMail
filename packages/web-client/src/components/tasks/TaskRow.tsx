import type { CSSProperties, ReactNode } from 'react';
import { Check } from 'lucide-react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

/**
 * 10.19: round check of a task in the colour of its list (filled when done) —
 * shared by the task rows and the steps of the detail pane.
 */
export function RoundCheck({ checked, color, label, onToggle, className = '' }: {
  checked: boolean; color: string; label: string; onToggle: () => void; className?: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      title={label}
      onClick={onToggle}
      className={`shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center text-white transition-colors hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg ${className}`}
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
  /** Muted second line: due date, steps, bell, repeat, categories. */
  meta: ReactNode;
  onSelect: () => void;
  onToggle: () => void;
}

const reduceMotion = (): boolean => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export function TaskRow({ rowKey, dragId, title, done, color, selected, toggleLabel, meta, onSelect, onToggle }: TaskRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: dragId ?? rowKey,
    disabled: !dragId,
    data: { type: 'task', id: dragId?.slice('task:'.length) },
    transition: reduceMotion() ? null : { duration: 150, easing: 'ease' },
  });
  const style: CSSProperties = { transform: CSS.Transform.toString(transform), transition };
  return (
    <li
      ref={setNodeRef}
      style={style}
      className={`flex items-start gap-3 px-3 rounded-lg transition-colors ${isDragging ? 'opacity-40' : ''} ${selected ? 'bg-accent/10' : 'hover:bg-surface-2'}`}
    >
      <RoundCheck checked={done} color={color} label={toggleLabel} onToggle={onToggle} className="mt-2.5" />
      <button
        type="button"
        data-row-key={rowKey}
        aria-current={selected ? 'true' : undefined}
        onClick={onSelect}
        {...attributes}
        {...listeners}
        className="flex-1 min-w-0 text-left py-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg"
      >
        <span className={`block text-base truncate ${done ? 'line-through text-fg-subtle' : 'text-fg'}`}>{title}</span>
        {meta}
      </button>
    </li>
  );
}
