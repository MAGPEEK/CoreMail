/**
 * Mail actions with undo: delete (→ Trash), archive, move and
 * mark-as-junk show an 8 s "Undo" toast (also `z`). Undo moves every message
 * back to the folder it came from — selections spanning several folders
 * (search results) are restored folder by folder. Permanent deletes
 * (Shift+Del, or deleting inside Trash) ask for confirmation and offer no undo.
 */
import { useCallback } from 'react';
import { useQueryClient, type InfiniteData } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { Folder, MessagesResponse, ThreadActionBody, ThreadMessage } from '../api/types.js';
import { toastError } from '../lib/errors.js';
import { planUndo, splitDelete, type MessageLocation, type MailUndoableAction } from '../lib/undo-stack.js';
import { showUndoToast } from '../components/UndoToast.js';
import { translate, fmt } from '../i18n/useT.js';
import { confirmDialog } from '../lib/confirm.js';
import type { TranslationKey } from '../i18n/translations.js';
import { useUiStore } from '../store/ui.js';
import {
  mailApiBase, mailboxKey, foldersQueryKey, isReadOnlyMailbox, READ_ONLY_HINT,
  type AccessibleMailboxEntry, type MailboxRef,
} from '../lib/mailboxContext.js';
import { ACCESSIBLE_MAILBOXES_KEY } from './useActiveMailbox.js';
import { threadQuery } from './useThread.js';
import { threadIdsInFolder } from '../lib/conversationView.js';

type BulkBody = { ids: string[]; action: string; folderId?: string };

const LABELS: Record<MailUndoableAction, [TranslationKey, TranslationKey]> = {
  delete: ['undo_deleted_one', 'undo_deleted_many'],
  archive: ['undo_archived_one', 'undo_archived_many'],
  move: ['undo_moved_one', 'undo_moved_many'],
  spam: ['undo_junk_one', 'undo_junk_many'],
};

function label(action: MailUndoableAction, n: number): string {
  const [one, many] = LABELS[action];
  return n === 1 ? translate(one) : fmt(translate(many), { n });
}

