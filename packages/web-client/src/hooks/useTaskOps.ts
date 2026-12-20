import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { SharePerson, Task, TaskAttachment, TaskList } from '../api/types.js';

export const TASKS_KEY = ['tasks', 'all'] as const;
export const LISTS_KEY = ['task-lists'] as const;

/** 10.23: every cached task list of the page (all, one shared list, assigned to me) — not the comments. */
const TASK_ARRAYS = { queryKey: ['tasks'] as const, predicate: (q: { queryKey: readonly unknown[] }) => q.queryKey[1] !== 'comments' };

/** Server order step (storage reorders to 1000, 2000, …). */
const STEP = 1000;

/**
 * 10.19: every write of the tasks page. Each one updates the cached lists at once,
 * sends the request and puts the old data back with an error toast when it fails;
 * afterwards the caches are read again (the server decides status rules, the next
 * task of a series, order).
 */
export function useTaskOps() {
  const qc = useQueryClient();
  return useMemo(() => {
    const apply = async <R,>(
      change: { tasks?: (all: Task[]) => Task[]; lists?: (all: TaskList[]) => TaskList[] },
      call: () => Promise<R>,
    ): Promise<R | undefined> => {
      await Promise.all([qc.cancelQueries({ queryKey: ['tasks'] }), qc.cancelQueries({ queryKey: LISTS_KEY })]);
      const prevTasks = qc.getQueriesData<Task[]>(TASK_ARRAYS);
      const prevLists = qc.getQueryData<TaskList[]>(LISTS_KEY);
      const changeTasks = change.tasks;
      if (changeTasks) qc.setQueriesData<Task[]>(TASK_ARRAYS, (old) => (Array.isArray(old) ? changeTasks(old) : old));
      if (change.lists && prevLists) qc.setQueryData(LISTS_KEY, change.lists(prevLists));
      try {
        return await call();
      } catch (err) {
        for (const [key, data] of prevTasks) qc.setQueryData(key, data);
        if (prevLists) qc.setQueryData(LISTS_KEY, prevLists);
        toast.error((err as Error).message);
        return undefined;
      } finally {
        void qc.invalidateQueries({ queryKey: ['tasks'] });
        void qc.invalidateQueries({ queryKey: LISTS_KEY });
        void qc.invalidateQueries({ queryKey: ['follow-up'] });
      }
    };
    const withChildren = (all: Task[], id: string): Set<string> =>
      new Set([id, ...all.filter((t) => t.parentId === id).map((t) => t.id)]);

    return {
      /** 10.23: give a task to a member of its list (null = nobody). */
      assign: (id: string, person: SharePerson | null) => apply(
        { tasks: (all) => all.map((t) => (t.id === id ? { ...t, assigneeId: person?.id ?? null, assignee: person } : t)) },
        () => api.patch(`/tasks/${id}`, { assigneeId: person?.id ?? null }),
      ),

      /** 10.23: a member leaves a list shared with them. */
      leaveList: (id: string) => apply({
        lists: (all) => all.filter((l) => l.id !== id),
        tasks: (all) => all.filter((t) => t.listId !== id),
      }, () => api.delete(`/task-lists/${id}/shares/me`)),

      /** PUT a partial task; the cache shows the patch (plus `local` extras) meanwhile. */
      patch: (id: string, patch: Record<string, unknown>, local: Partial<Task> = {}) =>
        apply({ tasks: (all) => all.map((t) => (t.id === id ? { ...t, ...(patch as Partial<Task>), ...local } : t)) }, () => api.put(`/tasks/${id}`, patch)),

      /** 10.21: "Mein Tag": `day` = the user's local day, null removes the task from it. */
      setMyDay: (id: string, day: string | null) => apply(
        { tasks: (all) => all.map((t) => (t.id === id ? { ...t, myDayDate: day } : t)) },
        () => api.put(`/tasks/${id}`, { myDayDate: day }),
      ),

      /** 10.21: attach a file (multipart field "file"); the server's refusal (type, size, limit) shows as a toast. */
      addFile: (id: string, file: File) => {
        const form = new FormData();
        form.append('file', file);
        return apply({}, () => api.postForm<TaskAttachment>(`/tasks/${id}/attachments`, form));
      },

      removeFile: (id: string, attId: string) => apply(
        { tasks: (all) => all.map((t) => (t.id === id ? { ...t, attachments: (t.attachments ?? []).filter((a) => a.id !== attId) } : t)) },
        () => api.delete(`/tasks/${id}/attachments/${attId}`),
      ),

      complete: (task: Task, done: boolean) => {
        const status = done ? 'COMPLETED' : 'NOT_STARTED';
        return apply({
          tasks: (all) => all.map((t) => (t.id === task.id
            ? { ...t, status, percentComplete: done ? 100 : 0, completedAt: done ? new Date().toISOString() : null }
            : t)),
        }, () => api.put(`/tasks/${task.id}`, { status }));
      },

      /** Flagged mail of the follow-up list: completing it completes its flag. */
      completeMail: (id: string, done: boolean) => apply({}, () => api.put('/mail/follow-up', { ids: [id], status: done ? 'complete' : 'flagged' })),

      create: (payload: Record<string, unknown>) => apply({}, () => api.post<Task>('/tasks', payload)),

      remove: (id: string) => apply(
        { tasks: (all) => { const gone = withChildren(all, id); return all.filter((t) => !gone.has(t.id)); } },
        () => api.delete(`/tasks/${id}`),
      ),

      move: (id: string, listId: string) => apply({
        tasks: (all) => { const moved = withChildren(all, id); return all.map((t) => (moved.has(t.id) ? { ...t, listId, ...(t.id === id ? { sortOrder: Number.MAX_SAFE_INTEGER } : {}) } : t)); },
      }, () => api.post(`/tasks/${id}/move`, { listId })),

      reorder: (listId: string, ids: string[]) => apply({
        tasks: (all) => all.map((t) => { const i = ids.indexOf(t.id); return i < 0 ? t : { ...t, sortOrder: (i + 1) * STEP }; }),
      }, () => api.post('/tasks/reorder', { listId, ids })),

      createList: (name: string, color: string) => apply({}, () => api.post<TaskList>('/task-lists', { name, color })),

      patchList: (id: string, patch: { name?: string; color?: string }) => apply(
        { lists: (all) => all.map((l) => (l.id === id ? { ...l, ...patch } : l)) },
        () => api.patch(`/task-lists/${id}`, patch),
      ),

      removeList: (id: string) => apply({
        lists: (all) => all.filter((l) => l.id !== id),
        tasks: (all) => all.filter((t) => t.listId !== id),
      }, () => api.delete(`/task-lists/${id}`)),

      reorderLists: (ids: string[]) => apply({
        lists: (all) => ids.map((id, i) => ({ ...all.find((l) => l.id === id)!, sortOrder: (i + 1) * STEP })).filter((l) => l.id),
      }, () => api.post('/task-lists/reorder', { ids })),
    };
  }, [qc]);
}

export type TaskOps = ReturnType<typeof useTaskOps>;
