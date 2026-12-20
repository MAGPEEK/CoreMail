# CalDAV

`packages/caldav-server` (port 8082, proxied by the api-gateway under `/dav/`) serves the
calendars and — since 9.5 — the task lists of every user (one collection per list since 10.19).
Clients find it through `/.well-known/caldav` and the `_caldavs._tcp` SRV record
([clients.md](clients.md)); they log in with Basic (an app password for MFA accounts) or a Bearer
token.

```
/dav/principals/<id>/                  principal: calendar-home-set, calendar-user-address-set
/dav/calendars/<id>/                   calendar home
/dav/calendars/<id>/<calendar>/        a calendar (VEVENT), own or shared ("[Geteilt] …")
/dav/calendars/<id>/<calendar>/<x>.ics an event
/dav/calendars/<id>/tasks/             the default task list (VTODO, 9.5)
/dav/calendars/<id>/tasks-<list>/      another task list of the user (VTODO, 10.19)
/dav/calendars/<id>/tasks…/<x>.ics     a task
```

Every collection answers `PROPFIND`, `REPORT` (`calendar-query`, `calendar-multiget`,
`sync-collection`), every object `GET` / `PUT` / `DELETE` with strong ETags and `If-Match` /
`If-None-Match`. Sync tokens are collection tags (member count + newest change): an unchanged
token answers "no changes", an outdated one `403 DAV:valid-sync-token`, after which the client
resyncs in full (no tombstones are kept).

Access: the CalDAV/CardDAV protocol switch ([protocol-access.md](protocol-access.md)) and the
webmail modules ([webmail-policies.md](webmail-policies.md)). With the calendar module off the
calendars answer 403; with the tasks module off every task list answers 403. The calendar home stays
open while either module is on and lists only what is on.

## Task list (VTODO)

