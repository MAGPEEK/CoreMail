/**
 * 10.23: while the desktop client's sync helper folders hold mail, the bell lists one hint that
 * opens the fullest of them (lib/syncIssues.ts). Reads the folder list the folder pane already
 * loads (same query key); a growing count adds a new hint.
 */
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client.js';
import type { Folder } from '../api/types.js';
import { SAFETY_REFETCH_MS } from '../lib/realtimeEvents.js';
import { syncIssueNotice } from '../lib/syncIssues.js';
import { hintNotification } from '../lib/notifications.js';
import { mailPath } from '../lib/mailLinks.js';
import { parseMailboxKey } from '../lib/mailboxContext.js';
import { useNotifications } from '../store/notifications.js';
import { fmt, translate } from '../i18n/useT.js';

export function useSyncIssueNotice(): void {
  const { data: folders } = useQuery({
    queryKey: ['folders'],
    queryFn: () => api.get<Folder[]>('/mail/folders'),
    refetchInterval: SAFETY_REFETCH_MS,
  });
  const notice = folders ? syncIssueNotice(folders) : null;
  const count = notice?.count ?? 0;
  const folderId = notice?.folderId ?? '';
  useEffect(() => {
    if (count === 0) return;
    const text = fmt(translate('sync_issue_notice'), { count: String(count) });
    useNotifications.getState().add(
      hintNotification('sync', String(count), text, Date.now(), mailPath(parseMailboxKey('own'), folderId, null)),
    );
  }, [count, folderId]);
}
