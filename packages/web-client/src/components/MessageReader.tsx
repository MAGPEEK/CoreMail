import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Reply, ReplyAll, Forward, Trash2, Archive, Download, Printer, ListFilter, Mail,
  AlertOctagon, ShieldOff, Code, Pin, Flag, FlagOff, FolderInput, Clock, X, Tag, Undo2,
  AlertCircle, RefreshCw, ArrowDown, Lock, AppWindow,
} from 'lucide-react';
import { useWebmailFeatures } from '../hooks/useWebmailFeatures.js';
import { useRef, useState, type ReactNode } from 'react';
import { api, downloadFile, fetchText } from '../api/client.js';
import type { Message, Folder } from '../api/types.js';
import { useUiStore } from '../store/ui.js';
import { toastError } from '../lib/errors.js';
import { MessageContent, useReplyTo } from './MessageContent.js';
import { MessageBanners } from './MessageBanners.js';
import { CommandBar, type CommandGroup, type CommandItem } from './CommandBar.js';
import { MoveToFolderDialog } from './MoveToFolderDialog.js';
import { RuleEditorModal } from './RuleEditorModal.js';
import { useMailActions } from '../hooks/useMailActions.js';
import { useShortcutHandlers, useAriaKeys, dispatchShortcut } from '../hooks/useShortcuts.js';
import { useTargetMessages } from '../hooks/useTargetMessages.js';
import { useFollowUp } from '../hooks/useFollowUp.js';
import { snoozeMenu, useCategoryMenu, useMoveMenu } from './MailCommands.js';
import { Avatar } from './Avatar.js';
import { ContactHoverCard } from './ContactHoverCard.js';
import { usePhotoForAddress } from '../hooks/useUserPhoto.js';
import { MessageReaderSkeleton } from './Skeleton.js';
import { Modal } from './Modal.js';
import { fmt, useT } from '../i18n/useT.js';
import { useActiveMailbox } from '../hooks/useActiveMailbox.js';
import {
  READER_ICONS, READER_PRIMARY, readerIconStates, readerOverflowActions,
  type ReaderAction, type ReaderActionId, type ReaderIconId,
} from '../lib/mailCommands.js';
import { useLayoutMode } from '../hooks/useLayoutMode.js';
import { openMessageWindow } from '../hooks/useMessageWindow.js';
import { useAutoMarkRead } from '../hooks/useReadBehaviour.js';
import { useRegional } from '../store/preferences.js';
import { formatLongDateTime } from '../lib/regionalFormat.js';
import { importanceBadge } from '../lib/importance.js';
import { sensitivityBadge } from '../lib/sensitivity.js';

interface Props {
  messageId: string;
}

const OVERFLOW_ICONS: Record<ReaderActionId, ReactNode> = {
  print: <Printer size={16} />,
  source: <Code size={16} />,
  eml: <Download size={16} />,
  rule: <ListFilter size={16} />,
  openWindow: <AppWindow size={16} />,
  read: <Mail size={16} />,
  pin: <Pin size={16} />,
  snooze: <Clock size={16} />,
  junk: <AlertOctagon size={16} />,
  undo: <Undo2 size={16} />,
};

/** "…" entries as command-bar groups (a divider before every groupStart). */
function overflowGroups(
  actions: ReaderAction[],
  handlers: Record<ReaderActionId, Pick<CommandItem, 'onClick' | 'menu'>>,
  icons: Record<ReaderActionId, ReactNode>,
): CommandGroup[] {
  const groups: CommandGroup[] = [];
  for (const a of actions) {
    if (a.groupStart || groups.length === 0) groups.push({ id: `more-${a.id}`, items: [] });
    groups[groups.length - 1]!.items.push({
      id: a.id,
      label: a.label,
      icon: icons[a.id],
      placement: 'overflow',
      ...(a.enabled ? handlers[a.id] : { disabled: true }),
      ...(a.tooltip ? { tooltip: a.tooltip } : {}),
      ...(a.danger ? { tone: 'danger' as const } : {}),
    });
  }
  return groups;
}

