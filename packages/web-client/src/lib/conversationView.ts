/**
 * 10.10: conversation view (Settings → Ansicht "Nach Konversation gruppieren").
 * The list shows one row per server thread (`?view=conversations`), a row
 * expands to the thread's messages (GET /threads/:id), the reading pane stacks
 * them as cards. Pure helpers — no runtime imports, unit-tested.
 */
import type { ConversationsResponse, ConversationSummary, MessagesResponse, ThreadActionBody } from '../api/types.js';
import type { ConversationOrder } from './conversationOrder.js';

/**
 * A conversation page in the shape of a flat list page: `messages` are the
 * rows' newest messages, so paging, selection and the command-target lookups
 * (useTargetMessages, locateIds) keep working on the conversation list.
 */
export type ConversationPage = MessagesResponse & { conversations: ConversationSummary[] };

export function toConversationPage(r: ConversationsResponse): ConversationPage {
  return { messages: r.conversations.map((c) => c.latest), conversations: r.conversations, total: r.total, limit: r.limit, offset: r.offset };
}

/** The count "(n)" and the expand chevron show only for threads with more than one message. */
export function showCount(totalCount: number): boolean {
  return totalCount > 1;
}

/**
 * Sender column of a conversation row: the participants joined with ", ",
 * the user's own address(es) as "Ich" / "Me" (once), known display names
 * instead of addresses.
 */
export function participantsLabel(
  participants: readonly string[], own: readonly string[], me: string, names: Readonly<Record<string, string>> = {},
): string {
  const ownSet = new Set(own.filter(Boolean).map((a) => a.toLowerCase()));
  const out: string[] = [];
  for (const p of participants) {
    const addr = p.toLowerCase();
    const label = ownSet.has(addr) ? me : (names[addr] || p);
    if (!out.includes(label)) out.push(label);
  }
  return out.join(', ');
}

/** Messages newest or oldest first (the server sends them date ascending). */
export function cardStack<T extends { date: string }>(messages: readonly T[], order: ConversationOrder): T[] {
  const sign = order === 'newestFirst' ? -1 : 1;
  return [...messages].sort((a, b) => sign * (Date.parse(a.date) - Date.parse(b.date)));
}

/** The card open when a conversation is shown: the first of the stack (newest, or oldest with "oldestFirst"). */
export function defaultOpenId(messages: readonly { id: string; date: string }[], order: ConversationOrder): string | undefined {
  return cardStack(messages, order)[0]?.id;
}

/**
 * The messages a collapsed row stands for: the thread's messages in this
 * folder — the set the thread actions change, also used where the contract has
 * no thread action (junk, permanent delete, drag into another mailbox).
 */
export function threadIdsInFolder(messages: readonly { id: string; folderId: string }[], folderId: string): string[] {
  return messages.filter((m) => m.folderId === folderId).map((m) => m.id);
}

/** Commands of the toolbar, context menu and keys that act on a whole collapsed row. */
export type ThreadCommand = 'read' | 'unread' | 'flag' | 'unflag' | 'delete' | 'move' | 'archive';

/**
 * Body of POST /threads/:id/actions for a command on a collapsed row in
 * `folderId`. `target` = the destination folder (move) or the Archive folder
 * (archive). null = nothing to send (no target, or the target is this folder).
 */
export function threadActionBody(cmd: ThreadCommand, folderId: string, target?: string | null): ThreadActionBody | null {
  if (cmd === 'move' || cmd === 'archive') {
    if (!target || target === folderId) return null;
    return { folderId, action: 'move', targetFolderId: target };
  }
  return { folderId, action: cmd };
}

/** A command target: `single` = that message alone, not the conversation row it heads. */
export interface RowTarget { id: string; single: boolean }

/**
 * What a list command (Del, Shift+Del, junk, move, flag, read) acts on:
 * the checked rows, else the focused row — a sub-row (`sub-row-…`) is that one
 * message, a collapsed row (`msg-row-…`) its thread in this folder — else the
 * open message (alone, unless a conversation is open in the reading pane).
 */
export function listCommandTargets(
  focusedRowDomId: string | undefined, checkedIds: readonly string[], openId: string | null, openThreadId: string | null,
): RowTarget[] {
  if (checkedIds.length > 0) return checkedIds.map((id) => ({ id, single: false }));
  if (focusedRowDomId?.startsWith('sub-row-')) return [{ id: focusedRowDomId.slice('sub-row-'.length), single: true }];
  if (focusedRowDomId?.startsWith('msg-row-')) return [{ id: focusedRowDomId.slice('msg-row-'.length), single: false }];
  return openId ? [{ id: openId, single: !openThreadId }] : [];
}

/**
 * Trash and Junk list every message as its own row (no chevron, no count,
 * single-message actions) — matched by folder name like the rest of the app.
 */
export function singleMessageFolder(folder: { name: string } | undefined): boolean {
  return folder?.name === 'Trash' || folder?.name === 'Junk';
}

/**
 * Sender of a conversation sub-row / card: the display name with the address,
 * or the address alone. "Ich" for a message in Sent / Drafts, or from an own
 * address outside Inbox / Junk — a spoofed own address in the Inbox keeps its address.
 */
export function threadSender(
  m: { fromAddr: string; fromName?: string | undefined; folderRole: string | null }, own: readonly string[], me: string,
): { name: string; addr: string | null } {
  const role = m.folderRole;
  const fromOwn = own.some((a) => !!a && a.toLowerCase() === m.fromAddr.toLowerCase());
  if (role === 'sent' || role === 'drafts' || (fromOwn && role !== 'inbox' && role !== 'junk')) return { name: me, addr: null };
  return m.fromName ? { name: m.fromName, addr: m.fromAddr } : { name: m.fromAddr, addr: null };
}
