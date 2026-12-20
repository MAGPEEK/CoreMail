import { type KeyboardEvent } from 'react';
import { ArrowUpDown, ChevronLeft, Image as ImageIcon, Pin, Plus, Search, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { NoteItem } from '../../api/types.js';
import { PaneCard } from '../PaneCard.js';
import { QueryState } from '../QueryState.js';
import { ContextMenu } from '../ContextMenu.js';
import { checklistOf, type NoteSort } from '../../lib/noteItems.js';
import type { QueryView } from '../../lib/queryView.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg';
const SORTS: Array<{ id: NoteSort; label: TranslationKey }> = [
  { id: 'updated', label: 'nt_sort_updated' },
  { id: 'created', label: 'nt_sort_created' },
  { id: 'title', label: 'nt_sort_title' },
];
const HEADER_BTN = `inline-flex items-center justify-center gap-2 h-8 max-md:h-11 px-2 rounded-lg text-sm text-fg-muted hover:bg-surface-2 hover:text-fg transition-colors ${FOCUS}`;

export type EmptyKind = 'all' | 'notebook' | 'pinned' | 'recent' | 'trash' | 'tag' | 'search';
const EMPTY_TEXT: Record<Exclude<EmptyKind, 'all' | 'notebook'>, TranslationKey> = {
  pinned: 'nt_empty_pinned', recent: 'nt_empty_recent', trash: 'nt_empty_trash', tag: 'nt_empty_tag', search: 'nt_empty_search',
};

interface Props {
  className: string;
  title: string;
  notes: NoteItem[];
  queryView: QueryView;
  emptyKind: EmptyKind;
  selectedId: string | null;
  sort: NoteSort;
  onSort: (s: NoteSort) => void;
  search: string;
  onSearch: (q: string) => void;
  isTrash: boolean;
  /** Date shown in the meta line (changed or created, as sorted). */
  dateOf: (n: NoteItem) => string;
  onOpen: (id: string) => void;
  onNew: () => void;
  onEmptyTrash: () => void;
  onRetry: () => void;
  /** Single pane: back to the notebooks. */
  onBack?: (() => void) | undefined;
}

export function NoteListPane(p: Props) {
  const t = useT();
  const [sortMenu, setSortMenu] = useState<{ x: number; y: number } | null>(null);
  const n = p.notes.length;
  const count = fmt(t(n === 1 ? 'nt_count_one' : 'nt_count'), { n });

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-note-row]')];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = rows[at + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) { e.preventDefault(); next.focus(); }
  };

  return (
    <PaneCard label={t('nt_list_label')} className={p.className}>
      <header className="shrink-0 flex items-center gap-2 h-10 max-md:h-12 px-3 mt-2">
        {p.onBack && (
          <button type="button" className={`${HEADER_BTN} w-8 max-md:w-11 px-0`} onClick={p.onBack} aria-label={t('nt_back_notebooks')}>
            <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        )}
        <div className="flex-1 min-w-0">
          <h2 className="text-lg font-semibold text-fg truncate leading-6">{p.title}</h2>
        </div>
        {p.isTrash ? (
          <button type="button" className={HEADER_BTN} onClick={p.onEmptyTrash} disabled={n === 0}>
            <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
            {t('nt_trash_empty_action')}
          </button>
        ) : (
          <button type="button" className={HEADER_BTN} aria-haspopup="menu" aria-label={`${t('nt_sort')}: ${t(SORTS.find((s) => s.id === p.sort)!.label)}`}
            onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setSortMenu({ x: r.left, y: r.bottom }); }}>
            <ArrowUpDown size={16} strokeWidth={1.5} aria-hidden="true" />
            {t(SORTS.find((s) => s.id === p.sort)!.label)}
          </button>
        )}
      </header>
      <p className="shrink-0 px-4 pb-2 text-sm text-fg-subtle tabular-nums">{count}</p>
      <div className="shrink-0 px-3 pb-2">
        <div className="flex items-center gap-3 h-8 max-md:h-11 px-3 rounded-lg bg-surface-2 focus-within:ring-2 focus-within:ring-accent-fg">
          <Search size={16} strokeWidth={1.5} className="shrink-0 text-fg-subtle" aria-hidden="true" />
          <input
            type="search"
            value={p.search}
            aria-label={t('nt_search')}
            placeholder={t('nt_search_ph')}
            maxLength={200}
            onChange={(e) => p.onSearch(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape' && p.search) { e.stopPropagation(); p.onSearch(''); } }}
            className="flex-1 min-w-0 bg-transparent text-base text-fg placeholder-fg-subtle focus:outline-none"
          />
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
        {p.queryView === 'loading' || p.queryView === 'error' ? (
          <QueryState view={p.queryView} onRetry={p.onRetry} emptyText="" />
        ) : n === 0 ? (
          <div role="status" className="px-4 py-8 text-center flex flex-col items-center gap-4">
            <p className="text-base text-fg-subtle">
              {p.emptyKind === 'all' || p.emptyKind === 'notebook' ? t('nt_empty_invite') : t(EMPTY_TEXT[p.emptyKind])}
            </p>
            {(p.emptyKind === 'all' || p.emptyKind === 'notebook') && (
              <button type="button" className="btn-primary h-8 max-md:h-11 text-base rounded-lg gap-2" onClick={p.onNew}>
                <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
                {t('nt_empty_first')}
              </button>
            )}
          </div>
        ) : (
          <ul className="flex flex-col gap-0.5" onKeyDown={onKeyDown}>
            {p.notes.map((note) => {
              const selected = note.id === p.selectedId;
              const cl = checklistOf(note.checklist);
              return (
                <li key={note.id}>
                  <button
                    type="button"
                    data-note-row
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => p.onOpen(note.id)}
                    className={`block w-full text-left px-4 py-3 max-md:min-h-11 rounded-lg transition-colors ${FOCUS} ${selected ? 'bg-accent/10' : 'hover:bg-surface-2'}`}
                  >
                    <span className="flex items-center gap-2">
                      {note.pinnedAt && !p.isTrash && <Pin size={16} strokeWidth={1.5} className="shrink-0 text-fg-muted" aria-label={t('nt_view_pinned')} />}
                      <span className={`flex-1 min-w-0 truncate text-base ${selected ? 'font-medium' : ''} text-fg`}>{note.subject || t('nt_untitled')}</span>
                    </span>
                    {note.snippet && <span className="block mt-0.5 text-base text-fg-muted line-clamp-2 break-words">{note.snippet}</span>}
                    <span className="mt-1 flex items-center gap-2 text-sm text-fg-subtle tabular-nums">
                      <span>{p.dateOf(note)}</span>
                      {cl && <><span aria-hidden="true">·</span><span>{fmt(t('nt_done_of'), cl)}</span></>}
                      {note.hasImage && <ImageIcon size={16} strokeWidth={1.5} className="shrink-0" aria-label={t('nt_has_image')} />}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {sortMenu && (
        <ContextMenu
          x={sortMenu.x}
          y={sortMenu.y}
          autoFocus
          onClose={() => setSortMenu(null)}
          items={SORTS.map((s) => ({ label: t(s.label), checked: p.sort === s.id, onClick: () => p.onSort(s.id) }))}
        />
      )}
    </PaneCard>
  );
}
