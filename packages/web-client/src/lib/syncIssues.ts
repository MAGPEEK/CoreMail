/**
 * 10.23: the desktop client's sync helper folders (Folder.clientHidden) reach the folder list
 * only while they hold mail (api-gateway lib/client-hidden-folders.ts). Then the bell shows one
 * hint that opens the folder. Pure — unit-tested with `node --test`.
 */
export interface SyncIssueFolder { id: string; parentId: string | null; totalCount: number; clientHidden?: boolean }

export interface SyncIssueNotice {
  /** Messages in all helper folders together. */
  count: number;
  /** The helper folder the hint opens: the one with the most messages. */
  folderId: string;
}

export function syncIssueNotice(folders: readonly SyncIssueFolder[]): SyncIssueNotice | null {
  let count = 0;
  let top: SyncIssueFolder | null = null;
  for (const f of folders) {
    if (!f.clientHidden || f.totalCount <= 0) continue;
    count += f.totalCount;
    if (!top || f.totalCount > top.totalCount) top = f;
  }
  return top ? { count, folderId: top.id } : null;
}

/**
 * 10.24.1: the folder pane leaves helper folders out — unless one holds a normal folder (made by
 * another client), which would otherwise lose its parent and vanish from the tree.
 */
export function keepsVisibleChild(folders: readonly Pick<SyncIssueFolder, 'id' | 'parentId' | 'clientHidden'>[], id: string): boolean {
  const children = folders.filter((f) => f.parentId === id);
  return children.some((c) => !c.clientHidden || keepsVisibleChild(folders, c.id));
}
