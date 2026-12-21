/**
 * 9.5: the CalDAV task lists — since 10.19 one VTODO collection per task list of the user in
 * the calendar home (supported-calendar-component-set VTODO), so Apple Reminders, Thunderbird
 * and DAVx⁵ (jtx Board, Tasks.org) sync the webmail tasks both ways: PROPFIND, REPORT
 * (calendar-query with comp-filter VTODO, calendar-multiget, sync-collection), GET / PUT /
 * DELETE with ETag / If-Match.
 *
 *   /dav/calendars/<user>/tasks/            the default list (the 9.5 URL — no client re-setup)
 *   /dav/calendars/<user>/tasks-<listId>/   every other list (displayname = list name,
 *                                           calendar-color = list colour)
 *
 * Tasks are the Task rows of the user (the same ones the webmail and REST API show);
 * the mapping is vtodo.ts. Writes go through storage task-store.ts (the status rules,
 * the next task of a completed recurring task, the list / subtask rules) and announce
 * `tasks` realtime events. A PUT into a collection creates the task in that list or moves
 * it there. The webmail module policy "tasks" is enforced by davFeatureGate (auth.ts):
 * module off → no collection is listed in the home and every request to one gets 403.
 *
 * Change tracking: a list's CTag / sync token is its task count plus the newest change or
 * deletion of ANY task of the user — a task that moved to another list (webmail, CalDAV,
 * ActiveSync) bumps its updatedAt, so the list it left changes too, and a sync-collection
 * delta answers every changed task outside the list with 404 at this list's href (the
 * removal from the old collection, RFC 6578 §3.5.2). Tombstones stay per user (storage
 * dav-tombstones.ts).
 *
 * Resource names: a task created over CalDAV keeps the client's resource name as its
 * id; tasks created in the webmail appear as `<task id>.ics`.
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { createLogger } from '@coremail/core';
import { compileCalendarFilter, UnsupportedFilterError } from '../dav-filter.js';
import { parseIcal, type IcalComponent } from '@coremail/core/calendar';
import {
  prisma, announceUserEvent, createTaskWithRules, davTaskCollection, davTombstoneMax, davTombstonesSince, deleteTaskList,
  deleteTasks, ensureDefaultTaskList, findOwnTaskList, StaleWriteError, updateTaskWithRules,
  TaskRuleError, type StoredTask as Task, type StoredTaskList as TaskList, type TaskColumns,
} from '@coremail/storage';
import {
  appendCurrentUserPrincipal,
  asyncHandler,
  checkPreconditions,
  collectionTag,
  etagFor,
  newMultistatus,
  parseReportRequest,
  preconditionHeaders,
  principalHref,
  requireOwnPath,
  multigetBudget,
  uniqueMultigetHrefs,
  sendDavError, refuseOversizedMultiget,
  sendMultistatus,
  sendReadOnlyProppatch,
  sendUidConflict,
  isUniqueViolation,
  newest,
  syncRequest,
  syncTokenFor,
  type XmlNode,
} from '../dav-utils.js';
import {
  MAX_VTODO_BYTES, columnsFromVTodo, normalizeCalendarText, parseVTodoObject, progressFromVTodo, renderVTodo, taskInRange,
} from './vtodo.js';

const log = createLogger('caldav:tasks');

/**
 * Path segment of the default task list inside the calendar home; the other lists are
 * `tasks-<listId>`. Reserved: Express routes case-insensitively, so this router answers
 * every spelling (`Tasks`, `TASKS` …) — a MKCALENDAR there gets 405, and a calendar created
 * under such a name before 9.5 (or `tasks-…` before 10.19) is left out of the home listing.
 */
export const TASK_COLLECTION_ID = 'tasks';
const LIST_SEGMENT_PREFIX = `${TASK_COLLECTION_ID}-`;

/** Is this calendar-home path segment a task list (in any spelling)? */
export function isTaskCollectionSegment(segment: string): boolean {
  const s = segment.toLowerCase();
  return s === TASK_COLLECTION_ID || s.startsWith(LIST_SEGMENT_PREFIX);
}
const MAX_RESOURCE_NAME = 200;

export const caldavTasksRouter: RouterType = Router();

const segmentOf = (list: Pick<TaskList, 'id' | 'isDefault'>): string =>
  (list.isDefault ? TASK_COLLECTION_ID : `${LIST_SEGMENT_PREFIX}${list.id}`);

