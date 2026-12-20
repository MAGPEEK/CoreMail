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
  handlers, other URL schemes, external images and every other attribute are dropped. Since 10.22 it also keeps `div[data-callout=info|warning|success|note]`,
  `details[data-toggle="true"][open]` with `summary`, the class `language-x` on `code`, and
  `span[data-note-id]` (an id of 8–40 letters or digits); any other `div` is unwrapped. `body` is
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

## Sharing notebooks (10.23)

The owner shares a notebook (that notebook only, not its children) with people of the own domain,
**Bearbeiten** (`WRITE`) or **Lesen** (`READ`), at most 50 shares; grantee lookup, errors,
notification mail, realtime fan-out and the share routes `/notebooks/:id/shares…` are the same as for
task lists ([tasks.md](tasks.md#sharing-assignment-and-comments-1023)); audit
`notes.notebook.share.create|update|delete|leave`.

- Notes stay the owner's (`Note.userId`, `MAX_NOTES_PER_USER`, trash, ActiveSync of the owner).
  Grantees reach shared notebooks only through the webmail / REST.
- `GET /notebooks` lists own notebooks, then shared ones (top level, by owner name and name), each
  with `access`, `owner`, `members` as `/task-lists`.
- `GET /notes?notebookId=<shared>` lists its live notes (`view` is ignored — grantees never see the
  owner's trash or pins); `all` / `pinned` / `recent` stay own notes.
- WRITE grantees create, edit and delete (into the owner's trash) notes of the notebook; READ only
  reads; pin, restore, permanent delete and emptying the trash stay with the owner (others 404).
  Writers: `createNoteAs` / `updateNoteAs` / `deleteNoteAs` in `note-store.ts`.
- Moving a note to another owner's notebook → 400 `CROSS_OWNER_MOVE`.
- Edit conflicts: `PUT`/`PATCH /notes/:id` take `baseUpdatedAt` (ISO); when the stored note is
  newer → 409 `{ error, code: 'NOTE_CONFLICT', note }` with the current note (the write is a
  conditional update, so it is atomic). The webmail always sends it.
- Backup: `notes/notebooks.json` carries each notebook's `shares` as `[{ email, permission }]`;
  the restore recreates them only for an existing user of the owner's domain.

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
`packages/backup-service/src/restore/restore-roundtrip.test.ts` (export and restore),
`packages/api-gateway/src/routes/sharing.test.ts` (10.23 sharing).

## Webmail editor (10.22)

`packages/web-client`: `pages/NotesPage.tsx`, `components/notes/*`, pure helpers in `lib/noteText.ts`,
`noteLinks.ts`, `noteTemplates.ts`, `noteBlocks.ts`. The editor writes only the shapes the server keeps
(see "Single writer"): a node that would write anything else loses its content on save, so each new
node renders exactly one allowed form and nothing more (`extensions/noteExtensions.test.ts`,
`packages/storage/src/note-editor-html.test.ts`).

### Layout

- Three panes (notebooks, list, editor) as before. **Focus mode** hides notebooks and list; the text
  column is centred at 720 px. Button at the left of the editor header or **Ctrl+.** (Cmd+. on a Mac).
  A second button shows or hides only the notebooks column (three-column layout). Both choices, and
  the contents column, are kept per browser (`localStorage` `coremail:notes:focus|notebooks|toc`).
  One-pane layouts (below 768 px) behave as before and offer no focus button.
- Header: breadcrumb `Notebook / Title`, insert template, contents on/off, pin, "…".
- **Contents** (about 140 px, right of the text): h1–h3 of the note, a click scrolls to the heading.
  Only with two or more headings and at least 900 px of editor width; no ids are stored in the HTML.
- Footer: word count and reading time (200 words a minute, at least 1 minute), then the save state.

### Blocks (slash menu `/`)

| Block | Stored as |
|---|---|
| Callout (info, warning, success, note; the kind is switched from the icon on the block) | `<div data-callout="info">…</div>` |
| Toggle (chevron opens and closes; the open state is saved) | `<details data-toggle="true" [open]><summary>…</summary>…</details>` |
| Code block with syntax colours and a language select (lowlight `common` grammars) | `<pre><code class="language-x">` |
| Link to a note (`[[` or slash entry "Link zu Notiz") | `<span data-note-id="ID">title</span>` |
| Text colour (6) and highlight (4), from the bubble menu | `span style="color:var(--nt-c-<name>)"` (red, orange, green, blue, violet, grey; light and dark value from the webmail theme), `mark style="background-color:…"` |

A note link keeps the title it had when it was made (the server stores only the id); Ctrl+click (Cmd+click on a Mac) opens
the note; a plain click places the cursor in the link text. In the trash (read-only) a plain click opens it.

### Editing aids

- **Bubble menu** over a selection: bold, italic, underline, strikethrough, colour, highlight, link,
  inline code. **Table bar** while the cursor is in a table: row above/below, column left/right,
  delete row, column, table.
- **Moving blocks**: a grip left of the top-level block under the pointer (drag to move; hidden on
  touch screens) and **Alt+Shift+ArrowUp/ArrowDown** for the keyboard.
- **Templates** (client-side only, nothing stored on the server): meeting notes, project plan,
  checklist, daily note (with the date). Into an empty note, otherwise at the cursor; an empty title
  takes the template's. Header button or slash entry "Vorlage".

### Markdown shortcuts

`#`, `##`, `###` + space (headings), `-` / `*` + space (list), `1.` + space (numbered list),
`[ ]` + space (checklist), `>` + space (quote), three backticks (+ language, e.g. ````ts`) + space or Enter (code block),
`**x**`, `_x_`, `~~x~~`, `\`x\`` (bold, italic, strikethrough, inline code), `---` (rule),
**`>!` + space** (callout, info) and **`>>` + space** (toggle, open, cursor in its title).

### Tests

`extensions/noteExtensions.test.ts` (real Tiptap editor in jsdom: exact HTML of every new node, the
commands, the `>!` and `>>` rules), `lib/noteText.test.ts`, `noteLinks.test.ts`, `noteTemplates.test.ts`,
`noteBlocks.test.ts` (block moves on a small schema).
