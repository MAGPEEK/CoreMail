import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueries, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { useDraggable } from '@dnd-kit/core';
import toast from 'react-hot-toast';
import {
  Paperclip, Pin, Archive, Trash2, Mail, MailOpen, Flag, FlagOff,
  Forward, Reply, ReplyAll, AlertOctagon, Clock, FolderInput, ShieldOff, Download, Code, Tag,
  Search, X, ListFilter, Settings, ShieldAlert, CalendarClock, CheckCircle2, ChevronDown,
  RefreshCw, SlidersHorizontal, ArrowUp, ArrowDown, ChevronRight,
} from 'lucide-react';
import { CommandBar, type CommandItem } from './CommandBar.js';
import { SelectionBar } from './MailCommands.js';
import { SearchOperatorsHelp } from './SearchOperatorsHelp.js';
import { insertSearchToken } from '../lib/searchInput.js';
import { GLOBAL_SEARCH_INPUT_ID, takeSearchFocusRequest } from '../hooks/useGlobalShortcuts.js';
import { SORT_FIELD_LABEL, VIEW_MENU, listHeading, statusCount, toggledSortDir, type ViewMenuId } from '../lib/mailList.js';
import { SYSTEM_LABEL_KEY } from './FolderItem.js';
import type { SortDir, SortField } from '../lib/preferences.js';
import type { Density, ReadingPane } from '../store/ui.js';
import { RuleEditorModal } from './RuleEditorModal.js';
import type { RulePreset } from '../api/rule-types.js';
import { api, downloadFile, fetchText } from '../api/client.js';
import type { Message, MessagesResponse, MessageSummary, MessageFilter, Folder, Category, ConversationsResponse, ConversationSummary, ThreadMessage } from '../api/types.js';
import { useUiStore, useUiPrefs } from '../store/ui.js';
import { nextPageOffset, flattenPages, pageQuery } from '../lib/paging.js';
import { toastError } from '../lib/errors.js';
import { Modal } from './Modal.js';
import { ContextMenu, type ContextMenuItem } from './ContextMenu.js';
import { Avatar } from './Avatar.js';
import { ContactHoverCard } from './ContactHoverCard.js';
import { AnimatedCounter } from './AnimatedCounter.js';
import { MessageListSkeleton, EmptyInbox, EmptySearch, EmptyFilter } from './Skeleton.js';
import { MoveToFolderDialog } from './MoveToFolderDialog.js';
import { SearchChips } from './SearchOperatorsHelp.js';
import { useMailActions } from '../hooks/useMailActions.js';
import { useShortcutHandlers, useAriaKeys } from '../hooks/useShortcuts.js';
import type { MessageLocation } from '../lib/undo-stack.js';
import { useActiveMailbox } from '../hooks/useActiveMailbox.js';
import { useWebmailFeatures } from '../hooks/useWebmailFeatures.js';
import { READ_ONLY_HINT } from '../lib/mailboxContext.js';
import { canOpenMessageWindow } from '../lib/messageWindow.js';
import { openMessageWindow } from '../hooks/useMessageWindow.js';

import { fmt, useT } from '../i18n/useT.js';
import { DATE_GROUP_LABEL_KEYS, dateGroupsApply, groupByDate, type DateGroupId } from '../lib/dateGroups.js';
import { usePreferences, useRegional } from '../store/preferences.js';
import { formatDate, formatDateTime, formatListDate } from '../lib/regionalFormat.js';
import { QueryState } from './QueryState.js';
import { followUpStatusOf } from '../lib/followUp.js';
import { useFollowUp } from '../hooks/useFollowUp.js';
import { conversationKey, sortParams } from '../lib/conversationOrder.js';
import { cardStack, listCommandTargets, participantsLabel, showCount, singleMessageFolder, threadActionBody, threadIdsInFolder, toConversationPage, type ConversationPage, type ThreadCommand } from '../lib/conversationView.js';
import { listNeighbour, neighbourOf } from '../lib/openAfterRemoval.js';
import { threadQuery, useThread } from '../hooks/useThread.js';
import { useOwnEmail } from '../hooks/useOwnEmail.js';
import { listTarget, tabStopIndex } from '../lib/rovingFocus.js';
import { usePhotoForAddress } from '../hooks/useUserPhoto.js';
import { useSearchCombobox } from '../hooks/useSearchSuggest.js';
import { SearchSuggestList } from './SearchSuggestList.js';
import { ThreadSender } from './ThreadSender.js';

/** DOM id of the suggestion listbox of the list's search field (10.2). */
const LIST_SEARCH_SUGGESTIONS_ID = 'msglist-search-suggestions';

interface Props {
  folderId: string;
  /** 10.7: control at the start of the header row (the folder drawer button in the two-column layout). */
  leading?: ReactNode;
}

const READING_PANE: { value: ReadingPane; labelKey: 'mail_view_pane_right' | 'mail_view_pane_bottom' | 'mail_view_pane_off' }[] = [
  { value: 'right', labelKey: 'mail_view_pane_right' },
  { value: 'bottom', labelKey: 'mail_view_pane_bottom' },
  { value: 'off', labelKey: 'mail_view_pane_off' },
];
const DENSITY: { value: Density; labelKey: 'mail_view_density_compact' | 'mail_view_density_normal' | 'mail_view_density_comfortable' }[] = [
  { value: 'compact', labelKey: 'mail_view_density_compact' },
  { value: 'normal', labelKey: 'mail_view_density_normal' },
  { value: 'comfortable', labelKey: 'mail_view_density_comfortable' },
];
const SORT_FIELDS: readonly SortField[] = ['date', 'from', 'subject', 'size'];
const SORT_DIRS: { value: SortDir; labelKey: 'view_sort_desc' | 'view_sort_asc' }[] = [
  { value: 'desc', labelKey: 'view_sort_desc' },
  { value: 'asc', labelKey: 'view_sort_asc' },
];

/** DOM id of a date group header row (10.1). */
const groupRowId = (key: string) => `grp-row-${key}`;

/** List date in the user's regional settings (today: time, yesterday: "Gestern"). */
function ListDate({ iso }: { iso: string }) {
  const regional = useRegional();
  const t = useT();
  return <>{formatListDate(new Date(iso), new Date(), regional, t('search_suggest_yesterday'))}</>;
}

interface MenuState { x: number; y: number; items: ContextMenuItem[] }
/** A command target; 10.10: `single` = the open message itself, not its conversation row. */
type Target = MessageLocation & { single?: boolean };

