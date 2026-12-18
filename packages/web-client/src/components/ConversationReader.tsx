/**
 * 10.10: reading pane of a conversation — the thread's messages stacked as
 * cards, newest first (oldest first with "Innerhalb einer Konversation:
 * älteste zuerst"). The first card is open, the others are one-line cards
 * (sender, snippet, date); a click opens one. An open card shows the message
 * body unchanged (MessageContent) with its own Reply / Reply all / Forward and
 * marks only itself read (Settings → Lesen, like the single reading pane);
 * the reading pane's banners (MessageBanners) show per card.
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, Forward, RefreshCw, Reply, ReplyAll } from 'lucide-react';
import { api } from '../api/client.js';
import type { Folder, Message, ThreadMessage } from '../api/types.js';
import { useActiveMailbox } from '../hooks/useActiveMailbox.js';
import { useOwnEmail } from '../hooks/useOwnEmail.js';
import { useAutoMarkRead } from '../hooks/useReadBehaviour.js';
import { useAriaKeys, useShortcutHandlers } from '../hooks/useShortcuts.js';
import { useThread } from '../hooks/useThread.js';
import { fmt, useT } from '../i18n/useT.js';
import { cardStack, defaultOpenId, threadSender } from '../lib/conversationView.js';
import { formatListDate, formatLongDateTime } from '../lib/regionalFormat.js';
import { usePreferences, useRegional } from '../store/preferences.js';
import { MessageContent, useReplyTo } from './MessageContent.js';
import { MessageBanners } from './MessageBanners.js';
import { MessageReaderSkeleton } from './Skeleton.js';
import { ThreadSender } from './ThreadSender.js';

/** The own address and the shared / delegated mailbox shown ("Ich"). */
function useOwnAddrs(): string[] {
  const ownEmail = useOwnEmail();
  const mailbox = useActiveMailbox();
  return useMemo(() => [ownEmail, mailbox.entry?.email ?? ''], [ownEmail, mailbox.entry?.email]);
}

/** Sender name of a card: display name or address, own mail as "Ich" (threadSender). */
function useSenderLabel(): (m: ThreadMessage) => string {
  const t = useT();
  const own = useOwnAddrs();
  return (m) => threadSender(m, own, t('conv_me')).name;
}

function OpenCard({ summary, active }: { summary: ThreadMessage; active: boolean }) {
  const t = useT();
  const regional = useRegional();
  const ariaKeys = useAriaKeys();
  const senderLabel = useSenderLabel();
  const mailbox = useActiveMailbox();
  const { base, readOnly } = mailbox;
  const { data: folders = [] } = useQuery({ queryKey: mailbox.foldersKey, queryFn: () => api.get<Folder[]>(`${base}/folders`) });
  const { data: msg, isError } = useQuery({
    queryKey: ['message', summary.id],
    // the card marks read itself (immediately / after a delay / manually), like the reading pane
    queryFn: () => api.get<Message>(`${base}/messages/${summary.id}?markRead=false`),
  });
  useAutoMarkRead(msg, base, readOnly);
  const [imagesShown, setImagesShown] = useState(false);
  const reply = useReplyTo(msg, imagesShown);
  // the reply keys answer the card opened last
  useShortcutHandlers(active ? {
    'mail.reply': () => reply('reply'),
    'mail.replyAll': () => reply('replyAll'),
    'mail.forward': () => reply('forward'),
  } : {});

  const buttons = [
    { mode: 'reply' as const, label: t('reply'), icon: <Reply size={14} />, keys: ariaKeys('mail.reply') },
    { mode: 'replyAll' as const, label: t('reply_all'), icon: <ReplyAll size={14} />, keys: ariaKeys('mail.replyAll') },
    { mode: 'forward' as const, label: t('forward'), icon: <Forward size={14} />, keys: ariaKeys('mail.forward') },
  ];
  return (
    <article aria-label={senderLabel(summary)} className="border-b border-line">
      <div className="px-6 pt-3 pb-2 flex items-start gap-3">
        <div className="flex-1 min-w-0 text-sm">
          <p className="font-medium text-fg truncate" title={senderLabel(summary)}>{senderLabel(summary)}</p>
          <p className="text-xs text-fg-subtle truncate" title={`<${summary.fromAddr}>${msg && msg.toAddrs.length > 0 ? ` · ${msg.toAddrs.join(', ')}` : ''}`}>&lt;{summary.fromAddr}&gt;{msg && msg.toAddrs.length > 0 && <> · {msg.toAddrs.join(', ')}</>}</p>
          <p className="text-xs text-fg-subtle">{formatLongDateTime(new Date(summary.date), regional)}</p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {buttons.map((b) => (
            <button key={b.mode} type="button" onClick={() => reply(b.mode)} disabled={!msg}
              aria-label={b.label} title={b.label} aria-keyshortcuts={active ? b.keys : undefined}
              className="p-1.5 rounded text-fg-muted hover:bg-surface-2 hover:text-fg transition-colors disabled:opacity-50">
              {b.icon}
            </button>
          ))}
        </div>
      </div>
      {msg ? (
        <>
          {/* spam / receipt / draft / scheduled — judged by the message's own folder */}
          <MessageBanners msg={msg} folder={folders.find((f) => f.id === summary.folderId)} />
          <MessageContent msg={msg} onShowExternalChange={setImagesShown} scrollClassName="px-6 py-4" />
        </>
      )
        : <p role={isError ? 'alert' : 'status'} className="px-6 py-3 text-xs text-fg-subtle">{t(isError ? 'conv_load_error' : 'conv_loading')}</p>}
    </article>
  );
}

