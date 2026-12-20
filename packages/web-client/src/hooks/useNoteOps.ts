import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { NoteDetail, NoteItem, Notebook } from '../api/types.js';
import type { NoteSort } from '../lib/noteItems.js';

export const NOTES_ROOT = ['notes'] as const;
export const notesKey = (sort: NoteSort) => ['notes', 'list', sort] as const;
export const TRASH_KEY = ['notes', 'trash'] as const;
export const NOTEBOOKS_KEY = ['notebooks'] as const;
export const detailKey = (id: string) => ['note-detail', id] as const;

type NoteListChange = (all: NoteItem[]) => NoteItem[];

/**
 * 10.20: every write of the notes page except the editor's own autosave. Each one
 * updates the cached lists at once, sends the request and puts the old data back
 * with an error toast when it fails; afterwards the caches are read again (the
 * server decides snippet, checklist counts and order).
 */
export function useNoteOps() {
  const qc = useQueryClient();
  return useMemo(() => {
    const apply = async <R,>(
      change: { notes?: NoteListChange; notebooks?: (all: Notebook[]) => Notebook[] },
      call: () => Promise<R>,
    ): Promise<R | undefined> => {
      await Promise.all([qc.cancelQueries({ queryKey: NOTES_ROOT }), qc.cancelQueries({ queryKey: NOTEBOOKS_KEY })]);
      const prevNotes = qc.getQueriesData<NoteItem[]>({ queryKey: NOTES_ROOT });
      const prevBooks = qc.getQueryData<Notebook[]>(NOTEBOOKS_KEY);
      const changeNotes = change.notes;
      if (changeNotes) qc.setQueriesData<NoteItem[]>({ queryKey: NOTES_ROOT }, (old) => (Array.isArray(old) ? changeNotes(old) : old));
      if (change.notebooks && prevBooks) qc.setQueryData(NOTEBOOKS_KEY, change.notebooks(prevBooks));
      try {
        return await call();
      } catch (err) {
        for (const [key, data] of prevNotes) qc.setQueryData(key, data);
        if (prevBooks) qc.setQueryData(NOTEBOOKS_KEY, prevBooks);
        toast.error((err as Error).message);
        return undefined;
      } finally {
        void qc.invalidateQueries({ queryKey: NOTES_ROOT });
        void qc.invalidateQueries({ queryKey: NOTEBOOKS_KEY });
        void qc.invalidateQueries({ queryKey: ['note-detail'] });
      }
    };
    // the editor's baseUpdatedAt follows the note: put the answer into the detail cache at once
    const fresh = (saved: NoteDetail): NoteDetail => { if (saved?.updatedAt) qc.setQueryData(detailKey(saved.id), saved); return saved; };
    const mapNote = (id: string, patch: Partial<NoteItem>): NoteListChange => (all) => all.map((n) => (n.id === id ? { ...n, ...patch } : n));
    const without = (id: string): NoteListChange => (all) => all.filter((n) => n.id !== id);

    return {
      create: (payload: { subject: string; notebookId?: string; categories?: string[] }) => apply({}, () => api.post<NoteDetail>('/notes', payload)),

      /** The editor's autosave: no optimistic change, the caller shows the state and handles a failure. */
      save: async (id: string, patch: Record<string, unknown>) => {
        const saved = await api.patch<NoteDetail>(`/notes/${id}`, patch);
        void qc.invalidateQueries({ queryKey: NOTES_ROOT });
        void qc.invalidateQueries({ queryKey: NOTEBOOKS_KEY });
        return saved;
      },

      pin: (id: string, pinned: boolean) => apply(
        { notes: mapNote(id, { pinnedAt: pinned ? new Date().toISOString() : null }) },
        () => api.patch<NoteDetail>(`/notes/${id}`, { pinned }).then(fresh),
      ),

      move: (id: string, notebookId: string) => apply({ notes: mapNote(id, { notebookId }) }, () => api.patch<NoteDetail>(`/notes/${id}`, { notebookId }).then(fresh)),

      trash: (id: string) => apply({ notes: without(id) }, () => api.delete(`/notes/${id}`)),

      restore: (id: string) => apply({ notes: without(id) }, () => api.post(`/notes/${id}/restore`, {})),

      purge: (id: string) => apply({ notes: without(id) }, () => api.delete(`/notes/${id}?permanent=true`)),

      emptyTrash: () => apply({ notes: (all) => all.filter((n) => !n.deletedAt) }, () => api.post<{ purged: number }>('/notes/trash/empty', {})),

      createNotebook: (name: string, parentId?: string) => apply({}, () => api.post<Notebook>('/notebooks', { name, ...(parentId ? { parentId } : {}) })),

      patchNotebook: (id: string, patch: { name?: string; parentId?: string | null; color?: string | null; sortOrder?: number }) => apply(
        { notebooks: (all) => all.map((n) => (n.id === id ? { ...n, ...patch } : n)) },
        () => api.patch(`/notebooks/${id}`, patch),
      ),

      /** 10.23: a member leaves a notebook shared with them. */
      leaveNotebook: (id: string) => apply({
        notebooks: (all) => all.filter((n) => n.id !== id),
        notes: (all) => all.filter((n) => n.notebookId !== id),
      }, () => api.delete(`/notebooks/${id}/shares/me`)),

      /** Its notes (and those of its sub-notebooks) go to the trash with it. */
      deleteNotebook: (id: string) => apply({
        notebooks: (all) => all.filter((n) => n.id !== id && n.parentId !== id),
        notes: (all) => all.filter((n) => n.notebookId !== id && !(n.notebookId && qc.getQueryData<Notebook[]>(NOTEBOOKS_KEY)?.some((b) => b.id === n.notebookId && b.parentId === id))),
      }, () => api.delete(`/notebooks/${id}`)),
    };
  }, [qc]);
}

export type NoteOps = ReturnType<typeof useNoteOps>;
