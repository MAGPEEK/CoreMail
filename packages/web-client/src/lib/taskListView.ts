/**
 * 10.12: search and sort of the task list (TasksPage). The search matches subject and
 * detail (sender, folder) case-insensitively; "due" sorts by due date (items without one
 * last, ties by title), "title" alphabetically. Pure — unit-tested with `node --test`.
 */
export type TaskSort = 'due' | 'title';

interface ItemLike { subject: string; detail: string; dueAt: string | null }

export function searchAndSort<T extends ItemLike>(items: readonly T[], query: string, sort: TaskSort, locale = 'de'): T[] {
  const q = query.trim().toLocaleLowerCase(locale);
  const hits = q ? items.filter((i) => `${i.subject} ${i.detail}`.toLocaleLowerCase(locale).includes(q)) : [...items];
  const byTitle = (a: T, b: T) => a.subject.localeCompare(b.subject, locale, { sensitivity: 'base' });
  if (sort === 'title') return hits.sort(byTitle);
  return hits.sort((a, b) => {
    if (a.dueAt === b.dueAt) return byTitle(a, b);
    if (!a.dueAt) return 1;
    if (!b.dueAt) return -1;
    return a.dueAt < b.dueAt ? -1 : 1;
  });
}