function listHref(userId: string, list: Pick<TaskList, 'id' | 'isDefault'>): string {
  return `/dav/calendars/${userId}/${segmentOf(list)}/`;
}

function taskHref(userId: string, list: Pick<TaskList, 'id' | 'isDefault'>, taskId: string): string {
  return `${listHref(userId, list)}${encodeURIComponent(taskId)}.ics`;
}

/** The list a collection segment names (the default list only at `tasks`), null when unknown. */
async function resolveList(userId: string, segment: string): Promise<TaskList | null> {
  // also moves tasks written before 10.19 (listId null) into the default list
  const def = await ensureDefaultTaskList(userId);
  if (segment.toLowerCase() === TASK_COLLECTION_ID) return def;
  const id = segment.slice(LIST_SEGMENT_PREFIX.length);
  if (!id || id === def.id) return null;
  return findOwnTaskList(userId, id);
}

const etagOf = (task: Pick<Task, 'id' | 'updatedAt'>): string => etagFor(task.id, task.updatedAt);

/** Newest change or deletion of any task of the user (a move between lists changes both). */
async function newestTaskChange(userId: string): Promise<Date | null> {
  const [agg, deleted] = await Promise.all([
    prisma.task.aggregate({ where: { userId }, _max: { updatedAt: true } }),
    davTombstoneMax([davTaskCollection(userId)], true),
  ]);
  return newest(agg._max.updatedAt, deleted.get(davTaskCollection(userId)));
}

/** CTag / sync-token of a task list (task count of the list + the user's newest task change). */
async function taskListTag(userId: string, listId: string): Promise<string> {
  const [agg, changed] = await Promise.all([
    prisma.task.aggregate({ where: { userId, listId }, _count: { _all: true } }),
    newestTaskChange(userId),
  ]);
  return collectionTag(agg._count._all, changed);
}

/** UID of each task's parent (`uid ?? id`), one query for all. */
async function parentUids(userId: string, tasks: Array<Pick<Task, 'parentId'>>): Promise<Map<string, string>> {
  const ids = [...new Set(tasks.map((t) => t.parentId).filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Map();
  const rows = await prisma.task.findMany({ where: { userId, id: { in: ids } }, select: { id: true, uid: true } });
  return new Map(rows.map((r) => [r.id, r.uid ?? r.id]));
}

const render = (task: Task, uids: Map<string, string>): string =>
  renderVTodo({ ...task, parentUid: task.parentId ? uids.get(task.parentId) ?? null : null });

/** The owner's privileges: tasks are read, written, created and deleted; the collection's properties are fixed. */
function appendTaskPrivileges(prop: XmlNode): void {
  const cups = prop.ele('d:current-user-privilege-set');
  for (const p of ['read', 'write', 'write-content', 'bind', 'unbind', 'read-current-user-privilege-set']) {
    cups.ele('d:privilege').ele(`d:${p}`);
  }
}

function appendTaskListProps(prop: XmlNode, req: Request, userId: string, list: TaskList, ctag: string): void {
  prop.ele('d:resourcetype').ele('d:collection').up().ele('c:calendar');
  prop.ele('d:displayname').txt(list.name);
  prop.ele('ic:calendar-color').txt(list.color);
  prop.ele('ic:calendar-order').txt(String(list.sortOrder));
  prop.ele('cs:getctag').txt(ctag);
  prop.ele('d:sync-token').txt(syncTokenFor(ctag));
  prop.ele('c:supported-calendar-component-set').ele('c:comp', { name: 'VTODO' });
  prop.ele('c:supported-calendar-data').ele('c:calendar-data', { 'content-type': 'text/calendar', version: '2.0' });
  prop.ele('c:max-resource-size').txt(String(MAX_VTODO_BYTES));
  const reports = prop.ele('d:supported-report-set');
  for (const r of ['c:calendar-query', 'c:calendar-multiget', 'd:sync-collection']) {
    reports.ele('d:supported-report').ele('d:report').ele(r);
  }
  prop.ele('d:owner').ele('d:href').txt(principalHref(userId));
  appendTaskPrivileges(prop);
  appendCurrentUserPrincipal(prop, req);
}

/** The task lists as members of the calendar home listing (PROPFIND Depth: 1 on the home), default first. */
export async function appendTaskCollections(doc: XmlNode, req: Request, userId: string): Promise<void> {
  await ensureDefaultTaskList(userId);
  const [lists, counts, changed] = await Promise.all([
    prisma.taskList.findMany({ where: { userId }, orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }] }),
    prisma.task.groupBy({ by: ['listId'], where: { userId }, _count: { _all: true } }),
    newestTaskChange(userId),
  ]);
  const countOf = new Map(counts.map((g) => [g.listId, g._count._all]));
  for (const list of lists) {
    const response = doc.ele('d:response');
    response.ele('d:href').txt(listHref(userId, list));
    const propstat = response.ele('d:propstat');
    appendTaskListProps(propstat.ele('d:prop'), req, userId, list, collectionTag(countOf.get(list.id) ?? 0, changed));
    propstat.ele('d:status').txt('HTTP/1.1 200 OK');
  }
}

