# Tasks and follow-up flags

## Follow-up flags of mails

A mail can be flagged for follow-up ("Kennzeichnen"). The flag is a property of the mail itself
(`Message.flagStatus` `none` | `flagged` | `complete`, `flagStartAt`, `flagDueAt`,
`flagReminderAt`, `flagCompletedAt`), not a copy in the task list.

### Keyword mapping

The IMAP keyword `\Flagged` (JMAP `$flagged`) stays the boolean view of the flag:

| Change | Result |
|--------|--------|
| flag set (any protocol, any date) | `flagged`, `\Flagged` set |
| marked complete | `complete`, `\Flagged` cleared, completion time stored, dates kept |
| flag cleared | `none`, `\Flagged` cleared, dates cleared |
| IMAP `STORE +FLAGS \Flagged` / JMAP `$flagged: true` | `flagged` (dates kept, completion cleared) |
| IMAP `STORE -FLAGS \Flagged` / JMAP `$flagged: false` on a flagged mail | `none` |
| IMAP / JMAP clearing `\Flagged` on a completed mail | stays `complete` |

The rules live in `storage/src/follow-up.ts`; `message-store.ts` applies them on every keyword
write (`setFlags`, `modifyFlags`, create, copy) and `setFollowUp` writes the flag itself — each
change gets the mailbox's next modSeq, so IMAP CONDSTORE/IDLE, JMAP, EAS and the other webmail
tabs see it. Mails flagged before 9.4 carry only `\Flagged`; they count as flagged without dates.
JMAP has no standard property for the dates, so JMAP clients see the keyword only.

### ActiveSync (`email:Flag`)

Sync carries the flag in every `Add` and `Change` ([MS-ASEMAIL] 2.2.2.34):

* not flagged → empty `<Flag/>`
* flagged → `Status 2`, `FlagType` "Flag for follow up", `tasks:StartDate`/`UtcStartDate`,
  `tasks:DueDate`/`UtcDueDate` (when set), `tasks:ReminderSet` (+ `ReminderTime`)
* complete → `Status 1`, `tasks:DateCompleted`, `CompleteTime`

A device change (`Change` with `email:Flag`) is applied through the message store: empty `Flag` or
`Status 0` clears, `Status 1` (needs `CompleteTime` and `tasks:DateCompleted`) completes, `Status 2`
(needs `FlagType`; the four start/due dates all set or all absent, due not before start) flags.
An invalid flag is answered with `Status 6` for that item in `airsync:Responses` and nothing is
changed. CoreMail keeps one instant per date; the local `StartDate`/`DueDate` are written with the
UTC value. The Tasks code page (9) is part of the WBXML codec for these elements.

### Webmail

* Command bar *Kennzeichnen* (split button): click toggles; the menu offers **Heute**, **Morgen**,
  **Diese Woche** (today until the last work day of the week), **Nächste Woche** (first to last
  work day of next week), **Kein Datum**, **Benutzerdefiniert …** (start, due, reminder),
  **Erinnerung hinzufügen …**, **Als erledigt markieren** and **Kennzeichnung löschen**. Dates are
  the start of the day in the user's time zone; work days come from Settings → Kalender.
* The message list shows the flag (due date in the tooltip) or a check mark for completed flags;
  the context menu has the same *Kennzeichnen* submenu.
* Flag reminders pop up (leading tab) like task reminders.
* Shared and delegated mailboxes keep the plain flag toggle (the follow-up routes act on the own
  mailbox).

REST: `PUT /api/v1/mail/follow-up` `{ ids, status, startAt?, dueAt?, reminderAt? }` (dates left out
keep their value, `null` clears) and `GET /api/v1/mail/follow-up?status=flagged|complete|all`.

## Tasks

### Tasks page (webmail, 10.19)

Three columns like the mail view (`pages/TasksPage.tsx`); below 768 px one column at a time with
back buttons, 768–1100 px lists plus tasks or detail.

* **Lists (264 px).** Smart lists first — *Heute* (open, due today or overdue in the user's time
  zone), *Geplant* (open with a due date, grouped by day), *Wichtig* (priority high), *Markierte
  E-Mails* (flagged mails of `GET /mail/follow-up`: completing one completes its flag, opening it
  goes to the mail) and *Erledigt*. Then the user's lists with colour dot and open count. Context
  menu (also the "…" button of a row): rename, colour (8 presets), delete — deleting a list deletes
  its tasks, the confirmation says so; the default list cannot be deleted. Lists are reordered by
  dragging.
