/**
 * 10.20: one mail in its own window (/message/<id>, opened by a double-click in
 * the list or "In neuem Fenster öffnen"). Shows the mail with the reading
 * pane's components (MessageContent / MailBody) — no folder pane, no list — in
 * the mailbox the address names (`?mailbox=`, shared / delegated work like in
 * the mail view). Antworten / Allen antworten / Weiterleiten are handed to the
 * window that opened this one (hooks/useMessageWindow.ts), Löschen uses the
 * mail view's delete (undo toast, Trash rules) and closes the window, Esc
 * closes it. The mail is marked read as the reading pane does.
 */
import { useEffect, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Forward, Reply, ReplyAll, Trash2, X } from 'lucide-react';
import { api } from '../api/client.js';
import type { Folder, Message } from '../api/types.js';
import { SmimeLine } from '../components/MessageBanners.js';
import { MessageContent } from '../components/MessageContent.js';
import { MessageReaderSkeleton } from '../components/Skeleton.js';
import { useActiveMailbox } from '../hooks/useActiveMailbox.js';
import { handOffToOpener } from '../hooks/useMessageWindow.js';
import { useAutoMarkRead } from '../hooks/useReadBehaviour.js';
import { useMailActions } from '../hooks/useMailActions.js';
import { useUiStore } from '../store/ui.js';
import { useRegional } from '../store/preferences.js';
import { formatLongDateTime } from '../lib/regionalFormat.js';
import { mailboxKey, parseMailboxKey } from '../lib/mailboxContext.js';
import { mailPath } from '../lib/mailLinks.js';
import { handOffMessage, isMessageId, messageWindowMailbox, type HandOffMode } from '../lib/messageWindow.js';
import { useT } from '../i18n/useT.js';
import { useActivityShare } from '../hooks/useInactivityLogout.js';

const BTN = 'btn min-h-11 md:min-h-9';

export function MessageWindowPage() {
  useActivityShare();
  const t = useT();
  const qc = useQueryClient();
  const { messageId = '' } = useParams<{ messageId: string }>();
  const { search } = useLocation();
  const valid = isMessageId(messageId);
  const mailboxParam = mailboxKey(messageWindowMailbox(search));
  // the mail view's hooks (actions, read state, API base) follow the active mailbox: this window shows this one
  useState(() => { useUiStore.getState().setActiveMailbox(parseMailboxKey(mailboxParam)); return null; });
  const mailbox = useActiveMailbox();
  const { base, readOnly } = mailbox;
  const { runWithUndo } = useMailActions();
  const regional = useRegional();
  const [gone, setGone] = useState(false);

  const { data: msg, isLoading } = useQuery({
    queryKey: ['message', messageId],
    queryFn: () => api.get<Message>(`${base}/messages/${messageId}?markRead=false`),
    enabled: valid,
  });
  useAutoMarkRead(msg, base, readOnly);

  useEffect(() => {
    document.title = msg ? (msg.subject || t('conv_no_subject')) : '';
  }, [msg, t]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Esc belongs to an open dialog / menu first
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"]')) return;
      window.close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!valid) return <Note text={t('message_window_invalid')} />;
  if (isLoading) return <MessageReaderSkeleton />;
  if (!msg) return <Note text={t('mlx_reader_load_error')} />;

  const handOff = async (mode: HandOffMode) => {
    if (await handOffToOpener(handOffMessage(mode, msg.id, mailbox.ref))) {
      try { (window.opener as Window).focus(); } catch { /* the main window focuses itself */ }
      window.close();
      return;
    }
    // no opener (or it did not answer): the main webmail at the mail
    const link = mailPath(mailbox.ref, msg.folderId, msg.id);
    if (window.open(link, '_blank')) window.close(); else window.location.assign(link);
  };

  const remove = async () => {
    // the delete rules (Trash / permanent) read the folder list of this mailbox
    await qc.ensureQueryData({ queryKey: mailbox.foldersKey, queryFn: () => api.get<Folder[]>(`${base}/folders`) });
    if (!(await runWithUndo('delete', [{ id: msg.id, folderId: msg.folderId }]))) return;
    window.close();
    setGone(true); // a window opened by hand cannot close itself
  };

  if (gone) return <Note text={t('undo_deleted_one')} />;

  return (
    <main className="h-full flex flex-col bg-surface overflow-hidden">
      <div role="toolbar" aria-label={t('reader_actions_label')} className="flex items-center gap-2 px-3 py-2 border-b border-line shrink-0 coremail-no-print">
        <button type="button" className={`${BTN} border border-accent-fg text-accent-fg hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg`}
          onClick={() => { void handOff('reply'); }}>
          <Reply size={16} aria-hidden="true" /> {t('reply')}
        </button>
        <button type="button" className={`${BTN} btn-ghost`} onClick={() => { void handOff('replyAll'); }}>
          <ReplyAll size={16} aria-hidden="true" /> {t('reply_all')}
        </button>
        <button type="button" className={`${BTN} btn-ghost`} onClick={() => { void handOff('forward'); }}>
          <Forward size={16} aria-hidden="true" /> {t('forward')}
        </button>
        <span className="flex-1" />
        <button type="button" className={`${BTN} btn-ghost min-w-11 justify-center`} aria-label={t('mail_cmd_delete')} title={readOnly ? t('mail_hint_read_only') : t('mail_cmd_delete')}
          disabled={readOnly} onClick={() => { void remove(); }}>
          <Trash2 size={16} aria-hidden="true" />
        </button>
        <button type="button" className={`${BTN} btn-ghost min-w-11 justify-center`} aria-label={t('close')} title={t('close')} onClick={() => window.close()}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <SmimeLine key={msg.id} msg={msg} />

      <div className="px-6 py-4 border-b border-line shrink-0">
        <h1 className="text-lg font-semibold leading-snug text-fg mb-3">{msg.subject || t('conv_no_subject')}</h1>
        <div className="space-y-0.5 text-sm">
          <p className="font-medium text-fg">{msg.fromName || msg.fromAddr.split('@')[0]}</p>
          <p className="text-xs text-fg-subtle">&lt;{msg.fromAddr}&gt;</p>
          <p className="text-xs text-fg-subtle">
            An: <span className="text-fg-muted">{msg.toAddrs.join(', ')}</span>
            {msg.ccAddrs?.length > 0 && (<> · CC: <span className="text-fg-muted">{msg.ccAddrs.join(', ')}</span></>)}
          </p>
          <p className="text-xs text-fg-subtle">{formatLongDateTime(new Date(msg.date), regional)}</p>
        </div>
      </div>

      <MessageContent msg={msg} onShowExternalChange={() => undefined} scrollClassName="flex-1 overflow-y-auto px-6 py-4" />
    </main>
  );
}

function Note({ text }: { text: string }) {
  const t = useT();
  return (
    <main className="h-full flex items-center justify-center bg-canvas p-6">
      <div role="status" className="text-center space-y-3 max-w-sm">
        <p className="text-sm text-fg">{text}</p>
        <Link to="/mail" className="btn-secondary text-xs inline-flex">{t('compose_window_back')}</Link>
      </div>
    </main>
  );
}
