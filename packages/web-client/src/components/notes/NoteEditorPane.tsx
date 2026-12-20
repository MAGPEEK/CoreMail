import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { EditorContent, useEditor, type ChainedCommands, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Underline from '@tiptap/extension-underline';
import Link from '@tiptap/extension-link';
import Image from '@tiptap/extension-image';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableHeader from '@tiptap/extension-table-header';
import TableCell from '@tiptap/extension-table-cell';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import toast from 'react-hot-toast';
import {
  Bold, ChevronLeft, Code, Heading1, Heading2, Heading3, Image as ImageIcon, Italic, Link as LinkIcon, List, ListChecks, ListOrdered,
  Minus, MoreHorizontal, Pin, Quote, Table as TableIcon, Underline as UnderlineIcon,
} from 'lucide-react';
import { api } from '../../api/client.js';
import type { NoteDetail, NoteItem, Notebook } from '../../api/types.js';
import { detailKey, type NoteOps } from '../../hooks/useNoteOps.js';
import { PaneCard } from '../PaneCard.js';
import { CategoryChips, CategoryPicker, useCategoryDefs } from '../CategoryPicker.js';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu.js';
import { QueryState } from '../QueryState.js';
import { ImageTooLargeError, imageToDataUrl } from '../../lib/noteImage.js';
import {
  isImageType, matchesQuery, subjectToShow, moveTargets, normalizeLink, notebookPath, plainTextToHtml, slashQuery, subjectToSave,
} from '../../lib/noteItems.js';
import { queryView } from '../../lib/queryView.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg';
const TOOL = `inline-flex items-center justify-center w-8 h-8 max-md:w-11 max-md:h-11 rounded-lg text-fg-muted hover:bg-surface-2 hover:text-fg transition-colors ${FOCUS}`;
const AUTOSAVE_MS = 800;

interface SlashItem { id: string; label: TranslationKey; icon: typeof Quote; run: (c: ChainedCommands) => ChainedCommands }

/** Blocks of the `/` menu; the image block is handled by the pane (file picker). */
const BLOCKS: SlashItem[] = [
  { id: 'h1', label: 'nt_t_h1', icon: Heading1, run: (c) => c.toggleHeading({ level: 1 }) },
  { id: 'h2', label: 'nt_t_h2', icon: Heading2, run: (c) => c.toggleHeading({ level: 2 }) },
  { id: 'h3', label: 'nt_t_h3', icon: Heading3, run: (c) => c.toggleHeading({ level: 3 }) },
  { id: 'list', label: 'nt_t_list', icon: List, run: (c) => c.toggleBulletList() },
  { id: 'numbered', label: 'nt_t_numbered', icon: ListOrdered, run: (c) => c.toggleOrderedList() },
  { id: 'check', label: 'nt_t_check', icon: ListChecks, run: (c) => c.toggleTaskList() },
  { id: 'table', label: 'nt_t_table', icon: TableIcon, run: (c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true }) },
  { id: 'quote', label: 'nt_t_quote', icon: Quote, run: (c) => c.toggleBlockquote() },
  { id: 'code', label: 'nt_t_code', icon: Code, run: (c) => c.toggleCodeBlock() },
  { id: 'rule', label: 'nt_t_rule', icon: Minus, run: (c) => c.setHorizontalRule() },
  { id: 'image', label: 'nt_t_image', icon: ImageIcon, run: (c) => c },
];

interface SlashState { query: string; from: number; to: number; left: number; top: number; bottom: number }

const imageFilesOf = (data: DataTransfer | null): File[] => [...(data?.files ?? [])].filter((f) => f.type.startsWith('image/'));

type SaveStatus = 'saved' | 'saving' | 'error';

