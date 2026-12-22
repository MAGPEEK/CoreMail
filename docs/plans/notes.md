# Plan: notes with notebooks, rich text and search

Status (2026-12-22): written 2026-12-20 as a proposal; the text below is the original plan.
Shipped: notebooks, rich editor, pinning, trash and backup (10.20.0), editor expansion (10.22.0),
shared notebooks (10.23.0). See the release notes for what each release contains. The version
numbers in the phases are the original targets. Every phase is a MINOR release; schema changes
are additive.

## Where notes stand today (10.17.1)

- `Note` (`schema.prisma`): subject, plain-text body, colour (5 values), categories, dates.
  No notebooks, no rich text, no pin, no attachments, no trash, no links to mail or tasks.
- Two writers: REST `routes/notes.ts` and ActiveSync `pim/notes.ts` write `prisma.note`
  directly. There is no single writer like `task-store.ts`.
- Webmail `NotesPage.tsx`: grid of coloured cards, modal with a `<textarea>`; search by
  `?q=` (substring), the category filter of the API is not used.
- Sync: ActiveSync only (subject, text body, categories; the colour is never synced). The
  MAPI and IMAP "Notes" folders are always empty. Notes are not in backup/restore, global
  search or the admin interface.
- Delete is a hard delete; a limit of 10,000 notes per user.

## Goal

Notes become a place to collect and find knowledge: notebooks with nested structure, a rich
editor with checklists, images, tables and files, fast full-text search across everything,
notes made from mails and web links, and shared notebooks. Nothing is lost: trash, versions,
backup.

## Phase N0 — one writer, trash, backup (10.22.0)

Prerequisite, little visible change.
- `packages/storage/src/note-store.ts`: `createNote` / `updateNote` / `deleteNote` /
  `restoreNote`; REST and ActiveSync use only it (same rule as tasks and contacts).
- `Note.deletedAt DateTime?` — delete moves to the trash, purged after 30 days by the
  existing retention worker; ActiveSync sees a delete at once.
- Notes (and later notebooks, attachments) in backup and restore (`backup-service`).
- ActiveSync: send the colour as a category-free extension only if the protocol has a slot;
  otherwise document that colour stays webmail-only.

## Phase N1 — notebooks, rich text, pin (10.23.0)

Data:
- `Notebook { id, userId, name, color?, icon?, parentId?, sortOrder, isDefault, stackName? }`
  — one nesting level (notebook in notebook) is enough; default notebook "Notizen", backfill.
- `Note`: `notebookId`, `bodyHtml String?` (sanitized on the server, the same allow-list as
  mail HTML), `bodyText` stays as the search and sync copy, `pinnedAt DateTime?`,
  `sortOrder`.

Webmail, three columns like mail and tasks:
- Left: notebooks (with counts), plus **Alle Notizen**, **Angeheftet**, **Zuletzt**,
  **Papierkorb**; tags (categories) below.
- Middle: note list with title, first lines, date and a small image preview; sort by
  changed / created / title; list or card view.
- Right: the editor, no modal. Tiptap (already installed, `RichNoteEditor.tsx` as the
  start): headings, bold/italic/underline/strike, lists, **checklists**, quotes, code,
  tables, links, dividers, text colour/highlight, images by paste or drag. Autosave
  (debounced), "saved" state, `Ctrl+N` new note, `/` command menu for blocks.
- Old plain-text notes open as paragraphs; nothing is converted on the server until edited.

## Phase N2 — files, images, search (10.24.0)

- `NoteAttachment { noteId, filename, mimeType, size, objectKey, inline }` in the object
  store (content-addressed keys, mail size limits); images inline in the editor, PDFs and
  other files as attachment chips with preview.
- Full-text search across title, text, tags and attachment names: a `tsvector` column with
  a GIN index (German + simple config), ranked results with highlighted snippets; filters
  `notebook:`, `tag:`, `has:image`, `has:file`, `todo:open`. Optional later: text inside
  PDFs.
- Notes appear in the webmail command bar search next to mail and contacts.

## Phase N3 — capture from mail and web, links (10.25.0)

- **"Als Notiz speichern"** on a mail (reader, list menu, command bar): subject → title,
  sanitized body → note, attachments optional, a link back to the mail
  (`sourceMessageId`, like the task link in the task plan).
- **Web link**: paste a URL → a card with title and description, fetched server-side with
  the existing outbound fetch rules (no tracking, no scripts). Saving the whole page
  as a clean copy is a later option.
- **Links between items**: `[[` in the editor links another note; a note can link tasks and
  events, and a task can link a note ("Notiz öffnen").
- **Templates**: meeting notes, to-do page, project page — user-defined, stored as notes in
  a template notebook.
- **Reminders on notes** reuse the server reminder worker from tasks Phase 0.

## Phase N4 — shared notebooks, versions (10.26.0)

- `NotebookShare { notebookId, granteeId, permission READ|WRITE }`, same domain only,
  directory lookup without address oracle (like folder grantees); audit
  `notes.notebook.share.*`; realtime `notes` to all members.
- Edit conflicts: optimistic concurrency per note (version number); on conflict the second
  writer sees both versions and merges — no live co-editing in this phase.
- `NoteVersion` snapshots on save (at most one per 10 minutes, keep 30 days): view and
  restore older versions.
- Public read-only link per note: off by default, switchable per webmail policy.

## Sync to other clients

- ActiveSync: notebooks as note folders; body as HTML when the device asks for it, else text.
- MAPI desktop clients: the empty notes folder stays; real notes sync is a separate project.
- IMAP: no notes sync (mail clients have no standard for it).

## Later / not planned now

- Handwriting and drawing, audio notes, text recognition in images.
- Live co-editing of one note by several people at once.
- Import from export files of other note apps (HTML/Markdown/ENEX) — small, can join N2.

## Decisions needed

1. ~~Order~~ — decided 2026-12-20: notes N0–N1 come right after tasks 10.19.0; then sharing
   of tasks and notes (tasks Phase 4 + shared notebooks from N4), then tasks phases 2–3, then N2–N3.
2. Notebook nesting: one level (recommended) or unlimited.
3. Search inside PDFs and images in N2, or later.
4. Public read-only links in N4: yes or never.
5. Editor: block menu with `/` (recommended) or a classic toolbar only.

## Testing per phase

Storage tests for `note-store` (trash, restore, notebook rules), HTML sanitizer tests for
note bodies, REST route tests, ActiveSync codec tests, search ranking tests on the GIN
index, an e2e step per phase, and a browser check of the three columns in light and dark
mode, followed by an /unslop review of the screens.
