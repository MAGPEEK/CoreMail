import { useEffect, useState, useRef, useCallback, type ReactNode } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  DndContext, DragOverlay, MouseSensor, TouchSensor, useSensor, useSensors,
  type DragEndEvent, type DragStartEvent, type Modifier,
} from '@dnd-kit/core';
import { getEventCoordinates } from '@dnd-kit/utilities';
import { Mail as MailIcon, Folder as FolderIcon, ChevronLeft, PanelLeft } from 'lucide-react';
import toast from 'react-hot-toast';
import { FolderTree } from '../components/FolderTree.js';
import { MessageList } from '../components/MessageList.js';
import { MessageReader } from '../components/MessageReader.js';
import { ConversationReader } from '../components/ConversationReader.js';
import { NewMailButton } from '../components/MailCommands.js';
import { PageShell } from '../components/PageShell.js';
import { ComposePane } from '../components/compose/ComposePane.js';
import { DraftTabStrip } from '../components/compose/DraftTabStrip.js';
import { useTemplatePicker } from '../components/templates/useTemplatePicker.js';
import { useUiStore, useUiPrefs } from '../store/ui.js';
import { api } from '../api/client.js';
import type { Folder } from '../api/types.js';
import { useMailActions } from '../hooks/useMailActions.js';
import { threadActionBody, threadIdsInFolder } from '../lib/conversationView.js';
import { threadQuery } from '../hooks/useThread.js';
import { toastError } from '../lib/errors.js';
import { useActiveMailbox, ACCESSIBLE_MAILBOXES_KEY } from '../hooks/useActiveMailbox.js';
import { useMailDeepLink } from '../hooks/useMailDeepLink.js';
import {
  mailApiBase, foldersQueryKey, parseMailboxKey, isReadOnlyMailbox, crossMailboxTransfer, READ_ONLY_HINT,
  type AccessibleMailboxEntry,
} from '../lib/mailboxContext.js';
import { MAIL_VIEW_COLUMN_CLASS, MAIL_VIEW_ROOT_CLASS, draftStripPlace } from '../lib/mailLayout.js';
import { FOLDER_PANE_CLASS, PANE_CARD_CLASS } from '../lib/paneLayout.js';
import { defaultFolderOf } from '../lib/folderTree.js';
import { backTarget, visibleMailPanes } from '../lib/layoutMode.js';
import { useLayoutMode } from '../hooks/useLayoutMode.js';
import { useT } from '../i18n/useT.js';

// ── Persistent panel widths ───────────────────────────────────────────────────
const PANEL_STORAGE_KEY = 'coremail:panel-widths';
// px; sized for the 16 px base font (14 px-era values × 16/14). Saved widths stay as dragged.
const DEFAULT_FOLDER_W  = 264;
const DEFAULT_LIST_W    = 366;
const MIN_FOLDER_W      = 160;
const MAX_FOLDER_W      = 412;
const MIN_LIST_W        = 251;
const MAX_LIST_W        = 594;

function loadPanelWidths(): { folderW: number; listW: number } {
  try {
    const raw = localStorage.getItem(PANEL_STORAGE_KEY);
    if (raw) return JSON.parse(raw) as { folderW: number; listW: number };
  } catch { /* ignore */ }
  return { folderW: DEFAULT_FOLDER_W, listW: DEFAULT_LIST_W };
}

// ── Resize-Handle ─────────────────────────────────────────────────────────────
// Pointer capture keeps the drag on the handle (mouse, pen, touch); the width is
// start width + total movement, so the handle stays under the pointer at the bounds.
function ResizeHandle({
  width,
  onResize,
}: {
  width: number;
  onResize: (width: number) => void;
}) {
  const start = useRef<{ x: number; w: number } | null>(null);

  const release = () => {
    start.current = null;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };

  return (
    // 10.1: the handle is the 8 px gap between two cards; a thin bar shows on hover / drag
    <div
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, w: width };
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      }}
      onPointerMove={(e) => {
        if (start.current) onResize(start.current.w + (e.clientX - start.current.x));
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
      className="w-2 shrink-0 cursor-col-resize touch-none bg-transparent group relative z-10 flex justify-center"
      title="Breite anpassen"
    >
      <div className="w-1 h-full rounded-full bg-transparent group-hover:bg-accent/30 group-active:bg-accent/50 transition-colors" />
    </div>
  );
}


