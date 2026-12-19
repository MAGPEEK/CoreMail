/**
 * Which folder right a flag change needs (RFC 4314 §4): \Deleted needs the
 * delete right ("t"), any other flag the edit right ("s"/"w") — for all items,
 * or for the user's own ones. Shared by IMAP STORE and the REST foreign-mailbox routes.
 */
import { canDeleteItem, canEditItem, type FolderAccess } from './folder-permissions.js';

const hasFlag = (list: string[], flag: string): boolean => list.some((f) => f.toLowerCase() === flag.toLowerCase());

/** May the user change a message's flags from `current` to `updated`? `own` = the user created the item. */
export function mayChangeFlags(access: FolderAccess, own: boolean, current: string[], updated: string[]): boolean {
  const changed = [...current.filter((f) => !hasFlag(updated, f)), ...updated.filter((f) => !hasFlag(current, f))];
  const isDeleted = (f: string): boolean => f.toLowerCase() === '\\deleted';
  if (changed.some(isDeleted) && !canDeleteItem(access, own)) return false;
  return !changed.some((f) => !isDeleted(f)) || canEditItem(access, own);
}