/** Runs async jobs with a small concurrency limit. */
async function inBatches<T>(items: T[], size: number, fn: (it: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

export function useMailActions() {
  const qc = useQueryClient();

  const invalidate = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['messages'] });
    void qc.invalidateQueries({ queryKey: ['folders'] });
  }, [qc]);

  // 9.3: actions run against the mailbox shown in the mail view (read at call time)
  const activeRef = (): MailboxRef => useUiStore.getState().activeMailbox;
  /** Read-only foreign mailbox → explain and refuse (the API answers 403 READ_ONLY too). */
  const refuseReadOnly = useCallback((ref: MailboxRef): boolean => {
    if (!isReadOnlyMailbox(ref, qc.getQueryData<AccessibleMailboxEntry[]>(ACCESSIBLE_MAILBOXES_KEY))) return false;
    toast.error(READ_ONLY_HINT);
    return true;
  }, [qc]);

  // the server takes at most 500 ids per request (B17)
  const bulk = useCallback(async (body: BulkBody, ref: MailboxRef = activeRef()) => {
    for (let i = 0; i < body.ids.length; i += 500) {
      await api.post(`${mailApiBase(ref)}/messages/bulk`, { ...body, ids: body.ids.slice(i, i + 500) });
    }
  }, []);

  const folderIdByName = useCallback((name: string, ref: MailboxRef = activeRef()): string | null => {
    const folders = qc.getQueryData<Folder[]>(foldersQueryKey(ref)) ?? [];
    return folders.find((f) => f.name === name)?.id ?? null;
  }, [qc]);

  /** Permanently deletes (confirmation, no undo). Returns false when cancelled. */
  const deletePermanently = useCallback(async (items: MessageLocation[]): Promise<boolean> => {
    if (items.length === 0) return false;
    const ref = activeRef();
    if (refuseReadOnly(ref)) return false;
    if (!(await confirmDialog({ title: fmt(translate('confirm_mail_purge_title'), { n: items.length }), message: translate('confirm_irreversible'), confirmLabel: translate('confirm_delete') }))) return false;
    try {
      await inBatches(items, 8, (it) => api.delete(`${mailApiBase(ref)}/messages/${it.id}?hard=true`));
      toast.success(translate('deleted_permanent'), { duration: 2000 });
    } catch (err) {
      toastError(err);
    } finally {
      invalidate();
    }
    return true;
  }, [invalidate, refuseReadOnly]);

  /**
   * delete / archive / spam / move with an undo toast. Only messages that
   * actually change folder are part of the undo. Returns false when nothing
   * happened (empty selection or a cancelled confirmation).
   */
  const runWithUndo = useCallback(async (
    action: MailUndoableAction,
    items: MessageLocation[],
    targetFolderId?: string,
  ): Promise<boolean> => {
    if (items.length === 0) return false;
    const ref = activeRef();
    if (refuseReadOnly(ref)) return false;
    let undoable = items;
    if (action === 'delete') {
      const { toTrash, permanent } = splitDelete(items, folderIdByName('Trash', ref));
      if (permanent.length) {
        const done = await deletePermanently(permanent);
        if (!done && toTrash.length === 0) return false;
      }
      undoable = toTrash;
    } else if (action === 'move') {
      if (!targetFolderId) return false;
      undoable = items.filter((i) => i.folderId !== targetFolderId);
    } else if (action === 'archive') {
      const archive = folderIdByName('Archive', ref);
      undoable = items.filter((i) => i.folderId !== archive);
    } else if (action === 'spam') {
      const junk = folderIdByName('Junk', ref);
      undoable = items.filter((i) => i.folderId !== junk);
    }
    if (undoable.length === 0) return items.length > 0;

    const ids = undoable.map((i) => i.id);
    try {
      await bulk({ ids, action, ...(action === 'move' && targetFolderId ? { folderId: targetFolderId } : {}) }, ref);
    } catch (err) {
      toastError(err);
      invalidate();
      return false;
    }
    invalidate();
    // the "Verschieben" menus (selection bar, reader) offer the last targets first
    if (action === 'move' && targetFolderId) useUiStore.getState().noteMoveTarget(targetFolderId);
    // Undo is only offered after the server confirmed the action
    const inboxId = folderIdByName('INBOX', ref);
    showUndoToast({
      message: label(action, ids.length),
      onUndo: async () => {
        try {
          for (const step of planUndo(action, undoable, inboxId)) await bulk(step, ref);
        } finally {
          invalidate();
        }
      },
    });
    return true;
  }, [bulk, deletePermanently, folderIdByName, invalidate, refuseReadOnly]);

  /**
   * read / unread / flag / unflag / pin / unpin (no undo — toggling again reverts);
   * notSpam moves out of Junk to the inbox and trains the spam filter.
   */
  const setState = useCallback(async (action: 'read' | 'unread' | 'flag' | 'unflag' | 'pin' | 'unpin' | 'notSpam', ids: string[]) => {
    if (ids.length === 0) return;
    const ref = activeRef();
    if (refuseReadOnly(ref)) return;
    try { await bulk({ ids, action }, ref); } catch (err) { toastError(err); } finally { invalidate(); }
  }, [bulk, invalidate, refuseReadOnly]);

  /**
   * 10.10: an action on a whole conversation in one folder (POST /threads/:id/actions,
   * no undo). Deleting inside Trash is permanent and asks first, like single mails.
   * `count` = messages of the thread in that folder (confirmation text).
   */
  const threadAction = useCallback(async (threadId: string, body: ThreadActionBody, count = 1): Promise<boolean> => {
    const ref = activeRef();
    if (refuseReadOnly(ref)) return false;
    if (body.action === 'delete' && body.folderId === folderIdByName('Trash', ref)
      && !(await confirmDialog({ title: fmt(translate('confirm_mail_purge_title'), { n: count }), message: translate('confirm_irreversible'), confirmLabel: translate('confirm_delete') }))) return false;
    // the open-message caches of the messages acted on, from the loaded thread (no thread loaded → no card of it open);
    // read before the action — the refetched thread no longer lists moved ones
    const affected = threadIdsInFolder(
      qc.getQueryData<ThreadMessage[]>(threadQuery({ key: mailboxKey(ref), base: mailApiBase(ref) }, threadId).queryKey) ?? [],
      body.folderId,
    );
    try {
      await api.post(`${mailApiBase(ref)}/threads/${encodeURIComponent(threadId)}/actions`, body);
      if (body.action === 'move' && body.targetFolderId) useUiStore.getState().noteMoveTarget(body.targetFolderId);
      return true;
    } catch (err) {
      toastError(err);
      return false;
    } finally {
      invalidate(); // the thread cache lives under ['messages', 'thread', …]
      for (const id of affected) void qc.invalidateQueries({ queryKey: ['message', id] });
    }
  }, [folderIdByName, invalidate, qc, refuseReadOnly]);

  /**
   * Original folders of message ids, looked up in the cached message lists
   * (folder pages and search results); unknown ids fall back to `fallbackFolderId`.
   */
  const locateIds = useCallback((ids: string[], fallbackFolderId: string): MessageLocation[] => {
    const known = new Map<string, string>();
    for (const [, data] of qc.getQueriesData<InfiniteData<MessagesResponse> | ThreadMessage[]>({ queryKey: ['messages'] })) {
      // 10.10: a thread (['messages', 'thread', …]) is a plain array of its messages in all folders
      if (Array.isArray(data)) {
        for (const m of data) if (!known.has(m.id)) known.set(m.id, m.folderId);
        continue;
      }
      for (const page of data?.pages ?? []) {
        for (const m of page.messages ?? []) if (m.folderId && !known.has(m.id)) known.set(m.id, m.folderId);
      }
    }
    return ids.map((id) => ({ id, folderId: known.get(id) ?? fallbackFolderId }));
  }, [qc]);

  /**
   * "Alle als gelesen markieren" of a folder of the shown mailbox (folder pane
   * menu, Ansicht menu of the list): every unread message is marked read (own mailbox: server
   * route; shared / delegated mailboxes: the unread ones of the first 500).
   * Returns how many changed.
   */
  const markFolderRead = useCallback(async (folderId: string): Promise<number> => {
    const ref = activeRef();
    if (refuseReadOnly(ref)) return 0;
    try {
      if (ref.kind === 'own') return (await api.post<{ affected: number }>(`/mail/folders/${folderId}/read-all`, {})).affected;
      // shared / delegated mailbox: page through the whole folder (the route caps a page at 200)
      const unread: string[] = [];
      for (let offset = 0; ; offset += 200) {
        const list = await api.get<{ messages: { id: string; flags: string[] }[] }>(`${mailApiBase(ref)}/folders/${folderId}/messages?limit=200&offset=${offset}`);
        for (const m of list.messages) if (!m.flags.includes('\\Seen')) unread.push(m.id);
        if (list.messages.length < 200) break;
      }
      if (unread.length) await bulk({ ids: unread, action: 'read' }, ref);
      return unread.length;
    } finally {
      invalidate();
    }
  }, [bulk, invalidate, refuseReadOnly]);

  return { runWithUndo, deletePermanently, setState, threadAction, invalidate, locateIds, markFolderRead };
}
