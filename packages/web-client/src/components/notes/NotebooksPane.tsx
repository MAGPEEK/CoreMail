import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BookOpen, Clock, FileText, MoreHorizontal, Pin, Plus, Tag, Trash2, Users } from 'lucide-react';
import type { Notebook } from '../../api/types.js';
import { PaneCard } from '../PaneCard.js';
import { Avatar } from '../Avatar.js';
import { isOwner, isShared } from '../../lib/sharing.js';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu.js';
import { useCategoryDefs } from '../CategoryPicker.js';
import { categoryColor } from '../../lib/itemCategories.js';
import { notebookTotal, notebookTree, type NoteSelection, type NoteView, type TagCount } from '../../lib/noteItems.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

const ROW = 'group flex items-center gap-3 h-8 max-md:h-11 px-3 rounded-lg text-base transition-colors focus-within:ring-2 focus-within:ring-accent-fg';
const rowTone = (active: boolean) => (active ? 'bg-accent/10 text-fg font-medium' : 'text-fg-muted hover:bg-surface-2');
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg';
const LABEL = 'h-6 mt-6 mb-2 px-3 flex items-center text-sm font-medium text-fg-subtle';

const VIEWS: Array<{ id: Exclude<NoteView, 'trash'>; label: TranslationKey; icon: typeof FileText }> = [
  { id: 'all', label: 'nt_view_all', icon: FileText },
  { id: 'pinned', label: 'nt_view_pinned', icon: Pin },
  { id: 'recent', label: 'nt_view_recent', icon: Clock },
];