function appendTaskResponse(doc: XmlNode, req: Request, href: string, etag: string): void {
  const r = doc.ele('d:response');
  r.ele('d:href').txt(href);
  const ps = r.ele('d:propstat');
  const prop = ps.ele('d:prop');
  prop.ele('d:getetag').txt(etag);
  prop.ele('d:getcontenttype').txt('text/calendar; charset=utf-8; component=VTODO');
  prop.ele('d:resourcetype');
  appendTaskPrivileges(prop);
  appendCurrentUserPrincipal(prop, req);
  ps.ele('d:status').txt('HTTP/1.1 200 OK');
}

function appendNotFound(doc: XmlNode, href: string): void {
  const r = doc.ele('d:response');
  r.ele('d:href').txt(href);
  r.ele('d:status').txt('HTTP/1.1 404 Not Found');
}

// ─── The collections ─────────────────────────────────────────────────────────

const COLLECTION = `/calendars/:userId/:list(${TASK_COLLECTION_ID}|${LIST_SEGMENT_PREFIX}[^/]+)`;

caldavTasksRouter.all(COLLECTION, asyncHandler(async (req: Request, res: Response, next) => {
  if (req.method === 'OPTIONS') { next(); return; }
  if (!requireOwnPath(req, res)) return;
  const { userId, list: segment } = req.params as { userId: string; list: string };
  const list = await resolveList(userId, segment);
  // MKCALENDAR of a new list is not supported (403 like any VTODO-only MKCALENDAR in index.ts)
  if (!list) { res.status(req.method === 'MKCALENDAR' ? 403 : 404).send(req.method === 'MKCALENDAR' ? 'Forbidden' : 'Not Found'); return; }
  switch (req.method) {
    case 'PROPFIND': return handleTaskListPropfind(req, res, userId, list);
    case 'PROPPATCH': return sendReadOnlyProppatch(req, res, listHref(userId, list));
    case 'REPORT': return handleTaskListReport(req, res, userId, list);
    case 'DELETE': return handleTaskListDelete(res, userId, list);
    case 'MKCALENDAR': res.status(405).send('Calendar already exists'); return;
    default: res.set('Allow', 'OPTIONS, PROPFIND, PROPPATCH, REPORT, DELETE').status(405).send('Method Not Allowed');
  }
}));

/** DELETE of a list collection deletes the list with its tasks (storage); the default list stays. */
async function handleTaskListDelete(res: Response, userId: string, list: TaskList): Promise<void> {
  if (list.isDefault) { res.status(403).send('Forbidden — the default task list cannot be deleted'); return; }
  const deleted = await deleteTaskList(userId, list.id);
  if (deleted === null) { res.status(404).send('Not Found'); return; }
  announceUserEvent(userId, { type: 'tasks', action: 'delete', ids: deleted });
  log.info({ userId, listId: list.id, tasks: deleted.length }, 'CalDAV task list deleted');
  res.status(204).send();
}

async function handleTaskListPropfind(req: Request, res: Response, userId: string, list: TaskList): Promise<void> {
  const doc = newMultistatus();
  const self = doc.ele('d:response');
  self.ele('d:href').txt(listHref(userId, list));
  const ps = self.ele('d:propstat');
  appendTaskListProps(ps.ele('d:prop'), req, userId, list, await taskListTag(userId, list.id));
  ps.ele('d:status').txt('HTTP/1.1 200 OK');
  if (req.get('Depth') !== '0') {
    const tasks = await prisma.task.findMany({ where: { userId, listId: list.id }, select: { id: true, updatedAt: true } });
    for (const t of tasks) appendTaskResponse(doc, req, taskHref(userId, list, t.id), etagOf(t));
  }
  sendMultistatus(res, doc);
}