One collection per task list of the user (10.19; before, one list per user): the default list at
`/dav/calendars/<id>/tasks/` — the 9.5 URL, so set-up clients keep working — and every other list
at `/dav/calendars/<id>/tasks-<listId>/`. Each has the list name as `displayname`, the list colour
as `calendar-color` and its position as `calendar-order` (Apple namespace),
`supported-calendar-component-set` VTODO and `max-resource-size` 1 MiB. Its tasks are the user's
`Task` rows of that list — the same tasks the webmail and `/api/v1/tasks` show ([tasks.md](tasks.md#task-lists-and-subtasks-1019)).
Apple Reminders, Thunderbird and DAVx⁵ (jtx Board, Tasks.org) list them next to the calendars. The
path segments `tasks` and `tasks-…` are reserved in every spelling (`Tasks`, percent-encoded):
`MKCALENDAR` on an existing list answers 405, on a new name 403 — lists are created in the webmail
(or `/api/v1/task-lists`), not over CalDAV. A calendar created over CalDAV under such a name before
is no longer listed in the calendar home (its path is a task list now; it stays usable in the
webmail). The collection properties are read-only (`PROPPATCH` refuses them); rename and recolour a list in
the webmail.

* **PUT** into a collection creates the task in that list. A `PUT` of an existing task (same
  resource name) into another list's collection moves it there — preconditions are checked as if
  the task did not exist in the target collection (`If-None-Match: *` passes), the answer is 201,
  and a parent takes its subtasks along. A subtask cannot leave its parent's list on its own (403
  `valid-calendar-object-resource`).
* **GET / DELETE / PROPFIND** of a task answer 404 in every collection but its own list's, so a
  client that moves by "PUT into the new list, DELETE from the old" keeps the task.
* **DELETE** of a list collection deletes the list with all its tasks (storage `deleteTaskList`,
  tombstones, realtime `tasks` delete); the default list answers 403.
* **Change tracking.** A collection's CTag / sync token is its task count plus the newest change or
  deletion of any task of the user (tombstones are per user). A task that moves to another list
  — in the webmail, over CalDAV or ActiveSync — changes its `updatedAt`, so every list's token
  changes, and a `sync-collection` delta answers every task changed since the token that is not in
  this list with 404 at this list's href. The list it left so drops it; other lists get 404s for
  hrefs they never held, which clients ignore (RFC 6578 §3.5.2). Cost: any task change makes every
  list of the user report a new token.

Code: `caldav-server/src/caldav/tasks.ts` (routes), `vtodo.ts` (mapping, pure),
`storage/src/task-store.ts` (writes shared with REST), `auth.ts` `davFeatureGate` (module switch).

### Mapping

| VTODO | Task |
|-------|------|
| `SUMMARY` | `subject` (max. 500 characters) |
| `DESCRIPTION` | `body` (plain text); a changed text clears the rich-text note `bodyHtml` |
| `STATUS` `NEEDS-ACTION` / `IN-PROCESS` / `COMPLETED` / `CANCELLED` | `NOT_STARTED` / `IN_PROGRESS` / `COMPLETED` / `DEFERRED` |
| `PERCENT-COMPLETE` | `percentComplete` |
| `COMPLETED` | `completedAt` (only with `STATUS:COMPLETED` or without `STATUS`) |
| `DTSTART` | `startDate` |
| `DUE` (or `DTSTART` + `DURATION`) | `dueDate` |
| `PRIORITY` 1–4 / 5 or none / 6–9 | `HIGH` / `NORMAL` / `LOW` (written as 1 / none / 9) |
| `CLASS` `PRIVATE` / `CONFIDENTIAL` | `isPrivate` |
| `RRULE` | `rrule` — `FREQ` `DAILY`, `WEEKLY`, `MONTHLY` or `YEARLY` only, anything else is refused |
| first `VALARM` (absolute, or relative to `DTSTART`, `RELATED=END`: `DUE`) | `reminder` (written as an absolute display alarm) |
| `UID` | `uid` (a webmail task's UID is its id) |
| `CATEGORIES` (every property, comma lists) | `categories` (10.19; trimmed, unique, at most 20 names of 50 characters, as the REST API) |
| `RELATED-TO;RELTYPE=PARENT` (or without `RELTYPE`) | `parentId` (10.19; the parent's UID, see below) |

`WAITING` and `DEFERRED` have no iCalendar status: they are shown as `NEEDS-ACTION` (or
`IN-PROCESS` with a percentage) and stay as they are while a client sends that value back;
`CANCELLED` stays `CANCELLED` for a deferred task that came in cancelled. `NEEDS-ACTION` with a
percentage starts the task. Dates the webmail sets are days (UTC midnight) and are written as
`VALUE=DATE`; `DTSTART` and `DUE` always share one value type.

All status changes go through the task rules ([tasks.md](tasks.md#status-rules-storagesrctask-rulests)):
completing a recurring task — `STATUS:COMPLETED` on the task, or a `RECURRENCE-ID` override marked
completed — closes it (its `RRULE` is removed) and creates the next task, a new resource with its
own UID. Sending the completed task again (a retry, or the client's copy that still has the
`RRULE`) creates nothing and does not put the rule back; reopening it does. One task is one
occurrence: overrides are not stored.

### Round trip

The VTODO a client stored (`Task.icalData`, 9.5) is the base of every read: the task columns
replace what they map, everything else — `URL`, `X-` properties, `RELATED-TO` of another type
(`CHILD`, `SIBLING`), further alarms, time zones — comes back unchanged, and a property that
already means the same as the column (`PRIORITY:5`, a `DUE` with `TZID` at the same instant, the
same categories split over several `CATEGORIES` lines) is kept verbatim. `LAST-MODIFIED` moves when
a mapped property changed. A `PUT` answer carries the ETag only when the stored representation is
exactly what the client sent; otherwise the client fetches the task again.

### Subtasks (10.19)

CoreMail keeps one subtask level ([tasks.md](tasks.md#task-lists-and-subtasks-1019)). A task's parent
is written as `RELATED-TO;RELTYPE=PARENT:<parent UID>` (the parent's `UID`, its id for a webmail
task). On `PUT`, the first parent relation is looked up among the user's tasks; the task stays
top-level — the `PUT` does not fail — when the UID is unknown (another user's tasks never match),
names the task itself or a task that is a subtask, or when the task has subtasks of its own
(deeper client trees are flattened). A `PUT` without a parent relation makes the task top-level.
A child uploaded before its parent stays top-level until it is saved again. A parent in another
list than the target collection is a rule error (403 `valid-calendar-object-resource`). The manual
order of the webmail is not mapped.

### Preconditions

| Request | Answer |
|---------|--------|
| a `VEVENT` / `VJOURNAL` in the object | 403 `supported-calendar-component` |
| `METHOD`, several UIDs, only `RECURRENCE-ID` components, an unsupported `RRULE` | 403 `valid-calendar-object-resource` |
| more than 1 MiB | 403 `max-resource-size` |
| a UID another task of the user has (in any of its lists — UIDs are unique per user, not per collection) | 409 `no-uid-conflict` (with its href) |
| a resource name taken by another user's task | neutral 409 |
| stale `If-Match`, `If-None-Match: *` on an existing task | 412 |

`calendar-query` evaluates `comp-filter VTODO` with a `time-range` (`DTSTART`/`DUE` span, due
date, completion date; tasks without dates match every range), `prop-filter` / `text-match` on the
rendered VTODO; a `VEVENT`-only query returns nothing.

Every write announces a realtime `tasks` event (`ids`: the task and, after a completion, the next
one), so the webmail updates at once.

Tests: `caldav-server/src/caldav/vtodo.test.ts`, `tasks.test.ts` (10.19: list collections, PUT into
and between lists, RELATED-TO, list DELETE), `auth.test.ts` (module switch);
e2e `scripts/e2e/steps/dav-tasks.mjs`.
