/**
 * 10.10: the messages of a conversation (GET /threads/:id, all folders except
 * Trash / Junk, date ascending) of the mailbox shown. Cached under
 * ['messages', 'thread', …] so every list invalidation refreshes it too.
 */
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client.js';
import type { ThreadMessage } from '../api/types.js';
import type { MailboxContext } from './useActiveMailbox.js';
import { useActiveMailbox } from './useActiveMailbox.js';

export function threadQuery(mailbox: Pick<MailboxContext, 'key' | 'base'>, threadId: string) {
  return {
    queryKey: ['messages', 'thread', mailbox.key, threadId] as const,
    queryFn: () => api.get<{ messages: ThreadMessage[] }>(`${mailbox.base}/threads/${encodeURIComponent(threadId)}`)
      .then((r) => r.messages),
  };
}

export function useThread(threadId: string) {
  return useQuery(threadQuery(useActiveMailbox(), threadId));
}
