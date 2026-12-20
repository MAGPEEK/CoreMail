/**
 * 10.20: a mail in a window of its own (double-click in the list, "…" menu of
 * the reading pane → "In neuem Fenster öffnen"). The window is `/message/<id>`
 * (`?mailbox=<key>` for shared / delegated mailboxes); it shows the mail and
 * offers Antworten / Allen antworten / Weiterleiten / Löschen. Reply and
 * forward are handed to the window that opened it (postMessage, same origin,
 * like lib/composePopout.ts) so the answer starts in the main window's normal
 * compose flow; without a live opener the main webmail opens at the mail's
 * deep link. Pure — unit-tested with `node --test`.
 */
import { OWN_MAILBOX, mailboxKey, parseMailboxKey, type MailboxRef } from './mailboxContext.ts';
import { layoutModeForWidth } from './layoutMode.ts';

export const MESSAGE_WINDOW_ROUTE = '/message/:messageId';
const KIND = 'coremail-message';

/** Message ids are cuids; anything else is refused before it reaches a URL or the API. */
export function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
}

/** Phones (single-pane layout) open the mail in the normal reading view instead. */
export function canOpenMessageWindow(viewportWidth: number): boolean {
  return layoutModeForWidth(viewportWidth) !== 'single';
}

export function messageWindowUrl(messageId: string, mailbox: MailboxRef = OWN_MAILBOX): string {
  const base = `/message/${encodeURIComponent(messageId)}`;
  return mailbox.kind === 'own' ? base : `${base}?mailbox=${encodeURIComponent(mailboxKey(mailbox))}`;
}

/** Mailbox of a message window from its query string (`location.search`); anything invalid is the own one. */
export function messageWindowMailbox(search: string): MailboxRef {
  return parseMailboxKey(new URLSearchParams(search).get('mailbox'));
}

/** One window per mail (and mailbox): opening the same mail again focuses its window. */
export function messageWindowName(messageId: string, mailbox: MailboxRef = OWN_MAILBOX): string {
  return `coremail-message-${mailboxKey(mailbox)}-${messageId}`.replace(/[^A-Za-z0-9_-]/g, '-');
}

export type HandOffMode = 'reply' | 'replyAll' | 'forward';
const MODES: readonly string[] = ['reply', 'replyAll', 'forward'];

export type MessageWindowMessage =
  | { kind: typeof KIND; type: 'handoff'; mode: HandOffMode; messageId: string; mailbox: string }
  | { kind: typeof KIND; type: 'accepted'; messageId: string };

export function handOffMessage(mode: HandOffMode, messageId: string, mailbox: MailboxRef = OWN_MAILBOX): MessageWindowMessage {
  return { kind: KIND, type: 'handoff', mode, messageId, mailbox: mailboxKey(mailbox) };
}

export function acceptedMessage(messageId: string): MessageWindowMessage {
  return { kind: KIND, type: 'accepted', messageId };
}

/** Validated message between a message window and its main window, or null (anything else). */
export function parseMessageWindowMessage(data: unknown): MessageWindowMessage | null {
  if (!data || typeof data !== 'object') return null;
  const m = data as Record<string, unknown>;
  if (m['kind'] !== KIND || !isMessageId(m['messageId'])) return null;
  if (m['type'] === 'accepted') return acceptedMessage(m['messageId']);
  if (m['type'] === 'handoff' && typeof m['mode'] === 'string' && MODES.includes(m['mode'])) {
    return handOffMessage(m['mode'] as HandOffMode, m['messageId'], parseMailboxKey(typeof m['mailbox'] === 'string' ? m['mailbox'] : null));
  }
  return null;
}

/** Mailbox of a hand-off message (validated; anything else: own). */
export function handOffMailbox(msg: MessageWindowMessage): MailboxRef {
  return msg.type === 'handoff' ? parseMailboxKey(msg.mailbox) : OWN_MAILBOX;
}
