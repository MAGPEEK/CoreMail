# Plan: task lists, mail to task, shared lists

Status (2026-12-22): written 2026-12-20 as a proposal; the text below is the original plan.
Shipped: server reminders and lists (10.19.0), tasks rework with files on tasks (10.21.0), shared
lists, assignment and comments (10.23.0). Mail to task is open. See the release notes for what
each release contains. The version numbers in the phases are the original targets.

## Where tasks stand today (10.17.1)

- One flat list per user (`Task`, `packages/storage/prisma/schema.prisma`). No lists, no subtasks,
  no sort order, no attachments, no link to a message, no sharing.
- All writers go through `task-store.ts` (`createTaskWithRules` / `updateTaskWithRules`):
  REST `/api/v1/tasks`, CalDAV VTODO (one collection per user), ActiveSync (`tasks:default`).
  MAPI has an empty Tasks folder only.
- Webmail: `TasksPage.tsx` shows tasks and flagged mails in one list, edit in a modal
  (`TaskForm.tsx`). There is no "make a task from this mail" action — only the follow-up flag.
- Reminders fire only in an open webmail tab (`useTaskReminders.ts`); no server job.

## Goal

Tasks become a place to plan work, not a form: lists you can colour and order, subtasks,
quick entry, any mail turned into a task in one step, and lists shared with colleagues.
Every step keeps CalDAV and ActiveSync in sync and goes through `task-store.ts`.

## Phase 0 — server reminders (10.17.x patch, prerequisite)

Reminders must fire without an open tab before tasks get more weight.
- Reminder worker in the api-gateway (Redis lock like the storage cleaner): due reminders of
  tasks, flagged mails and events → realtime event + Web Push (`PushSubscription`) + optional mail.
- `Task.reminderFiredAt` (additive column) instead of the browser's localStorage list; the
  browser shows what the server fired.

## Phase 1 — lists and structure (10.19.0, MINOR)

Data (additive, schema-sync safe):
- `TaskList { id, userId, name, color, icon?, sortOrder, isDefault, createdAt, updatedAt }`;
  every user gets one default list "Aufgaben"; existing tasks move into it (backfill).
- `Task.listId`, `Task.parentId` (one subtask level), `Task.sortOrder`, `Task.categories String[]`.
- Completing a parent asks whether to complete open subtasks; recurrence stays on the parent.

Webmail (three columns like mail):
- Left: lists with colour dot and open count, plus smart lists **Heute**, **Geplant**,
  **Wichtig**, **Markierte E-Mails**, **Erledigt**. Drag to reorder lists.
- Middle: tasks of the list, drag to reorder and onto another list, inline checkbox,
  quick-add line at the top.
- Right: task details in a pane instead of the modal (note, subtasks as a checklist, dates,
  reminder, repeat, list, categories).
- Quick add understands dates in German and English: "Bericht morgen 9 Uhr",
  "Müll jeden Montag", "!" for important, "#liste" for the list. Pure parser in
  `lib/taskQuickAdd.ts` with its own tests.
- Keyboard: `N` new task, `Ctrl+Enter` done, arrow keys, `Delete`.

Sync:
- CalDAV: one VTODO collection per list under the user's home (name + colour via
  `calendar-color`); subtasks via `RELATED-TO;RELTYPE=PARENT`; categories via `CATEGORIES`.
  The old single collection URL stays as the default list (no client re-setup).
- ActiveSync: one folder per list (FolderSync type 15 user task folder, `tasks:<listId>`).
  Subtasks are sent as plain tasks (EAS has no hierarchy).
- REST: `/api/v1/task-lists` CRUD + reorder; `/api/v1/tasks` gains `listId`, `parentId`,
  `sortOrder`, `categories`, `?listId=`.

## Phase 2 — mail to task (10.20.0, MINOR)

- **Action "Als Aufgabe"** in the reader, the list context menu, the command bar and via
  shortcut `T`; also by dragging a mail onto a list in the task pane or the folder pane.
  A small sheet asks list, due date and reminder; subject becomes the title.
- New fields `Task.sourceMessageId` + `Task.sourceMailboxId` (link, no copy). The task shows
  "Ursprüngliche E-Mail öffnen" (deep link via `lib/mailLinks.ts`) and the sender; the mail
  shows a small task badge. Moving the mail keeps the link (message id), deleting it leaves
  the task with a note "E-Mail gelöscht".
- Option "Anhänge übernehmen": the task references the message's attachments; Phase 3 copies
  them into task attachments only when the user removes the mail.
- **Flagged mails** get "In Aufgabe umwandeln" (keeps dates, clears the flag).
- **Forward address** (optional, per user, off by default): `aufgaben+<token>@<domain>`;
  smtp-server inbound accepts it only from the user's own authenticated addresses
  (DMARC-aligned, same rules as sender identity), creates a task in the default list with the
  mail stored as its source. Token can be renewed in settings. Rate-limited.
- Writes still only through `task-store.ts`; the inbound mail is stored through
  `message-store.ts` as usual.

## Phase 3 — notes, files, links (10.21.0, MINOR)

- `TaskAttachment { taskId, filename, mimeType, size, objectKey }` in the object store
  (`getObjectStore()`, content-addressed keys, same size limits as mail).
- Links in the note get a preview line (title only, fetched server-side with the existing
  outbound-fetch rules, no tracking).
- CalDAV: attachments as `ATTACH` with URL; ActiveSync: not synced (EAS tasks have none).

## Phase 4 — shared lists (10.22.0, MINOR)

- `TaskListShare { listId, granteeId, permission READ|WRITE }`, modelled on `CalendarShare`;
  same domain only by default, directory lookup without address oracle (as folder grantees).
- `Task.assigneeId` (a member of the list), filter "Mir zugewiesen"; mail and push to the
  assignee; audit `tasks.list.share.*`, `tasks.assign`.
- `TaskComment { taskId, authorId, body, createdAt }` shown under the task; realtime event
  `tasks` to all members.
- CalDAV: shared lists appear in the grantee's home (like shared calendars), READ lists are
  read-only. ActiveSync: shared lists as extra task folders.
- Retention, backup and restore include lists, shares and comments; mailbox deletion removes
  own lists and leaves shares of others intact.

## Later / not planned now

- MAPI task folder sync (desktop clients) — own project after the lists exist.
- Import from files (CSV, iCalendar VTODO) — small, can join any phase.
- Calendar view of tasks per list colour (today all tasks are amber).

## Decisions needed

1. Subtasks: one level (recommended) or unlimited depth.
2. Forward address for mail-to-task: build it in Phase 2 or leave it out.
3. Sharing: same domain only (recommended) or any user on the server.
4. Smart lists: the five above, or a different set.
5. ~~Order~~ — decided 2026-12-20: Phase 0+1 (10.19.0), notes N0–N1, then Phase 4 (sharing,
   together with shared notebooks), then Phases 2 and 3. Version numbers follow that order.

## Testing per phase

Storage unit tests for every new store function, REST route tests, CalDAV/ActiveSync codec
tests for the new fields, webmail pure-function tests (`taskQuickAdd`, ordering), an e2e step
per phase (create list → task → sync via CalDAV/EAS → mail to task), and a browser check of
the three columns in light and dark mode.