function MessageRow({
  msg,
  selected,
  checked,
  onClick,
  onDoubleClick,
  onToggleCheck,
  onContextMenu,
  onQuickAction,
  density,
  folders,
  readOnly = false,
  tabStop,
  rowIndex,
  conversation,
  senderLabel,
  expanded = false,
  onToggleExpand,
}: {
  msg: MessageSummary;
  /** 10.10: conversation view — the row stands for this thread (msg = its newest message here) */
  conversation?: ConversationSummary | undefined;
  /** 10.10: sender column of a conversation row (participants, own address as "Ich") */
  senderLabel?: string | undefined;
  expanded?: boolean;
  onToggleExpand?: () => void;
  /** 1-based position in the grid (the list loads page by page) */
  rowIndex: number;
  selected: boolean;
  checked: boolean;
  onClick: (e: React.MouseEvent) => void;
  /** 10.20: double-click opens the mail in its own window */
  onDoubleClick: (e: React.MouseEvent) => void;
  onToggleCheck: (e: React.MouseEvent) => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onQuickAction: (action: 'archive' | 'delete' | 'read' | 'flag') => void;
  density: 'compact' | 'normal' | 'comfortable';
  folders: Folder[];
  /** 9.3: read-only foreign mailbox — no drag, write quick actions disabled */
  readOnly?: boolean;
  /** Roving tabindex: only one row (and its buttons) is in the tab order */
  tabStop: boolean;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `msg:${msg.id}`,
    // 10.10: a collapsed conversation row with several messages here moves the whole thread (MailPage)
    data: { kind: 'message', messageId: msg.id, folderId: msg.id /* fallback */, ...(conversation && conversation.count > 1 && !expanded ? { threadId: conversation.threadId } : {}) },
    disabled: readOnly,
  });
  const roTitle = (t: string) => (readOnly ? READ_ONLY_HINT : t);

  const avatarRef = useRef<HTMLDivElement>(null);
  const [showCard, setShowCard] = useState(false);
  const senderPhoto = usePhotoForAddress(msg.fromAddr);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ariaKeys = useAriaKeys();

  // 10.10: a conversation row is bold / flagged / has a clip when any of its messages here does
  const isUnread = conversation ? conversation.unread > 0 : !msg.flags.includes('\\Seen');
  // 9.4: follow-up flag — flagged (with due date in the tooltip) or completed
  const t = useT();
  const regional = useRegional();
  const followUp = conversation && conversation.count > 1 ? (conversation.flagged ? 'flagged' : 'none') : followUpStatusOf(msg);
  const isFlagged = followUp === 'flagged';
  const flagTitle = followUp === 'complete' ? t('flag_completed')
    : isFlagged && msg.flagDueAt ? t('flag_due_on').replace('{date}', formatDate(new Date(msg.flagDueAt), regional))
      : isFlagged ? t('flag_flagged') : t('mail_cmd_flag');
  const isReplied = msg.flags.includes('\\Answered');
  const hasAttachments = conversation ? conversation.hasAttachments : msg.attachments.length > 0;
  const threaded = !!conversation && showCount(conversation.totalCount);
  const isPinned = !!msg.pinnedAt;
  const isSnoozed = msg.snoozeUntil && new Date(msg.snoozeUntil) > new Date();
  // v3.18.6: Spam indicator — rspamd score ≥ 3.0 (junk threshold)
  const spamScore = (msg.spamScore ?? null);
  const isSpam = spamScore !== null && spamScore >= 3.0;
  const isHighRiskSpam = spamScore !== null && spamScore >= 6.0;
  // v3.18.7: Scheduled send ("Will be sent on…")
  const isScheduledPending = msg.scheduledStatus === 'PENDING' && !!msg.scheduledAt;

  const py = density === 'compact' ? 'py-1.5' : density === 'comfortable' ? 'py-3.5' : 'py-2.5';

  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      id={`msg-row-${msg.id}`}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onKeyDown={(e) => {
        // Enter opens the row like a click (shortcut manager leaves it alone)
        if (e.key === 'Enter' && e.target === e.currentTarget) {
          e.preventDefault(); // the global "open" shortcut would act on the previously selected row
          onClick(e as unknown as React.MouseEvent);
        }
      }}
      onContextMenu={onContextMenu}
      aria-selected={selected || checked}
      aria-rowindex={rowIndex}
      className={`w-full text-left px-3 ${py} border-b border-line transition-all duration-150 relative group cursor-pointer ${
        selected
          ? 'bg-accent/10 shadow-sm'
          : checked
            ? 'bg-accent/5'
            : 'hover:bg-surface-2 active:bg-surface-3 hover:shadow-sm'
      } ${isDragging ? 'opacity-30' : ''}`}
      // the three undefined props drop the button semantics dnd-kit's `attributes` add
      role="row"
      aria-roledescription={undefined}
      aria-pressed={undefined}
      aria-disabled={undefined}
      tabIndex={tabStop ? 0 : -1}
    >
      {/* 10.1: unread = 3 px accent bar on the left (plus accent subject / time) */}
      {isUnread && <span aria-hidden="true" className="absolute left-0 top-1 bottom-1 w-[3px] rounded-r-full bg-accent" />}
      <div role="gridcell" className="flex items-center gap-2.5">
        {/* 10.10: conversation — chevron (toggles only) and the message count */}
        {conversation && threaded && (
          <span className="flex items-center gap-0.5 shrink-0 -ml-1">
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onToggleExpand?.(); }}
              tabIndex={tabStop ? 0 : -1}
              aria-expanded={expanded}
              aria-label={t(expanded ? 'conv_collapse' : 'conv_expand')}
              title={t(expanded ? 'conv_collapse' : 'conv_expand')}
              className="w-6 h-6 flex items-center justify-center rounded text-fg-subtle hover:text-fg hover:bg-surface-2"
            >
              <ChevronRight size={16} aria-hidden="true" className={`transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`} />
            </button>
            <span className={`text-xs ${isUnread ? 'font-semibold text-fg' : 'text-fg-subtle'}`} title={fmt(t('conv_count'), { count: conversation.totalCount })}>
              ({conversation.totalCount})
            </span>
          </span>
        )}
        {/* Checkbox (24 px target around the 16 px box) */}
        <button
          onClick={onToggleCheck}
          tabIndex={tabStop ? 0 : -1}
          className="w-6 h-6 -mx-1 flex items-center justify-center shrink-0 group/check"
          aria-label={t('mlx_select')}
          aria-pressed={checked}
        >
          <span
            aria-hidden="true"
            className={`w-4 h-4 rounded-sm border flex items-center justify-center transition-colors duration-150 ${
              checked
                ? 'bg-accent border-accent-fg text-white'
                : 'border-line-strong opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 group-has-[:focus-visible]:opacity-100 group-hover/check:border-accent-fg'
            }`}
          >
            {checked && <span className="text-xs leading-none">✓</span>}
          </span>
        </button>

        {/* Flag icon (always visible; clickable; 24 px target) */}
        <button
          onClick={(e) => { e.stopPropagation(); onQuickAction('flag'); }}
          disabled={readOnly}
          tabIndex={tabStop ? 0 : -1}
          title={roTitle(flagTitle)}
          className="shrink-0 p-1 -m-1 transition-transform duration-150 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
          aria-label={flagTitle}
        >
          {followUp === 'complete'
            ? <CheckCircle2 size={16} className="text-success-fg" />
            : isFlagged
              ? <Flag size={16} className="fill-danger-fg text-danger-fg" />
              : <Flag size={16} className="text-fg-subtle hover:text-danger-fg transition-colors" />}
        </button>

        {/* Avatar with hash-based color */}
        <div
          ref={avatarRef}
          onMouseEnter={() => { if (hoverTimer.current) clearTimeout(hoverTimer.current); hoverTimer.current = setTimeout(() => setShowCard(true), 350); }}
          onMouseLeave={() => { if (hoverTimer.current) clearTimeout(hoverTimer.current); hoverTimer.current = setTimeout(() => setShowCard(false), 200); }}
          onClick={(e) => e.stopPropagation()}
          className="shrink-0 cursor-default"
        >
          <Avatar seed={msg.fromAddr} name={msg.fromName} photoUrl={senderPhoto} size="sm" />
        </div>
        {showCard && (
          <ContactHoverCard email={msg.fromAddr} name={msg.fromName} anchorRef={avatarRef} onClose={() => setShowCard(false)} />
        )}

        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className={`text-base truncate flex items-center gap-1 ${isUnread ? 'font-semibold text-fg' : 'text-fg-muted'}`}>
              {isUnread && <span className="sr-only">{t('mail_cmd_unread')}: </span>}
              {isPinned && <span role="img" aria-label={t('mlx_pinned')} title={t('mlx_pinned')} className="shrink-0"><Pin size={13} className="text-accent-fg" /></span>}
              <span className="truncate" title={senderLabel ?? msg.fromAddr}>{senderLabel ?? msg.fromAddr}</span>
            </span>
            <div className="flex items-center gap-1 shrink-0">
              {isReplied && <span role="img" aria-label={t('mlx_replied')} title={t('mlx_replied')}><Reply size={14} className="text-info-fg" /></span>}
              {isSpam && (
                <span role="img" aria-label={fmt(t('mlx_spam_detected'), { score: spamScore?.toFixed(2) ?? '' })} title={fmt(t('mlx_spam_detected'), { score: spamScore?.toFixed(2) ?? '' })}>
                  <ShieldAlert size={14} className={isHighRiskSpam ? 'text-danger-fg' : 'text-warning-fg'} />
                </span>
              )}
              {isScheduledPending && (
                <span role="img" aria-label={fmt(t('mlx_scheduled_at'), { date: msg.scheduledAt ? formatDateTime(new Date(msg.scheduledAt), regional) : '' })} title={fmt(t('mlx_scheduled_at'), { date: msg.scheduledAt ? formatDateTime(new Date(msg.scheduledAt), regional) : '' })}>
                  <CalendarClock size={14} className="text-info-fg" />
                </span>
              )}
              {hasAttachments && <span role="img" aria-label={t('mlx_has_attachment')} title={t('mlx_has_attachment')}><Paperclip size={14} className="text-fg-subtle" /></span>}
              {isSnoozed && <span role="img" aria-label={t('mlx_snoozed')} title={t('mlx_snoozed')}><Clock size={14} className="text-warning-fg" /></span>}
              <span className={`text-sm transition-opacity duration-150 group-hover:opacity-0 ${isUnread ? 'text-accent-fg font-medium' : 'text-fg-subtle'}`}><ListDate iso={msg.date} /></span>
            </div>
          </div>
          <p className={`text-[0.9375rem] truncate mt-0.5 transition-colors duration-150 ${
            isUnread ? 'font-medium text-accent-fg' : 'text-fg-muted'
          } group-hover:text-accent-fg group-hover:underline group-hover:underline-offset-2`} title={msg.subject || t('conv_no_subject')}>
            {msg.subject || t('conv_no_subject')}
          </p>
          {/* 10.7: third line — a one-line preview when the list API delivers one */}
          {msg.preview && <p className="text-sm text-fg-subtle truncate mt-0.5" title={msg.preview}>{msg.preview}</p>}
          {msg.categories && msg.categories.length > 0 && (
            <div className="flex flex-wrap gap-1 mt-1">
              {msg.categories.map((c) => (
                <span
                  key={c.id}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium text-fg"
                  style={{ backgroundColor: `${c.color}22`, border: `1px solid ${c.color}55` }}
                >
                  <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: c.color }} />
                  {c.name}
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Hover quick actions (Gmail style) — fade-in with slight slide */}
        <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-0.5 bg-surface border border-line rounded shadow-md opacity-0 translate-x-1 group-hover:opacity-100 group-hover:translate-x-0 group-focus-visible:opacity-100 group-focus-visible:translate-x-0 group-has-[:focus-visible]:opacity-100 group-has-[:focus-visible]:translate-x-0 transition-all duration-150 pointer-events-none group-hover:pointer-events-auto group-focus-visible:pointer-events-auto group-has-[:focus-visible]:pointer-events-auto">
          <button aria-label={t('mail_cmd_archive')}
            tabIndex={tabStop ? 0 : -1}
            aria-keyshortcuts={ariaKeys('mail.archive')}
            onClick={(e) => { e.stopPropagation(); onQuickAction('archive'); }}
            disabled={readOnly}
            className="p-1.5 hover:bg-surface-2 text-fg-muted transition-colors active:scale-90 disabled:opacity-50 disabled:cursor-not-allowed"
            title={roTitle(t('mail_cmd_archive'))}
          >
            <Archive size={15} />
          </button>
          <button aria-label={t('mail_cmd_delete')}
            tabIndex={tabStop ? 0 : -1}
            aria-keyshortcuts={ariaKeys('mail.delete')}
            onClick={(e) => { e.stopPropagation(); onQuickAction('delete'); }}
            disabled={readOnly}
            className="p-1.5 hover:bg-danger-bg text-fg-muted hover:text-danger-fg transition-colors active:scale-90 disabled:opacity-50 disabled:cursor-not-allowed"
            title={roTitle(t('mail_cmd_delete'))}
          >
            <Trash2 size={15} />
          </button>
          <button aria-label={isUnread ? t('mail_cmd_mark_read') : t('mail_cmd_mark_unread')}
            tabIndex={tabStop ? 0 : -1}
            onClick={(e) => { e.stopPropagation(); onQuickAction('read'); }}
            disabled={readOnly}
            className="p-1.5 hover:bg-surface-2 text-fg-muted transition-colors active:scale-90 disabled:opacity-50 disabled:cursor-not-allowed"
            title={roTitle(isUnread ? t('mail_cmd_mark_read') : t('mail_cmd_mark_unread'))}
          >
            {isUnread ? <MailOpen size={15} /> : <Mail size={15} />}
          </button>
        </div>
      </div>
      {/* Hint: folders prop intentionally unused here — used in context menu via parent */}
      <span className="hidden">{folders.length}</span>
    </div>
  );
}

