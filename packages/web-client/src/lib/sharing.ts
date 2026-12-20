import type { ShareAccess, ShareMember, SharePerson } from '../api/types.js';

/**
 * 10.23: pure helpers of shared task lists and notebooks. A list or notebook from a server
 * without sharing carries no `access`: it is the caller's own.
 */

export interface Shareable { access?: ShareAccess | undefined; owner?: SharePerson | null | undefined; members?: readonly ShareMember[] | undefined }

export const accessOf = (x: Shareable | null | undefined): ShareAccess => x?.access ?? 'owner';
/** Create, edit, complete, delete inside it (owner and WRITE). */
export const canWrite = (x: Shareable | null | undefined): boolean => accessOf(x) !== 'read';
export const isOwner = (x: Shareable | null | undefined): boolean => accessOf(x) === 'owner';
/** Shared with others (as owner) or with me (as grantee): sharing UI shows. */
export const isShared = (x: Shareable | null | undefined): boolean => !isOwner(x) || (x?.members?.length ?? 0) > 1;
/** Owner of the list; null for the caller's own ones. */
export const ownerKey = (x: Shareable | null | undefined): string => x?.owner?.id ?? 'me';
/** Tasks and notes move only between collections of one owner. */
export const sameOwner = (a: Shareable | null | undefined, b: Shareable | null | undefined): boolean => ownerKey(a) === ownerKey(b);

/** Avatars of a header: the first `max` members and how many more there are. */
export function memberAvatars(members: readonly ShareMember[] | undefined, max = 3): { shown: ShareMember[]; more: number } {
  const all = members ?? [];
  return { shown: all.slice(0, max), more: Math.max(0, all.length - max) };
}

/** Who a task of this list can be given to: owner and members, each once. */
export function assigneeCandidates(list: Shareable | null | undefined): SharePerson[] {
  const out = new Map<string, SharePerson>();
  for (const m of list?.members ?? []) out.set(m.id, { id: m.id, name: m.name, email: m.email });
  return [...out.values()];
}

/** Smart lists show own tasks and tasks assigned to me in shared lists. */
export function inSmartLists(task: { assigneeId?: string | null | undefined }, list: Shareable | null | undefined, meId: string | null): boolean {
  return isOwner(list) || (!!meId && task.assigneeId === meId);
}

/** The name to show for a person; the address when there is no name. */
export const personName = (p: { name: string; email: string }): string => p.name.trim() || p.email;

/** True for the answer of a note save that lost against a newer version (409 NOTE_CONFLICT). */
export const isNoteConflict = (err: unknown): boolean => {
  const e = err as { status?: number; code?: string } | null;
  return !!e && (e.code === 'NOTE_CONFLICT' || (e.status === 409 && e.code === undefined));
};

export interface NoteContent { subject: string; bodyHtml: string | null; categories: readonly string[] }

/**
 * What an open editor does with refetched data: the same version or a busy editor (save pending, running or
 * lost) → keep; a newer version with the content the editor shows (pin, move) → adopt its updatedAt; a newer
 * version with other content → reload the editor from it. updatedAt is never adopted while the content differs.
 */
export function refetchAction(base: string, incoming: NoteContent & { updatedAt: string }, known: NoteContent, busy: boolean): 'keep' | 'adopt' | 'reload' {
  if (busy || !incoming.updatedAt || incoming.updatedAt === base) return 'keep';
  const same = incoming.subject === known.subject && incoming.bodyHtml === known.bodyHtml && incoming.categories.join('\u0000') === known.categories.join('\u0000');
  return same ? 'adopt' : 'reload';
}