interface Props {
  className: string;
  notebooks: Notebook[];
  counts: Record<NoteView, number>;
  tags: TagCount[];
  selection: NoteSelection;
  onSelect: (s: NoteSelection) => void;
  onNewNote: () => void;
  onCreateNotebook: (name: string, parentId?: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (nb: Notebook) => void;
  /** 10.23: owner opens the share dialog, a member leaves. */
  onShare: (nb: Notebook) => void;
  onLeave: (nb: Notebook) => void;
}

/** Fixed trailing slot: the count, swapped for the "…" menu on hover, focus and while selected. */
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

function NameInput({ initial, label, onDone }: { initial: string; label: string; onDone: (name: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  return (
    <input
      ref={ref}
      defaultValue={initial}
      aria-label={label}
      placeholder={label}
      maxLength={100}
      onBlur={(e) => onDone(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') { e.currentTarget.value = initial; e.currentTarget.blur(); }
      }}
      className="flex-1 min-w-0 bg-transparent text-fg placeholder-fg-subtle focus:outline-none"
    />
  );
}

export function NotebooksPane({ className, notebooks, counts, tags, selection, onSelect, onNewNote, onCreateNotebook, onRename, onDelete, onShare, onLeave }: Props) {
  const t = useT();
  const defs = useCategoryDefs();
  const [menu, setMenu] = useState<{ nb: Notebook; x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  // adding: a new notebook (parentId null = top level) is being named
  const [adding, setAdding] = useState<{ parentId: string | null } | null>(null);
  const own = notebooks.filter(isOwner);
  const shared = notebooks.filter((nb) => !isOwner(nb));
  const tree = notebookTree(own);
  const countLabel = (n: number) => fmt(t(n === 1 ? 'nt_count_one' : 'nt_count'), { n });

  const menuItems = (nb: Notebook): ContextMenuItem[] => !isOwner(nb) ? [
    { label: t('nt_share_leave'), danger: true, onClick: () => onLeave(nb) },
  ] : [
    { label: t('share_menu'), onClick: () => onShare(nb) },
    { label: t('nt_notebook_rename'), onClick: () => setTimeout(() => setRenaming(nb.id), 0) },
    ...(nb.parentId ? [] : [{ label: t('nt_notebook_sub'), onClick: () => setTimeout(() => setAdding({ parentId: nb.id }), 0) }]),
    { label: t('nt_notebook_delete'), danger: true, separator: 'before' as const, disabled: nb.isDefault, ...(nb.isDefault ? { title: t('nt_notebook_default') } : {}), onClick: () => onDelete(nb) },
  ];

  const viewRow = (id: NoteView, label: TranslationKey, Icon: typeof FileText) => {
    const active = selection.kind === 'view' && selection.id === id;
    return (
      <li key={id}>
        <button type="button" onClick={() => onSelect({ kind: 'view', id })} aria-current={active ? 'true' : undefined}
          className={`${ROW} w-full text-left ${FOCUS} ${rowTone(active)}`}>
          <Icon size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
          <span className="flex-1 min-w-0 truncate">{t(label)}</span>
          <Trailing n={counts[id]} label={countLabel(counts[id])} />
        </button>
      </li>
    );
  };

  const notebookRow = (nb: Notebook, child: boolean) => {
    const active = selection.kind === 'notebook' && selection.id === nb.id;
    const n = child ? nb.noteCount : notebookTotal(own, nb.id);
    return (
      <li key={nb.id}>
        <div
          aria-current={active ? 'true' : undefined}
          className={`${ROW} ${child ? 'pl-8' : ''} ${rowTone(active)}`}
          onContextMenu={(e) => { e.preventDefault(); setMenu({ nb, x: e.clientX, y: e.clientY }); }}
        >
          {isOwner(nb) ? (
            <BookOpen size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" {...(nb.color ? { style: { color: nb.color } } : {})} />
          ) : (
            <span className="w-4 h-4 shrink-0 flex items-center justify-center" title={nb.owner?.name}>
              <Avatar seed={nb.owner?.email ?? nb.id} name={nb.owner?.name} size="chip" />
            </span>
          )}
          {renaming === nb.id ? (
            <NameInput initial={nb.name} label={t('nt_notebook_name')} onDone={(name) => {
              setRenaming(null);
              if (name !== null && name.trim() && name.trim() !== nb.name) onRename(nb.id, name.trim());
            }} />
          ) : (
            <button type="button" onClick={() => onSelect({ kind: 'notebook', id: nb.id })} aria-current={active ? 'true' : undefined}
              className={`flex-1 min-w-0 text-left truncate rounded ${FOCUS}`}>{nb.name}</button>
          )}
          {isOwner(nb) && isShared(nb) && <Users size={16} strokeWidth={1.5} className="shrink-0 text-fg-subtle" role="img" aria-label={t('share_shared_list')} />}
          <Trailing
            n={n}
            label={countLabel(n)}
            menu={(
              <button
                type="button"
                aria-label={`${nb.name}: ${t('cmdbar_more')}`}
                onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ nb, x: r.left, y: r.bottom }); }}
                className={`absolute inset-0 flex items-center justify-center rounded-md text-fg-subtle hover:bg-surface-3 hover:text-fg transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 ${FOCUS} ${active ? 'opacity-100' : ''}`}
              >
                <MoreHorizontal size={16} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          />
        </div>
      </li>
    );
  };

  const addRow = (parentId: string | null) => (
    <li key={`add:${parentId ?? 'top'}`}>
      <div className={`${ROW} bg-surface-2 ${parentId ? 'pl-8' : ''}`}>
        <Plus size={16} strokeWidth={1.5} className="shrink-0 text-fg-subtle" aria-hidden="true" />
        <NameInput initial="" label={t('nt_notebook_name')} onDone={(name) => {
          setAdding(null);
          if (name && name.trim()) onCreateNotebook(name.trim(), parentId ?? undefined);
        }} />
      </div>
    </li>
  );

  const trashActive = selection.kind === 'view' && selection.id === 'trash';

  return (
    <PaneCard label={t('nt_lists_label')} className={className}>
      {(
        <div className="shrink-0 p-2">
          <button type="button" onClick={onNewNote} className="btn-primary w-full h-8 max-md:h-11 justify-center gap-2 text-base rounded-lg">
            <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
            {t('nt_new')}
          </button>
        </div>
      )}
      <nav aria-label={t('nt_lists_label')} className="flex-1 min-h-0 overflow-y-auto px-2 pb-2">
        <ul className="flex flex-col gap-0.5">{VIEWS.map((v) => viewRow(v.id, v.label, v.icon))}</ul>

        <h2 className={LABEL}>{t('nt_notebooks')}</h2>
        <ul className="flex flex-col gap-0.5">
          {tree.flatMap(({ notebook, children }) => [
            notebookRow(notebook, false),
            ...children.map((c) => notebookRow(c, true)),
            ...(adding?.parentId === notebook.id ? [addRow(notebook.id)] : []),
          ])}
          {adding && adding.parentId === null && addRow(null)}
          {!(adding && adding.parentId === null) && (
            <li>
              <button type="button" onClick={() => setAdding({ parentId: null })}
                className={`${ROW} w-full text-left text-fg-muted hover:bg-surface-2 hover:text-fg ${FOCUS}`}>
                <Plus size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                {t('nt_notebook_new')}
              </button>
            </li>
          )}
        </ul>

        {shared.length > 0 && (
          <>
            <h2 className={LABEL}>{t('share_with_me')}</h2>
            <ul className="flex flex-col gap-0.5">{shared.map((nb) => notebookRow(nb, false))}</ul>
          </>
        )}

        {tags.length > 0 && (
          <>
            <h2 className={LABEL}>{t('nt_tags')}</h2>
            <ul className="flex flex-col gap-0.5">
              {tags.map((tag) => {
                const active = selection.kind === 'tag' && selection.name.toLowerCase() === tag.name.toLowerCase();
                const color = categoryColor(tag.name, defs);
                return (
                  <li key={tag.name}>
                    <button type="button" onClick={() => onSelect({ kind: 'tag', name: tag.name })} aria-current={active ? 'true' : undefined}
                      className={`${ROW} w-full text-left ${FOCUS} ${rowTone(active)}`}>
                      <span className="w-4 h-4 flex items-center justify-center shrink-0" aria-hidden="true">
                        {color ? <span className="w-2 h-2 rounded-full" style={{ backgroundColor: color }} /> : <Tag size={16} strokeWidth={1.5} />}
                      </span>
                      <span className="flex-1 min-w-0 truncate">{tag.name}</span>
                      <Trailing n={tag.count} label={countLabel(tag.count)} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </nav>
      <div className="shrink-0 border-t border-line p-2">
        <button type="button" onClick={() => onSelect({ kind: 'view', id: 'trash' })} aria-current={trashActive ? 'true' : undefined}
          className={`${ROW} w-full text-left ${FOCUS} ${rowTone(trashActive)}`}>
          <Trash2 size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
          <span className="flex-1 min-w-0 truncate">{t('nt_view_trash')}</span>
          <Trailing n={counts.trash} label={countLabel(counts.trash)} />
        </button>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.nb)} onClose={() => setMenu(null)} autoFocus />}
    </PaneCard>
  );
}