* **Tasks.** Quick add at the top (Enter creates the task in the open list; in *Heute* it is due
  today, in *Wichtig* it is high priority, otherwise it goes to the default list). The line is
  parsed by `lib/taskQuickAdd.ts` (German and English): `heute/today`, `morgen/tomorrow`,
  `übermorgen`, weekday names (next occurrence), `24.12.` / `24.12.2026`, `9 Uhr` / `9:30` / `14h` /
  `at 9am` (set the reminder), `jeden Montag` / `every monday` / `täglich` / `wöchentlich` /
  `monatlich` (repeat rule), `!` (high priority), `#liste` (an existing list, case-insensitive; an
  unknown one stays in the title). Recognised words leave the title; chips under the input show
  what was understood. Rows show the title and one muted line (due date, red when overdue; steps
  "2/5"; bell; repeat; categories). Completed tasks sit in a collapsible *Erledigt (n)* block.
  Dragging reorders within a list (`POST /tasks/reorder`) or drops onto a list in the left pane
  (`POST /tasks/:id/move`). All writes update the cached data first and roll back with an error
  toast on failure (`hooks/useTaskOps.ts`).
* **Detail (380 px).** Title, steps (check, rename, delete, add), due date, reminder (+ by email),
  repeat, list, important, categories and note save as you type (title and note after 600 ms, the
  rest at once; no Save button). Footer: creation date, *Alle Felder* (opens the task form below
  for status, %, effort, billing) and *Löschen*.
* **Keys** (tasks page only; listed in the shortcut help under *Aufgaben*): N quick add, ↑ / ↓
  selection, Enter open the detail, Ctrl+Enter (⌘+Enter) done / not done, Delete delete (with
  confirmation), Esc close the detail. N / Alt+N for a new mail keep working on the other pages.
* **Reminders.** Task and flag reminders fire on the server; the webmail shows the live event
  `reminder` as toast and bell entry (`hooks/useRealtime.ts`) and no longer evaluates them or
  sends a reminder mail itself. The browser keeps the "due today" toast of tasks and the reminders
  of calendar events (including their mail). Web Push subscriptions list the topics `mail.new`
  and `calendar.reminder`.

### Task form

Betreff, Startdatum, Fälligkeitsdatum, Abschlussdatum, Status (*Nicht begonnen*, *In
Bearbeitung*, *Abgeschlossen*, *Wartet auf jemanden*, *Zurückgestellt*), % erledigt, Priorität,
Erinnerung (+ per E-Mail), Privat, Serie (same recurrence editor as events), Gesamtaufwand /
Ist-Aufwand (hours, stored as minutes), Reisekilometer, Abrechnungsinformationen, Firmen and a
rich-text Notiz (`bodyHtml`, shown sanitised; `body` keeps the plain text).

### Status rules (`storage/src/task-rules.ts`)

| Change | Result |
|--------|--------|
| status *Abgeschlossen*, 100 % or a completion date | completed, 100 %, completion date (today unless given) |
| status *Nicht begonnen* | 0 % |
| 1–99 % on a not-started or completed task | *In Bearbeitung* |
| 0 % on a task in progress | *Nicht begonnen* |
| leaving *Abgeschlossen* | completion date removed, 100 % becomes 0 % |

Completing a recurring task closes this occurrence (its rule is removed) and creates the next
task: the next date of the rule after the current due date, start date and reminder keep their
distance, `COUNT` is reduced by one; when the series is over no task follows. `PUT /tasks/:id`
returns the new task as `next`. The completion is a conditional update (only while the task is
still open) in one transaction with the creation, so two concurrent or repeated completions
create the next task once. A task rule repeats at most daily (`FREQ=DAILY|WEEKLY|MONTHLY|YEARLY`
with `NAME=value` parts); anything else is refused with 400.

### ActiveSync Tasks folder (w3)

