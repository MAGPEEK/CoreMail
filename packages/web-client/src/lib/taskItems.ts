/**
 * 9.4: "Gekennzeichnete Elemente und Aufgaben" — tasks and flagged mails in one
 * list (filters Aktiv / Überfällig / Abgeschlossen, sorted by due date), plus the
 * work-hours fields of the task form. Pure — unit-tested with `node --test`.
 */
import { isOverdue } from './followUp.ts';
import { instantToWallClock } from './zonedTime.ts';

/** Task dates are calendar days (stored as UTC midnight): overdue when the day is before today in the zone. */
function taskOverdue(dueDate: string | null, now: Date, tz: string): boolean {
  return !!dueDate && dueDate.slice(0, 10) < instantToWallClock(now.toISOString(), tz).date;
}

export type ItemFilter = 'active' | 'overdue' | 'completed';

export interface TaskLike {
  id: string;
  subject: string;
  status: string;
  dueDate: string | null;
  startDate?: string | null;
  priority?: string;
  percentComplete?: number;
}

export interface FlaggedMailLike {
  id: string;
  subject: string;
  fromName: string;
  fromAddr: string;
  folderName: string;
  flagStatus: string;
  flagDueAt: string | null;
  flagStartAt: string | null;
}

export interface CombinedItem {
  kind: 'task' | 'mail';
  id: string;
  subject: string;
  dueAt: string | null;
  startAt: string | null;
  completed: boolean;
  overdue: boolean;
  /** Mail: sender and folder; task: priority. */
  detail: string;
  priority: string;
  percentComplete: number;
}

function fromTask(t: TaskLike, now: Date, tz: string): CombinedItem {
  const completed = t.status === 'COMPLETED';
  return {
    kind: 'task', id: t.id, subject: t.subject, dueAt: t.dueDate, startAt: t.startDate ?? null, completed,
    overdue: !completed && taskOverdue(t.dueDate, now, tz), detail: '', priority: t.priority ?? 'NORMAL',
    percentComplete: t.percentComplete ?? (completed ? 100 : 0),
  };
}

function fromMail(m: FlaggedMailLike, now: Date, tz: string): CombinedItem {
  const completed = m.flagStatus === 'complete';
  return {
    kind: 'mail', id: m.id, subject: m.subject || '(Kein Betreff)', dueAt: m.flagDueAt, startAt: m.flagStartAt, completed,
    overdue: !completed && isOverdue(m.flagDueAt, now, tz),
    detail: `${m.fromName || m.fromAddr} · ${m.folderName}`, priority: 'NORMAL', percentComplete: completed ? 100 : 0,
  };
}

const FILTERS: Record<ItemFilter, (i: CombinedItem) => boolean> = {
  active: (i) => !i.completed,
  overdue: (i) => i.overdue,
  completed: (i) => i.completed,
};

/** Tasks + flagged mails for a filter, due date ascending (no due date last), then subject. */
export function combineItems(
  tasks: readonly TaskLike[],
  mails: readonly FlaggedMailLike[],
  filter: ItemFilter,
  now: Date,
  timeZone: string,
): CombinedItem[] {
  const all = [...tasks.map((t) => fromTask(t, now, timeZone)), ...mails.map((m) => fromMail(m, now, timeZone))];
  return all.filter(FILTERS[filter]).sort((a, b) => {
    if (a.dueAt !== b.dueAt) {
      if (a.dueAt === null) return 1;
      if (b.dueAt === null) return -1;
      return new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime();
    }
    return a.subject.localeCompare(b.subject, 'de');
  });
}

/** Minutes → hours text of the form ("1,5"); '' for none. */
export function formatWorkHours(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return '';
  const hours = Math.round((minutes / 60) * 100) / 100;
  return String(hours).replace('.', ',');
}

/** Hours text ("1,5", "2.25", "3") → minutes; null for empty, undefined for invalid input. */
export function parseWorkHours(text: string): number | null | undefined {
  const t = text.trim().replace(',', '.');
  if (t === '') return null;
  if (!/^\d+(\.\d+)?$/.test(t)) return undefined;
  return Math.round(Number(t) * 60);
}

// ── 10.19: lists, smart lists, subtasks ───────────────────────────────────────

export type SmartListId = 'today' | 'planned' | 'important' | 'flagged' | 'completed';

export interface ListedTask extends TaskLike {
  listId?: string | null;
  parentId?: string | null;
  sortOrder?: number;
  completedAt?: string | null;
}

