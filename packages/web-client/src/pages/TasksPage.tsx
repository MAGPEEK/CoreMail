import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Bell, CalendarDays, Flag, Mail, Repeat, Sun } from 'lucide-react';
import {
  closestCenter, DndContext, DragOverlay, MouseSensor, pointerWithin, TouchSensor, useSensor, useSensors,
  type CollisionDetection, type DragEndEvent, type DragStartEvent,
} from '@dnd-kit/core';
import { api } from '../api/client.js';
import type { FlaggedMail, Task, TaskList } from '../api/types.js';
import { PageShell } from '../components/PageShell.js';
import { PaneCard } from '../components/PaneCard.js';
import { QueryState } from '../components/QueryState.js';
import { TaskForm, type TaskPayload } from '../components/tasks/TaskForm.js';
import { TaskListsPane, type Selection } from '../components/tasks/TaskListsPane.js';
import { TaskListPane, type RowModel, type RowSection } from '../components/tasks/TaskListPane.js';
import { TaskDetailPane } from '../components/tasks/TaskDetailPane.js';
import { ShareDialog } from '../components/sharing/ShareDialog.js';
import { AssigneeCell } from '../components/sharing/TaskSharing.js';
import { assigneeCandidates, canWrite, inSmartLists, isOwner, isShared, sameOwner } from '../lib/sharing.js';
import { useAuthStore } from '../store/auth.js';
import { LISTS_KEY, TASKS_KEY, useTaskOps } from '../hooks/useTaskOps.js';
import { useLayoutMode } from '../hooks/useLayoutMode.js';
import { useShortcutHandlers } from '../hooks/useShortcuts.js';
import { useRegional } from '../store/preferences.js';
import {
  combineItems, groupByDay, listTasks, openCounts, parseTaskSort, parseTaskView, relativeDay, reorderIds, smartCounts, smartListSplit, sortTasks, subtaskProgress,
  type CombinedItem, type SmartListId, type TaskSortKey, type TaskViewMode,
} from '../lib/taskItems.js';
import type { QuickAddResult } from '../lib/taskQuickAdd.js';
import { instantToWallClock } from '../lib/zonedTime.js';
import { formatDate, formatDateTime } from '../lib/regionalFormat.js';
import { mailPath } from '../lib/mailLinks.js';
import { OWN_MAILBOX } from '../lib/mailboxContext.js';
import { MAIL_VIEW_COLUMN_CLASS, MAIL_VIEW_ROOT_CLASS } from '../lib/mailLayout.js';
import { queryView } from '../lib/queryView.js';
import { confirmDialog } from '../lib/confirm.js';
import { fmt, useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';

/**
 * Tasks (10.19) — three columns like the mail view: lists (smart lists first),
 * the tasks of the chosen list, the open task. Flagged mails (9.4) are a smart
 * list: completing one completes its flag, opening it goes to the mail.
 * Task reminders fire on the server (hooks/useRealtime.ts shows them).
 */

const SMART_TITLE: Record<SmartListId, TranslationKey> = {
  myday: 'tk_smart_myday', planned: 'tk_smart_planned', important: 'tk_smart_important', flagged: 'tk_smart_flagged',
};
const SMART_ICON: Record<SmartListId, ReactNode> = {
  myday: <Sun size={20} strokeWidth={1.5} />, planned: <CalendarDays size={20} strokeWidth={1.5} />,
  important: <Flag size={20} strokeWidth={1.5} />, flagged: <Mail size={20} strokeWidth={1.5} />,
};
const MAIL_COLOR = '#7A8590';
const DEFAULT_COLOR = '#0078D4';

type Pane = 'lists' | 'tasks' | 'detail';

/** A setting kept in this browser (localStorage); the value is checked by `parse` on read. */
function useStored<T>(key: string, parse: (raw: unknown) => T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => { try { return parse(localStorage.getItem(key)); } catch { return parse(null); } });
  const set = useCallback((v: T) => { setValue(v); try { localStorage.setItem(key, String(v)); } catch { /* private mode: the choice lasts until reload */ } }, [key]);
  return [value, set];
}
const KEY = 'coremail:tasks:';