Phones sync the tasks as the ActiveSync Tasks class (`tasks:default`, FolderSync type 7) both
ways — mapping in [activesync.md](activesync.md#calendar-tasks-and-notes-w3). A task completed on
a phone follows the same rules (a recurring one brings the next task to the phone).

The writes themselves (`createTaskWithRules` / `updateTaskWithRules`) live in
`storage/src/task-store.ts` (9.5) — the only task writer, shared by the REST routes, the CalDAV task
list and ActiveSync. A task that is completed and stays completed keeps its stored rule (none after a
recurring completion): a client sending the completed occurrence again with its old rule does not
revive it; reopening it with a rule is the client's explicit choice.

### CalDAV task list (9.5)

Every task list of a user is a VTODO collection in the CalDAV calendar home — the default list at
`/dav/calendars/<id>/tasks/`, the others at `/dav/calendars/<id>/tasks-<listId>/` (10.19): Apple
Reminders, Thunderbird and DAVx⁵ (jtx Board, Tasks.org) sync the same tasks the webmail shows, in
both directions, with the status rules above.
Mapping, preconditions and limits: [caldav.md](caldav.md#task-list-vtodo).

### Task lists and subtasks (10.19)

Every task belongs to one list of its owner (`TaskList`: name, colour `#RRGGBB` (default
`#0078D4`), optional icon, order). Each user has exactly one default list "Aufgaben" (`isDefault`;
one per user through the unique `defaultFor` column), created on first use by storage
`ensureDefaultTaskList()`, which is idempotent and safe when called in parallel. The same call moves
tasks written before 10.19 (`listId` null) into it, so it runs before every task and list read.
In the same per-row write it restores what such a task had only in its stored VTODO (`icalData`):
`CATEGORIES` (capped like REST) and the parent from `RELATED-TO` (`RELTYPE=PARENT` or none, resolved
by UID among the user's tasks; kept only when the subtask rules below hold, else top-level). The
backfill writes `updatedAt` back unchanged, so no ETag or ActiveSync item version moves.
New tasks without a list go to the default list, at the end (`sortOrder` = highest + 1000; a
reorder writes 1000, 2000, …).

Rules (storage `task-lists.ts` + `task-store.ts`; `TaskRuleError` → REST 400 `{ error, code }`):

| Code | When |
|------|------|
| `LIST_NOT_FOUND` | the list does not exist or belongs to another user |
| `PARENT_NOT_FOUND` | the parent does not exist, belongs to another user or is the task itself |
| `NESTED_SUBTASK` | the parent is a subtask, or a task with subtasks would become one (one level only) |
| `PARENT_OTHER_LIST` | a subtask is given another list than its parent |
| `SUBTASK_MOVE` | a subtask alone is moved to another list (move the parent, or detach it with `parentId: null`) |
| `SUBTASK_RRULE` | a subtask with a recurrence rule (subtasks never repeat) |
| `DEFAULT_LIST` | deleting the default list |
| `TOO_MANY_LISTS` | more than 200 lists |
| `TASK_NOT_IN_LIST` | a reorder names a task that is not in that list |

A subtask always lives in its parent's list; moving the parent moves its subtasks. Completing a
parent does not complete its subtasks. Deleting a task deletes its subtasks (REST, CalDAV and
ActiveSync delete through `deleteTasks()`, each task with a DAV tombstone); deleting a list deletes
its tasks the same way, then the list (`Task.list` is `onDelete: Restrict`, so a list never takes
its tasks along without tombstones). The next task of a recurring one keeps the list, position and
categories. `categories`: up to 20 strings of 1–50 characters (duplicates dropped).

REST (webmail module `tasks`; every write publishes a `tasks` user event):

| Request | Response |
|---------|----------|
| `GET /api/v1/task-lists` | `[{ id, name, color, icon, sortOrder, isDefault, createdAt, updatedAt, openCount }]` (open top-level tasks) |
| `POST /api/v1/task-lists` `{ name, color?, icon? }` | 201, the list (`openCount` 0) |
| `PATCH /api/v1/task-lists/:id` `{ name?, color?, icon? (null clears) }` | the list; 404 when unknown |
| `DELETE /api/v1/task-lists/:id` | `{ ok: true, deleted: [taskIds] }`; 404; 400 `DEFAULT_LIST` |
| `POST /api/v1/task-lists/reorder` `{ ids }` | `{ ok: true }` |
| `GET /api/v1/tasks?listId=&parentId=` | tasks with `listId, parentId, sortOrder, categories, reminderFiredAt` (10.21: `myDayDate, attachments`) |
| `POST /api/v1/tasks`, `PUT /api/v1/tasks/:id` | also take `listId, parentId (null detaches), sortOrder, categories` |
| `POST /api/v1/tasks/:id/move` `{ listId, sortOrder? }` | the task (subtasks follow); 404 when unknown |
| `POST /api/v1/tasks/reorder` `{ listId, ids }` | `{ ok: true }` |
| `DELETE /api/v1/tasks/:id` | `{ ok: true, deleted: [ids] }` (the task and its subtasks) |

CalDAV and ActiveSync show one collection / folder per list. CalDAV: the default list stays at
`/dav/calendars/<id>/tasks/` (no client re-setup), every other list is
`/dav/calendars/<id>/tasks-<listId>/` with the list name and colour; a PUT into a collection
creates or moves the task there; subtasks map to `RELATED-TO;RELTYPE=PARENT`, categories to
`CATEGORIES` ([caldav.md](caldav.md#task-list-vtodo)). ActiveSync: the default list is the Tasks
folder `tasks:default` (type 7), every other list a user-created task folder `tasks:<listId>`
(type 15); subtasks arrive as plain tasks, a device edit never changes list or parent, MoveItems
between task folders moves the task to the other list
([activesync.md](activesync.md#calendar-tasks-and-notes-w3)). The manual order is not mapped on
either protocol. A recurrence rule sent for a subtask is refused (CalDAV 403
`valid-calendar-object-resource`, ActiveSync Status 6).

### My Day and attachments (10.21)

**Mein Tag.** `Task.myDayDate` is the user's local date (`YYYY-MM-DD`) on which the task was added
to *Mein Tag*; `null` = not in My Day. `POST /api/v1/tasks` and `PUT` / `PATCH /api/v1/tasks/:id`
(PATCH is the same partial update as PUT) take `myDayDate: "YYYY-MM-DD" | null` — a real calendar
date, anything else is 400. Every task answer returns it. Completing a task keeps the value; the next
task of a recurring one starts without it. It is server-local: not mapped to CalDAV or ActiveSync, and
a CalDAV or device write never changes it.

**Attachments.** Files of a task (`TaskAttachment`: id, task, owner, file name, type, size, sha256,
storage key, creation time; the rows go with the task — foreign key cascade). Storage
`task-attachments.ts` is the only writer. The bytes live in the object store under the
content-addressed key `task-attachments/<aa>/<sha256>` (never the file name); rows with the same
bytes share one object, which is deleted with the last row that uses it — after an attachment delete
and after every task or list delete (`deleteTasks()`: REST, CalDAV and ActiveSync).

| Request | Response |
|---------|----------|
| `POST /api/v1/tasks/:id/attachments` (multipart, one field `file`) | 201 `{ id, filename, mimeType, size, createdAt }`; 404 unknown / another user's task; 400 `NO_FILE`; 413 (request over the max. message size, or file over the webmail policy's max. upload: `ATTACHMENT_TOO_LARGE`); 403 `ATTACHMENT_BLOCKED` (type on the webmail policy's block list — by name, declared type and content); 409 `TASK_ATTACHMENT_LIMIT` (more than 20 per task) |
| `GET /api/v1/tasks/:id/attachments/:attId` | the file, always `Content-Disposition: attachment` with an RFC 5987 `filename*`, `X-Content-Type-Options: nosniff`, sandbox CSP, `no-store` (never inline, `?inline=1` is ignored); 404; 403 `ATTACHMENT_BLOCKED` when the policy blocks the type now |
| `DELETE /api/v1/tasks/:id/attachments/:attId` | `{ ok: true }`; 404 |

Every task answer (list, detail, create, update, move) carries `attachments: [{ id, filename,
mimeType, size, createdAt }]` (oldest first; never the key or hash). Attachment writes announce the
`tasks` user event like every task write. Limits are those of compose uploads (lib/send-limits.ts +
lib/upload-policy.ts); the cap of 20 is checked before the insert, so parallel uploads can pass it by
a few. Attachments are not mapped to CalDAV or ActiveSync and do not carry over to the next task of a
recurring one.

**Backup.** The mailbox backup and restore of backup-service cover mail, contacts, calendars and
notes, not tasks — so task attachments are not in it either (a known gap of the task backup as a
whole). The system backup's database dump contains the rows, its object manifest lists the
`task-attachments/` objects (the object store itself is backed up outside CoreMail, as for mail).

### Sharing, assignment and comments (10.23)

A list owner shares a list with people of the own domain (webmail **Teilen**), each with
**Bearbeiten** (`WRITE`) or **Lesen** (`READ`); at most 50 shares per list.

* **Ownership.** Shared data stays the owner's: tasks a grantee creates or edits keep
  `Task.userId` = the list owner, so quota, CalDAV, ActiveSync, reminders, retention and account
  deletion of the owner work as before. Grantees reach shared lists only through the webmail /
  REST — CalDAV and ActiveSync of shared lists are not part of 10.23.
* **Access** (`storage/src/share-access.ts`, the one place that decides): owner, `write` or
  `read`. Unknown, not shared and — for writes — read-only answer 404 (`LIST_NOT_FOUND` where
  a list id is a field). WRITE grantees create, edit, complete, delete, reorder and attach files;
  READ grantees only read (attachments too). Rename, colour, delete and sharing stay with the
  owner; a grantee may leave (`DELETE …/shares/me`). The writers stay
  `task-store.ts` (`createTaskAs` / `updateTaskAs` / `deleteTaskAs` / `moveTaskAs` /
  `reorderTasksAs` check the actor, then write with the owner's id), `task-attachments.ts` and
  `task-comments.ts`.
* **Private tasks.** A task marked private (`isPrivate`; iCal `CLASS:PRIVATE` / `CONFIDENTIAL`,
  EAS Sensitivity) and the subtasks of one are the owner's alone: grantees do not see them in
  any list (`GET /tasks`, `?listId=`, `?parentId=`, `?assigned=me`) nor in the list's open count,
  and every task route answers 404 for them — detail, update, move, delete, comments,
  attachments (upload, download, delete) and new subtasks under one (400 `PARENT_NOT_FOUND`).
  Unlike private calendar events (shown masked as „Beschäftigt"), a masked task would carry no
  information, so it is left out entirely (`resolveTask` / `visibleTasks` in `share-access.ts`).
  The owner sees and edits everything.
* **Moves.** A task never changes owner: a move to another owner's list → 400
  `CROSS_OWNER_MOVE`; moves between lists of the same owner need write access on both.
* **Grantees** are resolved like folder-permission grantees (`folder-grantees.ts`: active,
  own domain, shown in the address list); unknown, hidden, deactivated, other domain and self get
  one identical 400 `SHARE_GRANTEE_INVALID`. A new share mails the grantee (inbox notification).
* **Owner-only fields.** `reminder`, `reminderByMail` and `myDayDate` exist once per task row and
  are the owner's reminder and My Day: values a grantee sends on create or update are ignored.
* **Assignment.** `assigneeId` is the owner or a grantee of the task's list (any permission),
  set by the owner or a WRITE grantee (`PATCH /tasks/:id`), else 400 `ASSIGNEE_INVALID`. A new
  assignee other than the actor gets a mail; audit `tasks.assign`. Removing a share (or leaving)
  clears that person's assignments in the list in the same transaction; a move to a list where the
  assignee is no member clears it too (subtasks moving with their parent in the same transaction);
  an assignment written while the share was being removed is cleared again right after the write.
  Reminders still go to the owner only.
* **Smart lists** (`GET /tasks` without `listId`): the caller's own tasks plus tasks assigned to
  it in lists shared with it; `?assigned=me` narrows to the caller's assignments.
* **Comments** (`TaskComment`): everyone with access reads; owner and WRITE grantees write
  (plain text, trimmed, 1–4000 characters, 400 `COMMENT_INVALID`, at most 500 per task); the
  author deletes its own, the list owner any; no editing; deleted with the task.
* **Realtime / audit.** Every change in a shared list announces `tasks` to the owner and all
  grantees (share changes too, the removed person included). Notification mails go out at most
  once per (list, grantee) and per (task, assignee) in 10 minutes (`api-gateway/src/lib/notify-throttle.ts`,
  Redis `SET NX EX`; sent anyway when Redis fails). Audit actions
  `tasks.list.share.create|update|delete|leave`.

REST (`/api/v1`):

| Route | Answer |
|-------|--------|
| `GET /task-lists` | own lists, then shared ones (by owner name, list name); each with `access` (`owner`/`write`/`read`), `owner` (`{ id, name, email }`, null on own lists), `members` (owner first with `permission: 'OWNER'`, then grantees with `READ`/`WRITE`; empty while not shared) |
| `GET /task-lists/:id/shares` (owner) | `[{ id, user: { id, name, email }, permission, createdAt }]` |
| `POST /task-lists/:id/shares` (owner) `{ email, permission }` | 201 share; 200 when the person had one (new permission); 409 `TOO_MANY_SHARES` |
| `PATCH /task-lists/:id/shares/:shareId` (owner) `{ permission }` | the share |
| `DELETE /task-lists/:id/shares/:shareId` (owner), `DELETE /task-lists/:id/shares/me` (grantee) | `{ ok }` |
| `GET /tasks?listId=…&assigned=me` | tasks; every task carries `assigneeId` and `assignee: { id, name, email } \| null` |
| `PATCH /tasks/:id { assigneeId: string \| null }` | the task |
| `GET /tasks/:id/comments` | `[{ id, body, createdAt, author: { id, name, email } \| null, canDelete }]` |
| `POST /tasks/:id/comments { body }` | 201 comment |
| `DELETE /tasks/:id/comments/:commentId` | `{ ok }` |

Tests: `api-gateway/src/routes/sharing.test.ts`.

### Server reminders (10.19)

The api-gateway reminder worker (`lib/reminder-worker.ts`) runs every 30 s in one process at a time
(Redis lock `reminders:worker:lock`) and fires due reminders whether or not a webmail tab is open:

* tasks: `reminder` reached, not completed, `reminderFiredAt` empty;
* flagged mails of the user's own mailbox: `flagStatus` `flagged`, `flagReminderAt` reached,
  `flagReminderFiredAt` empty, not deleted (a shared mailbox has no single user to remind).

Each reminder is claimed with one conditional update (`claimTaskReminder` / `claimFlagReminder`),
so it fires once across processes and restarts (at most once: a crash right after the claim loses
that notification). The claim keeps `Task.updatedAt` (no CalDAV ETag or ActiveSync change) and
gives the mail no new modSeq. Then:

1. realtime user event `{ type: 'reminder', reminder: { kind: 'task'|'mail', id, title, remindAt, dueAt } }`;
2. Web Push to the devices subscribed to `calendar.reminder` (generic text unless the device allows
   previews; opens `/tasks` or the mail);
3. a task with *per E-Mail*: one mail from and to the user's own address through `smtp-outbound`
   (`Auto-Submitted: auto-generated`, German or English after the webmail language).

Reminders more than 24 h overdue (server down) and those of deactivated users are marked fired
without a notification, and so are reminders due before the worker first ran (Redis
`reminders:worker:since`, set once): the webmail had already shown them before 10.19. A new reminder time from any writer
(REST, CalDAV, ActiveSync, the follow-up flag routes) clears the marker; the same time sent again
keeps it. `GET /api/v1/mail/follow-up` returns `flagReminderFiredAt`. Calendar event reminders
(`VALARM` inside the event data, one per occurrence of a series) stay with the webmail.

### Not covered

Flags of mails are visible over IMAP, JMAP (keyword) and ActiveSync (Email class); they are not
tasks of the CalDAV task list or the ActiveSync Tasks folder.

Tests: `storage/src/follow-up.test.ts`, `task-rules.test.ts`, `message-store.test.ts`,
`activesync/src/commands/flag.test.ts`, `api-gateway/src/routes/tasks-followup.test.ts`,
`storage/src/task-lists.test.ts` (10.21: attachments too), `api-gateway/src/routes/task-lists.test.ts`, `api-gateway/src/routes/task-attachments.test.ts`, `api-gateway/src/lib/reminder-worker.test.ts`,
`web-client/src/lib/followUp.test.ts`, `caldav-server/src/caldav/vtodo.test.ts`, `tasks.test.ts`;
e2e `scripts/e2e/steps/imap.mjs` (IMAP flag visible in REST), `eas.mjs` (EAS flag both
directions), `rest.mjs`, `dav-tasks.mjs`.
