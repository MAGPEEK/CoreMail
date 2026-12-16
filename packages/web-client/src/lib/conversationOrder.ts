/**
 * 9.4: message-list order. The server sorts (date/from/subject/size, see
 * api-gateway lib/message-sort.ts). "Group by conversation" lists the server's
 * threads instead (lib/conversationView.ts). No imports — unit-tested.
 */
export type ConversationOrder = 'newestFirst' | 'oldestFirst';

/** Subject without reply/forward prefixes — identifies a conversation (n/p keys). */
export function conversationKey(subject: string): string {
  return subject.replace(/^\s*((re|aw|fwd?|wg|tr|rv|r)\s*(\[\d+\])?\s*:\s*)+/i, '').trim().toLowerCase();
}

export function sortParams(sortBy: string, sortDir: string): string {
  return `sort=${encodeURIComponent(sortBy)}&dir=${sortDir === 'asc' ? 'asc' : 'desc'}`;
}
