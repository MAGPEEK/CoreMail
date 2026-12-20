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