/** 9.4: "Wichtigkeit: hoch / niedrig" next to the subject (normal: nothing). */
function ImportanceBadge({ value }: { value: string | null | undefined }) {
  const t = useT();
  const badge = importanceBadge(value);
  if (!badge) return null;
  const high = badge === 'high';
  return (
    <span className={`inline-flex items-center gap-1 shrink-0 mt-1 px-1.5 py-0.5 rounded border text-xs font-medium ${
      high ? 'bg-danger-bg border-danger-line text-danger-fg' : 'bg-surface-2 border-line text-fg-muted'}`}>
      {high ? <AlertCircle size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />}
      {t(high ? 'reader_importance_high' : 'reader_importance_low')}
    </span>
  );
}

/** 9.4: "Vertraulichkeit: persönlich / privat / vertraulich" next to the subject (normal: nothing). */
function SensitivityBadge({ value }: { value: string | null | undefined }) {
  const t = useT();
  const badge = sensitivityBadge(value);
  if (!badge) return null;
  return (
    <span className="inline-flex items-center gap-1 shrink-0 mt-1 px-1.5 py-0.5 rounded border text-xs font-medium bg-warning-bg border-warning-line text-warning-fg">
      <Lock size={12} aria-hidden="true" />
      {t(`reader_sensitivity_${badge}`)}
    </span>
  );
}

