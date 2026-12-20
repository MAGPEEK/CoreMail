import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  smartListTasks, listTasks, openCounts, smartCounts, subtaskProgress, subtasksOf, groupByDay, reorderIds, type ListedTask,
} from './taskItems.ts';

// Sunday 2026-12-20 in Berlin; a task due 2026-12-20 is "today", 2026-12-19 overdue
const now = new Date('2026-12-20T10:00:00Z');
const tz = 'Europe/Berlin';
const t = (id: string, o: Partial<ListedTask> = {}): ListedTask => ({
  id, subject: id, status: 'NOT_STARTED', dueDate: null, listId: 'L1', parentId: null, sortOrder: 0, ...o,
});
const d = (day: string) => `${day}T00:00:00.000Z`;

const tasks: ListedTask[] = [
  t('overdue', { dueDate: d('2026-12-19'), sortOrder: 3000 }),
  t('today', { dueDate: d('2026-12-20'), sortOrder: 1000 }),
  t('later', { dueDate: d('2026-12-24'), listId: 'L2', priority: 'HIGH' }),
  t('nodue', { sortOrder: 2000 }),
  t('done', { status: 'COMPLETED', dueDate: d('2026-12-20'), completedAt: '2026-12-20T08:00:00Z' }),
  t('doneOld', { status: 'COMPLETED', completedAt: '2026-12-01T08:00:00Z' }),
  t('step1', { parentId: 'today', dueDate: d('2026-12-20') }),
  t('step2', { parentId: 'today', status: 'COMPLETED' }),
];
const ids = (xs: ListedTask[]) => xs.map((x) => x.id);

test('Heute: open tasks due today or overdue, oldest first, no steps', () => {
  assert.deepEqual(ids(smartListTasks(tasks, 'today', now, tz)), ['overdue', 'today']);
});

test('Heute follows the user zone: 23:30 UTC on the 20th is already the 21st in Berlin', () => {
  const late = new Date('2026-12-20T23:30:00Z');
  assert.deepEqual(ids(smartListTasks([t('x', { dueDate: d('2026-12-21') })], 'today', late, tz)), ['x']);
  assert.deepEqual(ids(smartListTasks([t('x', { dueDate: d('2026-12-21') })], 'today', now, tz)), []);
});

test('Geplant: open with a due date; Wichtig: open high priority; Erledigt: newest first', () => {
  assert.deepEqual(ids(smartListTasks(tasks, 'planned', now, tz)), ['overdue', 'today', 'later']);
  assert.deepEqual(ids(smartListTasks(tasks, 'important', now, tz)), ['later']);
  assert.deepEqual(ids(smartListTasks(tasks, 'completed', now, tz)), ['done', 'doneOld']);
});

test('a list: open tasks in list order, completed apart', () => {
  const { open, done } = listTasks(tasks, 'L1');
  assert.deepEqual(ids(open), ['today', 'nodue', 'overdue']);
  assert.deepEqual(ids(done).sort(), ['done', 'doneOld']);
});

test('counts: open top-level tasks per list and per smart list', () => {
  assert.deepEqual([...openCounts(tasks)], [['L1', 3], ['L2', 1]]);
  assert.deepEqual(smartCounts(tasks, now, tz), { today: 2, planned: 3, important: 1, completed: 2 });
});

test('steps: progress and order', () => {
  assert.deepEqual(subtaskProgress(tasks, 'today'), { done: 1, total: 2 });
  assert.equal(subtaskProgress(tasks, 'later'), null);
  assert.deepEqual(ids(subtasksOf(tasks, 'today')), ['step1', 'step2']);
});

test('planned view groups by day, undated last', () => {
  const g = groupByDay([...smartListTasks(tasks, 'planned', now, tz), t('x')]);
  assert.deepEqual(g.map((x) => [x.day, ids(x.tasks)]), [
    ['2026-12-19', ['overdue']], ['2026-12-20', ['today']], ['2026-12-24', ['later']], [null, ['x']],
  ]);
});

test('reorderIds moves one id to the place of another', () => {
  assert.deepEqual(reorderIds(['a', 'b', 'c'], 'a', 'c'), ['b', 'c', 'a']);
  assert.deepEqual(reorderIds(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b']);
  assert.deepEqual(reorderIds(['a', 'b'], 'a', 'a'), ['a', 'b']);
  assert.deepEqual(reorderIds(['a', 'b'], 'a', 'zzz'), ['a', 'b']);
});

import { relativeDay } from './taskItems.ts';
test('relativeDay names yesterday, today and tomorrow only', () => {
  assert.equal(relativeDay('2026-12-20', '2026-12-20'), 'today');
  assert.equal(relativeDay('2026-12-21', '2026-12-20'), 'tomorrow');
  assert.equal(relativeDay('2026-12-19', '2026-12-20'), 'yesterday');
  assert.equal(relativeDay('2026-12-22', '2026-12-20'), null);
  assert.equal(relativeDay('2027-01-01', '2026-12-31'), 'tomorrow');
});
