import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { NoteItem, Notebook } from '../api/types.js';
import { PageShell } from '../components/PageShell.js';
import { ShareDialog } from '../components/sharing/ShareDialog.js';
import { canWrite, isOwner } from '../lib/sharing.js';
import { NotebooksPane } from '../components/notes/NotebooksPane.js';
import { NoteListPane, type EmptyKind } from '../components/notes/NoteListPane.js';
import { NoteEditorPane } from '../components/notes/NoteEditorPane.js';
import { NOTEBOOKS_KEY, TRASH_KEY, notesKey, useNoteOps } from '../hooks/useNoteOps.js';
import { useShortcutHandlers } from '../hooks/useShortcuts.js';
import { useRegional } from '../store/preferences.js';
import { matchesQuery, notebookTotal, notesForSelection, notesLayout, subjectToSave, tagCounts, viewCounts, type NoteSelection, type NoteSort } from '../lib/noteItems.js';
import { formatDate } from '../lib/regionalFormat.js';
import { MAIL_VIEW_COLUMN_CLASS, MAIL_VIEW_ROOT_CLASS } from '../lib/mailLayout.js';
import { queryView } from '../lib/queryView.js';
import { NOTES_PREFS_KEY, flagToStore, isFocusShortcut, parseFlag } from '../lib/noteText.js';
import { isMacPlatform } from '../lib/shortcuts.js';
import { confirmDialog } from '../lib/confirm.js';
import { fmt, useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';

/**
 * Notes (10.20) — three columns like the tasks page: notebooks, views and tags;
 * the notes of the choice; the open note in a rich-text editor (no modal). The
 * editor saves as you type. Below 768 px one pane shows at a time.
 */

const VIEW_TITLE: Record<'all' | 'pinned' | 'recent' | 'trash', TranslationKey> = {
  all: 'nt_view_all', pinned: 'nt_view_pinned', recent: 'nt_view_recent', trash: 'nt_view_trash',
};

type Pane = 'lists' | 'list' | 'editor';

/** A yes/no setting kept in this browser (localStorage), like the tasks page preferences. */
function useFlag(name: string, fallback: boolean): [boolean, () => void] {
  const key = NOTES_PREFS_KEY + name;
  const [value, setValue] = useState(() => { try { return parseFlag(localStorage.getItem(key), fallback); } catch { return fallback; } });
  const toggle = useCallback(() => {
    setValue((v) => {
      try { localStorage.setItem(key, flagToStore(!v)); } catch { /* private mode: the choice lasts until reload */ }
      return !v;
    });
  }, [key]);
  return [value, toggle];
}

export function NotesPage() {
  const t = useT();
  const regional = useRegional();
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setWidth(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  const mode = notesLayout(width);
  const ops = useNoteOps();
  const [selection, setSelection] = useState<NoteSelection>({ kind: 'view', id: 'all' });
  const [sort, setSort] = useState<NoteSort>('updated');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pane, setPane] = useState<Pane>('list');
  const [newId, setNewId] = useState<string | null>(null);
  const [sharing, setSharing] = useState<Notebook | null>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const [focusPref, toggleFocus] = useFlag('focus', false);
  const [notebooksShown, toggleNotebooks] = useFlag('notebooks', true);
  const [listShown, toggleList] = useFlag('list', true);
  const [tocOn, toggleToc] = useFlag('toc', true);
  useEffect(() => {
    const mac = isMacPlatform(typeof navigator === 'undefined' ? undefined : navigator);
    const on = (e: KeyboardEvent) => { if (isFocusShortcut(e, mac)) { e.preventDefault(); toggleFocus(); } };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [toggleFocus]);

  const inTrash = selection.kind === 'view' && selection.id === 'trash';
  const q = search.trim().length >= 2 ? search.trim() : '';

  const allQuery = useQuery({ queryKey: notesKey(sort), queryFn: () => api.get<NoteItem[]>(`/notes?view=all&sort=${sort}`) });
  const trashQuery = useQuery({ queryKey: TRASH_KEY, queryFn: () => api.get<NoteItem[]>('/notes?view=trash') });
  const notebooksQuery = useQuery({ queryKey: NOTEBOOKS_KEY, queryFn: () => api.get<Notebook[]>('/notebooks') });
  // the server searches title, text and tags; the left-pane choice narrows the hits
  const searchQuery = useQuery({
    queryKey: ['notes', 'search', inTrash ? 'trash' : 'all', q, sort],
    queryFn: () => api.get<NoteItem[]>(`/notes?view=${inTrash ? 'trash' : 'all'}&sort=${sort}&q=${encodeURIComponent(q)}`),
    enabled: !!q,
  });
  const all = useMemo(() => allQuery.data ?? [], [allQuery.data]);
  const trash = useMemo(() => trashQuery.data ?? [], [trashQuery.data]);
  const notebooks = useMemo(() => notebooksQuery.data ?? [], [notebooksQuery.data]);
  const ownNotebooks = useMemo(() => notebooks.filter(isOwner), [notebooks]);
  // a notebook shared with me: its notes come from their own request ("Alle Notizen" etc. stay my own)
  const sharedNb = selection.kind === 'notebook' ? notebooks.find((n) => n.id === selection.id && !isOwner(n)) : undefined;
  const sharedQuery = useQuery({
    queryKey: ['notes', 'notebook', sharedNb?.id, sort],
    queryFn: () => api.get<NoteItem[]>(`/notes?view=all&sort=${sort}&notebookId=${sharedNb!.id}`),
    enabled: !!sharedNb,
  });

  const counts = useMemo(() => viewCounts(all, trash, new Date()), [all, trash]);
  const tags = useMemo(() => tagCounts(all), [all]);
  const shown = useMemo((): NoteItem[] => {
    const hits = searchQuery.data ?? [];
    if (sharedNb) { const rows = sharedQuery.data ?? []; return q ? rows.filter((n) => matchesQuery(n.subject, q)) : rows; }
    return q ? notesForSelection(inTrash ? [] : hits, inTrash ? hits : [], selection, ownNotebooks, new Date()) : notesForSelection(all, trash, selection, ownNotebooks, new Date());
  }, [q, searchQuery.data, all, trash, selection, ownNotebooks, inTrash, sharedNb, sharedQuery.data]);
  const listQuery = sharedNb ? sharedQuery : q ? searchQuery : inTrash ? trashQuery : allQuery;
  const view = queryView(listQuery, shown.length);
  const selectedItem = [...all, ...trash, ...(sharedQuery.data ?? [])].find((n) => n.id === selectedId);

  const title = selection.kind === 'view'
    ? t(VIEW_TITLE[selection.id])
    : selection.kind === 'notebook' ? (notebooks.find((n) => n.id === selection.id)?.name ?? '') : selection.name;
  const emptyKind: EmptyKind = q ? 'search' : selection.kind === 'view' ? selection.id : selection.kind;

  // a note that is gone (deleted elsewhere) closes
  useEffect(() => {
    if (selectedId && allQuery.isSuccess && trashQuery.isSuccess && !allQuery.isFetching && !trashQuery.isFetching && !(sharedNb && sharedQuery.isFetching) && !selectedItem) { setSelectedId(null); setPane('list'); }
  }, [selectedId, selectedItem, allQuery.isSuccess, trashQuery.isSuccess, allQuery.isFetching, trashQuery.isFetching, sharedNb, sharedQuery.isFetching]);

  const pick = (s: NoteSelection) => { setSelection(s); setSelectedId(null); setSearch(''); setPane('list'); };
  const open = (id: string) => { setSelectedId(id); setPane('editor'); setNewId((n) => (n === id ? n : null)); };
  const close = () => { setSelectedId(null); setPane('list'); };

  const newNote = useCallback(async () => {
    // a read-only notebook cannot take the note: it starts in my own default notebook
    const target = selection.kind === 'notebook' ? notebooks.find((n) => n.id === selection.id) : undefined;
    const notebookId = target && canWrite(target) ? target.id : undefined;
    const note = await ops.create({
      subject: subjectToSave(''),
      ...(notebookId ? { notebookId } : {}),
      ...(selection.kind === 'tag' ? { categories: [selection.name] } : {}),
    });
    if (!note) return;
    if (inTrash || (target && !canWrite(target))) setSelection({ kind: 'view', id: 'all' });
    setSearch('');
    setNewId(note.id);
    open(note.id);
  }, [ops, selection, inTrash, notebooks]);

  useShortcutHandlers({ 'notes.add': () => { void newNote(); return true; } });

  const trashNote = (n: NoteItem) => { close(); void ops.trash(n.id).then(() => toast.success(t('nt_deleted'))); };
  const restoreNote = (n: NoteItem) => { close(); void ops.restore(n.id); };
  const purgeNote = async (n: NoteItem) => {
    const ok = await confirmDialog({ title: fmt(t('nt_delete_forever_title'), { name: n.subject || t('nt_untitled') }), message: t('confirm_irreversible'), confirmLabel: t('nt_delete_forever') });
    if (!ok) return;
    close();
    void ops.purge(n.id);
  };
  const emptyTrash = async () => {
    const ok = await confirmDialog({ title: t('nt_trash_empty_title'), message: fmt(t('nt_trash_empty_body'), { n: trash.length }), confirmLabel: t('nt_trash_empty_confirm') });
    if (!ok) return;
    close();
    void ops.emptyTrash();
  };
  const deleteNotebook = async (nb: Notebook) => {
    const ok = await confirmDialog({ title: fmt(t('nt_notebook_delete_title'), { name: nb.name }), message: fmt(t('nt_notebook_delete_body'), { n: notebookTotal(notebooks, nb.id) }), confirmLabel: t('nt_notebook_delete') });
    if (!ok) return;
    if ((selection.kind === 'notebook' && (selection.id === nb.id || notebooks.find((x) => x.id === selection.id)?.parentId === nb.id))) pick({ kind: 'view', id: 'all' });
    void ops.deleteNotebook(nb.id);
  };
  const leaveNotebook = async (nb: Notebook) => {
    const ok = await confirmDialog({ title: fmt(t('nt_share_leave_title'), { name: nb.name }), message: t('nt_share_leave_body'), confirmLabel: t('nt_share_leave') });
    if (!ok) return;
    if (selection.kind === 'notebook' && selection.id === nb.id) pick({ kind: 'view', id: 'all' });
    void ops.leaveNotebook(nb.id);
  };

  const single = mode === 'single';
  // three: all panes. two: list + editor, the notebooks replace the editor behind the list's back button. single: one pane.
  // focus mode (10.22): with a note open, only the editor shows; the buttons are not offered on one-pane layouts
  const focus = focusPref && !single && !!selectedId && pane !== 'lists';
  const showLists = mode === 'three' ? notebooksShown && !focus : pane === 'lists';
  // the list folds away only next to an open note, so a pane always stays visible
  const listFolded = !listShown && !single && !!selectedId && pane !== 'lists';
  const showList = !focus && !listFolded && (mode !== 'single' || pane === 'list' || (pane === 'editor' && !selectedId));
  const showEditor = !!selectedId && (mode === 'three' || (mode === 'two' ? pane !== 'lists' : pane === 'editor'));
  const showEmptyEditor = mode !== 'single' && !selectedId && (mode === 'three' || pane !== 'lists');
  const listsClass = single ? 'flex-1 min-w-0' : 'w-[264px] shrink-0';
  const listClass = mode === 'single' || (mode === 'two' && pane === 'lists') ? 'flex-1 min-w-0' : 'w-[320px] shrink-0';

  return (
    <PageShell title={t('rail_notes')} header={false} bodyCard={false}>
      <div className={MAIL_VIEW_COLUMN_CLASS}>
        <div className={`${MAIL_VIEW_ROOT_CLASS} md:gap-2`}>
          {showLists && (
            <NotebooksPane
              className={listsClass}
              notebooks={notebooks}
              counts={counts}
              tags={tags}
              selection={selection}
              onSelect={pick}
              onNewNote={() => { void newNote(); }}
              onCreateNotebook={(name, parentId) => {
                void ops.createNotebook(name, parentId).then((nb) => { if (nb) pick({ kind: 'notebook', id: nb.id }); });
              }}
              onRename={(id, name) => { void ops.patchNotebook(id, { name }); }}
              onDelete={(nb) => { void deleteNotebook(nb); }}
              onShare={setSharing}
              onLeave={(nb) => { void leaveNotebook(nb); }}
            />
          )}
          {showList && (
            <NoteListPane
              className={listClass}
              title={title}
              notes={shown}
              queryView={view}
              emptyKind={emptyKind}
              selectedId={selectedId}
              sort={sort}
              onSort={setSort}
              search={search}
              onSearch={setSearch}
              isTrash={inTrash}
              dateOf={(n) => formatDate(new Date(sort === 'created' ? n.createdAt : n.updatedAt), regional)}
              onOpen={open}
              onNew={() => { void newNote(); }}
              onEmptyTrash={() => { void emptyTrash(); }}
              onRetry={() => { void listQuery.refetch(); }}
              onBack={mode === 'three' ? undefined : () => setPane('lists')}
            />
          )}
          {(showEditor || showEmptyEditor) && (
            <NoteEditorPane
              className="flex-1 min-w-0"
              noteId={showEditor ? selectedId : null}
              item={selectedItem}
              notebooks={notebooks}
              ops={ops}
              titleRef={titleRef}
              onBack={single ? () => setPane('list') : undefined}
              focusTitle={!!selectedId && selectedId === newId}
              onTrash={trashNote}
              onPurge={(n) => { void purgeNote(n); }}
              onRestore={restoreNote}
              showEmpty={showEmptyEditor}
              focus={focus}
              onToggleFocus={single ? undefined : toggleFocus}
              notebooksShown={mode === 'three' ? notebooksShown : undefined}
              onToggleNotebooks={mode === 'three' ? toggleNotebooks : undefined}
              listShown={single ? undefined : listShown}
              onToggleList={single ? undefined : toggleList}
              tocOn={tocOn}
              onToggleToc={toggleToc}
              onOpenNote={open}
            />
          )}
        </div>
      </div>
      {sharing && <ShareDialog kind="notebook" id={sharing.id} name={sharing.name} onClose={() => setSharing(null)} />}
    </PageShell>
  );
}
