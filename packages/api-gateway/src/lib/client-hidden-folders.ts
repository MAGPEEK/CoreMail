/**
 * 10.23: a desktop MAPI client keeps its own sync helper folders (Sync Issues with Conflicts,
 * Local Failures and Server Failures; mapi-server marks them Folder.clientHidden). The webmail
 * lists such a folder only while it, or a helper folder below it, holds mail — then the user
 * sees the problem; an empty one stays out of the way (the client recreates it when deleted).
 */
export interface HideableFolder { id: string; parentId: string | null; totalCount: number; clientHidden?: boolean }

/** Pure: the folders to list (input order kept). */
export function listedFolders<T extends HideableFolder>(folders: readonly T[]): T[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const kept = new Set<string>();
  // A listed folder (a normal one, or a helper folder with mail) keeps every helper folder above it.
  for (const f of folders) {
    if (f.clientHidden && f.totalCount === 0) continue;
    for (let cur = f.parentId ? byId.get(f.parentId) : undefined; cur?.clientHidden && !kept.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      kept.add(cur.id);
    }
  }
  return folders.filter((f) => !f.clientHidden || f.totalCount > 0 || kept.has(f.id));
}
