import { fmt } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { confirmDialog } from '../lib/confirm.js';
import type { QueryClient } from '@tanstack/react-query';
import { useUiStore } from '../store/ui.js';
import {
  summarizeFolderSubtree, folderDeleteConfirmKey, folderDeleteQuery, selectionAfterFolderDelete, type FolderNodeLike,
} from '../lib/folderDelete.js';

const BODY: Record<ReturnType<typeof folderDeleteConfirmKey>, TranslationKey> = {
  folder_delete_confirm: 'confirm_folder_body_empty',
  folder_delete_confirm_mail: 'confirm_folder_body_mail',
  folder_delete_confirm_tree: 'confirm_folder_body_tree',
};

/**
 * Asks before a folder delete, with the number of subfolders and messages that go
 * (lib/folderDelete.ts). Resolves the query string for the DELETE request, or null
 * when the user cancelled.
 */
export async function confirmFolderDelete(
  t: (key: TranslationKey) => string,
  name: string,
  folderId: string,
  all: readonly FolderNodeLike[],
): Promise<string | null> {
  const summary = summarizeFolderSubtree(folderId, all);
  const vars = { name, count: summary.count, subfolders: summary.subfolders };
  const ok = await confirmDialog({
    title: fmt(t('folder_delete_confirm'), vars),
    message: fmt(t(BODY[folderDeleteConfirmKey(summary)]), vars),
    confirmLabel: t('confirm_delete'),
  });
  return ok ? folderDeleteQuery(summary) : null;
}

/**
 * 10.18.0: leave a folder subtree that is being deleted, so no open list refetches a
 * folder that no longer exists (404 toast). Called before the DELETE request: the
 * realtime folder/message events of the delete can arrive before its response.
 */
export function leaveFolderSubtree(ids: readonly string[], parentId: string | null | undefined): void {
  const s = useUiStore.getState();
  const next = selectionAfterFolderDelete(s.selectedFolderId, ids, parentId);
  if (next !== undefined) s.setSelectedFolder(next, 'tree', s.activeMailbox);
}

/** After a successful delete: drop the cached lists of the deleted folders. */
export function forgetFolderSubtree(qc: QueryClient, ids: readonly string[]): void {
  for (const id of ids) qc.removeQueries({ queryKey: ['messages', id] });
}