async function handleTaskListReport(req: Request, res: Response, userId: string, list: TaskList): Promise<void> {
  const report = parseReportRequest(req.body);
  const doc = newMultistatus();
  const inList = { userId, listId: list.id };
  /** Returns the calendar data written ('' without calendar-data). */
  const appendTask = (task: Task, data: string): string => {
    const r = doc.ele('d:response');
    r.ele('d:href').txt(taskHref(userId, list, task.id));
    const ps = r.ele('d:propstat');
    const prop = ps.ele('d:prop');
    prop.ele('d:getetag').txt(etagOf(task));
    if (report.wantsData) prop.ele('c:calendar-data').txt(data);
    ps.ele('d:status').txt('HTTP/1.1 200 OK');
    return report.wantsData ? data : '';
  };

  if (report.kind === 'calendar-multiget') {
    if (refuseOversizedMultiget(res, report)) return;
    const targets = uniqueMultigetHrefs(report.hrefs, '.ics');
    const rows = await prisma.task.findMany({ where: { ...inList, id: { in: targets.map((t) => t.id) } } });
    const uids = await parentUids(userId, rows);
    const byId = new Map(rows.map((t) => [t.id, t]));
    const spend = multigetBudget();
    for (const { href, id } of targets) {
      const task = byId.get(id);
      if (!task) appendNotFound(doc, href);
      else if (!spend(appendTask(task, render(task, uids)))) { sendDavError(res, 403, 'd:number-of-matches-within-limits'); return; }
    }
    sendMultistatus(res, doc);
    return;
  }

  if (report.kind === 'sync-collection') {
    const current = syncTokenFor(await taskListTag(userId, list.id));
    const sync = syncRequest(report.syncToken, current);
    // RFC 6578 §3.2: an unknown or expired token makes the client resync in full
    if (sync.kind === 'invalid') { sendDavError(res, 403, 'd:valid-sync-token'); return; }
    if (sync.kind === 'full' || sync.kind === 'delta') {
      const since = sync.kind === 'delta' ? sync.since : null;
      // a delta reads every changed task of the user: one that is in another list now left this one
      const changed = await prisma.task.findMany({ where: since ? { userId, updatedAt: { gt: since } } : inList });
      const here = changed.filter((t) => t.listId === list.id);
      const uids = await parentUids(userId, here);
      for (const task of here) appendTask(task, render(task, uids));
      const reported = new Set(changed.map((t) => t.id));
      for (const task of changed) if (task.listId !== list.id) appendNotFound(doc, taskHref(userId, list, task.id));
      if (since) {
        const gone = (await davTombstonesSince(davTaskCollection(userId), since, true)).filter((id) => !reported.has(id));
        // a deleted id that names a task of this list again (a new task with the old resource name) stays
        const back = gone.length === 0 ? new Set<string>()
          : new Set((await prisma.task.findMany({ where: { ...inList, id: { in: gone } }, select: { id: true } })).map((t) => t.id));
        for (const id of gone) if (!back.has(id)) appendNotFound(doc, taskHref(userId, list, id));
      }
    }
    doc.ele('d:sync-token').txt(current);
    sendMultistatus(res, doc);
    return;
  }

  if (report.kind === 'calendar-query') {
    let matchesFilter: (root: IcalComponent) => boolean;
    try {
      matchesFilter = compileCalendarFilter(report.filter);
    } catch (err) {
      if (err instanceof UnsupportedFilterError) { sendDavError(res, 403, `c:${err.precondition}`); return; }
      throw err;
    }
    // Only VTODOs live here — a VEVENT/VJOURNAL-only query has no matches
    const comps = report.compFilters.filter((c) => c !== 'VCALENDAR');
    if (comps.length > 0 && !comps.includes('VTODO')) { sendMultistatus(res, doc); return; }
    const tr = report.timeRange;
    const rangeStart = tr?.start ?? new Date(Date.UTC(1900, 0, 1));
    const rangeEnd = tr?.end ?? new Date(Date.UTC(9999, 11, 31));
    const rows = (await prisma.task.findMany({ where: inList })).filter((t) => !tr || taskInRange(t, rangeStart, rangeEnd));
    const uids = await parentUids(userId, rows);
    for (const task of rows) {
      const data = render(task, uids);
      const root = parseIcal(data);
      if (root && matchesFilter(root)) appendTask(task, data);
    }
    sendMultistatus(res, doc);
    return;
  }

  sendDavError(res, 403, 'd:supported-report');
}

