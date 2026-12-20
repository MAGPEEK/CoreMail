/**
 * 10.20: browser side of lib/messageWindow.ts.
 *  - openMessageWindow: opens (or focuses) the window of one mail.
 *  - useMessageWindowBridge (main window): a message window hands Antworten /
 *    Allen antworten / Weiterleiten over; the reply starts in the normal compose
 *    flow here, the window gets `accepted` (and closes itself).
 *  - handOffToOpener (message window): posts the hand-off and waits for it.
 */
import { useEffect } from 'react';
import toast from 'react-hot-toast';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client.js';
import type { Message } from '../api/types.js';
import { openReply } from '../components/MessageContent.js';
import { hasLiveOpener, isOwnPopout, trackPopout } from '../components/compose/popoutChannel.js';
import { POPOUT_FEATURES, acceptsMessage, HANDOFF_ACK_MS } from '../lib/composePopout.js';
import { toastError } from '../lib/errors.js';
import { ACCESSIBLE_MAILBOXES_KEY } from './useActiveMailbox.js';
import { isReadOnlyMailbox, mailApiBase, type AccessibleMailboxEntry, type MailboxRef } from '../lib/mailboxContext.js';
import {
  acceptedMessage, handOffMailbox, messageWindowName, messageWindowUrl, parseMessageWindowMessage,
  type MessageWindowMessage,
} from '../lib/messageWindow.js';
import { translate } from '../i18n/useT.js';

/** Opens the mail in its own window; the same mail focuses the window it already has. */
export function openMessageWindow(mailbox: MailboxRef, messageId: string): void {
  const win = window.open('', messageWindowName(messageId, mailbox), POPOUT_FEATURES);
  if (!win) { toast.error(translate('compose_popout_blocked')); return; }
  const url = messageWindowUrl(messageId, mailbox);
  let current = '';
  try { current = win.location.pathname + win.location.search; } catch { /* cross-origin: replace */ }
  if (current !== url) win.location.replace(url);
  trackPopout(win);
  win.focus();
}

export function useMessageWindowBridge(): void {
  const qc = useQueryClient();
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!acceptsMessage(e.origin, window.location.origin, isOwnPopout(e.source))) return;
      const msg = parseMessageWindowMessage(e.data);
      if (!msg || msg.type !== 'handoff') return;
      const source = e.source as Window;
      // answer before the fetch: a slow server must not make the window fall back to a second webmail tab
      source.postMessage(acceptedMessage(msg.messageId), window.location.origin);
      const mailbox = handOffMailbox(msg);
      const base = mailApiBase(mailbox);
      void api.get<Message>(`${base}/messages/${msg.messageId}?markRead=false`).then((m) => {
        const readOnly = isReadOnlyMailbox(mailbox, qc.getQueryData<AccessibleMailboxEntry[]>(ACCESSIBLE_MAILBOXES_KEY));
        if (msg.mode !== 'forward' && !readOnly && !m.flags.includes('\\Answered')) {
          void api.patch(`${base}/messages/${m.id}`, { flags: [...m.flags, '\\Answered'] })
            .then(() => { void qc.invalidateQueries({ queryKey: ['messages'] }); })
            .catch(() => undefined);
        }
        openReply(m, msg.mode, mailbox, false);
        window.focus();
      }).catch(toastError);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [qc]);
}

/** Message window: hands the message to the opener and waits for its `accepted`; false without opener or answer. */
export function handOffToOpener(msg: MessageWindowMessage, ms = HANDOFF_ACK_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const opener = hasLiveOpener() ? (window.opener as Window) : null;
    if (!opener) { resolve(false); return; }
    const done = (ok: boolean) => { clearTimeout(timer); window.removeEventListener('message', onMessage); resolve(ok); };
    const onMessage = (e: MessageEvent) => {
      if (e.source !== opener || !acceptsMessage(e.origin, window.location.origin, true)) return;
      const reply = parseMessageWindowMessage(e.data);
      if (reply?.type === 'accepted' && reply.messageId === msg.messageId) done(true);
    };
    const timer = setTimeout(() => done(false), ms);
    window.addEventListener('message', onMessage);
    opener.postMessage(msg, window.location.origin);
  });
}