// The overlay is a small chip, the dragged row is wide: pin the chip to the pointer instead of the row's corner.
const snapToPointer: Modifier = ({ activatorEvent, draggingNodeRect, transform }) => {
  const at = activatorEvent ? getEventCoordinates(activatorEvent) : null;
  if (!at || !draggingNodeRect) return transform;
  return { ...transform, x: transform.x + at.x - draggingNodeRect.left + 8, y: transform.y + at.y - draggingNodeRect.top + 8 };
};

interface ActiveDrag {
  kind: 'message' | 'folder-source';
  label: string;
  count?: number;
}

export function MailPage() {
  const qc = useQueryClient();
  const { selectedFolderId, selectedMessageId, selectedThreadId, selectedIds, setSelectedFolder, setSelectedMessage, clearSelection } = useUiStore();
  const mode = useLayoutMode();
  const templates = useTemplatePicker();
  const [foldersShown, setFoldersShown] = useState(false);
  const mailbox = useActiveMailbox();
  const { readingPane } = useUiPrefs();
  const composeKey = useUiStore((s) => s.compose.activeKey);
  const openDrafts = useUiStore((s) => s.compose.tabs.length);
  const [activeDrag, setActiveDrag] = useState<ActiveDrag | null>(null);
  const t = useT();

  // ── Panel widths (resizable) ─────────────────────────────────────────────────
  const [folderW, setFolderW] = useState(() => loadPanelWidths().folderW);
  const [listW,   setListW]   = useState(() => loadPanelWidths().listW);

  // Persist widths on change (debounced via ref)
  const saveRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (saveRef.current) clearTimeout(saveRef.current);
    saveRef.current = setTimeout(() => {
      localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify({ folderW, listW }));
    }, 300);
  }, [folderW, listW]);

  const resizeFolder = useCallback((w: number) => {
    setFolderW(Math.max(MIN_FOLDER_W, Math.min(MAX_FOLDER_W, w)));
  }, []);

  const resizeList = useCallback((w: number) => {
    setListW(Math.max(MIN_LIST_W, Math.min(MAX_LIST_W, w)));
  }, []);

  // 9.4: the URL holds mailbox / folder / message (/mail/<mailbox>/<folderId>/<messageId>);
  // a notification click (/mail?folder=…&message=…) is turned into that form
  useMailDeepLink();

  const { data: folders } = useQuery({
    queryKey: mailbox.foldersKey,
    queryFn: () => api.get<Folder[]>(`${mailbox.base}/folders`),
  });

  // Auto-select INBOX on first load / after switching the mailbox. Reads the store:
  // a deep link (useMailDeepLink, same commit) may just have selected a folder.
  // w3: a folder-scoped mailbox may show INBOX only as a path entry (lib/folderTree.ts).
  useEffect(() => {
    if (!useUiStore.getState().selectedFolderId && folders?.length) {
      const first = defaultFolderOf(folders);
      if (first) setSelectedFolder(first.id, 'tree', useUiStore.getState().activeMailbox);
    }
  }, [folders, selectedFolderId, setSelectedFolder]);

  const { runWithUndo, locateIds, threadAction } = useMailActions();

  const reparentFolder = useMutation({
    mutationFn: ({ id, parentId, mailboxKey: key }: { id: string; parentId: string | null; mailboxKey: string }) =>
      api.patch(`${mailApiBase(parseMailboxKey(key))}/folders/${id}`, { parentId }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['folders'] }),
    onError: (e: Error) => toast.error(e.message || 'Ordner konnte nicht verschoben werden'),
  });

  // 10.10: mails between the own mailbox and a shared / delegated one (no undo: the way back is another drag)
  const transferMessages = useMutation({
    mutationFn: ({ base, direction, ids, folderId }: { base: string; direction: 'in' | 'out'; ids: string[]; folderId: string }) =>
      api.post<{ affected: number }>(`${base}/messages/transfer`, { ids, direction, folderId }),
    onSuccess: ({ affected }, { ids }) => {
      // the open mail left this mailbox — the reader must not keep acting on it
      if (ids.includes(useUiStore.getState().selectedMessageId ?? '')) setSelectedMessage(null);
      toast.success(affected === 1 ? '1 Nachricht verschoben' : `${affected} Nachrichten verschoben`);
    },
    onError: (e: Error) => toast.error(e.message || 'Nachrichten konnten nicht verschoben werden'),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['messages'] });
      void qc.invalidateQueries({ queryKey: ['folders'] });
    },
  });

  // 5px movement required before drag starts — otherwise clicks/selection break
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    // touch: a short press starts the drag, so swiping still scrolls the list
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 5 } }),
  );

  // Helper: checks whether targetId is a descendant of rootId (cycle check on reparent)
  const isDescendant = (rootId: string, targetId: string, all: Folder[]): boolean => {
    const stack = [rootId];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === targetId) return true;
      for (const f of all) {
        if (f.parentId === cur) stack.push(f.id);
      }
    }
    return false;
  };

  const handleDragStart = (e: DragStartEvent) => {
    const d = e.active.data?.current as { kind?: string; messageId?: string; folderId?: string; folderName?: string } | undefined;
    if (!d) return;
    if (d.kind === 'message' && d.messageId) {
      const count = selectedIds.has(d.messageId) ? selectedIds.size : 1;
      setActiveDrag({ kind: 'message', label: count === 1 ? '1 Nachricht' : `${count} Nachrichten`, count });
    } else if (d.kind === 'folder-source' && d.folderName) {
      setActiveDrag({ kind: 'folder-source', label: d.folderName });
    }
  };

  const handleDragEnd = (e: DragEndEvent) => {
    setActiveDrag(null);
    const overData = e.over?.data?.current as { kind?: string; folderId?: string; mailbox?: string } | undefined;
    const activeData = e.active.data?.current as { kind?: string; messageId?: string; threadId?: string; folderId?: string; mailbox?: string } | undefined;
    if (!overData || overData.kind !== 'folder' || !overData.folderId) return;
    if (!activeData) return;
    // 9.3: folders move only inside their own mailbox, and only with write access;
    // 10.10: mails also between the own mailbox and a foreign one (server checks both sides)
    const sourceKey = activeData.kind === 'message' ? mailbox.key : (activeData.mailbox ?? 'own');
    const targetKey = overData.mailbox ?? 'own';
    const transfer = sourceKey !== targetKey && activeData.kind === 'message'
      ? crossMailboxTransfer(parseMailboxKey(sourceKey), parseMailboxKey(targetKey))
      : null;
    if (sourceKey !== targetKey && !transfer) {
      toast.error('Verschieben ist nur innerhalb desselben Postfachs oder zwischen eigenem und freigegebenem Postfach möglich');
      return;
    }
    const entries = qc.getQueryData<AccessibleMailboxEntry[]>(ACCESSIBLE_MAILBOXES_KEY);
    if ([sourceKey, targetKey].some((k) => isReadOnlyMailbox(parseMailboxKey(k), entries))) {
      toast.error(READ_ONLY_HINT);
      return;
    }
    if (transfer && activeData.messageId) {
      // 10.10: a collapsed conversation row transfers the thread's messages in this folder
      if (activeData.threadId && !selectedIds.has(activeData.messageId) && selectedFolderId) {
        const from = selectedFolderId;
        const target = overData.folderId;
        void qc.fetchQuery(threadQuery(mailbox, activeData.threadId))
          .then((msgs) => transferMessages.mutate({ ...transfer, ids: threadIdsInFolder(msgs, from), folderId: target }))
          .catch(toastError);
        return;
      }
      const ids = selectedIds.has(activeData.messageId) ? Array.from(selectedIds) : [activeData.messageId];
      transferMessages.mutate({ ...transfer, ids, folderId: overData.folderId });
      clearSelection();
      return;
    }

    // Folder onto folder = reparent
    if (activeData.kind === 'folder-source' && activeData.folderId) {
      const sourceId = activeData.folderId;
      const targetId = overData.folderId;
      if (sourceId === targetId) return;
      const allFolders = qc.getQueryData<Folder[]>(foldersQueryKey(parseMailboxKey(targetKey))) ?? [];
      // Current parent unchanged?
      const src = allFolders.find((f) => f.id === sourceId);
      if (src?.parentId === targetId) return;
      if (isDescendant(sourceId, targetId, allFolders)) {
        toast.error('Ordner kann nicht in seinen eigenen Unterordner verschoben werden');
        return;
      }
      reparentFolder.mutate({ id: sourceId, parentId: targetId, mailboxKey: targetKey });
      return;
    }

    // Mail onto folder = move
    if (activeData.kind === 'message' && activeData.messageId) {
      const draggedId = activeData.messageId;
      // 10.10: a conversation row dragged alone moves its whole thread in this folder
      const threadMove = activeData.threadId && !selectedIds.has(draggedId) && selectedFolderId
        ? threadActionBody('move', selectedFolderId, overData.folderId) : null;
      if (activeData.threadId && threadMove) {
        void threadAction(activeData.threadId, threadMove);
        return;
      }
      const ids = selectedIds.has(draggedId) ? Array.from(selectedIds) : [draggedId];
      // Undo (8 s, also `z`) moves each mail back to the folder it came from
      void runWithUndo('move', locateIds(ids, selectedFolderId ?? ''), overData.folderId);
      clearSelection();
    }
  };

  // ── Reader-Panel (9.4: or the compose area of the shown draft) ────────────────
  // ── 9.5: single / two pane layout below 1100 px ──────────────────────────────
  const hasMessage = !!selectedMessageId && selectedIds.size === 0;
  const panes = visibleMailPanes({
    mode, hasFolder: !!selectedFolderId, hasMessage, composeOpen: !!composeKey, foldersShown, readingPane,
  });
  const pane = panes[0] ?? 'list';

  // 10.7: the open drafts are tabs at the top of the content card (else above the list)
  const stripPlace = draftStripPlace(openDrafts, panes);
  const contentStrip = stripPlace === 'content' ? <DraftTabStrip /> : null;
  const composePanel = composeKey ? <ComposePane key={composeKey} tabKey={composeKey} variant="inline" tabStrip={contentStrip} /> : null;
  // 10.1: the reading pane is a card of the floating layout (the compose card is its own)
  const readerPanel = composePanel ?? (selectedMessageId && selectedIds.size === 0 ? (
    <section key={selectedMessageId} aria-label={t('mail_region_content')} className={`flex-1 flex flex-col min-w-0 min-h-0 ${PANE_CARD_CLASS}`}>
      {contentStrip}
      {/* 10.10: a conversation (conversation view) or a single message */}
      {selectedThreadId ? <ConversationReader threadId={selectedThreadId} /> : <MessageReader messageId={selectedMessageId} />}
    </section>
  ) : selectedIds.size > 0 ? (
    <section aria-label={t('mail_region_content')} className={`flex-1 flex flex-col min-w-0 min-h-0 ${PANE_CARD_CLASS}`}>
      {contentStrip}
      <div className="flex-1 flex items-center justify-center text-fg-subtle text-sm">{selectedIds.size} Nachrichten ausgewählt</div>
    </section>
  ) : (
    // 12.6.2: nothing selected — no card, the background shows; only open drafts keep their tab row
    <div className="flex-1 min-w-0 min-h-0">
      {contentStrip && <section aria-label={t('mail_region_content')} className={PANE_CARD_CLASS}>{contentStrip}</section>}
    </div>
  ));
  /** The list card: header, search, filter / selection bar, rows, status line (MessageList). */
  const listCard = (folderId: string, className: string, style?: React.CSSProperties, leading?: ReactNode) => (
    <section aria-label={t('mail_region_list')} style={style} className={`relative flex flex-col min-h-0 ${PANE_CARD_CLASS} ${className}`}>
      {stripPlace === 'list' && <DraftTabStrip />}
      <div className="flex-1 min-h-0">
        <MessageList folderId={folderId} {...(leading ? { leading } : {})} />
      </div>
    </section>
  );
  const folderTree = <FolderTree top={<NewMailButton onNewFromTemplate={templates.open} />} />;
  const narrowReaderRef = useRef<HTMLDivElement>(null);
  const lastOpenedRef = useRef<string | null>(null);
  if (selectedMessageId) lastOpenedRef.current = selectedMessageId;

  // A chosen folder leads on to its message list
  useEffect(() => { setFoldersShown(false); }, [selectedFolderId]);
  // Leaving the narrow layouts resets the drawer / folder step
  useEffect(() => { if (mode === 'three') setFoldersShown(false); }, [mode]);

  // Focus follows the single-pane step: into the opened message, back onto its row in the list
  const previousPane = useRef(pane);
  useEffect(() => {
    const from = previousPane.current;
    previousPane.current = pane;
    if (mode !== 'single' || from === pane) return;
    if (pane === 'reader') {
      // the message loads after this step: the reader region takes focus, its subject follows in reading order
      narrowReaderRef.current?.focus();
    } else if (pane === 'list' && from === 'reader' && lastOpenedRef.current) {
      document.getElementById(`msg-row-${lastOpenedRef.current}`)?.focus();
    }
  }, [pane, mode]);

  // Two panes: the folder drawer takes focus when it opens and gives it back to its button
  const drawerWasOpen = useRef(false);
  useEffect(() => {
    if (mode !== 'two') return;
    if (foldersShown) {
      document.querySelector<HTMLElement>('#mail-folder-drawer [role="treeitem"][tabindex="0"]')?.focus();
    } else if (drawerWasOpen.current) {
      document.getElementById('mail-folder-toggle')?.focus();
    }
    drawerWasOpen.current = foldersShown;
  }, [foldersShown, mode]);

  const goBack = () => {
    if (pane === 'reader') { setSelectedMessage(null); clearSelection(); }
    else if (pane === 'list') setFoldersShown(true);
  };
  const backLabel = pane === 'reader' ? 'Zurück zur Nachrichtenliste' : 'Zurück zu den Ordnern';
  const showBackButton = mode === 'single' && backTarget(pane) !== null;
  const backButton = (
    <button type="button" onClick={goBack} aria-label={backLabel}
      className="inline-flex items-center gap-1 min-h-[2rem] pr-2 pl-0.5 -ml-1.5 rounded text-sm font-medium text-accent-fg hover:bg-surface-2 shrink-0">
      <ChevronLeft size={18} aria-hidden="true" />
      {pane === 'reader' ? 'Nachrichten' : t('list_folders')}
    </button>
  );
  // 10.7: two columns — the folder card is a drawer, opened from the list header
  const drawerButton = (
    <button type="button" id="mail-folder-toggle" onClick={() => setFoldersShown((v) => !v)} aria-expanded={foldersShown}
      aria-controls="mail-folder-drawer" aria-label={t('list_folders')} title={t('list_folders')}
      className="inline-flex items-center justify-center w-8 h-8 -ml-1.5 rounded text-accent-fg hover:bg-surface-2 shrink-0">
      <PanelLeft size={16} aria-hidden="true" />
    </button>
  );
  // single pane: the reader keeps a slim back row above its card (the list has the back button in its header)
  const narrowBar = showBackButton && pane === 'reader' ? (
    <div className={`shrink-0 flex items-center gap-2 px-3 py-1 max-md:border-b ${PANE_CARD_CLASS} coremail-no-print`}>
      {backButton}
    </div>
  ) : null;

  // Choosing a folder (also the one already open) leads on to its message list
  const pickProps = {
    onClickCapture: (e: React.MouseEvent) => {
      const target = e.target as Element;
      // the expand arrow of a folder only opens its subfolders
      if (target.closest('[role="treeitem"]') && !target.closest('[data-folder-toggle]')) setFoldersShown(false);
    },
    onKeyDownCapture: (e: React.KeyboardEvent) => {
      const onItem = (e.target as Element).getAttribute('role') === 'treeitem';
      if (onItem && (e.key === 'Enter' || e.key === ' ')) setFoldersShown(false);
    },
  };

  const narrowBody = (
    <>
      {pane === 'folders' && <div {...pickProps} className={`flex-1 min-w-0 h-full ${FOLDER_PANE_CLASS}`}>{folderTree}</div>}
      {pane === 'list' && selectedFolderId && mode === 'single' && listCard(selectedFolderId, 'flex-1 min-w-0 h-full', undefined, showBackButton ? backButton : undefined)}
      {pane === 'reader' && mode === 'single' && <div ref={narrowReaderRef} role="region" aria-label="Nachricht" tabIndex={-1} className="flex flex-1 min-w-0 min-h-0 outline-none">{readerPanel}</div>}
      {pane === 'compose' && mode === 'single' && composePanel}
      {mode === 'two' && selectedFolderId && (
        <>
          {listCard(selectedFolderId, 'h-full shrink-0', { width: Math.min(listW, DEFAULT_LIST_W) }, drawerButton)}
          {(panes.includes('reader') || panes.includes('compose')) && <div className="w-2 shrink-0" aria-hidden="true" />}
          {panes.includes('reader') && readerPanel}
          {panes.includes('compose') && composePanel}
        </>
      )}
      {mode === 'two' && !selectedFolderId && (panes.includes('compose')
        ? composePanel
        : (
          <div className={`flex-1 flex flex-col ${PANE_CARD_CLASS}`}>
            <div className="p-2">{drawerButton}</div>
            <div className="flex-1 flex items-center justify-center text-fg-subtle text-sm">Ordner auswählen</div>
          </div>
        ))}
      {mode === 'two' && foldersShown && (
        <>
          <div className="absolute inset-0 z-20 bg-scrim/40" onClick={() => setFoldersShown(false)} aria-hidden="true" />
          <div id="mail-folder-drawer" {...pickProps} className="absolute inset-y-0 left-0 z-30 w-72 max-w-[85%] shadow-xl bg-surface rounded-r-xl overflow-hidden"
            onKeyDown={(e) => { if (e.key === 'Escape') setFoldersShown(false); }}>
            {folderTree}
          </div>
        </>
      )}
    </>
  );

  return (
    <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd} onDragCancel={() => setActiveDrag(null)}>
      {/* 10.7: no ribbon, no header row — three cards: folders | list | content (read / compose) */}
      <PageShell title="Mail" header={false} bodyCard={false}>
        <div className={MAIL_VIEW_COLUMN_CLASS}>
        {narrowBar}
        <div className={MAIL_VIEW_ROOT_CLASS}>
          {mode !== 'three' ? narrowBody : <>

          {/* ── Folder card ("Neue E-Mail", favourites, folders, shared mailboxes, quota) ── */}
          <div style={{ width: folderW, flexShrink: 0 }} className={`h-full ${FOLDER_PANE_CLASS}`}>
            {folderTree}
          </div>

          <ResizeHandle width={folderW} onResize={resizeFolder} />

          {/* ── List + content cards (a draft without reading pane / folder: the whole area) ── */}
          {composePanel && (readingPane === 'off' || !selectedFolderId) ? composePanel : selectedFolderId ? (
            readingPane === 'bottom' ? (
              /* Reading pane at the bottom: list on top, reader below, 8 px apart */
              <div className="flex flex-col flex-1 min-w-0 gap-2">
                {listCard(selectedFolderId, 'shrink-0', { width: '100%', height: '50%' })}
                {readerPanel}
              </div>
            ) : (
              /* Reading pane on the right (default) or off */
              <>
                {listCard(selectedFolderId, `h-full shrink-0 ${readingPane === 'off' ? 'flex-1 min-w-0' : ''}`,
                  readingPane === 'off' ? undefined : { width: listW })}
                {readingPane !== 'off' && (
                  <>
                    <ResizeHandle width={listW} onResize={resizeList} />
                    {readerPanel}
                  </>
                )}
              </>
            )
          ) : (
            <div className={`flex-1 flex items-center justify-center text-fg-subtle text-sm ${PANE_CARD_CLASS}`}>
              Ordner auswählen
            </div>
          )}
          </>}
        </div>
        </div>
      </PageShell>
      {templates.element}

      <DragOverlay modifiers={[snapToPointer]} dropAnimation={{ duration: 180, easing: 'ease-out' }}>
        {activeDrag ? (
          <div className="bg-surface border-2 border-accent-fg shadow-2xl rounded-md px-3 py-2 flex items-center gap-2 text-sm font-medium text-fg cursor-grabbing">
            {activeDrag.kind === 'message'
              ? <MailIcon size={14} className="text-accent-fg" />
              : <FolderIcon size={14} className="text-accent-fg" />}
            <span>{activeDrag.label}</span>
            {activeDrag.kind === 'message' && (activeDrag.count ?? 0) > 1 && (
              <span className="ml-1 bg-accent text-white text-xs px-1.5 py-0.5 rounded-full">{activeDrag.count}</span>
            )}
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