// ─── Task resources ──────────────────────────────────────────────────────────

const RESOURCE = `${COLLECTION}/:resource`;

const taskIdOf = (resource: string): string => resource.replace(/\.ics$/i, '');

/** Owner check, then the list of the URL and the task in it (null task when not in this list). */
async function resourceContext(req: Request, res: Response): Promise<{ userId: string; list: TaskList; id: string } | null> {
  if (!requireOwnPath(req, res)) return null;
  const { userId, list: segment, resource } = req.params as { userId: string; list: string; resource: string };
  const list = await resolveList(userId, segment);
  if (!list) { res.status(404).send('Not Found'); return null; }
  return { userId, list, id: taskIdOf(resource) };
}

function taskInList(userId: string, list: TaskList, id: string): Promise<Task | null> {
  return prisma.task.findFirst({ where: { id, userId, listId: list.id } });
}

caldavTasksRouter.get(RESOURCE, asyncHandler(async (req: Request, res: Response) => {
  const ctx = await resourceContext(req, res);
  if (!ctx) return;
  const task = await taskInList(ctx.userId, ctx.list, ctx.id);
  if (!task) { res.status(404).send('Not Found'); return; }
  const etag = etagOf(task);
  const pre = checkPreconditions('GET', preconditionHeaders(req), etag);
  if (pre !== null) { res.set('ETag', etag).status(pre).send(); return; }
  res.set({ 'Content-Type': 'text/calendar; charset=utf-8', ETag: etag }).send(render(task, await parentUids(ctx.userId, [task])));
}));

/** Another task of the user already carries this UID (its own, or its id when it has none)? */
async function uidOwner(userId: string, uid: string): Promise<{ id: string; parentId: string | null; listId: string | null } | null> {
  return prisma.task.findFirst({
    where: { userId, OR: [{ uid }, { id: uid, uid: null }] }, select: { id: true, parentId: true, listId: true },
  });
}

/**
 * The parent a VTODO names (RELATED-TO), as a task id. Null — the task stays top-level — when
 * the UID is unknown (another user's tasks never match; a child uploaded before its parent
 * stays top-level until it is saved again), names the task itself, names a subtask, or the
 * task has subtasks of its own (CoreMail keeps one subtask level; deeper client trees are flattened).
 */
async function parentIdFor(userId: string, taskId: string, parentUid: string | null): Promise<string | null> {
  if (!parentUid) return null;
  const parent = await uidOwner(userId, parentUid);
  if (!parent || parent.id === taskId || parent.parentId !== null) return null;
  if (await prisma.task.findFirst({ where: { userId, parentId: taskId }, select: { id: true } })) return null;
  return parent.id;
}

