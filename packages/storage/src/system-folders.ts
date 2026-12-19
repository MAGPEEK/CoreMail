/**
 * The system folders of a mailbox: the provisioned default folders at the top
 * level. They cannot be deleted or renamed (IMAP; REST, JMAP and MAPI refuse
 * them as well).
 */
import { DEFAULT_FOLDERS } from './provision-mailbox.js';

export const SYSTEM_FOLDER_NAMES: ReadonlySet<string> = new Set(DEFAULT_FOLDERS.map((f) => f.name));

/** Pure: is this stored folder a system folder (a default folder name at the top level)? */
export function isSystemFolder(folder: { name: string; parentId?: string | null }): boolean {
  return !folder.parentId && SYSTEM_FOLDER_NAMES.has(folder.name);
}
