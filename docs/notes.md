# Notes

Notes of the webmail (module switch `notes`, webmail policies). Since 10.20 notes live in
notebooks, carry sanitized rich text, can be pinned and go to a trash before they are deleted.
Plan of the later phases: [plans/notes.md](plans/notes.md).

## Data

- `Notebook` (`notebooks`): `name`, `color` (`#RRGGBB` or null), `parentId`, `sortOrder`,
  `isDefault`. **One nesting level**: a notebook may have a parent, the parent may not have one.
  Every user has exactly one default notebook "Notizen" (unique `defaultFor`), created on first
  use; notes written before 10.20 (`notebookId` null) are moved into it with their `updatedAt`
  kept (no new ActiveSync version). At most 200 notebooks per user.
- `Note` (`notes`): `subject`, `body` (plain text — search and ActiveSync), `bodyHtml`
  (sanitized rich text or null), `color`, `categories`, `notebookId`, `pinnedAt`, `deletedAt`
  (trash), `sortOrder`. At most 10,000 notes per user, the trash included.

## Single writer

`packages/storage/src/note-store.ts` writes every note and notebook — REST, ActiveSync and the
backup restore use only it (like `task-store.ts` and `contact-store.ts`):

- **Rich text** (`note-html.ts`): `bodyHtml` up to 2 MB is reduced to an allow-list with
  sanitize-html: p, br, h1–h3, strong/b, em/i, u, s, ul/ol/li, checklists
  (`ul[data-type="taskList"] > li[data-type="taskItem"][data-checked]`), blockquote, pre/code, hr,
  links (http, https, mailto; `rel="noopener noreferrer nofollow"`, `target="_blank"`), tables
  (colspan/rowspan), images only as inline `data:image/(png|jpeg|gif|webp);base64` of at most
  1.5 million characters, span/mark with a colour or background colour. Scripts, styles, event
  handlers, other URL schemes, external images and every other attribute are dropped. `body` is
  the plain text of the sanitized HTML.
- Writing only `body` (ActiveSync, older clients) clears `bodyHtml` only when the text changed.
- **Trash**: delete sets `deletedAt`; restore puts the note back into its notebook (the default
  notebook when that one is gone). A permanent delete is possible only from the trash. The
  api-gateway deletes notes that have been in the trash for 30 days (`startNoteTrashPurger`,
  hourly, Redis lock `storage:note-trash-purge:lock`).
- **Deleting a notebook** moves its notes and those of its child notebooks to the trash (without a
  notebook) and deletes the child notebooks and itself; the default notebook cannot be deleted.

## REST (`/api/v1`, signed in, realtime `notes` on every write)

| Request | Answer |
|---|---|
| `GET /notebooks` | `[{ id, name, color, parentId, sortOrder, isDefault, noteCount }]` — creates the default notebook; `noteCount` without the trash and without child notebooks |
| `POST /notebooks` `{ name, parentId?, color? }` | 201, the notebook (`noteCount` 0) |
| `PATCH /notebooks/:id` `{ name?, parentId? (null = top level), color?, sortOrder? }` | the notebook; 404 when unknown |
| `DELETE /notebooks/:id` | `{ ok: true, trashed: [noteIds] }`; 409 `NOTEBOOK_DEFAULT` for the default notebook |
| `GET /notes?view=all\|pinned\|recent\|trash&notebookId=&q=&category=&sort=updated\|created\|title` | `[{ id, subject, color, categories, notebookId, pinnedAt, deletedAt, createdAt, updatedAt, snippet, checklist: { done, total } \| null, hasImage }]`; `all` = outside the trash, pinned notes first; `recent` = changed in the last 30 days, newest first, at most 50; `notebookId` = exactly that notebook; `q` (2+ characters) searches subject, text and categories |
| `GET /notes/:id` | the list item plus `body` and `bodyHtml`, trashed notes too; POST, PUT / PATCH and restore answer the same shape |
| `POST /notes` `{ subject, body?, bodyHtml?, notebookId?, color?, categories? }` | 201, the note; without `notebookId` in the default notebook |
| `PUT` / `PATCH /notes/:id` | the same fields plus `pinned: boolean`; only the fields sent change |
| `DELETE /notes/:id` | `{ ok: true }`, the note is in the trash |
| `DELETE /notes/:id?permanent=true` | `{ ok: true }`; 409 `NOTE_NOT_TRASHED` outside the trash |
| `POST /notes/:id/restore` | the note |
| `POST /notes/trash/empty` | `{ purged }` |

Rule errors answer `{ error, code }`: 400 `NOTEBOOK_NOT_FOUND`, `NOTEBOOK_NESTING`,
`NOTE_TOO_LARGE`; 409 `NOTEBOOK_DEFAULT`, `TOO_MANY_NOTEBOOKS`, `NOTE_LIMIT`, `NOTE_NOT_TRASHED`.

## Sync and backup

- **ActiveSync** (14.0+, [activesync.md](activesync.md)): one Notes folder with every note outside
  the trash; subject, plain text and categories. A note moved to the trash reaches the device as a
  Delete; a device Delete moves the note to the trash; a device Add lands in the default notebook.
- **Backup** ([backup.md](backup.md)): mailbox ZIP backups hold `notes/notebooks.json` and
  `notes/<id>.json`; the restore goes through the note store. The system backup (`pg_dump`)
  holds both tables anyway.

## Tests

`packages/storage/src/note-store.test.ts` (trash, restore, purge, notebook rules, default notebook
and backfill, limits, sanitizer), `packages/api-gateway/src/routes/notes.test.ts` (REST),
`packages/activesync/src/pim/pim-sync.test.ts` (trash and device delete),
`packages/backup-service/src/restore/restore-roundtrip.test.ts` (export and restore).