caldavTasksRouter.put(RESOURCE, asyncHandler(async (req: Request, res: Response) => {
  const ctx = await resourceContext(req, res);
  if (!ctx) return;
  const { userId, list, id } = ctx;
  if (!id || id.length > MAX_RESOURCE_NAME) { res.status(400).send('Bad Request — invalid resource name'); return; }
  const body = typeof req.body === 'string' ? req.body : '';
  if (!body) { res.status(400).send('Bad Request'); return; }

  const check = parseVTodoObject(body);
  if (!check.ok) { sendDavError(res, check.status, check.element); return; }

  const existing = await prisma.task.findUnique({ where: { id } });
  // Task ids are global keys: an id of another user's task gets a neutral 409 (no existence hint)
  if (existing && existing.userId !== userId) { res.status(409).send('Conflict — choose another resource name'); return; }
  // 10.19: a task of another list does not exist in this collection — the PUT moves it here
  const here = existing !== null && existing.listId === list.id;
  if (checkPreconditions('PUT', preconditionHeaders(req), here ? etagOf(existing) : null) !== null) {
    res.status(412).send('Precondition Failed');
    return;
  }

  const uid = check.fields.uid ?? existing?.uid ?? null;
  const effectiveUid = uid ?? existing?.id ?? id;
  // a move keeps its UID: another object under the resource name of a task in another list must
  // not overwrite that task (the name is taken for this user)
  if (existing && !here && (existing.uid ?? existing.id) !== effectiveUid) {
    res.status(409).send('Conflict — choose another resource name');
    return;
  }
  if (!existing || (existing.uid ?? existing.id) !== effectiveUid) {
    const clash = await uidOwner(userId, effectiveUid);
    if (clash && clash.id !== id) {
      // UIDs are unique per user (not per list): the clash may sit in another list's collection
      const ownerList = clash.listId && clash.listId !== list.id ? await findOwnTaskList(userId, clash.listId) : null;
      sendUidConflict(res, taskHref(userId, ownerList ?? list, clash.id));
      return;
    }
  }

  const fields = { ...check.fields, uid };
  const patch = progressFromVTodo(fields, existing);
  // a completed task sent again with its RRULE keeps no rule (storage task-store.ts)
  const columns: TaskColumns & { subject: string } = {
    ...columnsFromVTodo(fields, existing, body),
    parentId: await parentIdFor(userId, id, fields.parentUid),
    // only a change of list is written (the same list again would move the task to the end)
    ...(here ? {} : { listId: list.id }),
  };
  let saved: Task | null;
  let next: Task | null = null;
  try {
    if (existing) {
      // 10.24.8: only the version the precondition was checked on (a concurrent change → 412)
      const result = await updateTaskWithRules(existing, columns, patch, new Date(), existing.updatedAt);
      saved = result.updated;
      next = result.created;
    } else {
      saved = await createTaskWithRules(userId, columns.subject, columns, patch, new Date(), id);
    }
  } catch (err) {
    // Concurrent PUT with the same UID (or resource name) — answer the precondition, not 500
    if (isUniqueViolation(err)) { sendUidConflict(res, taskHref(userId, list, id)); return; }
    if (err instanceof StaleWriteError) { res.status(412).send('Precondition Failed'); return; }
    // 10.19: e.g. an RRULE on a subtask (subtasks never repeat), a subtask put into another
    // list than its parent's
    if (err instanceof TaskRuleError) { sendDavError(res, 403, 'c:valid-calendar-object-resource'); return; }
    throw err;
  }
  if (!saved) { res.status(404).send('Not Found'); return; }

  announceUserEvent(userId, { type: 'tasks', action: existing ? 'update' : 'create', ids: next ? [saved.id, next.id] : [saved.id] });
  log.info({ userId, taskId: id, listId: list.id, created: !existing, moved: existing !== null && !here, next: next?.id }, 'CalDAV task saved');
  // RFC 4791 §5.3.4: an ETag only when the stored representation is what the client sent
  if (normalizeCalendarText(body) === render(saved, await parentUids(userId, [saved]))) res.set('ETag', etagOf(saved));
  res.status(here ? 204 : 201).send();
}));

caldavTasksRouter.delete(RESOURCE, asyncHandler(async (req: Request, res: Response) => {
  const ctx = await resourceContext(req, res);
  if (!ctx) return;
  const task = await taskInList(ctx.userId, ctx.list, ctx.id);
  if (!task) { res.status(404).send('Not Found'); return; }
  if (checkPreconditions('DELETE', preconditionHeaders(req), etagOf(task)) !== null) {
    res.status(412).send('Precondition Failed');
    return;
  }
  // 10.19: its subtasks go with it (each with a tombstone)
  let deleted: string[];
  try {
    deleted = await deleteTasks(ctx.userId, [task.id], undefined, task.updatedAt);
  } catch (err) {
    if (err instanceof StaleWriteError) { res.status(412).send('Precondition Failed'); return; }
    throw err;
  }
  announceUserEvent(ctx.userId, { type: 'tasks', action: 'delete', ids: deleted });
  log.info({ userId: ctx.userId, taskId: task.id }, 'CalDAV task deleted');
  res.status(204).send();
}));

// PROPFIND / PROPPATCH on a task (RFC 4918 §9.1: every resource answers PROPFIND)
caldavTasksRouter.all(RESOURCE, asyncHandler(async (req: Request, res: Response, next) => {
  if (req.method === 'OPTIONS') { next(); return; }
  if (req.method !== 'PROPFIND' && req.method !== 'PROPPATCH') {
    if (!requireOwnPath(req, res)) return;
    res.set('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH').status(405).send('Method Not Allowed');
    return;
  }
  const ctx = await resourceContext(req, res);
  if (!ctx) return;
  const task = await taskInList(ctx.userId, ctx.list, ctx.id);
  if (!task) { res.status(404).send('Not Found'); return; }
  const href = taskHref(ctx.userId, ctx.list, task.id);
  if (req.method === 'PROPPATCH') { sendReadOnlyProppatch(req, res, href); return; }
  const doc = newMultistatus();
  appendTaskResponse(doc, req, href, etagOf(task));
  sendMultistatus(res, doc);
}));