export function ConversationReader({ threadId }: { threadId: string }) {
  const t = useT();
  const regional = useRegional();
  const order = usePreferences((s) => s.prefs.view.conversationOrder);
  const own = useOwnAddrs();
  const { data, isLoading, isFetching, refetch } = useThread(threadId);
  /** cards opened by the user (null = only the default one) and the one opened last */
  const [opened, setOpened] = useState<string[] | null>(null);
  const [active, setActive] = useState<string | null>(null);

  if (isLoading) return <MessageReaderSkeleton />;
  if (!data || data.length === 0) {
    return (
      <div role="alert" className="flex-1 flex items-center justify-center bg-surface p-6">
        <div className="text-center max-w-sm">
          <AlertCircle size={32} className="mx-auto text-danger-fg mb-2" aria-hidden="true" />
          <p className="text-sm font-medium text-fg">{t('conv_load_error')}</p>
          <button type="button" onClick={() => { void refetch(); }} disabled={isFetching}
            className="btn-secondary text-xs mt-4 inline-flex items-center gap-1.5 disabled:opacity-50">
            <RefreshCw size={13} className={isFetching ? 'animate-spin' : ''} aria-hidden="true" /> {t('conv_retry')}
          </button>
        </div>
      </div>
    );
  }

  const first = defaultOpenId(data, order);
  const openIds = opened ?? (first ? [first] : []);
  const activeId = active ?? first;
  const subject = cardStack(data, 'newestFirst')[0]?.subject || t('conv_no_subject');
  const expand = (id: string) => { setOpened([...openIds, id]); setActive(id); };

  return (
    <div className="flex-1 flex flex-col bg-surface overflow-hidden">
      <div className="px-6 py-4 border-b border-line shrink-0 animate-page-in">
        <h2 className="text-lg font-semibold text-fg">{subject}</h2>
      </div>
      <div className="flex-1 overflow-y-auto" aria-label={fmt(t('conv_reader'), { subject })}>
        {cardStack(data, order).map((m) => (openIds.includes(m.id) ? (
          <OpenCard key={m.id} summary={m} active={m.id === activeId} />
        ) : (
          <button key={m.id} type="button" aria-expanded={false} onClick={() => expand(m.id)}
            className="w-full text-left px-6 py-2.5 border-b border-line flex items-center gap-3 text-sm hover:bg-surface-2 transition-colors">
            <ThreadSender m={m} own={own} className={`w-40 shrink-0 ${m.flags.includes('\\Seen') ? 'text-fg-muted' : 'font-semibold text-fg'}`} />
            <span className="flex-1 min-w-0 truncate text-fg-subtle" title={m.preview || m.subject || t('conv_no_subject')}>{m.preview || m.subject || t('conv_no_subject')}</span>
            <span className="shrink-0 text-xs text-fg-subtle">{formatListDate(new Date(m.date), new Date(), regional, t('search_suggest_yesterday'))}</span>
          </button>
        )))}
      </div>
    </div>
  );
}