/** Pointer inside a row wins (drop onto a list); otherwise the nearest one. */
const collision: CollisionDetection = (args) => {
  const within = pointerWithin(args);
  return within.length ? within : closestCenter(args);
};

export function TasksPage() {
  const t = useT();
  const navigate = useNavigate();
  const regional = useRegional();
  const mode = useLayoutMode();
  const ops = useTaskOps();
  const timeZone = regional.timeZone;
  const [selection, setSelection] = useState<Selection>({ kind: 'smart', id: 'myday' });
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [pane, setPane] = useState<Pane>('tasks');
  const [form, setForm] = useState<Task | null>(null);
  const [dragTitle, setDragTitle] = useState<string | null>(null);
  const [sharing, setSharing] = useState<TaskList | null>(null);
  const [assigned, setAssigned] = useState<'all' | 'me'>('all');
  const meId = useAuthStore((s) => s.userId);
  const [viewMode, setViewMode] = useStored<TaskViewMode>(`${KEY}view`, parseTaskView);
  const [sort, setSort] = useStored<TaskSortKey>(`${KEY}sort`, parseTaskSort);
  const [detailPref, setDetailPref] = useStored<boolean>(`${KEY}detail`, (v) => v !== 'false');
  const quickAddRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);

  const listsQuery = useQuery({ queryKey: LISTS_KEY, queryFn: () => api.get<TaskList[]>('/task-lists') });
  const tasksQuery = useQuery({ queryKey: TASKS_KEY, queryFn: () => api.get<Task[]>('/tasks') });
  const mailsQuery = useQuery({ queryKey: ['follow-up', 'all'], queryFn: () => api.get<FlaggedMail[]>('/mail/follow-up?status=all') });
  // own lists in their own order, then the lists shared with me in the server's order (owner, name)
  const lists = useMemo(() => {
    const all = listsQuery.data ?? [];
    return [...all.filter(isOwner).sort((a, b) => a.sortOrder - b.sortOrder), ...all.filter((l) => !isOwner(l))];
  }, [listsQuery.data]);
  const sharedAny = lists.some((l) => !isOwner(l));
  const sharedId = selection.kind === 'list' && lists.some((l) => l.id === selection.id && !isOwner(l)) ? selection.id : null;
  // tasks of a shared list and tasks assigned to me come with their own requests; the page merges them with /tasks
  const sharedTasksQuery = useQuery({ queryKey: ['tasks', 'list', sharedId], queryFn: () => api.get<Task[]>(`/tasks?listId=${sharedId}`), enabled: !!sharedId });
  const assignedQuery = useQuery({ queryKey: ['tasks', 'assigned'], queryFn: () => api.get<Task[]>('/tasks?assigned=me'), enabled: sharedAny });
  const tasks = useMemo(() => {
    const merged = new Map<string, Task>();
    for (const x of [...(tasksQuery.data ?? []), ...(sharedTasksQuery.data ?? []), ...(assignedQuery.data ?? [])]) merged.set(x.id, x);
    return [...merged.values()];
  }, [tasksQuery.data, sharedTasksQuery.data, assignedQuery.data]);
  const listById = useCallback((id: string | null | undefined) => lists.find((l) => l.id === id), [lists]);
  // smart lists: my own tasks plus those assigned to me elsewhere
  const ownTasks = useMemo(() => tasks.filter((x) => inSmartLists(x, listById(x.listId), meId)), [tasks, listById, meId]);
  const mails = useMemo(() => mailsQuery.data ?? [], [mailsQuery.data]);
  const defaultList = lists.filter(isOwner).find((l) => l.isDefault) ?? lists[0];

  const now = useCallback(() => new Date(), []);
  const today = instantToWallClock(new Date().toISOString(), timeZone).date;
  const colorOf = useCallback((listId: string | null | undefined) => lists.find((l) => l.id === listId)?.color ?? DEFAULT_COLOR, [lists]);

  const formatDay = useCallback((day: string): string => {
    const rel = relativeDay(day, today);
    if (rel) return t(`tk_day_${rel}` as TranslationKey);
    // a calendar day: noon UTC so no zone shifts it to the day before
    return formatDate(new Date(`${day}T12:00:00Z`), { ...regional, timeZone: 'UTC' });
  }, [today, regional, t]);
  const formatInstant = useCallback((iso: string) => formatDateTime(new Date(iso), regional), [regional]);

  // ── what the middle pane shows ─────────────────────────────────────────────
  const counts = useMemo(() => openCounts(tasks), [tasks]);
  const smartSource = ownTasks;
  const activeMails = useMemo(() => combineItems([], mails, 'active', new Date(), timeZone), [mails, timeZone]);
  const doneMails = useMemo(() => combineItems([], mails, 'completed', new Date(), timeZone), [mails, timeZone]);
  const smart = useMemo(() => ({ ...smartCounts(smartSource, new Date(), timeZone), flagged: activeMails.length }), [smartSource, timeZone, activeMails]);

  const taskRow = useCallback((task: Task, showList: boolean): RowModel => {
    const done = task.status === 'COMPLETED';
    const progress = subtaskProgress(tasks, task.id);
    const day = task.dueDate?.slice(0, 10);
    const overdue = !done && !!day && day < today;
    const listName = showList ? lists.find((l) => l.id === task.listId) : undefined;
    const taskList = listById(task.listId);
    const writable = canWrite(taskList);
    const parts: ReactNode[] = [];
    const extra: ReactNode[] = [];
    if (listName) extra.push(<span key="list" className="inline-flex items-center gap-1.5"><span className="w-2 h-2 rounded-full" style={{ backgroundColor: listName.color }} aria-hidden="true" />{listName.name}</span>);
    if (task.reminder) extra.push(<Bell key="bell" size={16} strokeWidth={1.5} aria-label={t('tk_reminder_set')} />);
    if (task.rrule) extra.push(<Repeat key="repeat" size={16} strokeWidth={1.5} aria-label={t('tk_chip_repeat')} />);
    if (task.categories?.length) extra.push(<span key="cat">{task.categories.join(', ')}</span>);
    if (listName) parts.push(<span key="list" className="inline-flex items-center gap-1.5"><span className="w-2 h-2 rounded-full" style={{ backgroundColor: listName.color }} aria-hidden="true" />{listName.name}</span>);
    if (day) parts.push(<span key="due" className={overdue ? 'text-danger-fg' : ''}>{overdue ? `${t('tk_overdue')} · ` : ''}{formatDay(day)}</span>);
    if (progress) parts.push(<span key="steps" className="tabular-nums" title={fmt(t('tk_steps_progress'), progress)}>{progress.done}/{progress.total}</span>);
    if (task.reminder) parts.push(<Bell key="bell" size={16} strokeWidth={1.5} aria-label={t('tk_reminder_set')} />);
    if (task.rrule) parts.push(<Repeat key="repeat" size={16} strokeWidth={1.5} aria-label={t('tk_chip_repeat')} />);
    if (task.categories?.length) parts.push(<span key="cat">{task.categories.join(', ')}</span>);
    return {
      rowKey: `task:${task.id}`,
      dragId: writable ? `task:${task.id}` : undefined,
      readOnly: !writable,
      ...(taskList && isShared(taskList) ? {
        assignee: (
          <AssigneeCell
            assignee={task.assignee}
            candidates={assigneeCandidates(taskList)}
            canEdit={writable}
            taskName={task.subject}
            onAssign={(person) => { void ops.assign(task.id, person); }}
          />
        ),
      } : {}),
      title: task.subject,
      done,
      color: colorOf(task.listId),
      toggleLabel: t(done ? 'pim_mark_not_done' : 'pim_mark_done'),
      due: { text: day ? formatDay(day) : '', overdue },
      steps: progress ? fmt(t('tk_steps_count'), progress) : undefined,
      extra: extra.length ? extra : undefined,
      important: task.priority === 'HIGH',
      importantLabel: t('tk_important'),
      ...(writable ? { onToggleImportant: () => { void ops.patch(task.id, { priority: task.priority === 'HIGH' ? 'NORMAL' : 'HIGH' }); } } : {}),
      meta: parts.length ? <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm text-fg-subtle">{parts}</span> : null,
      onOpen: () => { setSelectedKey(`task:${task.id}`); setPane('detail'); },
      onToggleDone: () => { void ops.complete(task, !done); },
    };
  }, [tasks, lists, today, t, formatDay, colorOf, ops, listById]);

  const mailRow = useCallback((item: CombinedItem): RowModel => {
    const mail = mails.find((m) => m.id === item.id);
    const day = item.dueAt ? instantToWallClock(item.dueAt, timeZone).date : null;
    return {
      rowKey: `mail:${item.id}`,
      title: item.subject,
      done: item.completed,
      color: MAIL_COLOR,
      toggleLabel: t(item.completed ? 'pim_mark_not_done' : 'pim_mark_done'),
      meta: (
        <span className="mt-0.5 flex flex-wrap items-center gap-x-3 text-sm text-fg-subtle">
          <span className="truncate">{item.detail}</span>
          {day && <span className={item.overdue ? 'text-danger-fg' : ''}>{item.overdue ? `${t('tk_overdue')} · ` : ''}{formatDay(day)}</span>}
        </span>
      ),
      onOpen: () => { if (mail) navigate(mailPath(OWN_MAILBOX, mail.folderId, mail.id)); },
      onToggleDone: () => { void ops.completeMail(item.id, !item.completed); },
    };
  }, [mails, timeZone, t, formatDay, navigate, ops]);

  const view = useMemo((): { title: string; sections: RowSection[]; done: RowModel[]; openCount: number } => {
    if (selection.kind === 'list') {
      const list = lists.find((l) => l.id === selection.id);
      const mine = (x: Task) => assigned === 'all' || x.assigneeId === meId;
      const split = listTasks(tasks, selection.id);
      const open = split.open.filter(mine);
      const done = split.done.filter(mine);
      return { title: list?.name ?? '', sections: [{ key: 'open', rows: sortTasks(open, sort).map((x) => taskRow(x, false)) }], done: done.map((x) => taskRow(x, false)), openCount: open.length };
    }
    const title = t(SMART_TITLE[selection.id]);
    if (selection.id === 'flagged') {
      return { title, sections: [{ key: 'mails', rows: activeMails.map(mailRow) }], done: doneMails.map(mailRow), openCount: activeMails.length };
    }
    const split = smartListSplit(smartSource, selection.id, new Date(), timeZone);
    const found = sortTasks(split.open, sort);
    const doneRows = split.done.map((x) => taskRow(x, true));
    if (selection.id === 'planned' && (sort === 'manual' || sort === 'due')) {
      const sections = groupByDay(found).map((g) => ({
        key: g.day ?? 'none', heading: g.day ? formatDay(g.day) : t('tk_no_date'), rows: g.tasks.map((x) => taskRow(x, true)),
      }));
      return { title, sections, done: doneRows, openCount: found.length };
    }
    return { title, sections: [{ key: 'found', rows: found.map((x) => taskRow(x, true)) }], done: doneRows, openCount: found.length };
  }, [selection, lists, tasks, smartSource, activeMails, doneMails, taskRow, mailRow, t, timeZone, formatDay, sort, assigned, meId]);

  // ── selection ──────────────────────────────────────────────────────────────
  const selectedTask = selectedKey?.startsWith('task:') ? tasks.find((x) => x.id === selectedKey.slice(5)) : undefined;
  useEffect(() => {
    if (selectedKey?.startsWith('task:') && tasksQuery.isSuccess && !selectedTask) { setSelectedKey(null); setPane('tasks'); }
  }, [selectedKey, selectedTask, tasksQuery.isSuccess]);

  // /tasks?task=<id> (a task opened from the calendar): show its list with the task selected, once
  const [searchParams, setSearchParams] = useSearchParams();
  const wantedTask = searchParams.get('task');
  useEffect(() => {
    if (!wantedTask || !tasksQuery.isSuccess || !listsQuery.isSuccess) return;
    const task = tasks.find((x) => x.id === wantedTask);
    const listId = task?.listId ?? lists.find((l) => l.isDefault)?.id;
    if (task && listId) { setSelection({ kind: 'list', id: listId }); setSelectedKey(`task:${task.id}`); setPane('detail'); }
    setSearchParams((p) => { p.delete('task'); return p; }, { replace: true });
  }, [wantedTask, tasksQuery.isSuccess, listsQuery.isSuccess, tasks, lists, setSearchParams]);

  const pick = (s: Selection) => { setSelection(s); setSelectedKey(null); setAssigned('all'); setPane('tasks'); };
  const visibleKeys = useMemo(() => view.sections.flatMap((s) => s.rows.map((r) => r.rowKey)), [view]);
  const allRows = useMemo(() => [...view.sections.flatMap((s) => s.rows), ...view.done], [view]);

  const focusRow = (key: string) => requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-row-key="${key}"]`)?.focus());
  const step = (delta: 1 | -1): boolean => {
    if (!visibleKeys.length) return false;
    const at = selectedKey ? visibleKeys.indexOf(selectedKey) : -1;
    const next = visibleKeys[Math.min(visibleKeys.length - 1, Math.max(0, at < 0 ? (delta === 1 ? 0 : visibleKeys.length - 1) : at + delta))]!;
    setSelectedKey(next);
    focusRow(next);
    return true;
  };

  const askDelete = async (task: Task) => {
    const ok = await confirmDialog({ title: fmt(t('pim_task_delete_title'), { name: task.subject }), message: t('confirm_irreversible'), confirmLabel: t('confirm_delete') });
    if (!ok) return;
    setSelectedKey(null);
    setPane('tasks');
    void ops.remove(task.id);
  };
  const askDeleteList = async (list: TaskList) => {
    const n = tasks.filter((x) => x.listId === list.id).length;
    const ok = await confirmDialog({ title: fmt(t('tk_list_delete_title'), { name: list.name }), message: fmt(t('tk_list_delete_body'), { n }), confirmLabel: t('confirm_delete') });
    if (!ok) return;
    if (selection.kind === 'list' && selection.id === list.id) pick({ kind: 'smart', id: 'myday' });
    void ops.removeList(list.id);
  };

  const leaveList = async (list: TaskList) => {
    const ok = await confirmDialog({ title: fmt(t('share_leave_title'), { name: list.name }), message: t('share_leave_body'), confirmLabel: t('share_leave') });
    if (!ok) return;
    if (selection.kind === 'list' && selection.id === list.id) pick({ kind: 'smart', id: 'myday' });
    void ops.leaveList(list.id);
  };

  useShortcutHandlers({
    'tasks.add': () => { quickAddRef.current?.focus(); return true; },
    'tasks.next': () => step(1),
    'tasks.prev': () => step(-1),
    'tasks.open': () => {
      const row = allRows.find((r) => r.rowKey === selectedKey);
      if (!row) return step(1);
      row.onOpen();
      if (selectedKey?.startsWith('task:')) setTimeout(() => titleRef.current?.focus(), 0);
      return true;
    },
    'tasks.toggle': () => {
      const row = allRows.find((r) => r.rowKey === selectedKey);
      if (!row) return false;
      if (selectedKey?.startsWith('task:') && !canWrite(listById(selectedTask?.listId))) return false;
      row.onToggleDone();
      return true;
    },
    'tasks.delete': () => { if (!selectedTask || !canWrite(listById(selectedTask.listId))) return false; void askDelete(selectedTask); return true; },
    'tasks.close': () => {
      if (!selectedKey) return false;
      setSelectedKey(null);
      setPane('tasks');
      return true;
    },
  });

  const addTask = async (parsed: QuickAddResult) => {
    const named = parsed.listName ? lists.find((l) => l.name.toLowerCase() === parsed.listName!.toLowerCase()) : undefined;
    const listId = named?.id ?? (selection.kind === 'list' ? selection.id : defaultList?.id);
    const myDay = selection.kind === 'smart' && selection.id === 'myday';
    const priority = parsed.priority ?? (selection.kind === 'smart' && selection.id === 'important' ? 'HIGH' : undefined);
    await ops.create({
      subject: parsed.subject,
      ...(listId ? { listId } : {}),
      ...(parsed.dueDate ? { dueDate: parsed.dueDate } : {}),
      ...(myDay ? { myDayDate: today } : {}),
      ...(parsed.reminder ? { reminder: parsed.reminder } : {}),
      ...(parsed.rrule ? { rrule: parsed.rrule } : {}),
      ...(priority ? { priority } : {}),
    });
  };

  // ── drag: reorder lists and tasks, drop a task on a list ───────────────────
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 5 } }),
  );
  const onDragStart = (e: DragStartEvent) => {
    const id = String(e.active.id);
    setDragTitle(id.startsWith('task:') ? (tasks.find((x) => x.id === id.slice(5))?.subject ?? null) : (lists.find((l) => `list:${l.id}` === id)?.name ?? null));
  };
  const onDragEnd = (e: DragEndEvent) => {
    setDragTitle(null);
    const a = String(e.active.id);
    const o = e.over ? String(e.over.id) : '';
    if (!o || a === o) return;
    if (a.startsWith('list:') && o.startsWith('list:')) {
      const ids = lists.filter(isOwner).map((l) => l.id);
      if (!ids.includes(a.slice(5)) || !ids.includes(o.slice(5))) return;
      const next = reorderIds(ids, a.slice(5), o.slice(5));
      if (next.join() !== ids.join()) void ops.reorderLists(next);
    } else if (a.startsWith('task:') && o.startsWith('list:')) {
      const task = tasks.find((x) => x.id === a.slice(5));
      const target = listById(o.slice(5));
      const from = listById(task?.listId);
      // moves stay inside one owner's lists and need write access on both sides
      if (task && task.listId !== o.slice(5) && sameOwner(from, target) && canWrite(from) && canWrite(target)) void ops.move(task.id, o.slice(5));
    } else if (a.startsWith('task:') && o.startsWith('task:') && selection.kind === 'list' && sort === 'manual' && canWrite(listById(selection.id))) {
      const { open, done } = listTasks(tasks, selection.id);
      const ids = open.map((x) => x.id);
      const next = reorderIds(ids, a.slice(5), o.slice(5));
      if (next.join() !== ids.join()) void ops.reorder(selection.id, [...next, ...done.map((x) => x.id)]);
    }
  };

  const loading = queryView({ isLoading: listsQuery.isLoading || tasksQuery.isLoading, isError: listsQuery.isError || tasksQuery.isError }, lists.length);
  if (loading !== 'data') {
    return (
      <PageShell title={t('rail_tasks')} header={false} bodyCard={false}>
        <div className={MAIL_VIEW_COLUMN_CLASS}>
          <PaneCard label={t('tk_tasks_label')} className="flex-1">
            <QueryState view={loading} emptyText={t('tk_empty')} onRetry={() => { void listsQuery.refetch(); void tasksQuery.refetch(); }} />
          </PaneCard>
        </div>
      </PageShell>
    );
  }

  const single = mode === 'single';
  const detailOn = !!selectedTask && pane === 'detail';
  const showLists = !single || pane === 'lists';
  const showTasks = mode === 'three' || (mode === 'two' ? !detailOn : pane === 'tasks' || (pane === 'detail' && !selectedTask));
  const threeCols = mode === 'three';
  const showDetail = !!selectedTask && (threeCols ? detailPref : pane === 'detail');
  const detailFallback = threeCols && detailPref && !selectedTask;
  const listsClass = single ? 'flex-1 min-w-0' : 'w-[264px] shrink-0';
  const tasksClass = 'flex-1 min-w-0';
  const detailClass = mode === 'three' ? 'w-[380px] shrink-0' : 'flex-1 min-w-0';
  const listNames = lists.map((l) => l.name);
  const selectedList = selection.kind === 'list' ? lists.find((l) => l.id === selection.id) : undefined;

  return (
    <DndContext sensors={sensors} collisionDetection={collision} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragTitle(null)}>
      <PageShell title={t('rail_tasks')} header={false} bodyCard={false}>
        <div className={MAIL_VIEW_COLUMN_CLASS}>
          <div className={`${MAIL_VIEW_ROOT_CLASS} md:gap-2`}>
            {showLists && (
              <TaskListsPane
                className={listsClass}
                lists={lists}
                smartCounts={smart}
                listCounts={counts}
                selection={selection}
                onSelect={pick}
                onCreate={(name) => {
                  void ops.createList(name, DEFAULT_COLOR).then((list) => { if (list) pick({ kind: 'list', id: list.id }); });
                }}
                onRename={(id, name) => { void ops.patchList(id, { name }); }}
                onColor={(id, color) => { void ops.patchList(id, { color }); }}
                onDelete={(list) => { void askDeleteList(list); }}
                onShare={setSharing}
                onLeave={(list) => { void leaveList(list); }}
              />
            )}
            {showTasks && (
              <TaskListPane
                className={tasksClass}
                title={view.title}
                icon={selection.kind === 'smart' ? SMART_ICON[selection.id] : null}
                list={selectedList}
                onRenameList={(name) => { if (selectedList) void ops.patchList(selectedList.id, { name }); }}
                onColorList={(color) => { if (selectedList) void ops.patchList(selectedList.id, { color }); }}
                onDeleteList={() => { if (selectedList) void askDeleteList(selectedList); }}
                onShareList={selectedList ? () => setSharing(selectedList) : undefined}
                onLeaveList={selectedList ? () => { void leaveList(selectedList); } : undefined}
                assignedFilter={selectedList && isShared(selectedList) ? { value: assigned, onChange: setAssigned } : undefined}
                canAdd={selection.kind === 'smart' ? true : canWrite(selectedList)}
                view={viewMode}
                onView={setViewMode}
                sort={sort}
                canSort={!(selection.kind === 'smart' && selection.id === 'flagged')}
                onSort={setSort}
                detailOn={threeCols ? detailPref : undefined}
                onToggleDetail={threeCols ? () => setDetailPref(!detailPref) : undefined}
                sections={view.sections}
                done={view.done}
                selectedKey={selectedKey}
                canReorder={selection.kind === 'list' && sort === 'manual' && canWrite(selectedList) && assigned === 'all'}
                quickAddRef={quickAddRef}
                listNames={listNames}
                now={now}
                timeZone={timeZone}
                formatDay={formatDay}
                formatInstant={formatInstant}
                onAdd={(parsed) => { void addTask(parsed); }}
                onBack={single ? () => setPane('lists') : undefined}
              />
            )}
            {showDetail && selectedTask && (
              <TaskDetailPane
                key={selectedTask.id}
                className={detailClass}
                task={selectedTask}
                tasks={tasks}
                lists={lists.filter((l) => canWrite(l) && sameOwner(l, listById(selectedTask.listId)))}
                list={listById(selectedTask.listId)}
                color={colorOf(selectedTask.listId)}
                ops={ops}
                today={today}
                createdText={formatDate(new Date(selectedTask.createdAt), regional)}
                titleRef={titleRef}
                onClose={() => { setSelectedKey(null); setPane('tasks'); }}
                onBack={mode === 'three' ? undefined : () => setPane('tasks')}
                onDelete={() => { void askDelete(selectedTask); }}
                onAllFields={() => setForm(selectedTask)}
                onToggleDone={() => { void ops.complete(selectedTask, selectedTask.status !== 'COMPLETED'); }}
              />
            )}
            {detailFallback && (
              <PaneCard label={t('tk_detail_label')} className={`${detailClass} items-center justify-center text-center px-8`}>
                <p className="text-base text-fg-muted">{t('tk_empty_detail')}</p>
                <p className="text-sm text-fg-subtle mt-1">{t('tk_empty_detail_hint')}</p>
              </PaneCard>
            )}
          </div>
        </div>
      </PageShell>

      <DragOverlay dropAnimation={null}>
        {dragTitle ? <div className="h-9 px-3 flex items-center rounded-lg bg-surface border border-line-strong shadow-lg text-base text-fg">{dragTitle}</div> : null}
      </DragOverlay>

      {sharing && <ShareDialog kind="list" id={sharing.id} name={sharing.name} onClose={() => setSharing(null)} />}

      {form && (
        <TaskForm
          task={form}
          pending={false}
          onClose={() => setForm(null)}
          onSave={(payload: TaskPayload) => { void ops.patch(form.id, { ...payload }); setForm(null); }}
        />
      )}
    </DndContext>
  );
}