const bySort = (a: ListedTask, b: ListedTask): number =>
  (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.subject.localeCompare(b.subject, 'de');

const byDue = (a: ListedTask, b: ListedTask): number => {
  if (a.dueDate !== b.dueDate) {
    if (!a.dueDate) return 1;
    if (!b.dueDate) return -1;
    return a.dueDate.slice(0, 10) < b.dueDate.slice(0, 10) ? -1 : a.dueDate.slice(0, 10) > b.dueDate.slice(0, 10) ? 1 : 0;
  }
  return bySort(a, b);
};

/** Top-level tasks only: subtasks show in the detail of their parent. */
const topLevel = <T extends ListedTask>(tasks: readonly T[]): T[] => tasks.filter((t) => !t.parentId);
const isOpen = (t: ListedTask): boolean => t.status !== 'COMPLETED';

/** Tasks of one smart list (not "flagged": those are mails). Today = due today or overdue. */
export function smartListTasks<T extends ListedTask>(
  tasks: readonly T[], id: Exclude<SmartListId, 'flagged'>, now: Date, timeZone: string,
): T[] {
  const today = instantToWallClock(now.toISOString(), timeZone).date;
  const top = topLevel(tasks);
  switch (id) {
    case 'today': return top.filter((t) => isOpen(t) && !!t.dueDate && t.dueDate.slice(0, 10) <= today).sort(byDue);
    case 'planned': return top.filter((t) => isOpen(t) && !!t.dueDate).sort(byDue);
    case 'important': return top.filter((t) => isOpen(t) && t.priority === 'HIGH').sort(byDue);
    case 'completed': return top.filter((t) => !isOpen(t)).sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''));
  }
}

/** Open and completed top-level tasks of a list, in the order of the list. */
export function listTasks<T extends ListedTask>(tasks: readonly T[], listId: string): { open: T[]; done: T[] } {
  const own = topLevel(tasks).filter((t) => t.listId === listId).sort(bySort);
  return { open: own.filter(isOpen), done: own.filter((t) => !isOpen(t)) };
}

/** Open top-level tasks per list. */
export function openCounts(tasks: readonly ListedTask[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of topLevel(tasks)) if (isOpen(t) && t.listId) counts.set(t.listId, (counts.get(t.listId) ?? 0) + 1);
  return counts;
}

/** Count per smart list (flagged mails are counted by the caller). */
export function smartCounts(tasks: readonly ListedTask[], now: Date, timeZone: string): Record<Exclude<SmartListId, 'flagged'>, number> {
  return {
    today: smartListTasks(tasks, 'today', now, timeZone).length,
    planned: smartListTasks(tasks, 'planned', now, timeZone).length,
    important: smartListTasks(tasks, 'important', now, timeZone).length,
    completed: smartListTasks(tasks, 'completed', now, timeZone).length,
  };
}

export function subtasksOf<T extends ListedTask>(tasks: readonly T[], parentId: string): T[] {
  return tasks.filter((t) => t.parentId === parentId).sort(bySort);
}

/** "2/5" progress of a task's steps; null without steps. */
export function subtaskProgress(tasks: readonly ListedTask[], parentId: string): { done: number; total: number } | null {
  const steps = tasks.filter((t) => t.parentId === parentId);
  return steps.length ? { done: steps.filter((t) => !isOpen(t)).length, total: steps.length } : null;
}

/** Groups tasks (already ordered by due date) into days; tasks without a day come last. */
export function groupByDay<T extends ListedTask>(tasks: readonly T[]): Array<{ day: string | null; tasks: T[] }> {
  const groups: Array<{ day: string | null; tasks: T[] }> = [];
  for (const t of tasks) {
    const day = t.dueDate ? t.dueDate.slice(0, 10) : null;
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.tasks.push(t);
    else groups.push({ day, tasks: [t] });
  }
  return groups;
}

/** New order after moving `id` to the place of `overId` (drag within a list); same array when nothing changes. */
export function reorderIds(ids: readonly string[], id: string, overId: string): string[] {
  const from = ids.indexOf(id);
  const to = ids.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return [...ids];
  const next = [...ids];
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

/** "today" / "tomorrow" / "yesterday" for a calendar day relative to `today` (both YYYY-MM-DD), else null. */
export function relativeDay(day: string, today: string): 'today' | 'tomorrow' | 'yesterday' | null {
  const diff = Math.round((Date.parse(`${day}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
  return diff === 0 ? 'today' : diff === 1 ? 'tomorrow' : diff === -1 ? 'yesterday' : null;
}

/** Calm preset colours of a task list (first = default of the server). */
export const LIST_COLORS: ReadonlyArray<{ value: string }> = [
  { value: '#0078D4' }, { value: '#2A9D8F' }, { value: '#3A8F5C' }, { value: '#C9A227' },
  { value: '#D9822B' }, { value: '#C94F4F' }, { value: '#7B61C4' }, { value: '#7A8590' },
];