/**
 * 10.10: the messages of an expanded conversation row, newest first — sender,
 * snippet, date and (other folders) the folder name; a click opens the message.
 */
function ThreadSubRows({ threadId, folderId, folders, own, selectedId, onOpen, firstRowIndex, readOnly }: {
  threadId: string;
  /** aria-rowindex of the first sub-row (the grid counts them like message rows) */
  firstRowIndex: number;
  folderId: string;
  folders: Folder[];
  own: string[];
  selectedId: string | null;
  onOpen: (id: string) => void;
  readOnly: boolean;
}) {
  const t = useT();
  const { data, isLoading, isError } = useThread(threadId);
  const status = isLoading ? t('conv_loading') : isError ? t('conv_load_error') : null;
  if (status) return <div role="row" className="pl-14 pr-3 py-1.5 border-b border-line text-xs text-fg-subtle"><span role="gridcell">{status}</span></div>;
  return (
    <div role="rowgroup" aria-label={t('conv_messages')}>
      {cardStack(data ?? [], 'newestFirst').map((m, i) => (
        <ThreadSubRow key={m.id} m={m} rowIndex={firstRowIndex + i} folderId={folderId} folders={folders} own={own}
          selected={m.id === selectedId} onOpen={() => onOpen(m.id)} readOnly={readOnly} />
      ))}
    </div>
  );
}

/** One message of an expanded conversation; dragged, it moves that message alone. */
function ThreadSubRow({ m, rowIndex, folderId, folders, own, selected, onOpen, readOnly }: {
  m: ThreadMessage;
  rowIndex: number;
  folderId: string;
  folders: Folder[];
  own: string[];
  selected: boolean;
  onOpen: () => void;
  readOnly: boolean;
}) {
  const t = useT();
  // no threadId in the data: MailPage moves exactly this message
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `sub:${m.id}`, data: { kind: 'message', messageId: m.id }, disabled: readOnly,
  });
  const unread = !m.flags.includes('\\Seen');
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      id={`sub-row-${m.id}`}
      role="row"
      aria-roledescription={undefined}
      aria-pressed={undefined}
      aria-disabled={undefined}
      aria-rowindex={rowIndex}
      tabIndex={-1}
      aria-selected={selected}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) { e.preventDefault(); onOpen(); } }}
      className={`pl-14 pr-3 py-1 border-b border-line text-xs cursor-pointer transition-colors duration-150 ${
        selected ? 'bg-accent/10' : 'hover:bg-surface-2'} ${isDragging ? 'opacity-30' : ''}`}
    >
      <div role="gridcell" className="flex items-center gap-2 min-w-0">
        <ThreadSender m={m} own={own} className={`w-28 shrink-0 ${unread ? 'font-semibold text-fg' : 'text-fg-muted'}`} />
        <span className="flex-1 min-w-0 truncate text-fg-subtle">
          {m.preview || m.subject || t('conv_no_subject')}
          {m.folderId !== folderId && <span className="ml-1.5 text-fg-subtle">({folders.find((f) => f.id === m.folderId)?.displayName ?? m.folderName})</span>}
        </span>
        <span className="shrink-0 text-fg-subtle"><ListDate iso={m.date} /></span>
      </div>
    </div>
  );
}

function FilterTab({ value, label, active, onSelect }: {
  value: MessageFilter;
  label: string;
  active: boolean;
  onSelect: (v: MessageFilter) => void;
}) {
  return (
    <button
      onClick={() => onSelect(value)}
      aria-pressed={active}
      className={`px-3 py-1 text-xs rounded-full transition-colors ${
        active
          ? 'bg-accent text-white'
          : 'text-fg-muted hover:bg-surface-2'
      }`}
    >
      {label}
    </button>
  );
}