/** The note's own body: title, tags, toolbar and editor; keyed by the note id, so it reads `note` once. */
function NoteBody({ note, readOnly, ops, titleRef, focusTitle }: { note: NoteDetail; readOnly: boolean; ops: NoteOps; titleRef: RefObject<HTMLTextAreaElement | null>; focusTitle: boolean }) {
  const t = useT();
  const [title, setTitle] = useState(subjectToShow(note.subject));
  const [tagsOpen, setTagsOpen] = useState(false);
  const defs = useCategoryDefs();
  useEffect(() => { if (focusTitle) titleRef.current?.focus(); }, [focusTitle, titleRef]);
  const [categories, setCategories] = useState(note.categories);
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [slash, setSlash] = useState<SlashState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [linkBar, setLinkBar] = useState<{ value: string; error: boolean } | null>(null);
  const [tableMenu, setTableMenu] = useState<{ x: number; y: number } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const pending = useRef<Record<string, unknown>>({});
  const timer = useRef<number | undefined>(undefined);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const mounted = useRef(true);
  const dismissedFrom = useRef<number | null>(null);

  // ── autosave: collect, send 800 ms after the last change, on blur and when the note closes ──
  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const patch = pending.current;
    if (!Object.keys(patch).length) return;
    pending.current = {};
    chain.current = chain.current.then(async () => {
      try {
        await ops.save(note.id, patch);
        if (mounted.current && !Object.keys(pending.current).length) setStatus('saved');
      } catch (err) {
        pending.current = { ...patch, ...pending.current };
        if (mounted.current) setStatus('error');
        toast.error((err as Error).message);
      }
    });
  }, [ops, note.id]);
  const schedule = useCallback((patch: Record<string, unknown>) => {
    pending.current = { ...pending.current, ...patch };
    setStatus('saving');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, AUTOSAVE_MS);
  }, [flush]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; flush(); }; }, [flush]);

  // ── images ──
  const insertImages = useCallback(async (files: File[], pos?: number) => {
    const editor = editorRef.current;
    if (!editor) return;
    for (const file of files) {
      if (!isImageType(file.type)) { toast.error(t('nt_image_bad')); continue; }
      try {
        const src = await imageToDataUrl(file);
        const chainCmd = editor.chain().focus();
        (pos !== undefined ? chainCmd.insertContentAt(pos, { type: 'image', attrs: { src } }) : chainCmd.setImage({ src })).run();
      } catch (err) {
        toast.error(err instanceof ImageTooLargeError ? t('nt_image_big') : t('nt_image_failed'));
      }
    }
  }, [t]);

  // ── slash menu ──
  const slashItems = useMemo(() => BLOCKS.filter((b) => !slash || matchesQuery(t(b.label), slash.query)), [slash, t]);
  const slashRef = useRef({ slash, items: slashItems, index: slashIndex });
  slashRef.current = { slash, items: slashItems, index: slashIndex };

  const runBlock = useCallback((item: SlashItem) => {
    const editor = editorRef.current;
    const s = slashRef.current.slash;
    if (!editor) return;
    const c = editor.chain().focus();
    if (s) c.deleteRange({ from: s.from, to: s.to });
    if (item.id === 'image') { c.run(); fileRef.current?.click(); } else item.run(c).run();
    setSlash(null);
  }, []);

  const updateSlash = useCallback((editor: Editor) => {
    const { selection } = editor.state;
    const { $from } = selection;
    if (!selection.empty || !$from.parent.isTextblock || $from.parent.type.name === 'codeBlock' || !editor.isEditable) { setSlash(null); return; }
    const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
    const query = slashQuery(before);
    if (query === null) { dismissedFrom.current = null; setSlash(null); return; }
    const from = $from.pos - query.length - 1;
    if (dismissedFrom.current === from) { setSlash(null); return; }
    const c = editor.view.coordsAtPos($from.pos);
    if (slashRef.current.slash?.query !== query) setSlashIndex(0);
    setSlash({ query, from, to: $from.pos, left: c.left, top: c.top, bottom: c.bottom });
  }, []);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ heading: { levels: [1, 2, 3] } }),
      Underline,
      Link.configure({ openOnClick: false, autolink: true, HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' } }),
      Image.configure({ inline: false, allowBase64: true }),
      Table.configure({ resizable: false }), TableRow, TableHeader, TableCell,
      TaskList, TaskItem.configure({ nested: true }),
    ],
    // a note from before 10.20 has only its text: it opens as paragraphs (nothing is converted until it is edited)
    content: note.bodyHtml ? note.bodyHtml : plainTextToHtml(note.body ?? ''),
    editable: !readOnly,
    editorProps: {
      attributes: { 'aria-label': t('nt_body_label'), role: 'textbox', 'aria-multiline': 'true' },
      handlePaste: (_view, event) => {
        const files = imageFilesOf(event.clipboardData);
        if (!files.length) return false;
        event.preventDefault();
        void insertImages(files);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false;
        const files = imageFilesOf(event.dataTransfer);
        if (!files.length) return false;
        event.preventDefault();
        void insertImages(files, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
        return true;
      },
      handleKeyDown: (_view, event) => {
        const { slash: s, items, index } = slashRef.current;
        if (!s) return false;
        if (event.key === 'Escape') { dismissedFrom.current = s.from; setSlash(null); return true; }
        if (!items.length) return false;
        if (event.key === 'ArrowDown') { setSlashIndex((index + 1) % items.length); return true; }
        if (event.key === 'ArrowUp') { setSlashIndex((index - 1 + items.length) % items.length); return true; }
        if (event.key === 'Enter' || event.key === 'Tab') { runBlock(items[index]!); return true; }
        return false;
      },
    },
    onUpdate: ({ editor: e }) => {
      const html = e.getHTML();
      schedule({ bodyHtml: html === '<p></p>' ? '' : html });
      updateSlash(e);
    },
    onSelectionUpdate: ({ editor: e }) => updateSlash(e),
    onBlur: () => flush(),
  });
  editorRef.current = editor;
  useEffect(() => { editor?.setEditable(!readOnly); }, [editor, readOnly]);

  // the title grows with its text so a long one wraps
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (el) { el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px`; }
  }, [title, titleRef]);

  // ── link ──
  const openLink = () => {
    if (!editor) return;
    setLinkBar({ value: (editor.getAttributes('link')['href'] as string | undefined) ?? '', error: false });
  };
  const applyLink = () => {
    if (!editor || !linkBar) return;
    const href = normalizeLink(linkBar.value);
    if (!href) { setLinkBar({ ...linkBar, error: true }); return; }
    const c = editor.chain().focus();
    if (editor.state.selection.empty && !editor.isActive('link')) {
      c.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run();
    } else {
      c.extendMarkRange('link').setLink({ href }).run();
    }
    setLinkBar(null);
  };

  const inTable = !!editor?.isActive('table');
  const tableItems = (): ContextMenuItem[] => {
    const run = (fn: (c: ChainedCommands) => ChainedCommands) => () => { if (editor) fn(editor.chain().focus()).run(); };
    return [
      { label: t('nt_row_above'), onClick: run((c) => c.addRowBefore()) },
      { label: t('nt_row_below'), onClick: run((c) => c.addRowAfter()) },
      { label: t('nt_col_left'), onClick: run((c) => c.addColumnBefore()) },
      { label: t('nt_col_right'), onClick: run((c) => c.addColumnAfter()) },
      { label: t('nt_row_delete'), separator: 'before', onClick: run((c) => c.deleteRow()) },
      { label: t('nt_col_delete'), onClick: run((c) => c.deleteColumn()) },
      { label: t('nt_table_delete'), danger: true, separator: 'before', onClick: run((c) => c.deleteTable()) },
    ];
  };

  const tool = (label: string, icon: React.ReactNode, onClick: () => void, active = false) => (
    <button type="button" aria-label={label} title={label} aria-pressed={active} onClick={onClick} disabled={readOnly}
      className={`${TOOL} ${active ? 'bg-surface-3 text-fg' : ''} disabled:opacity-50`}>{icon}</button>
  );
  const ic = (I: typeof Bold) => <I size={16} strokeWidth={1.5} aria-hidden="true" />;
  const empty = !!editor && editor.isEmpty && !readOnly;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="shrink-0 px-4 max-md:px-3 pt-2">
        <div role="toolbar" aria-label={t('nt_toolbar')} className="flex flex-wrap items-center gap-0.5 pb-2 border-b border-line">
          {tool(t('nt_t_heading'), ic(Heading2), () => editor?.chain().focus().toggleHeading({ level: 2 }).run(), !!editor?.isActive('heading'))}
          {tool(t('nt_t_bold'), ic(Bold), () => editor?.chain().focus().toggleBold().run(), !!editor?.isActive('bold'))}
          {tool(t('nt_t_italic'), ic(Italic), () => editor?.chain().focus().toggleItalic().run(), !!editor?.isActive('italic'))}
          {tool(t('nt_t_underline'), ic(UnderlineIcon), () => editor?.chain().focus().toggleUnderline().run(), !!editor?.isActive('underline'))}
          {tool(t('nt_t_list'), ic(List), () => editor?.chain().focus().toggleBulletList().run(), !!editor?.isActive('bulletList'))}
          {tool(t('nt_t_check'), ic(ListChecks), () => editor?.chain().focus().toggleTaskList().run(), !!editor?.isActive('taskList'))}
          {inTable
            ? <button type="button" aria-label={t('nt_table_edit')} title={t('nt_table_edit')} aria-haspopup="menu" disabled={readOnly}
                onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setTableMenu({ x: r.left, y: r.bottom }); }}
                className={`${TOOL} bg-surface-3 text-fg disabled:opacity-50`}>{ic(TableIcon)}</button>
            : tool(t('nt_t_table'), ic(TableIcon), () => editor?.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run())}
          {tool(t('nt_t_link'), ic(LinkIcon), openLink, !!editor?.isActive('link'))}
          {tool(t('nt_t_image'), ic(ImageIcon), () => fileRef.current?.click())}
          <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" multiple hidden tabIndex={-1} aria-hidden="true"
            onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ''; void insertImages(files); }} />
        </div>
        {linkBar && (
          <form className="flex flex-wrap items-center gap-2 py-2" onSubmit={(e) => { e.preventDefault(); applyLink(); }}>
            <input
              autoFocus
              value={linkBar.value}
              aria-label={t('nt_link_url')}
              placeholder="https://"
              aria-invalid={linkBar.error}
              onChange={(e) => setLinkBar({ value: e.target.value, error: false })}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setLinkBar(null); editor?.commands.focus(); } }}
              className={`flex-1 min-w-[12rem] h-8 max-md:h-11 px-3 rounded-lg bg-surface-2 text-base text-fg placeholder-fg-subtle ${FOCUS}`}
            />
            <button type="submit" className="btn-primary h-8 max-md:h-11 text-base rounded-lg">{t('nt_link_apply')}</button>
            {editor?.isActive('link') && (
              <button type="button" className="btn-ghost h-8 max-md:h-11 text-base rounded-lg"
                onClick={() => { editor.chain().focus().extendMarkRange('link').unsetLink().run(); setLinkBar(null); }}>{t('nt_link_remove')}</button>
            )}
            {linkBar.error && <p role="alert" className="basis-full text-sm text-danger-fg">{t('nt_link_invalid')}</p>}
          </form>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="note-editor mx-auto w-full max-w-[72ch] px-6 max-md:px-4 py-4 flex flex-col gap-4">
          <textarea
            ref={titleRef}
            rows={1}
            value={title}
            readOnly={readOnly}
            aria-label={t('nt_title')}
            placeholder={t('nt_title_ph')}
            maxLength={500}
            onChange={(e) => { const v = e.target.value.replace(/\n/g, ' '); setTitle(v); schedule({ subject: subjectToSave(v) }); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); editor?.commands.focus('start'); } }}
            onBlur={flush}
            className={`w-full resize-none overflow-hidden border-0 p-0 bg-transparent text-2xl font-semibold leading-8 text-fg placeholder-fg-subtle rounded ${FOCUS}`}
          />
          {(defs.length > 0 || categories.length > 0) && (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <CategoryChips names={categories} />
                {!readOnly && (
                  <button type="button" aria-expanded={tagsOpen} onClick={() => setTagsOpen((v) => !v)}
                    className={`h-8 max-md:h-11 px-2 rounded-lg text-sm text-fg-subtle hover:bg-surface-2 hover:text-fg transition-colors ${FOCUS}`}>{t('nt_tags')}</button>
                )}
              </div>
              {tagsOpen && (
                <div className="rounded-lg bg-surface-2 p-3">
                  <CategoryPicker value={categories} onChange={(next) => { setCategories(next); schedule({ categories: next }); }} />
                </div>
              )}
            </div>
          )}
          <div className="relative">
            {empty && <p className="absolute left-0 top-0 text-base leading-7 text-fg-subtle pointer-events-none" aria-hidden="true">{t('nt_hint_slash')}</p>}
            <EditorContent editor={editor} />
          </div>
        </div>
      </div>

      <p role="status" aria-live="polite" className="sr-only">{status === 'saved' ? t('nt_saved') : status === 'saving' ? t('nt_saving') : t('nt_save_failed')}</p>
      <SaveBadge status={status} />

      {slash && createPortal(
        <div
          role="listbox"
          aria-label={t('nt_slash_label')}
          style={{ left: Math.min(slash.left, window.innerWidth - 256), ...(slash.bottom + 320 > window.innerHeight ? { bottom: window.innerHeight - slash.top + 4 } : { top: slash.bottom + 4 }) }}
          className="fixed z-[100] w-60 max-h-[20rem] overflow-y-auto bg-surface border border-line rounded-md shadow-lg py-1"
          onMouseDown={(e) => e.preventDefault()}
        >
          {slashItems.length === 0 && <p className="px-3 h-8 flex items-center text-base text-fg-subtle">{t('nt_slash_none')}</p>}
          {slashItems.map((item, i) => (
            <div
              key={item.id}
              role="option"
              aria-selected={i === slashIndex}
              onClick={() => runBlock(item)}
              onMouseEnter={() => setSlashIndex(i)}
              className={`flex items-center gap-3 px-3 h-8 max-md:h-11 text-base text-fg cursor-pointer ${i === slashIndex ? 'bg-surface-3' : ''}`}
            >
              <item.icon size={16} strokeWidth={1.5} className="shrink-0 text-fg-muted" aria-hidden="true" />
              {t(item.label)}
            </div>
          ))}
        </div>,
        document.body,
      )}
      {tableMenu && <ContextMenu x={tableMenu.x} y={tableMenu.y} items={tableItems()} onClose={() => setTableMenu(null)} autoFocus />}
    </div>
  );
}

/** "Gespeichert" / "Speichert…" as a small label in the lower corner of the editor. */
function SaveBadge({ status }: { status: SaveStatus }) {
  const t = useT();
  return (
    <p aria-hidden="true" className={`shrink-0 px-4 h-8 flex items-center justify-end text-sm tabular-nums ${status === 'error' ? 'text-danger-fg' : 'text-fg-subtle'}`}>
      {status === 'saved' ? t('nt_saved') : status === 'saving' ? t('nt_saving') : t('nt_save_failed')}
    </p>
  );
}

interface Props {
  className: string;
  /** The open note (null: nothing selected). */
  noteId: string | null;
  /** Its list row: pin, notebook and trash state follow the list while the detail loads. */
  item: NoteItem | undefined;
  notebooks: Notebook[];
  ops: NoteOps;
  titleRef: RefObject<HTMLTextAreaElement | null>;
  /** Pane back button of the narrow layouts. */
  onBack?: (() => void) | undefined;
  onTrash: (item: NoteItem) => void;
  onPurge: (item: NoteItem) => void;
  onRestore: (item: NoteItem) => void;
  /** A note just created: the title field takes the focus. */
  focusTitle: boolean;
  /** Wide layout without a note: an invitation in the empty pane. */
  showEmpty: boolean;
}

export function NoteEditorPane({ className, noteId, item, notebooks, ops, titleRef, onBack, onTrash, onPurge, onRestore, showEmpty, focusTitle }: Props) {
  const t = useT();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const detail = useQuery({ queryKey: detailKey(noteId ?? ''), queryFn: () => api.get<NoteDetail>(`/notes/${noteId}`), enabled: !!noteId, gcTime: 0 });

  if (!noteId) {
    return showEmpty ? (
      <PaneCard label={t('nt_editor_label')} className={`${className} items-center justify-center text-center px-8`}>
        <p className="text-base text-fg-muted">{t('nt_empty_editor')}</p>
        <p className="text-sm text-fg-subtle mt-1">{t('nt_empty_editor_hint')}</p>
      </PaneCard>
    ) : null;
  }

  const note = detail.data;
  const meta = item ?? note;
  const trashed = !!meta?.deletedAt;
  const view = queryView(detail, note ? 1 : 0);
  const path = notebookPath(notebooks, meta?.notebookId);
  const moveItems: ContextMenuItem[] = moveTargets(notebooks).map(({ notebook, depth }) => ({
    label: depth ? notebookPath(notebooks, notebook.id).join(' / ') : notebook.name,
    checked: notebook.id === meta?.notebookId,
    onClick: () => { void ops.move(noteId, notebook.id); },
  }));
  const menuItems: ContextMenuItem[] = trashed
    ? [
      { label: t('nt_restore'), onClick: () => meta && onRestore(meta) },
      { label: t('nt_delete_forever'), danger: true, separator: 'before', onClick: () => meta && onPurge(meta) },
    ]
    : [
      { label: t('nt_move_to'), children: moveItems },
      { label: t('nt_delete'), danger: true, separator: 'before', onClick: () => meta && onTrash(meta) },
    ];
  const pinned = !!meta?.pinnedAt;

  return (
    <PaneCard label={t('nt_editor_label')} className={className}>
      <header className="shrink-0 flex items-center gap-1 h-10 max-md:h-12 px-3 mt-2">
        {onBack && (
          <button type="button" className={TOOL} onClick={onBack} aria-label={t('nt_back_list')}>
            <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        )}
        <nav aria-label={t('nt_lists_label')} className="flex-1 min-w-0 text-sm text-fg-subtle truncate">
          {path.map((p, i) => <span key={i}>{i > 0 && <span aria-hidden="true"> / </span>}{p}</span>)}
        </nav>
        {!trashed && (
          <button type="button" className={`${TOOL} ${pinned ? 'bg-surface-3 text-fg' : ''}`} aria-pressed={pinned}
            aria-label={t(pinned ? 'nt_unpin' : 'nt_pin')} title={t(pinned ? 'nt_unpin' : 'nt_pin')}
            onClick={() => { void ops.pin(noteId, !pinned); }}>
            <Pin size={16} strokeWidth={1.5} className={pinned ? 'fill-current' : ''} aria-hidden="true" />
          </button>
        )}
        <button type="button" className={TOOL} aria-haspopup="menu" aria-label={t('cmdbar_more')} title={t('cmdbar_more')}
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom }); }}>
          <MoreHorizontal size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </header>
      {trashed && (
        <div className="shrink-0 mx-4 mb-2 px-3 py-2 rounded-lg bg-surface-2 flex flex-wrap items-center gap-3">
          <p className="flex-1 min-w-0 text-base text-fg-muted">{t('nt_trash_banner')}</p>
          <button type="button" className="btn-secondary h-8 max-md:h-11 text-base rounded-lg" onClick={() => meta && onRestore(meta)}>{t('nt_restore')}</button>
        </div>
      )}
      {note ? (
        <NoteBody key={note.id} note={note} readOnly={trashed} ops={ops} titleRef={titleRef} focusTitle={focusTitle} />
      ) : (
        <QueryState view={view === 'data' ? 'loading' : view} onRetry={() => { void detail.refetch(); }} emptyText="" />
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} autoFocus />}
    </PaneCard>
  );
}