export function MessageReader({ messageId }: Props) {
  const qc = useQueryClient();
  const { setSelectedMessage, selectedFolderId } = useUiStore();
  // 9.3: own, shared or delegated mailbox — same API shapes, different base
  const mailbox = useActiveMailbox();
  const { base, readOnly, foreign } = mailbox;
  const [moveOpen, setMoveOpen] = useState(false);
  const [ruleOpen, setRuleOpen] = useState(false);
  const [showAvatarCard, setShowAvatarCard] = useState(false);
  const [showRawSource, setShowRawSource] = useState(false);
  const [rawSource, setRawSource] = useState<string | null>(null);
  const avatarRef = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const webmail = useWebmailFeatures();
  const noWindow = useLayoutMode() === 'single'; // 10.20: phones read in the normal view
  const policyFeatures = webmail.features; // 9.4: module switches (categories)
  const { data: msg, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['message', messageId],
    // 9.4: the reader marks read itself (immediately / after a delay / manually)
    queryFn: () => api.get<Message>(`${base}/messages/${messageId}?markRead=false`),
  });
  const senderPhoto = usePhotoForAddress(msg?.fromAddr); // 9.5: internal senders' profile photo

  const { data: folders = [] } = useQuery({
    queryKey: mailbox.foldersKey,
    queryFn: () => api.get<Folder[]>(`${base}/folders`),
  });
  const regional = useRegional();
  useAutoMarkRead(msg, base, readOnly);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['messages'] });
    qc.invalidateQueries({ queryKey: ['folders'] });
    qc.invalidateQueries({ queryKey: ['message', messageId] });
  };

  // Errors are reported by the global MutationCache handler (main.tsx)
  const bulkMutation = useMutation({
    mutationFn: (body: { ids: string[]; action: string; folderId?: string }) =>
      api.post(`${base}/messages/bulk`, body),
    onSettled: invalidate,
  });

  const patchMutation = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch(`${base}/messages/${messageId}`, body),
    onSettled: invalidate,
  });

  const ariaKeys = useAriaKeys();
  const { runWithUndo } = useMailActions();
  const t = useT();

  // the body's external images are shown (click, trusted sender, policy): the quote in compose may show them too
  const [imagesShown, setImagesShown] = useState(false);
  /** Reply / reply all / forward with the quoted original (toolbar + shortcuts). */
  const doReply = useReplyTo(msg, imagesShown);
  useShortcutHandlers({
    'mail.reply': () => doReply('reply'),
    'mail.replyAll': () => doReply('replyAll'),
    'mail.forward': () => doReply('forward'),
  });

  // 10.7: icon buttons of the action row — categories, follow-up and the move menu act on this message
  // (hooks before any early return: the hook order must not change between renders)
  const known = useTargetMessages([messageId]);
  const followUp = useFollowUp();
  const categoryMenu = useCategoryMenu(known, invalidate);
  const moveTo = (folderId: string) => {
    if (!msg) return;
    void runWithUndo('move', [{ id: msg.id, folderId: msg.folderId ?? selectedFolderId ?? '' }], folderId)
      .then((done) => { if (done) setSelectedMessage(null); });
  };
  const moveMenu = useMoveMenu(moveTo, () => setMoveOpen(true));

  if (isLoading) return <MessageReaderSkeleton />;
  if (!msg) {
    if (!isError) return null;
    return (
      <div role="alert" className="flex-1 flex items-center justify-center bg-surface p-6">
        <div className="text-center max-w-sm">
          <AlertCircle size={32} className="mx-auto text-danger-fg mb-2" aria-hidden="true" />
          <p className="text-sm font-medium text-fg">{t('mlx_reader_load_error')}</p>
          <p className="text-xs text-fg-subtle mt-1 break-words">
            {error instanceof Error ? error.message : t('mlx_unknown_error')}
          </p>
          <button
            type="button"
            onClick={() => { void refetch(); }}
            disabled={isFetching}
            className="btn-secondary text-xs mt-4 inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw size={13} className={isFetching ? 'animate-spin' : ''} aria-hidden="true" /> {t('state_retry')}
          </button>
        </div>
      </div>
    );
  }

  const isFlagged = msg.flags.includes('\\Flagged');
  const isPinned = !!msg.pinnedAt;

  // Determine whether the current folder is the junk folder (for conditional menu item)
  const currentFolder = folders.find((f) => f.id === selectedFolderId);
  const isJunkFolder = currentFolder?.name === 'Junk';

  // Undo toast (8 s, also `z`) only after the server confirmed the action
  const loc = { id: msg.id, folderId: msg.folderId ?? selectedFolderId ?? '' };
  const withUndo = (action: 'delete' | 'archive' | 'spam' | 'move', target?: string) => {
    void runWithUndo(action, [loc], target).then((done) => { if (done) setSelectedMessage(null); });
  };

  const snoozeUntil = (d: Date) => {
    api.post(`/mail/messages/${msg.id}/snooze`, { until: d.toISOString() }).then(invalidate).catch(toastError);
  };

  const showSource = () => {
    // Authorization header instead of ?token= (tokens in URLs end up in logs/history)
    void fetchText(`${base}/messages/${msg.id}/raw`).then(text => {
      setRawSource(text);
      setShowRawSource(true);
    }).catch((err: unknown) => {
      setRawSource(fmt(t('mlx_source_error'), { error: err instanceof Error ? err.message : String(err) }));
      setShowRawSource(true);
    });
  };

  // 10.7 action row: Antworten (outlined primary), Allen antworten, Weiterleiten; right the icons
  // Archivieren, Verschieben, Kategorisieren, Markieren, Löschen; everything else under "…"
  const isRead = msg.flags.includes('\\Seen');
  const readerCtx = { readOnly, foreign, isJunkFolder, isRead, isFlagged, isPinned, noWindow };
  const handlers: Record<ReaderActionId, Pick<CommandItem, 'onClick' | 'menu'>> = {
    print: { onClick: () => window.print() },
    source: { onClick: showSource },
    eml: { onClick: () => { downloadFile(`${base}/messages/${msg.id}/raw`, `${msg.subject || 'message'}.eml`).catch(toastError); } },
    rule: { onClick: () => setRuleOpen(true) },
    openWindow: { onClick: () => openMessageWindow(mailbox.ref, msg.id) },
    read: { onClick: () => patchMutation.mutate({ read: !isRead }) },
    pin: { onClick: () => bulkMutation.mutate({ ids: [msg.id], action: isPinned ? 'unpin' : 'pin' }) },
    snooze: { menu: () => snoozeMenu(t, snoozeUntil) },
    junk: isJunkFolder
      ? { onClick: () => { bulkMutation.mutate({ ids: [msg.id], action: 'notSpam' }); setSelectedMessage(null); } }
      : { onClick: () => withUndo('spam') },
    undo: { onClick: () => { dispatchShortcut('undo'); } },
  };
  const respond: Record<(typeof READER_PRIMARY)[number], CommandItem> = {
    reply: {
      id: 'reply', label: t('reply'), icon: <Reply size={16} />, placement: 'pinned', tone: 'outline',
      keyshortcuts: ariaKeys('mail.reply'), onClick: () => doReply('reply'),
    },
    replyAll: { id: 'replyAll', label: t('reply_all'), icon: <ReplyAll size={16} />, keyshortcuts: ariaKeys('mail.replyAll'), onClick: () => doReply('replyAll') },
    forward: { id: 'forward', label: t('forward'), icon: <Forward size={16} />, keyshortcuts: ariaKeys('mail.forward'), onClick: () => doReply('forward') },
  };
  const iconStates = readerIconStates(readerCtx, t);
  const categoriesOn = policyFeatures.categories;
  const iconItem = (id: ReaderIconId, icon: ReactNode, more: Partial<CommandItem>): CommandItem | null => {
    const s = iconStates[id];
    return { id, label: s.label, tooltip: s.tooltip, icon, iconOnly: true, ...(s.enabled ? more : { disabled: true }) };
  };
  const icons: Record<ReaderIconId, CommandItem | null> = {
    archive: iconItem('archive', <Archive size={16} />, { onClick: () => withUndo('archive'), keyshortcuts: ariaKeys('mail.archive') }),
    // split: click picks any folder, the menu offers the recent targets
    move: iconItem('move', <FolderInput size={16} />, { onClick: () => setMoveOpen(true), menu: moveMenu }),
    categorize: categoriesOn && !foreign ? iconItem('categorize', <Tag size={16} />, { menu: categoryMenu }) : null,
    // split: click toggles, the menu sets due dates / reminder / complete (own mailbox)
    flag: iconItem('flag', isFlagged ? <FlagOff size={16} /> : <Flag size={16} />, {
      onClick: () => patchMutation.mutate({ flagged: !isFlagged }),
      ...(!foreign && known.length > 0 ? { menu: () => followUp.menu(known) } : {}),
    }),
    delete: iconItem('delete', <Trash2 size={16} />, { onClick: () => withUndo('delete'), keyshortcuts: ariaKeys('mail.delete') }),
  };
  const actionGroups: CommandGroup[] = [
    { id: 'respond', title: t('reader_group_respond'), items: READER_PRIMARY.map((id) => respond[id]) },
    { id: 'organize', title: t('reader_actions_label'), align: 'end', items: READER_ICONS.map((id) => icons[id]).filter((i): i is CommandItem => !!i) },
    ...overflowGroups(
      readerOverflowActions(readerCtx, t),
      handlers,
      isJunkFolder ? { ...OVERFLOW_ICONS, junk: <ShieldOff size={16} /> } : OVERFLOW_ICONS,
    ),
  ];

  return (
    <div className="flex-1 flex flex-col bg-surface overflow-hidden">
      <CommandBar label={t('reader_actions_label')} groups={actionGroups} dividers={false} className="px-3 py-2 border-b border-line shrink-0 coremail-no-print" />

      <MessageBanners msg={msg} folder={currentFolder} />

      {/* Header */}
      <div className="px-6 py-4 border-b border-line shrink-0">
        <div className="flex items-start gap-2 mb-3">
          <h2 className="text-lg font-semibold leading-snug text-fg flex-1">{msg.subject || t('conv_no_subject')}</h2>
          <ImportanceBadge value={msg.importance} />
          <SensitivityBadge value={msg.sensitivity} />
          {isFlagged && <Flag size={16} className="fill-danger-fg text-danger-fg shrink-0 mt-1" />}
          {isPinned && <Pin size={16} className="text-accent-fg shrink-0 mt-1" />}
        </div>
        <div className="flex items-start gap-3">
          <div
            ref={avatarRef}
            onMouseEnter={() => {
              if (hoverTimer.current) clearTimeout(hoverTimer.current);
              hoverTimer.current = setTimeout(() => setShowAvatarCard(true), 250);
            }}
            onMouseLeave={() => {
              if (hoverTimer.current) clearTimeout(hoverTimer.current);
              hoverTimer.current = setTimeout(() => setShowAvatarCard(false), 200);
            }}
          >
            <Avatar seed={msg.fromAddr} name={msg.fromName} photoUrl={senderPhoto} size="lg" className="cursor-default" />
          </div>
          <div className="flex-1 min-w-0 space-y-0.5 text-sm">
            <p className="font-medium text-fg">{msg.fromName || msg.fromAddr.split('@')[0]}</p>
            <p className="text-xs text-fg-subtle">&lt;{msg.fromAddr}&gt;</p>
            <p className="text-xs text-fg-subtle">
              {t('compose_to')}: <span className="text-fg-muted">{msg.toAddrs.join(', ')}</span>
              {msg.ccAddrs?.length > 0 && (
                <> · CC: <span className="text-fg-muted">{msg.ccAddrs.join(', ')}</span></>
              )}
            </p>
            <p className="text-xs text-fg-subtle">{formatLongDateTime(new Date(msg.date), regional)}</p>
          </div>
        </div>
        {showAvatarCard && (
          <ContactHoverCard
            email={msg.fromAddr}
            name={msg.fromName}
            anchorRef={avatarRef}
            onClose={() => setShowAvatarCard(false)}
          />
        )}
      </div>

      <MessageContent msg={msg} onShowExternalChange={setImagesShown} scrollClassName="flex-1 overflow-y-auto px-6 py-4" />

      {followUp.dialog}
      {moveOpen && (
        <MoveToFolderDialog
          folders={folders}
          excludeFolderId={msg.folderId ?? selectedFolderId}
          onClose={() => setMoveOpen(false)}
          onPick={(target) => withUndo('move', target)}
        />
      )}

      {ruleOpen && (
        <RuleEditorModal
          rule={null}
          preset={{ fromAddr: msg.fromAddr, subject: msg.subject }}
          onClose={() => setRuleOpen(false)}
          onSaved={() => { setRuleOpen(false); void qc.invalidateQueries({ queryKey: ['rules'] }); }}
        />
      )}

      {/* RFC 822 source modal */}
      {showRawSource && rawSource !== null && (
        <Modal
          onClose={() => setShowRawSource(false)}
          label={t('mlx_source_title')}
          className="bg-surface rounded-lg shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col"
        >
            <div className="flex items-center justify-between px-4 py-3 border-b border-line shrink-0">
              <span className="text-base font-semibold text-fg flex items-center gap-2">
                <Code size={14} aria-hidden="true" /> {t('mlx_source_title')}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => downloadFile(`${base}/messages/${msg.id}/raw`, `${msg.subject || 'message'}.eml`).catch(toastError)}
                  className="btn-secondary text-xs"
                >
                  <Download size={12} /> {t('mlx_source_download')}
                </button>
                <button className="btn-ghost p-1" onClick={() => setShowRawSource(false)} aria-label={t('close')}>
                  <X size={16} />
                </button>
              </div>
            </div>
            <pre className="flex-1 overflow-auto p-4 text-xs font-mono text-fg leading-relaxed whitespace-pre-wrap break-all">
              {rawSource}
            </pre>
        </Modal>
      )}
    </div>
  );
}