/** Debounces a value (search input → server query). */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function MessageList({ folderId, leading }: Props) {
  const qc = useQueryClient();
  const { selectedMessageId, setSelectedMessage, selectedIds, toggleSelection, selectAll, clearSelection, filter, setFilter, openCompose } = useUiStore();
  const { density, readingPane, setReadingPane, setDensity, setGroupByConversation } = useUiPrefs();
  const t = useT();
  const { runWithUndo, deletePermanently, setState, threadAction, markFolderRead, locateIds } = useMailActions();
  const updatePrefs = usePreferences((s) => s.update);
  const followUp = useFollowUp();
  // 9.3: own, shared or delegated mailbox — same API shapes, different base
  const mailbox = useActiveMailbox();
  const { base, readOnly, foreign } = mailbox;
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [moveTargets, setMoveTargets] = useState<MessageLocation[] | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchText, setSearchText] = useState('');
  const [searchScope, setSearchScope] = useState<'folder' | 'all'>('folder');
  // 10.2: suggestions from the whole mailbox (server), recent searches when empty
  const combo = useSearchCombobox({
    text: searchText,
    listId: LIST_SEARCH_SUGGESTIONS_ID,
    // a picked person searches the whole mailbox — the scope switch shows "Alle"
    onSearch: (term, scope) => { if (scope) setSearchScope(scope); setSearchText(term); },
    onOpenedMessage: () => setSearchText(''),
  });
  const [rawModal, setRawModal] = useState<{ text: string; subject: string; msgId: string } | null>(null);
  const [ruleEditor, setRuleEditor] = useState<{ open: boolean; preset?: RulePreset }>({ open: false });
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  // 10.7: `/` pressed on another page opened the mail view — focus the search now
  useEffect(() => {
    if (takeSearchFocusRequest()) searchInputRef.current?.focus();
  }, []);

  // A deep link /mail?q=… (bookmarks, other pages) runs a mailbox-wide search ("Alle")
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const urlQuery = searchParams.get('q');
  useEffect(() => {
    if (urlQuery === null) return;
    setSearchText(urlQuery);
    setSearchScope('all');
    const next = new URLSearchParams(searchParams);
    next.delete('q');
    setSearchParams(next, { replace: true });
  }, [urlQuery, searchParams, setSearchParams]);

  const debouncedSearch = useDebounced(searchText.trim(), 300);
  const searching = debouncedSearch.length >= 2;

  // Folder listing — paged via ?limit=&offset= (infinite scroll)
  // 9.4: sort order from Settings → Ansicht (server-side, so paging stays correct)
  const { sortBy, sortDir, groupByConversation } = usePreferences((s) => s.prefs.view);
  // 10.10: "group by conversation" lists the server's threads (one row each, rows = their newest message)
  const listQuery = useInfiniteQuery({
    queryKey: ['messages', folderId, groupByConversation ? 'conversations' : 'flat', sortBy, sortDir],
    queryFn: ({ pageParam }): Promise<MessagesResponse & Partial<ConversationPage>> => {
      const url = `${base}/folders/${folderId}/messages?${pageQuery(pageParam)}&${sortParams(sortBy, sortDir)}`;
      return groupByConversation
        ? api.get<ConversationsResponse>(`${url}&view=conversations`).then(toConversationPage)
        : api.get<MessagesResponse>(url);
    },
    initialPageParam: 0,
    getNextPageParam: nextPageOffset,
    enabled: !!folderId,
  });

  // Server search — scope "folder" passes folderId, scope "all" searches the whole mailbox.
  // Results are shown as returned by the server (no client-side re-filtering).
  const searchQuery = useInfiniteQuery({
    queryKey: ['messages', 'search', mailbox.key, searchScope, searchScope === 'folder' ? folderId : null, debouncedSearch],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ q: debouncedSearch });
      if (searchScope === 'folder') params.set('folderId', folderId);
      return api.get<MessagesResponse>(`${base}/search?${params.toString()}&${pageQuery(pageParam)}`);
    },
    initialPageParam: 0,
    getNextPageParam: nextPageOffset,
    enabled: searching && (searchScope === 'all' || !!folderId),
    staleTime: 10_000,
  });

  const activeQuery = searching ? searchQuery : listQuery;
  const isLoading = activeQuery.isLoading;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = activeQuery;
  const totalCount = activeQuery.data?.pages[0]?.total ?? 0;

  const { data: folders = [] } = useQuery({
    queryKey: mailbox.foldersKey,
    queryFn: () => api.get<Folder[]>(`${base}/folders`),
  });

  // Categories are personal — only offered in the own mailbox
  const { features } = useWebmailFeatures();
  const { data: categories = [] } = useQuery({
    queryKey: ['categories'],
    queryFn: () => api.get<Category[]>('/categories'),
    enabled: !foreign && features.categories,
  });

  const currentFolder = folders.find((f) => f.id === folderId);
  const isJunkFolder = currentFolder?.name === 'Junk';

  const listMessages = useMemo(() => flattenPages(listQuery.data?.pages), [listQuery.data]);
  const searchMessages = useMemo(() => flattenPages(searchQuery.data?.pages), [searchQuery.data]);

  // 10.10: conversation rows by the id of their newest message (search, Trash and Junk stay flat)
  const flatRows = searching || singleMessageFolder(currentFolder);
  const convById = useMemo(() => {
    const map = new Map<string, ConversationSummary>();
    if (flatRows) return map;
    for (const page of listQuery.data?.pages ?? []) for (const c of page.conversations ?? []) map.set(c.latest.id, c);
    return map;
  }, [flatRows, listQuery.data]);
  /** The conversation of a row that holds more than one message in this folder — actions there act on the whole thread. */
  const threadRow = (id: string): ConversationSummary | undefined => {
    const c = convById.get(id);
    return c && c.count > 1 ? c : undefined;
  };
  const isUnreadRow = (m: MessageSummary) => { const c = convById.get(m.id); return c ? c.unread > 0 : !m.flags.includes('\\Seen'); };
  const isFlaggedRow = (m: MessageSummary) => { const c = threadRow(m.id); return c ? c.flagged : m.flags.includes('\\Flagged'); };

  // Quick filter tabs (unread/flagged/attachments) apply to the loaded rows
  const displayMessages = useMemo(() => {
    const list = searching ? searchMessages : listMessages;
    const conv = (m: MessageSummary) => (searching ? undefined : convById.get(m.id));
    if (filter === 'unread')       return list.filter((m) => { const c = conv(m); return c ? c.unread > 0 : !m.flags.includes('\\Seen'); });
    if (filter === 'flagged')      return list.filter((m) => conv(m)?.flagged ?? m.flags.includes('\\Flagged'));
    if (filter === 'attachments')  return list.filter((m) => conv(m)?.hasAttachments ?? m.attachments.length > 0);
    return list;
  }, [searching, searchMessages, listMessages, filter, convById]);

  // 10.10: expanded conversation rows; "Ich" = the own address and the shared / delegated mailbox shown
  const [expandedThreads, setExpandedThreads] = useState<ReadonlySet<string>>(new Set());
  const toggleThread = (threadId: string, open?: boolean) => setExpandedThreads((cur) => {
    const next = new Set(cur);
    if (open ?? !next.has(threadId)) next.add(threadId); else next.delete(threadId);
    return next;
  });
  const ownEmail = useOwnEmail();
  const ownAddrs = useMemo(() => [ownEmail, mailbox.entry?.email ?? ''], [ownEmail, mailbox.entry?.email]);
  const meLabel = t('conv_me');
  const { selectedThreadId, openThread } = useUiStore();
  /** Opens a row: a conversation with more than one message (any folder) in the conversation pane, else the message. */
  const openRow = (id: string | null) => {
    const c = id ? convById.get(id) : undefined;
    if (id && c && showCount(c.totalCount)) openThread(id, c.threadId);
    else setSelectedMessage(id);
  };

  // Infinite scroll: load the next page when the sentinel at the end becomes visible
  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel || !hasNextPage) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
    }, { root, rootMargin: '200px' });
    io.observe(sentinel);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, displayMessages.length]);

  // 10.1: date groups (Heute, Gestern, Diese Woche, …) — folder lists in date order only;
  // collapsed groups per folder for this session, their rows leave the grid
  const regional = useRegional();
  const weekStart = usePreferences((s) => s.prefs.calendar.weekStart);
  const groupsOn = !searching && dateGroupsApply(sortBy, groupByConversation);
  const folderKey = `${mailbox.key}:${folderId}`;
  const collapsedGroups = useUiStore((s) => s.collapsedDateGroups[folderKey]);
  const toggleDateGroup = useUiStore((s) => s.toggleDateGroup);
  const runs = useMemo(
    () => (groupsOn ? groupByDate(displayMessages, new Date(), regional.timeZone, weekStart) : null),
    [groupsOn, displayMessages, regional.timeZone, weekStart],
  );
  const visibleMessages = useMemo(
    () => (runs ? runs.flatMap((r) => (collapsedGroups?.includes(r.group) ? [] : r.items)) : displayMessages),
    [runs, collapsedGroups, displayMessages],
  );
  const orderedIds = useMemo(() => visibleMessages.map((m) => m.id), [visibleMessages]);
  /** DOM ids of the grid rows in visual order (group headers + messages) — the arrow keys walk them. */
  // 10.10: an expanded conversation row is followed by its sub-rows (newest first, as ThreadSubRows renders them)
  const expandedQueries = useQueries({ queries: [...expandedThreads].map((id) => threadQuery(mailbox, id)) });
  const subRowIds = useMemo(() => {
    const map = new Map<string, string[]>();
    [...expandedThreads].forEach((id, i) => {
      const data = expandedQueries[i]?.data;
      if (data) map.set(id, cardStack(data, 'newestFirst').map((m) => `sub-row-${m.id}`));
    });
    return map;
  }, [expandedThreads, expandedQueries]);
  /** DOM ids of a message row and, when expanded, its sub-rows. */
  const rowNavIds = (id: string): string[] => {
    const c = convById.get(id);
    const subs = c && showCount(c.totalCount) && expandedThreads.has(c.threadId) ? subRowIds.get(c.threadId) ?? [] : [];
    return [`msg-row-${id}`, ...subs];
  };
  const navIds = (runs
    ? runs.flatMap((r) => [groupRowId(r.key), ...(collapsedGroups?.includes(r.group) ? [] : r.items.flatMap((m) => rowNavIds(m.id)))])
    : orderedIds.flatMap(rowNavIds));

  // Roving tabindex of the grid: the row (or group header) that last had focus, else the open one, else the first
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [focusedGroup, setFocusedGroup] = useState<string | null>(null);
  const headerTabStop = focusedGroup !== null && navIds.includes(groupRowId(focusedGroup)) ? focusedGroup : null;
  const tabStopId = headerTabStop ? undefined : orderedIds[tabStopIndex(
    orderedIds.length,
    focusedRowId ? orderedIds.indexOf(focusedRowId) : -1,
    selectedMessageId ? orderedIds.indexOf(selectedMessageId) : -1,
  )];
  const focusRow = (id: string | undefined) => {
    if (!id) return;
    setFocusedRowId(id);
    setFocusedGroup(null);
    document.getElementById(`msg-row-${id}`)?.focus();
  };
  /** Message row that holds the keyboard focus (the row itself or a button in it), if any. */
  const rowWithFocus = (): string | undefined => {
    const active = document.activeElement as HTMLElement | null;
    if (!active || !scrollRef.current?.contains(active)) return undefined;
    const id = active.closest('[role="row"]')?.id ?? '';
    return id.startsWith('msg-row-') ? id.replace('msg-row-', '') : undefined;
  };
  /** DOM id of the grid row (message row, sub-row or group header) that holds the keyboard focus, if any. */
  const focusedRowDomId = (): string | undefined => {
    const active = document.activeElement as HTMLElement | null;
    if (!active || !scrollRef.current?.contains(active)) return undefined;
    return active.closest('[role="row"]')?.id || undefined;
  };
  const handleGridFocus = (e: React.FocusEvent) => {
    const el = e.target as HTMLElement;
    if (el.getAttribute('role') !== 'row') return;
    if (el.id.startsWith('msg-row-')) { setFocusedRowId(el.id.replace('msg-row-', '')); setFocusedGroup(null); }
    else if (el.dataset.groupKey) setFocusedGroup(el.dataset.groupKey);
  };
  const handleGridKeyDown = (e: React.KeyboardEvent) => {
    const row = e.target as HTMLElement;
    if (row.getAttribute('role') !== 'row' || e.ctrlKey || e.metaKey || e.altKey) return;
    const group = row.dataset.group as DateGroupId | undefined;
    if (group) {
      const open = !collapsedGroups?.includes(group);
      // Enter / Space toggle a group header; → opens, ← closes (tree-like)
      if (e.key === 'Enter' || e.key === ' ' || (e.key === 'ArrowRight' && !open) || (e.key === 'ArrowLeft' && open)) {
        e.preventDefault();
        toggleDateGroup(folderKey, group);
        return;
      }
    }
    // 10.10: → expands, ← collapses the focused conversation row
    const conv = convById.get(row.id.replace('msg-row-', ''));
    if (conv && showCount(conv.totalCount) && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      toggleThread(conv.threadId, e.key === 'ArrowRight');
      return;
    }
    const idx = navIds.indexOf(row.id);
    const to = listTarget(e.key, idx, navIds.length);
    if (to === null || to === idx) return;
    e.preventDefault();
    const target = navIds[to]!;
    if (target.startsWith('msg-row-')) focusRow(target.replace('msg-row-', ''));
    else document.getElementById(target)?.focus();
  };

  const allChecked = orderedIds.length > 0 && orderedIds.every((id) => selectedIds.has(id));

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['messages'] });
    void qc.invalidateQueries({ queryKey: ['folders'] });
  };

  // Errors are reported by the global MutationCache handler (main.tsx)
  const bulkMutation = useMutation({
    mutationFn: (body: { ids: string[]; action: string; folderId?: string }) =>
      api.post(`${base}/messages/bulk`, body),
    onSettled: invalidate,
  });

  const patchMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api.patch(`${base}/messages/${id}`, body),
    onSettled: invalidate,
  });

  // ── Targets + undoable actions (shared with the keyboard shortcuts) ─────────
  const locate = (id: string): MessageLocation => ({
    // 10.10: a message opened from an expanded conversation may live in another folder
    id, folderId: displayMessages.find((m) => m.id === id)?.folderId ?? qc.getQueryData<Message>(['message', id])?.folderId
      ?? locateIds([id], folderId)[0]!.folderId,
  });
  /** A list row's message, or a sub-row's (expanded conversations). */
  const findMessage = (id: string): MessageSummary | undefined =>
    displayMessages.find((m) => m.id === id) ?? expandedQueries.flatMap((q) => q.data ?? []).find((m) => m.id === id);
  /** The message a keyboard command is about: the focused row (arrow keys move focus only), else the open one. */
  const anchorId = (): string | undefined => rowWithFocus() ?? selectedMessageId ?? undefined;
  /** Checked messages, else the focused row (a sub-row: that message alone), else the open one. */
  const currentTargets = (): Target[] =>
    listCommandTargets(focusedRowDomId(), [...useUiStore.getState().selectedIds], selectedMessageId, selectedThreadId)
      .map(({ id, single }) => (single ? { ...locate(id), single } : locate(id)));

  /** After the open mail leaves the list, the next one opens. */
  const selectAfterRemoval = (removed: string[]) => {
    const gone = new Set(removed);
    // Focus inside the list must not fall to <body> when its row disappears
    const focusRowId = rowWithFocus();
    if (focusRowId && gone.has(focusRowId)) {
      const neighbour = neighbourOf(orderedIds, focusRowId, gone);
      if (neighbour) focusRow(neighbour);
    }
    if (selectedMessageId && gone.has(selectedMessageId)) {
      openRow(neighbourOf(orderedIds, selectedMessageId, gone));
    }
    clearSelection();
  };
  useEffect(() => {
    listNeighbour.current = (id) => {
      const next = neighbourOf(orderedIds, id, new Set([id]));
      return () => openRow(next);
    };
    return () => { listNeighbour.current = null; };
  });

  // ── 10.10: collapsed conversation rows act on their whole thread in this folder ──
  const threadOf = (item: Target) => (item.single ? undefined : threadRow(item.id));
  /** POST /threads/:id/actions for every conversation row among the targets; true when any succeeded. */
  const runOnThreads = (cmd: ThreadCommand, threads: ConversationSummary[], target?: string | null) =>
    Promise.all(threads.map((c) => {
      const body = threadActionBody(cmd, folderId, target);
      return body ? threadAction(c.threadId, body, c.count) : Promise.resolve(false);
    })).then((r) => r.some(Boolean));
  /** Conversation rows replaced by their messages in this folder (spam / permanent delete have no thread action). */
  const expandThreads = async (items: Target[]): Promise<MessageLocation[]> => (await Promise.all(items.map(async (i) => {
    const c = threadOf(i);
    if (!c) return [i];
    const msgs = await qc.fetchQuery(threadQuery(mailbox, c.threadId));
    return threadIdsInFolder(msgs, folderId).map((id) => ({ id, folderId }));
  }))).flat();
  const archiveFolderId = folders.find((f) => f.name === 'Archive')?.id ?? null;

  const undoable = (action: 'delete' | 'archive' | 'spam' | 'move', items: Target[], target?: string) => {
    if (items.length === 0) return false;
    const threads = items.flatMap((i) => threadOf(i) ?? []);
    const plain = items.filter((i) => !threadOf(i));
    const done = threads.length === 0 ? runWithUndo(action, items, target)
      : action === 'spam' ? expandThreads(items).then((all) => runWithUndo('spam', all))
        : Promise.all([
          runOnThreads(action, threads, action === 'archive' ? archiveFolderId : target),
          plain.length ? runWithUndo(action, plain, target) : false,
        ]).then(([a, b]) => a || b);
    void done.then((ok) => { if (ok) selectAfterRemoval(items.map((i) => i.id)); });
    return true;
  };
  /** read / unread / flag / unflag — conversation rows via the thread action, the others as before. */
  const setRowState = (action: 'read' | 'unread' | 'flag' | 'unflag', items: Target[]) => {
    void runOnThreads(action, items.flatMap((i) => threadOf(i) ?? []));
    void setState(action, items.filter((i) => !threadOf(i)).map((i) => i.id));
  };

  const scrollToRow = (id: string) => {
    document.getElementById(`msg-row-${id}`)?.scrollIntoView({ block: 'nearest' });
  };
  const openAt = (id: string | undefined) => {
    if (!id) return false;
    const focusFollows = rowWithFocus() !== undefined;
    clearSelection();
    openRow(id);
    scrollToRow(id);
    if (focusFollows) focusRow(id);
    return true;
  };
  const stepConversation = (dir: 1 | -1) => {
    const cur = displayMessages.find((m) => m.id === selectedMessageId);
    if (!cur) return false;
    const key = conversationKey(cur.subject);
    const idx = orderedIds.indexOf(cur.id);
    const range = dir === 1 ? displayMessages.slice(idx + 1) : displayMessages.slice(0, idx).reverse();
    return openAt(range.find((m) => conversationKey(m.subject) === key)?.id);
  };
  const replyTo = (mode: 'reply' | 'replyAll' | 'forward') => {
    const msg = displayMessages.find((m) => m.id === selectedMessageId);
    if (!msg) return false;
    openCompose({ mode, id: msg.id, subject: msg.subject, fromAddr: msg.fromAddr, ...(mode === 'replyAll' ? { toAddrs: msg.toAddrs } : {}) });
    return true;
  };

  // Mail list shortcuts (reply/forward here are the fallback when no reader is open)
  useShortcutHandlers({
    'mail.archive': () => undoable('archive', currentTargets()),
    'mail.delete': () => undoable('delete', currentTargets()),
    'mail.spam': () => undoable('spam', currentTargets()),
    'mail.deletePermanent': () => {
      const items = currentTargets();
      if (!items.length) return false;
      void expandThreads(items).then(deletePermanently).then((done) => { if (done) selectAfterRemoval(items.map((i) => i.id)); });
      return true;
    },
    'mail.move': () => {
      const items = currentTargets();
      if (!items.length) return false;
      setMoveTargets(items);
      return true;
    },
    'mail.flag': () => {
      const items = currentTargets();
      if (!items.length) return false;
      const allFlagged = items.every((i) => { const m = findMessage(i.id); return !!m && (i.single ? m.flags.includes('\\Flagged') : isFlaggedRow(m)); });
      setRowState(allFlagged ? 'unflag' : 'flag', items);
      return true;
    },
    'mail.markRead': () => { const items = currentTargets(); setRowState('read', items); return items.length > 0; },
    'mail.markUnread': () => { const items = currentTargets(); setRowState('unread', items); return items.length > 0; },
    'mail.next': () => {
      const anchor = anchorId();
      const idx = anchor ? orderedIds.indexOf(anchor) : -1;
      return openAt(orderedIds[Math.min(idx + 1, orderedIds.length - 1)]);
    },
    'mail.prev': () => {
      const anchor = anchorId();
      const idx = anchor ? orderedIds.indexOf(anchor) : orderedIds.length;
      return openAt(orderedIds[Math.max(idx - 1, 0)]);
    },
    'mail.open': () => openAt(anchorId() ?? orderedIds[0]),
    'mail.back': () => {
      if (!selectedMessageId && selectedIds.size === 0) return false;
      const last = selectedMessageId;
      setSelectedMessage(null);
      clearSelection();
      if (last) document.getElementById(`msg-row-${last}`)?.focus();
      return true;
    },
    'mail.select': () => {
      const id = anchorId() ?? orderedIds[0];
      if (!id) return false;
      toggleSelection(id);
      return true;
    },
    'mail.nextInConversation': () => stepConversation(1),
    'mail.prevInConversation': () => stepConversation(-1),
    'mail.reply': () => replyTo('reply'),
    'mail.replyAll': () => replyTo('replyAll'),
    'mail.forward': () => replyTo('forward'),
    search: () => {
      const el = searchInputRef.current;
      if (!el) return false;
      el.focus();
      el.select();
      return true;
    },
  });

  const quickAction = (msg: MessageSummary, action: 'archive' | 'delete' | 'read' | 'flag') => {
    const isUnread = !msg.flags.includes('\\Seen');
    const isFlagged = msg.flags.includes('\\Flagged');
    const loc: MessageLocation = { id: msg.id, folderId: msg.folderId ?? folderId };
    const thread = threadRow(msg.id);

    if (thread) {
      // 10.10: the row stands for the conversation in this folder
      if (action === 'read') setRowState(isUnreadRow(msg) ? 'read' : 'unread', [loc]);
      else if (action === 'flag') setRowState(isFlaggedRow(msg) ? 'unflag' : 'flag', [loc]);
      else {
        void runOnThreads(action, [thread], archiveFolderId).then((done) => {
          if (done && msg.id === selectedMessageId) setSelectedMessage(null);
        });
      }
    } else if (action === 'archive' || action === 'delete') {
      void runWithUndo(action, [loc]).then((done) => {
        if (done && msg.id === selectedMessageId) setSelectedMessage(null);
      });
    } else if (readOnly) {
      return; // buttons are disabled; shortcuts/clicks never write
    } else if (action === 'read') {
      patchMutation.mutate({ id: msg.id, body: { read: isUnread } });
    } else if (action === 'flag') {
      patchMutation.mutate({ id: msg.id, body: { flagged: !isFlagged } });
    }
  };

  const buildMessageMenu = (msg: MessageSummary): ContextMenuItem[] => {
    // 10.10: a conversation row (several messages here) — read / flag / move / junk / delete act on the thread
    const thread = threadRow(msg.id);
    const isUnread = isUnreadRow(msg);
    const isFlagged = isFlaggedRow(msg);
    const loc: MessageLocation = { id: msg.id, folderId: msg.folderId ?? folderId };
    const setRead = () => (thread ? setRowState(isUnread ? 'read' : 'unread', [loc]) : patchMutation.mutate({ id: msg.id, body: { read: isUnread } }));
    const toggleFlag = () => (thread ? setRowState(isFlagged ? 'unflag' : 'flag', [loc]) : patchMutation.mutate({ id: msg.id, body: { flagged: !isFlagged } }));
    const isPinned = !!msg.pinnedAt;
    const isSnoozed = !!(msg.snoozeUntil && new Date(msg.snoozeUntil) > new Date());

    const moveTargets: ContextMenuItem[] = folders
      .filter((f) => f.id !== folderId)
      .map((f) => ({
        label: f.displayName ?? f.name,
        icon: <FolderInput size={14} style={f.color ? { color: f.color } : undefined} />,
        onClick: () => {
          void (thread ? runOnThreads('move', [thread], f.id) : runWithUndo('move', [loc], f.id)).then((done) => {
            if (done && msg.id === selectedMessageId) setSelectedMessage(null);
          });
        },
      }));

    const snoozeOptions = (): ContextMenuItem[] => {
      const now = new Date();
      const inHours = (h: number) => { const d = new Date(now); d.setHours(d.getHours() + h); return d; };
      const tomorrow8 = () => { const d = new Date(now); d.setDate(d.getDate() + 1); d.setHours(8, 0, 0, 0); return d; };
      const nextMonday = () => {
        const d = new Date(now); d.setDate(d.getDate() + ((1 - d.getDay() + 7) % 7 || 7)); d.setHours(8, 0, 0, 0); return d;
      };
      const snooze = (until: Date) =>
        api.post(`/mail/messages/${msg.id}/snooze`, { until: until.toISOString() }).then(invalidate).catch(toastError);
      return [
        { label: t('reader_snooze_1h'), onClick: () => void snooze(inHours(1)) },
        { label: t('reader_snooze_3h'), onClick: () => void snooze(inHours(3)) },
        { label: t('reader_snooze_tomorrow'), onClick: () => void snooze(tomorrow8()) },
        { label: t('reader_snooze_monday'), onClick: () => void snooze(nextMonday()) },
      ];
    };

    // read-only: disabled with tooltip, without a submenu
    const w = (item: ContextMenuItem): ContextMenuItem => {
      if (!readOnly) return item;
      const { children: _submenu, onClick: _onClick, ...rest } = item;
      return { ...rest, disabled: true, title: READ_ONLY_HINT };
    };
    const ownOnly = (item: ContextMenuItem): ContextMenuItem[] => (foreign ? [] : [item]);
    return [
      { label: t('mlx_open'), icon: <Mail size={14} />,    onClick: () => openRow(msg.id) },
      { type: 'divider' },
      { label: t('mail_cmd_reply'), icon: <Reply size={14} />,   onClick: () => openCompose({ mode: 'reply', id: msg.id, subject: msg.subject, fromAddr: msg.fromAddr }) },
      { label: t('mail_cmd_reply_all'), icon: <ReplyAll size={14} />,onClick: () => openCompose({ mode: 'replyAll', id: msg.id, subject: msg.subject, fromAddr: msg.fromAddr, toAddrs: msg.toAddrs }) },
      { label: t('mail_cmd_forward'), icon: <Forward size={14} />, onClick: () => openCompose({ mode: 'forward', id: msg.id, subject: msg.subject }) },
      { type: 'divider' },
      w({ label: isUnread ? t('mail_cmd_mark_read') : t('mail_cmd_mark_unread'),
        icon: isUnread ? <MailOpen size={14} /> : <Mail size={14} />,
        onClick: setRead }),
      // 9.4: own mailbox — "Kennzeichnen" submenu (due dates, reminder, complete); shared: toggle
      foreign || thread
        ? w({ label: isFlagged ? t('mail_cmd_unflag') : t('mail_cmd_flag'),
          icon: isFlagged ? <FlagOff size={14} /> : <Flag size={14} />,
          onClick: toggleFlag })
        : { label: t('mail_cmd_flag'), icon: <Flag size={14} />, children: followUp.menu([{
            id: msg.id, flagStatus: followUpStatusOf(msg),
            flagStartAt: msg.flagStartAt ?? null, flagDueAt: msg.flagDueAt ?? null, flagReminderAt: msg.flagReminderAt ?? null,
          }]) },
      w({ label: isPinned ? t('mail_cmd_unpin') : t('mail_cmd_pin'),
        icon: <Pin size={14} />,
        onClick: () => bulkMutation.mutate({ ids: [msg.id], action: isPinned ? 'unpin' : 'pin' }) }),
      // Categories submenu (personal — own mailbox only; 9.4: module switch)
      ...(!features.categories ? [] : ownOnly(categories.length > 0
        ? {
            label: t('mail_cmd_categorize'),
            icon: <Tag size={14} />,
            children: categories.map((c) => {
              const assigned = (msg.categories ?? []).some((mc) => mc.id === c.id);
              return {
                label: c.name,
                icon: <span className="w-3 h-3 rounded-sm" style={{ backgroundColor: c.color }} />,
                onClick: () => {
                  const next = assigned
                    ? (msg.categories ?? []).filter((mc) => mc.id !== c.id).map((mc) => mc.id)
                    : [...(msg.categories ?? []).map((mc) => mc.id), c.id];
                  api.post(`/categories/messages/${msg.id}`, { categoryIds: next }).then(invalidate).catch(toastError);
                },
                ...(assigned ? { separator: 'after' as const } : {}),
              };
            }),
          }
        : {
            label: t('mlx_categories_create'),
            icon: <Tag size={14} />,
            onClick: () => navigate('/settings#categories'),
          })),
      ...ownOnly({ label: isSnoozed ? t('mlx_unsnooze') : t('reader_snooze'),
        icon: <Clock size={14} />,
        ...(isSnoozed
          ? { onClick: () => api.delete(`/mail/messages/${msg.id}/snooze`).then(invalidate).catch(toastError) }
          : { children: snoozeOptions() }),
      }),
      { type: 'divider' },
      w({ label: t('mail_cmd_archive'), icon: <Archive size={14} />, onClick: () => quickAction(msg, 'archive') }),
      w({ label: t('move_to'), icon: <FolderInput size={14} />, children: moveTargets }),
      w(isJunkFolder
        ? { label: t('mail_cmd_not_junk'), icon: <ShieldOff size={14} />, onClick: () => bulkMutation.mutate({ ids: [msg.id], action: 'notSpam' }) }
        : { label: t('mail_cmd_mark_junk'), icon: <AlertOctagon size={14} />, onClick: () => {
            void (thread ? expandThreads([loc]) : Promise.resolve([loc])).then((items) => runWithUndo('spam', items)).then((done) => {
              if (done && msg.id === selectedMessageId) setSelectedMessage(null);
            });
          } }),
      w({ label: t('mail_cmd_delete'), icon: <Trash2 size={14} />, danger: true, onClick: () => quickAction(msg, 'delete') }),
      { type: 'divider' },
      ...(!features.rules ? [] : ownOnly({ label: t('section_rules'), icon: <ListFilter size={14} />, children: [
        { label: t('reader_rule'), icon: <ListFilter size={14} />,
          onClick: () => setRuleEditor({ open: true, preset: { fromAddr: msg.fromAddr, subject: msg.subject } }) },
        { label: t('mlx_rules_manage'), icon: <Settings size={14} />,
          onClick: () => navigate('/settings#rules') },
      ]})),
      ...(foreign ? [] : [{ type: 'divider' } as ContextMenuItem]),
      { label: t('reader_source'), icon: <Code size={14} />,
        onClick: () => {
          // Authorization header instead of ?token= (tokens in URLs end up in logs/history)
          void fetchText(`${base}/messages/${msg.id}/raw`).then((text) => {
            setRawModal({ text, subject: msg.subject || 'message', msgId: msg.id });
          }).catch((err: unknown) => {
            setRawModal({
              text: fmt(t('mlx_source_error'), { error: err instanceof Error ? err.message : String(err) }),
              subject: msg.subject || 'message',
              msgId: msg.id,
            });
          });
        } },
      { label: t('reader_eml'), icon: <Download size={14} />,
        onClick: () => {
          downloadFile(`${base}/messages/${msg.id}/raw`, `${msg.subject || 'message'}.eml`).catch(toastError);
        } },
    ];
  };

  const handleRowClick = (msg: MessageSummary) => (e: React.MouseEvent) => {
    // Shift = range selection, Ctrl/Cmd = toggle single, otherwise open
    if (e.shiftKey) {
      toggleSelection(msg.id, { range: true, orderedIds });
      return;
    }
    if (e.metaKey || e.ctrlKey) {
      toggleSelection(msg.id);
      return;
    }
    clearSelection();
    openRow(msg.id);
  };

  /** 10.20: double-click → own window (not on phones, not on the row's buttons / checkbox) */
  const handleRowDoubleClick = (msg: MessageSummary) => (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button,input,a') || !canOpenMessageWindow(window.innerWidth)) return;
    openMessageWindow(mailbox.ref, msg.id);
  };

  const handleContextMenu = (msg: MessageSummary) => (e: React.MouseEvent) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, items: buildMessageMenu(msg) });
  };

  const chips = searching ? (searchQuery.data?.pages[0]?.chips ?? []) : [];
  const removeChip = (raw: string) => {
    setSearchText((s) => s.replace(raw, ' ').replace(/\s+/g, ' ').trim());
  };

  // ── 10.7: header row of the list card — folder name, Sync, Ansicht ─────────
  const sync = () => {
    void Promise.all([
      qc.refetchQueries({ queryKey: ['folders'] }),
      qc.refetchQueries({ queryKey: ['messages', folderId] }),
      searching ? qc.refetchQueries({ queryKey: ['messages', 'search'] }) : Promise.resolve(),
    ]).then(() => toast.success(t('refresh_done'), { duration: 1500 }));
  };
  const markAllReadBlocked = readOnly ? t('mail_hint_read_only')
    : !currentFolder ? t('mail_hint_no_folder')
      : currentFolder.unreadCount === 0 ? t('mail_hint_no_unread') : null;
  const markAll = () => {
    void markFolderRead(folderId)
      .then((n) => { toast.success(`${t('mark_all_read')}${n ? ` (${n})` : ''}`, { duration: 1500 }); })
      .catch(toastError);
  };
  const viewEntries: Record<ViewMenuId, ContextMenuItem> = {
    conversations: { label: t('view_cmd_conversations'), checked: groupByConversation, onClick: () => setGroupByConversation(!groupByConversation) },
    sort: {
      label: t('view_cmd_sort'), children: [
        ...SORT_FIELDS.map((value): ContextMenuItem => ({ label: t(SORT_FIELD_LABEL[value]), checked: sortBy === value, onClick: () => updatePrefs({ view: { sortBy: value } }) })),
        { type: 'divider' },
        ...SORT_DIRS.map(({ value, labelKey }): ContextMenuItem => ({ label: t(labelKey), checked: sortDir === value, onClick: () => updatePrefs({ view: { sortDir: value } }) })),
      ],
    },
    readingPane: {
      label: t('list_view_reading_pane'),
      children: READING_PANE.map(({ value, labelKey }): ContextMenuItem => ({ label: t(labelKey), checked: readingPane === value, onClick: () => setReadingPane(value) })),
    },
    density: {
      label: t('view_cmd_density'),
      children: DENSITY.map(({ value, labelKey }): ContextMenuItem => ({ label: t(labelKey), checked: density === value, onClick: () => setDensity(value) })),
    },
    markAllRead: {
      label: t('mail_cmd_mark_all_read'),
      ...(markAllReadBlocked ? { disabled: true, title: markAllReadBlocked } : { title: t('mail_cmd_mark_all_read_tip'), onClick: markAll }),
    },
    viewSettings: { label: t('list_view_more_settings'), icon: <Settings size={14} />, onClick: () => navigate('/settings#reading') },
  };
  const headerItems: CommandItem[] = [
    { id: 'sync', label: t('view_cmd_sync'), tooltip: t('view_cmd_sync_tip'), icon: <RefreshCw size={15} />, iconOnly: true, onClick: sync },
    {
      id: 'view', label: t('list_view'), icon: <SlidersHorizontal size={15} />, iconOnly: true, placement: 'pinned',
      menu: () => VIEW_MENU.flatMap((id): ContextMenuItem[] => [...(id === 'markAllRead' ? [{ type: 'divider' as const }] : []), viewEntries[id]]),
    },
  ];
  const headingKey = currentFolder ? SYSTEM_LABEL_KEY[currentFolder.name] : undefined;
  const heading = listHeading(currentFolder ? (headingKey ? t(headingKey) : currentFolder.displayName ?? currentFolder.name) : null, searching && searchScope === 'all', t('list_search_all_heading'));
  const insertOperator = (token: string) => insertSearchToken(searchText, token, setSearchText, () => searchInputRef.current);
  const shownCount = statusCount(filter, totalCount, displayMessages.length);

  return (
    <div className="w-full h-full flex flex-col overflow-hidden">
      {/* Header row: folder name + unread count, Sync, Ansicht */}
      <div className="pl-3 pr-1.5 pt-2 pb-1 flex items-center gap-1.5 min-w-0 coremail-no-print">
        {leading}
        <h2 className="flex-1 min-w-0 truncate text-base font-semibold text-fg" title={heading}>
          {heading}
          {!searching && currentFolder && currentFolder.unreadCount > 0 && (
            <span className="ml-2 text-xs font-medium text-accent-fg">{fmt(t('list_unread'), { count: currentFolder.unreadCount })}</span>
          )}
        </h2>
        <CommandBar label={t('list_header_label')} groups={[{ id: 'list', items: headerItems }]} dividers={false} className="shrink-0" />
      </div>
      {/* Search row — the only search field of the webmail (`/`, /mail?q=) */}
      <div role="search" className="px-3 py-1.5 flex items-center gap-1.5 relative">
        <div className="relative flex-1 min-w-0">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
          <input
            ref={searchInputRef}
            id={GLOBAL_SEARCH_INPUT_ID}
            type="search"
            autoComplete="off"
            {...combo.inputAria}
            value={searchText}
            onChange={(e) => { setSearchText(e.target.value); combo.onTextChange(); }}
            onFocus={combo.onFocus}
            onBlur={combo.onBlur}
            onKeyDown={(e) => {
              if (combo.onKeyDown(e)) return;
              if (e.key === 'Escape' && searchText) { e.preventDefault(); setSearchText(''); }
            }}
            aria-label={t('search_placeholder')}
            aria-keyshortcuts="/"
            className="w-full pl-7 pr-7 py-1.5 text-sm rounded-lg border border-line-strong bg-surface outline-none focus:border-accent-fg [&::-webkit-search-cancel-button]:hidden"
            placeholder={t('search_placeholder')}
          />
          {searchText && (
            <button aria-label={t('mlx_search_clear')} onClick={() => setSearchText('')} className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-subtle hover:text-fg-muted">
              <X size={12} />
            </button>
          )}
          {/* 10.2: suggestions (plain words only — operators run the full search) */}
          {combo.shown && (
            <SearchSuggestList id={LIST_SEARCH_SUGGESTIONS_ID} groups={combo.groups} flat={combo.flat} active={combo.active}
              optionId={combo.optionId} onSelect={combo.select} onRemoveRecent={combo.removeRecent} />
          )}
        </div>
        {/* Scope toggle */}
        <div role="group" aria-label={t('list_search_scope')} className="flex text-xs rounded-md border border-line-strong overflow-hidden shrink-0">
          <button
            type="button"
            onClick={() => setSearchScope('folder')}
            aria-pressed={searchScope === 'folder'}
            className={`px-2 py-1 ${searchScope === 'folder' ? 'bg-accent text-white' : 'text-fg-muted hover:bg-surface-2'}`}
            title={t('list_scope_folder_tip')}
          >{t('list_scope_folder')}</button>
          <button
            type="button"
            onClick={() => setSearchScope('all')}
            aria-pressed={searchScope === 'all'}
            className={`px-2 py-1 ${searchScope === 'all' ? 'bg-accent text-white' : 'text-fg-muted hover:bg-surface-2'}`}
            title={t('list_scope_all_tip')}
          >{t('list_scope_all')}</button>
        </div>
        <SearchOperatorsHelp onInsert={insertOperator} />
      </div>
      {chips.length > 0 && (
        <div className="pt-1">
          <SearchChips chips={chips} onRemove={(c) => removeChip(c.raw)} />
        </div>
      )}
      {/* Filter row — the selection bar takes its place while messages are checked */}
      <div className="px-3 py-1.5 border-b border-line flex items-center gap-2 min-h-[2.75rem] coremail-no-print">
        <input
          type="checkbox"
          checked={allChecked}
          onChange={() => (allChecked ? clearSelection() : selectAll(orderedIds))}
          className="rounded border-line-strong text-accent-fg focus:ring-accent-fg shrink-0"
          aria-label={t('list_select_all')}
          title={t('list_select_all')}
        />
        {selectedIds.size > 0 ? <SelectionBar onMoveTo={(target) => { undoable('move', currentTargets(), target); }} /> : (
          <div role="group" aria-label={t('list_filter_label')} className="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto">
            <FilterTab value="all" label={t('filter_all')} active={filter === 'all'} onSelect={setFilter} />
            <FilterTab value="unread" label={t('filter_unread')} active={filter === 'unread'} onSelect={setFilter} />
            <FilterTab value="flagged" label={t('filter_flagged')} active={filter === 'flagged'} onSelect={setFilter} />
            <FilterTab value="attachments" label={t('filter_attachments')} active={filter === 'attachments'} onSelect={setFilter} />
          </div>
        )}
      </div>

      <div ref={scrollRef} className="flex-1 overflow-y-auto">
        {isLoading ? (
          <MessageListSkeleton rows={8} label={t('state_loading')} />
        ) : displayMessages.length === 0 && !hasNextPage ? (
          activeQuery.isError
            ? <QueryState view="error" onRetry={() => { void activeQuery.refetch(); }} emptyText="" errorText={t('mlx_load_error')} />
            : searching ? <EmptySearch /> : filter === 'all' ? <EmptyInbox /> : <EmptyFilter />
        ) : (
          <div
            role="grid"
            aria-label={t('mlx_list_label')}
            aria-multiselectable="true"
            aria-rowcount={hasNextPage ? -1 : navIds.length}
            onKeyDown={handleGridKeyDown}
            onFocus={handleGridFocus}
          >
          {(() => {
            let rowIndex = 0;
            const row = (msg: MessageSummary) => {
              const conv = convById.get(msg.id);
              const open = !!conv && showCount(conv.totalCount) && expandedThreads.has(conv.threadId);
              return (
              <Fragment key={msg.id}>
              <MessageRow
                rowIndex={++rowIndex}
                msg={msg}
                tabStop={msg.id === tabStopId}
                selected={msg.id === selectedMessageId && selectedIds.size === 0}
                checked={selectedIds.has(msg.id)}
                onClick={handleRowClick(msg)}
                onDoubleClick={handleRowDoubleClick(msg)}
                onToggleCheck={(e) => { e.stopPropagation(); toggleSelection(msg.id); }}
                onContextMenu={handleContextMenu(msg)}
                onQuickAction={(a) => quickAction(msg, a)}
                density={density}
                folders={folders}
                readOnly={readOnly}
                conversation={conv}
                senderLabel={conv && showCount(conv.totalCount) ? participantsLabel(conv.participants, ownAddrs, meLabel) : undefined}
                expanded={open}
                onToggleExpand={conv ? () => toggleThread(conv.threadId) : undefined}
              />
              {conv && open && (
                <ThreadSubRows threadId={conv.threadId} firstRowIndex={(() => { const first = rowIndex + 1; rowIndex += subRowIds.get(conv.threadId)?.length ?? 0; return first; })()} folderId={folderId} folders={folders} own={ownAddrs}
                  selectedId={selectedThreadId ? null : selectedMessageId} readOnly={readOnly}
                  onOpen={(id) => { clearSelection(); setSelectedMessage(id); }} />
              )}
              </Fragment>
              );
            };
            if (!runs) return displayMessages.map(row);
            return runs.map((run) => {
              const open = !collapsedGroups?.includes(run.group);
              const label = t(DATE_GROUP_LABEL_KEYS[run.group]);
              return (
                <div key={run.key} role="rowgroup" aria-label={fmt(t('date_groups_label'), { group: label })}>
                  <div
                    id={groupRowId(run.key)}
                    role="row"
                    aria-rowindex={++rowIndex}
                    aria-expanded={open}
                    data-group={run.group}
                    data-group-key={run.key}
                    tabIndex={headerTabStop === run.key ? 0 : -1}
                    onClick={() => toggleDateGroup(folderKey, run.group)}
                    className="sticky top-0 z-10 flex items-center gap-1.5 px-3 h-8 bg-surface border-b border-line text-xs font-semibold text-fg-muted cursor-pointer select-none hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-fg"
                  >
                    <span role="rowheader" className="flex items-center gap-1.5" title={fmt(t('date_group_toggle'), { group: label })}>
                      <ChevronDown size={14} aria-hidden="true" className={`transition-transform duration-150 ${open ? '' : '-rotate-90'}`} />
                      {label}
                      <span className="font-normal text-fg-subtle">({run.items.length})</span>
                    </span>
                  </div>
                  {open && run.items.map(row)}
                </div>
              );
            });
          })()}
          </div>
        )}
        {hasNextPage && !isLoading && (
          isFetchingNextPage ? (
            <div ref={sentinelRef}><MessageListSkeleton rows={2} label={t('loading_more')} /></div>
          ) : (
            <div ref={sentinelRef} className="p-3 flex justify-center">
              <button
                onClick={() => void fetchNextPage()}
                className="text-xs text-accent-fg hover:underline"
              >
                {t('mlx_load_more')}
              </button>
            </div>
          )
        )}
      </div>

      {/* Status line: count · selected, sort field + direction toggle */}
      <div className="shrink-0 flex items-center gap-2 px-3 py-1 border-t border-line text-xs text-fg-subtle coremail-no-print">
        <span className="min-w-0 truncate" title={`${displayMessages.length} / ${totalCount}`}>
          <AnimatedCounter value={shownCount} /> {fmt(t(shownCount === 1 ? 'list_status_message' : 'list_status_messages'), { count: '' }).trim()}
          {selectedIds.size > 0 && <> · {fmt(t('list_status_selected'), { count: selectedIds.size })}</>}
        </span>
        <button
          type="button"
          onClick={() => updatePrefs({ view: { sortDir: toggledSortDir(sortDir) } })}
          aria-label={fmt(t('list_sort_toggle'), { field: t(SORT_FIELD_LABEL[sortBy]) })}
          title={fmt(t('list_sort_toggle'), { field: t(SORT_FIELD_LABEL[sortBy]) })}
          className="ml-auto inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-fg-muted hover:bg-surface-2 hover:text-fg"
        >
          {t(SORT_FIELD_LABEL[sortBy])}
          {sortDir === 'desc' ? <ArrowDown size={12} aria-hidden="true" /> : <ArrowUp size={12} aria-hidden="true" />}
        </button>
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {followUp.dialog}

      {moveTargets && (
        <MoveToFolderDialog
          folders={folders}
          excludeFolderId={searching ? null : folderId}
          onClose={() => setMoveTargets(null)}
          onPick={(target) => { undoable('move', moveTargets, target); }}
        />
      )}

      {/* Rule editor (via context menu "Create rule") */}
      {ruleEditor.open && (
        <RuleEditorModal
          rule={null}
          {...(ruleEditor.preset ? { preset: ruleEditor.preset } : {})}
          onClose={() => setRuleEditor({ open: false })}
          onSaved={() => { setRuleEditor({ open: false }); qc.invalidateQueries({ queryKey: ['rules'] }); }}
        />
      )}

      {/* RFC 822 source modal */}
      {rawModal && (
        <Modal
          onClose={() => setRawModal(null)}
          label={t('mlx_source_title')}
          className="bg-surface rounded-lg shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col"
        >
            <div className="flex items-center justify-between px-4 py-3 border-b border-line shrink-0">
              <span className="text-base font-semibold text-fg flex items-center gap-2">
                <Code size={14} aria-hidden="true" /> {t('mlx_source_title')}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => downloadFile(`${base}/messages/${rawModal.msgId}/raw`, `${rawModal.subject}.eml`).catch(toastError)}
                  className="btn-secondary text-xs"
                >
                  <Download size={12} /> {t('mlx_source_download')}
                </button>
                <button aria-label={t('close')} className="btn-ghost p-1" onClick={() => setRawModal(null)}>
                  <X size={16} />
                </button>
              </div>
            </div>
            <pre className="flex-1 overflow-auto p-4 text-xs font-mono text-fg leading-relaxed whitespace-pre-wrap break-all">
              {rawModal.text}
            </pre>
        </Modal>
      )}
    </div>
  );
}
