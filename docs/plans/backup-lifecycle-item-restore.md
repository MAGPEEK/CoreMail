# Plan: backup lifecycle and single-item restore

Status (2026-12-26): proposal, nothing built. Decisions of the user of 2026-12-26 are listed
under "Decisions"; the navigation and the simplified restore are a rework of 2026-12-26 with
three decisions open again. Written against 10.25.0 (released). Version numbers
are left open on purpose ("next MINOR"); the lead assigns them at release time.

## Where backups stand today

What a backup is:

- **Mailbox archive (ZIP, the default)**: one archive per mailbox. `mail/<folder>/<uid>.eml`
  (original raw octets), `contacts/<id>.vcf`, `calendar/<name>/*.ics`, `notes/*.json`,
  `tasks/*.json` + `tasks/files/<sha256>`, and `coremail-manifest.json` with, per message: entry
  path, exact folder name, flags, `Date` header, internal date, size, SHA-256
  (`packages/backup-service/src/export/zip.ts`, `export/manifest.ts`). The manifest holds **no
  subject, sender, recipients or Message-ID**.
- **MBOX** (manual export only in practice): messages of all folders, no folders, no flags.
- **Full backup**: one master job plus one child job and one ZIP per mailbox
  (`full-backup/<day>/<runId>/[shared/]<email>.zip.enc`). Every run is a complete copy — there is
  no incremental backup and no deduplication between runs.
- **System backup**: `pg_dump` + object manifest under `system/<day>/<jobId>/`.
- **Encryption**: always. AES-256-GCM in independent 64 KiB frames with a counter nonce
  (`crypto/backup-crypto.ts`); key from `BACKUP_ENCRYPTION_KEY`, else derived. Stored in the
  bucket `BACKUP_BUCKET` (default `coremail-backups`) through the backup-service's own S3 client.

Retention today:

- **Per schedule only**: `BackupSchedule.retentionDays` (1..max, default 30). After each
  *successful* run of a schedule, that schedule's jobs older than the cut-off are deleted (object
  + job row), `scheduler/index.ts` `purgeExpiredScheduleBackups`. Safety rules already there: the
  newest archive of every mailbox is always kept; only backups created after retention was first
  enforced are touched; objects under Object Lock are skipped; a failed delete keeps the job row.
- **Manual backups, uploaded-restore jobs and their rows never expire.**
- **Object Lock (10.13)**: optional per-object retention at upload (`BackupSettings`), one
  period for everything.
- **No bucket lifecycle rule covers the backups.** The 365-day rule (`coremail-backups-365d`,
  `packages/storage/src/object-store/s3.ts`, and the cleaner) is on the prefix `backups/` of the
  **mail object store**; the helper that builds such keys (`backupKey()` in storage
  `minio/index.ts`) has no caller. Real backups live in another bucket under `mailbox/`,
  `full-backup/`, `system/`. `docs/storage.md` should say so (docs fix, any time).
- `BackupJob.expiresAt` exists and is never written. `JobStatus.EXPIRED` is only set when an admin
  deletes an archive object by hand. The BCP shows no expiry date and no reason why a backup is
  kept. The Jobs tab reads the newest 200 job rows, the archive tab up to 10,000 objects.

Restore today (`restore/job.ts`, `restore/engine.ts`, BCP tab "Wiederherstellen"):

- Unit = **one whole mailbox archive** (stored or uploaded). The archive is downloaded and
  decrypted completely into the container's temp directory (limit 20 GiB), then every message is
  written. Target modes: restore folder (default), original folders, one chosen folder.
- Each message goes through `storeRawMessage` + message-store `createMessage` (UID/modSeq, raw
  original), keeps flags and internal date, gets `restoredAt` (30-day retention grace) and is
  skipped when the target folder already holds the same content (or, for legacy rows, the same
  Message-ID and size). One restore per mailbox at a time (Redis lock). Contacts, groups, notes
  and tasks come back too; calendars do not.
- Rights: `/backups` is organisation-wide, area servers; mailbox-content routes need the action
  `backupMailboxData` (ORGANIZATION_MANAGEMENT, COMPLIANCE_MANAGEMENT), enforced by
  `isMailboxDataRoute()` in `api-gateway/src/routes/admin/backups.ts`.

Gaps:

1. No tiers (daily / weekly / monthly), no count-based rule, no rule for manual backups, no
   pinning, no expiry preview, no visible state per backup.
2. No way to look into a backup. An admin who needs one mail restores the whole mailbox into a
   restore folder and moves the mail by hand — or downloads the archive.
3. No restore of selected messages or of one folder.

## Research summary (public documentation, no product named here)

Retention:

- The common model is a set of **keep rules that add up**: keep the last *n*, and the newest
  backup of each of the last *n* days / weeks / months / years (grandfather-father-son). A backup
  survives when at least one rule keeps it. Buckets follow calendar boundaries, and only buckets
  that contain a backup count, so a missed day does not shorten the history.
- Rules are applied **per group** (here: per schedule and mailbox set), never across unrelated
  backups.
- A **dry run** lists every backup with the rule that keeps it or the fact that it would go.
  Showing the reason is what makes the rules understandable.
- **Pin / hold** takes single backups out of expiry (case work, before a migration).
- **Immutability**: object-level write-once retention with a mode that privileged users may
  bypass and one nobody can shorten, plus a hold without end date. Expiry has to respect it and
  must never treat "delete refused" as "deleted". CoreMail already does this.
- Fail-safe habits: never delete the last good backup, never expire after a failed run, expire
  whole runs rather than single files of a run.

Item-level restore:

- A **catalogue (index) per backup**, written while the backup is made, lists every item with the
  fields needed to find it and its position in the archive. Browsing reads the catalogue only;
  a single item is fetched by position, without unpacking the archive.
- Restore offers **original location** or a **separate restore folder**, and a choice for items
  that already exist (skip is the safe default). Matching by a stable content hash is reliable;
  matching by a server-assigned id is a known source of duplicates.
- Advice is to restore few items granularly and a whole mailbox as a whole.
- Browsing and restoring mail content is **privileged and audited** (who, which backup, which
  items, which target).

## Goals

- Tiered retention per schedule with a preview, a visible state and expiry date per backup, and
  pinning.
- Open a stored mailbox backup in the BCP, browse folders and messages, search within it, and
  restore selected messages or a folder into the mailbox they came from (or another one).
- Reuse the restore engine and the message store unchanged; no second writer.

## Non-goals

- Incremental or deduplicated backups — wanted by the user, but as a plan of its own
  (`docs/plans/backup-incremental.md`).
- Browsing MBOX archives, system backups or uploaded files.
- Restoring calendar files. Single-item restore of contacts, notes and tasks came with stage 5.
- End-user self-service restore in the webmail (see open questions).
- Search across all backups at once.
- An MCP tool for browsing or restoring (mailbox content stays out of the MCP surface).

## Design

### A. Lifecycle

**Unit = backup run.** A full backup run is its master job with all child archives; a `user` or
`system` schedule run is its single job. Rules select runs; a run expires as a whole.

Schema (additive):

- `BackupSchedule`: `keepLast Int?`, `keepDaily Int?`, `keepWeekly Int?`, `keepMonthly Int?`,
  `keepYearly Int?`. All null = today's behaviour (`retentionDays` only). When any is set,
  `retentionDays` becomes "keep everything younger than n days" and is one more additive rule.
- `BackupJob`: `parentJobId String?` (+ index; backfilled from `progressMeta.parentJobId`),
  `pinnedAt DateTime?`, `pinnedBy String?`, `pinNote String?` (≤ 200 characters),
  `keepReasons String[] @default([])`, and the existing `expiresAt` finally written.
- `BackupSettings`: `manualRetentionDays Int?` (null = manual backups are kept until deleted, as
  today).

Rules (pure module `scheduler/retention-tiers.ts`, unit-tested):

- Input: the completed runs of one schedule, newest first, and the policy. Output per run:
  `keepReasons` (`last`, `daily`, `weekly`, `monthly`, `yearly`, `age`, `pinned`, `newest`,
  `locked`) and `expiresAt` (the earliest instant no rule keeps it; null while kept without a
  known end).
- Buckets in UTC (schedules run in UTC): calendar day, ISO week, month, year. The newest complete
  run of a bucket is kept; only buckets with a run count.
- A run counts for the tiers when it is `COMPLETED`. A partial full backup takes the place of a
  bucket only when the bucket has no complete run. A run whose master job was deleted still counts
  as one run, like a partial one (whether it was complete is no longer known).
- Unchanged safety rules: newest archive of every mailbox always kept; nothing expires after a
  failed run; "enforced since" window; Object Lock skip; delete failure keeps the row.
- Expiry runs after each schedule run as today, and once a day for manual backups when
  `manualRetentionDays` is set. Each expired run writes one audit row `backup.expire`
  (schedule, run date, archives, bytes).
- Saving a rule that would expire runs on the next pass returns the preview first; the BCP asks
  for confirmation with the count.

Storage cost note for the UI: every kept run is a full copy; the form shows "about n × current
size" from the last run's `sizeBytes`.

### B. Catalogue

Written by `exportZip` next to the archive, so no backup has to be read again:

- Object `<archive key without .enc>.index.enc`: gzip NDJSON, encrypted with the same frame
  format. First line: header (format `coremail-backup-index`, version 1, archive key, archive
  SHA-256, created, mailbox id, owner address, folder list with counts). Then one line per
  message: entry path, folder index, UID, flags, internal date, `Date`, size, SHA-256,
  Message-ID, subject, from, to (first recipients, capped), has-attachments, and the entry's
  position in the ZIP (local header offset, compressed size, method).
- The index key is added to the job's `progressMeta.extraKeys`, the existing companion-object
  list, so job delete, archive delete, expiry and Object Lock checks cover it without new code
  paths. Listing and restore-source code ignore `*.index.enc`.
- Header fields come from the row the export already loads (no second parse).
- **Older archives** (no index): opening one for the first time starts a job that downloads the archive once
  (existing path), reads the ZIP directory, the manifest and each message's header block, and
  writes the index. Archives older than 9.3 (no manifest) get folders from paths.
- Size: about 300 bytes per message before gzip; 100,000 messages ≈ 30 MB raw, a few MB stored.

Reading:

- Browse: the backup-service downloads and decrypts the index into its temp directory on first
  open (cache per archive, 15 minutes idle, capped total size), then serves pages from it.
- Single message: **ranged read** of the encrypted archive. Frames have a fixed size and a
  counter nonce, so plaintext offset → frame index → byte range is plain arithmetic; the object
  length (HEAD) tells which frame is the final one. New helper `readPlainRange(key, offset,
  length)` in `upload/s3.ts` + `crypto/backup-crypto.ts`, then inflate and compare the SHA-256
  with the index. No whole-archive download for a handful of messages.

### C. Restore (simplified, with the target chosen every time)

The user's verdict on today's restore tab: too complex. It asks for a source (job or object
key), a target mailbox, one of three modes, sometimes a folder, and offers an upload next to it.
The user also decided (2026-12-26, confirming decision 8) that the admin still chooses where the
mail goes **every time** — so the choice stays, but as one plain question with three answers (third answer decided 2026-12-26):

> **Wohin?**
> ○ Zurück an den ursprünglichen Ort — in die Ordner, in denen die E-Mails lagen.
> ○ In einen eigenen Ordner "Wiederhergestellt <Datum>" — nichts mischt sich in die Ordner.
> ○ In ein anderes Postfach … — dort in den Ordner "Wiederhergestellt <Datum>".

- Nothing is preselected; "Weiter" is available once one answer is chosen. Each answer has one
  line that says what happens.
- Selection: single messages, a folder, or the whole mailbox ("Alles").
- Target mailbox: the mailbox of the backup, unless the third answer is chosen — then a mailbox
  picker appears in the same step, the summary names the other mailbox in bold, and the mail goes
  into its restore folder (never mixed into a foreign mailbox's folders). When the original
  mailbox no longer exists, only the third answer is offered, with one line saying why.
- A folder that no longer exists is created again.
- Existing messages are skipped by content (the engine's rule today), so repeating a restore is
  harmless and nothing is ever overwritten.
- An older backup without index is prepared by itself the first time it is opened (progress
  line "Sicherung wird zum Durchsuchen vorbereitet …") (decided 2026-12-26).
- Not in the flow: the mode "one chosen folder", case reference, date range. Filtering the list
  and "Alle auswählen" cover the date-range case.

Execution is unchanged underneath: a restore job (scope `restore`) under the per-mailbox lock;
a generator yields `RestoreItem`s (ranged read for a few messages, one archive download for a
large selection or "Alles") into the existing `restoreItems()` with mode `original` or `subfolder` — every
message is written by `storeRawMessage` + message-store `createMessage`, deduplicated, marked
`restoredAt`, announced by realtime. Quota: the selected sizes against the mailbox quota; when
it does not fit, the summary step says so and offers "Trotzdem wiederherstellen". Audit:
`backup.restore.items` (backup, mailbox, count).

**Download as EML** (user, 2026-12-26: "Man soll auch die Möglichkeit haben EML Daten aus dem
Backup zu laden"). In the step "Was?" the selection bar has a second action next to "Weiter":
**"Als EML herunterladen"**. One message downloads as `<date>-<subject>.eml` (name sanitised),
several messages or a folder as one ZIP of `.eml` files in their folder paths; nothing is
written to any mailbox, so the steps "Wohin?" and "Prüfen" are skipped. The bytes are the
stored original (ranged read, sha256 checked against the manifest). Same role as browsing
(`backupMailboxData`), same limit as a restore selection, audit `backup.download.items` (backup,
mailbox, count — a download takes mail content out of the system, so it is always audited).
This changes decision 6 in one point: the BCP still shows no message view, but the content can
now leave a backup as a file.

**What is still left out, and what it costs** (open question for the user):

1. No restore into another mailbox. When the original mailbox no longer exists (user deleted),
   its backups cannot be restored from the BCP flow — the admin has to create the mailbox again
   first, or download the archive.
2. Restoring from an uploaded file (a backup kept elsewhere, an MBOX from another system) is not
   part of the flow — a file has no "mailbox it came from".

Nothing is removed from the API: `POST /restore` and `POST /import/:userId` keep their modes and
targets (removing them would be a MAJOR change; the CLI and scripts may use them). The question
is only what the BCP shows. Recommendation: a third answer "In ein anderes Postfach …" in the
step "Wohin?" (shown always, required when the original mailbox is gone), and a quiet link
"Sicherung liegt als Datei vor" in the first step for the upload.

### D. Backup dashboard

Today the facts are spread over five tabs and the main BCP dashboard shows nothing about
backups. The tab **Übersicht** of the reworked Backup & Restore page answers "is my backup fine?"
on one screen. It only reads; every figure links to the tab that explains it.

Top line — one overall state (OK / Warnung / Fehler) with the reasons as a list. Rules (pure
module `lib/backupHealth.ts`, unit-tested): Fehler when there is no enabled full-backup schedule,
the last scheduled run failed, the newest good full backup is older than two schedule intervals,
or the backup store is unreachable; Warnung when the last run was partial, mailboxes have no
backup, the key is derived instead of configured, no system backup schedule exists, or free
space is short.

The cards and the month calendar are described under "Navigation" below (tab Übersicht). The
figures that have no card of their own live where they are acted on: expiry dates, pins and
locks on the backups of a mailbox (tab Postfächer); encryption and object-lock state in
Einstellungen; restores in the day panel of the calendar.

Data: one new route `GET /overview` in the backup-service, computed from `backup_jobs`,
`backup_schedules`, `BackupSettings`, the key ring and one bucket listing, cached 60 seconds.
No new table. Sizes come from `BackupJob.sizeBytes`, so no object scan per request.

Nothing about backups is shown outside Backup & Restore (user, 2026-12-26): no widget on the BCP
Overview page. The tab Übersicht of that page is the dashboard.

### API (all below `/api/v1/admin/backups`, proxied to the backup-service)

| Route | Purpose | Rights |
|---|---|---|
| `GET /runs?scheduleId=&cursor=` | runs with state, `expiresAt`, `keepReasons`, pin, size, lock date | area servers (read); COMPLIANCE_MANAGEMENT via the list exception |
| `GET /overview` | figures of the tab Übersicht: pill, four cards, calendar month (`?month=`) (addresses of mailboxes without backup included) | area servers (read); COMPLIANCE_MANAGEMENT via the list exception |
| `PUT /schedules/:id` (extended) | keep rules | area servers (write), as today |
| `POST /schedules/:id/retention-preview` | dry run for given rules | area servers (read) |
| `PUT /settings/retention` | `manualRetentionDays` | ORGANIZATION_MANAGEMENT |
| `PUT /jobs/:id/pin`, `DELETE /jobs/:id/pin` | pin / unpin a run | area servers (write) and COMPLIANCE_MANAGEMENT (case work); audit `backup.pin` / `backup.unpin` |
| `GET /restore-points?mailboxId=` | backups that contain a mailbox, newest first (step 2 of the restore flow) | `backupMailboxData` |
| `GET /archives/browse/folders?job=\|key=` | folder tree with counts | `backupMailboxData` |
| `GET /archives/browse/messages?folder=&q=&from=&to=&cursor=` | message list from the index | `backupMailboxData` |
| `POST /archives/download-items` | selected messages or a folder as `.eml` (one) or ZIP of `.eml` (several), streamed | `backupMailboxData` |
| `POST /restore-items` | restore selected messages, a folder or everything into the original mailbox and folders (`{ job \| key, paths \| folder \| all }`) | `backupMailboxData` |

Scope decision for `docs/rbac.md`: all routes stay **org** like the rest of `/backups`
(area `servers`; a domain-scoped admin gets 403). The two `archives/browse/*` routes, `restore-points` and
`restore-items` are mailbox-data routes: `isMailboxDataRoute()` and its test get them, including
the GET routes. Browsing writes `backup.archive.browse` (one row per admin, archive and hour). There is no message view: browsing shows the list only. Addresses in responses are not redacted,
because only organisation-wide roles reach these routes.

### BCP (Backup & Restore page) — reworked design

The page is rebuilt along the findings of `docs/plans/bcp-design-audit.md` instead of adding new
tabs to the present layout. Today (`pages/BackupsPage.tsx`): five tabs of equal weight, 63 uses
of the smallest text size, 32 toasts as the main feedback, no pressed state on any control, row
actions as three 13 px icons, raw object keys as the "archive", the open tab lost on reload.

**Navigation — three places inside Backup & Restore (after the user's reference picture)**

The user supplied a reference picture (2026-12-26). Its structure is taken over, its look is
not: colours, type, radii and components stay the BCP's own tokens and shared parts.

Research behind it (public design guidance, no product named): lead with the few tasks people
come for, not with the data model; a step-by-step flow only for rare, risky tasks, one task,
few steps; defaults instead of choices where the user has not asked to choose; a one-decision
task gets a button; a summary before anything is written; status and history are places to
look, not steps to pass.

The three places are **tabs of the Backup & Restore page** (existing `Tabs` part, the open tab
in the address) — not a second side menu and not entries of the BCP main menu. Reason: the
picture is a product of its own with its own side menu; inside the BCP a second side menu next
to the main one would be two navigations side by side, and tabs are how every other BCP page
divides itself. The BCP main menu keeps exactly one entry, "Backup & Restore".

| Tab | Content | Comes from |
|---|---|---|
| **Übersicht** | status, the one primary button, four figures, month calendar | Start + dashboard (section D) |
| **Postfächer** (count badge) | every mailbox with its last backup, size, number of kept backups, state; a row opens that mailbox's backups | Sicherungen |
| **Wiederherstellen** | the guided restore flow | restore flow |

*Übersicht*, top to bottom:

1. Page head: title, one line of explanation, a **status pill** ("Sicherung aktiv · <date of
   the last good backup>", or the problem in words — icon and text, never colour alone), on the
   right the one primary button **Sicherung starten** and a quiet button **Einstellungen**.
2. Four cards, each a small label, one large figure, one line below:
   - *Gesicherte Postfächer* — "48 / 50", below "96 % abgedeckt"; opens Postfächer filtered to
     the ones without a backup.
   - *Speicherplatz der Sicherungen* — total size, below "17 Sicherungen aufbewahrt" (no
     deduplication figure: every run is a full copy).
   - *Letzte Sicherung* — "Heute, 02:00", below "Nächster Lauf: morgen, 02:00".
   - *Fehlgeschlagene Läufe* — count over the last 7 days, danger style only when above zero,
     link "Postfächer prüfen" → Postfächer filtered to the failed ones.
3. **Month calendar** "Sicherungsstatus – <month>": one cell per day with the worst result of
   that day over all mailboxes (erfolgreich / Warnung = some mailboxes failed / fehlgeschlagen /
   no run), each state with its own icon besides the colour, legend above, month back and
   forward. A day opens that day's runs in a side panel — **this is the job log**: start, end,
   duration, mailboxes, failures with their reason, "Erneut versuchen". Restores of that day
   are listed there too. Keyboard: arrow keys move between days, Enter opens.

Where the former places went:

- **Zeitpläne, Aufbewahrung, Objektsperre, Verschlüsselungs-Status** → the side panel
  **Einstellungen** on Übersicht. Rarely changed, so not a tab. "Empfohlene Sicherung
  einrichten" is offered right on Übersicht while no schedule exists.
- **Protokoll** → the calendar day (all runs of a day) and the failed-runs card. There is no
  separate log tab; "Alle Läufe anzeigen" under the calendar opens the same panel unfiltered.
- **Sicherungen** → inside Postfächer: a mailbox row opens its backups, newest first, each with
  state chip (Behalten: täglich / wöchentlich / monatlich, Angeheftet, Gesperrt bis …, Läuft ab
  am …), size, and the actions Wiederherstellen (visible), pin, download, delete (row menu).
  The database backup is the first row of the list, "System (Datenbank)", with its own backups
  and the link to the server recovery steps.
- **Raw object list** ("Alle Objekte") → a link at the foot of Einstellungen, for support cases.

Paths, first click to result:

- **Restore mail, a folder or a mailbox** — tab Wiederherstellen (guided, five steps, each with
  "Zurück"; the step is part of the address):
  1. *Welches Postfach?* — search by address or name. Below it the quiet link "Sicherung liegt
     als Datei vor": choose the file (CoreMail ZIP or MBOX, also encrypted) and the mailbox it
     goes into; the flow then continues at step 4 with everything in the file (a file is not
     browsed). Uses the existing `POST /import/:userId`.
  2. *Von wann?* — the backups that contain this mailbox, newest first (date, size); the newest
     is preselected.
  3. *Was?* — folder tree and message list with filter; tick messages, a folder, or "Alles".
  4. *Wohin?* — original place, the folder "Wiederhergestellt <Datum>", or another mailbox; no
     preselection.
  5. *Prüfen* — one sentence that says what will happen → **Wiederherstellen**.
  Result in place: progress, then "12 wiederhergestellt, 0 übersprungen" with "Weitere
  wiederherstellen". "Wiederherstellen" on a backup in Postfächer enters at step 3.
- **Back up now**: Sicherung starten → *Was?* (Alle Postfächer — preselected / Ein Postfach /
  System) → Starten. Progress shows in the status pill and the "Letzte Sicherung" card.
- **Set up or change the automatic backup**: Einstellungen → schedule with two questions,
  *Wann?* and *Wie lange aufbewahren?* (presets, live preview). Cron expression, format and
  object lock under "Erweitert".
- **See whether all is fine**: Übersicht — pill, cards, calendar.
- **Find, download, pin or delete a backup**: Postfächer → mailbox.
- **Recover the whole server**: Postfächer → System (Datenbank).

Taken from the picture: three places, page head with status pill and one primary button, four
figure cards in a 2 × 2 grid, the month calendar, the count badge, the link from the failure
card to the affected mailboxes.

Not taken, and why:

- **"Incremental backup" and a deduplication rate.** CoreMail has neither: every run is a full
  copy of each mailbox (non-goal of this plan). The button reads "Sicherung starten", the
  storage card shows the number of kept backups instead. Incremental backup would be a new
  storage format and a plan of its own — open question below.
- **A separate product name, logo and side menu** — this is a page of the BCP.
- **Uppercase, letter-spaced card labels** — the BCP uses none (audit).
- **Day cells marked by colour and a dot only** — each state also gets an icon and a text for
  screen readers.

One consequence for section A: the calendar needs the result of past days. Today the job row is
deleted together with an expired backup. Expiry therefore keeps the row with status `EXPIRED`
(the value exists) and without its object key; rows older than 400 days are removed.

**Wayfinding**

- Tab, expanded run, open side panel and the browsed folder are part of the address, so reload,
  back button and a shared link land on the same view.
- The restore flow shows its steps as a line "Postfach › Zeitpunkt › Auswahl › Ziel › Prüfen"; a
  finished step is a link back. Escape and "Abbrechen" leave it; focus returns to where it was
  started.

**Response and feedback**

- Every pressable part (buttons, tabs, rows that expand, tree nodes, chips that filter) shows a
  pressed state on pointer-down and a visible focus ring. Icon buttons get a hit area of at
  least 32 × 32 px.
- The four kinds of feedback each have one fixed place:
  - *Status*: a running job shows its phase, the current mailbox and a real progress bar in its
    own row and in the status pill — never a spinner alone. Updates arrive live.
  - *Completion*: the row changes its state chip; one short notice with a link to the result.
  - *Warning*: before something is lost — the retention preview before saving rules, a banner on
    runs that expire within 7 days, the object-lock hint next to the rule it conflicts with.
  - *Error*: at the place it belongs to and it stays until fixed or dismissed (failed run: in
    the row with the reason and "Erneut versuchen"; failed form: at the form). No error
    disappears after three seconds.
- Forms validate at the field. A save button is never only greyed out: the field that blocks it
  says why (cron expression, keep values, target folder).
- Confirmation only for what cannot be undone: deleting backups (the dialog names count, date
  range and size) and expiring rules that delete on the next pass (shows the preview). Pin,
  unpin, switching a schedule on or off and removing a schedule act at once and offer
  **Rückgängig** for ten seconds instead of asking first.

**Motion**

- Side panels (start backup, browse, restore) enter from the right and leave to the right on the
  same path; dialogs and row menus grow from the control that opened them. Short and the same
  everywhere (the shared transition of audit proposal 6); input is never blocked while it runs.
- Expanding a run reveals its mailboxes in place, without a jump of the rows below.
- Reduced motion: a short cross-fade instead of movement. No bounce, no translucency.
- "Sicherung starten" is a side panel without dimming; the restore flow takes the content area
  of the page (no dialog over a dialog).

**Typography and density**

- No text below the readable minimum once audit proposals 1 and 2 are in; table body in the
  normal text size, the small size only for secondary lines.
- Sizes, counts and dates in tabular figures, right-aligned, one date format on the whole page.
- No uppercase labels (today: the format column). Object keys in monospace only under
  "Alle Objekte".

**State, colour and contrast**

- State chips always carry icon and word (Aktiv, Behalten: täglich / wöchentlich / monatlich,
  Angeheftet, Gesperrt bis …, Läuft ab am …, Fehlgeschlagen) — never colour alone; they follow
  the higher-contrast rules of audit proposal 7.
- A sticky table head gets a soft edge that appears only while content is scrolled under it,
  instead of a permanent hard line.

**Grouping**

- The retention block sits inside the schedule it belongs to; its preview and the storage
  estimate stand next to the keep fields and change while typing.
- Row actions: the one most likely action as a visible button (backups of a mailbox: "Wiederherstellen"), the rest (download, pin, delete) in a row menu with text labels.
- Empty states say what to do and offer exactly one button.

**Zeitpläne**: per schedule the block "Aufbewahrung" with the keep fields, three presets
(7 daily; 7 daily + 4 weekly + 6 monthly; 14 daily + 8 weekly + 12 monthly + 2 yearly), the
storage estimate and the live preview (date, kept because …, or "wird gelöscht").

**Step "Was?"** of the restore flow: folder tree left, message list right (received, from,
subject, size, attachment marker), filter line above the list. Tree and list are fully usable by
keyboard (arrow keys, Space selects, Shift extends). A selection shows a bar at the bottom:
"3 ausgewählt · 1,2 MB · Weiter".

Texts in German and English through the existing i18n tables.

Dependency: the pressed state, the field component with inline validation, the shared panel
transition and the contrast rules are shared BCP parts (audit proposals 3, 4, 6, 7). The backup
page is the first page built on them; they are made in `components/` so other pages can follow.

## Stages

Each stage ships alone. All are new, backwards-compatible features → **MINOR**. Nothing is
removed or renamed; `retentionDays` and every existing route keep their meaning.

| Stage | Content | SemVer |
|---|---|---|
| 1 | Reworked page structure and the shared parts it needs (pressed state, field with inline validation, panel transition, contrast rules, tab in the address). Lifecycle core: schema, tier module, expiry by run, `expiresAt` + `keepReasons`, `/runs`, preview, BCP "Sicherungen" with states, schedule form; tabs Übersicht (pill, cards, month calendar, `/overview`) and Postfächer, panel Einstellungen; stage 4 adds the tab Wiederherstellen | MINOR |
| 2 | Pinning, manual-backup retention, `backup.expire` audit, docs fix for the 365-day rule | MINOR (can merge into 1) |
| 3 | Catalogue written with every new ZIP backup, index job for older archives, ranged read, browse API + BCP panel (read only) | MINOR |
| 4 | Item and folder restore (`restore-items`), audit, e2e | MINOR |
| 5 | Item restore for contacts, notes, tasks from the same panel (built) | MINOR |

Stages 1–2 and 3–4 do not depend on each other; lifecycle first is recommended because every
kept backup then also gets an index from its first day.

## Tests per stage

- **1**: unit tests of the tier module (bucket borders, ISO week across a year change, missed
  days, partial runs, rules adding up, pin, newest-per-mailbox, null rules = old behaviour);
  extension of `scheduler/retention-purge.test.ts` (whole run expires, locked object skipped,
  failed run expires nothing); schedule-input validation; BCP unit test of the state labels; unit tests of `backupHealth` (every Fehler and Warnung
  rule, no schedule, stale backup, partial run) and of `/overview` against the fake database.
- **2**: pin survives every rule; manual retention never touches scheduled runs; audit row.
- **3**: index round trip (export → index → every row matches manifest and ZIP directory);
  ranged read against a fake store for first, middle and final frame and an entry spanning
  frames; tamper test (wrong frame → refused); index job for an archive without manifest;
  `isMailboxDataRoute` test for all new paths and casings; delete and expiry remove the index.
- **4**: restore-roundtrip extension (pick 3 of n → exactly 3 arrive in the original folders,
  byte-exact, flags and internal date kept, second run all duplicates); folder selection with
  the three targets (original place, restore folder, other mailbox); a deleted folder is created
  again; quota refusal and override; an old archive is indexed on first open; lock conflict 409.
  e2e step `backup`:
  backup of B, delete two messages over IMAP, restore them from the backup, IMAP sees them again
  with the original INTERNALDATE.
- Every stage: `pnpm -r exec tsc --noEmit`, `pnpm -r test`, e2e, independent cross-check before
  release.

## Risks

- **Deleting too much.** Tier rules are the first code that removes backups by something other
  than plain age. Mitigation: pure module, preview before save, unchanged safety rules, expiry
  only after a good run.
- **Tiers versus Object Lock.** A lock period shorter than the longest tier protects nothing for
  the older runs; a longer one blocks expiry (already handled, shown as "Gesperrt bis"). The form
  warns in both cases.
- **Storage growth.** Yearly tiers of full copies are large; the estimate in the form is the
  mitigation, incremental backup the real answer (non-goal).
- **Ranged reads.** Wrong frame arithmetic yields authentication failures, never wrong data
  (GCM), and the SHA-256 check is a second guard. Needs a store with range requests (S3 API
  does).
- **Index and archive drift.** The index names the archive's SHA-256; a mismatch refuses
  browsing and offers a rebuild.
- **Privacy.** Browsing shows subjects and senders to an admin. The same roles can already
  download the whole archive, so no new access — but it becomes far easier. Audit rows and the list-only view (no message text) are the answer; a works-council note belongs in the docs.
- **Memory and temp space.** Index cache capped; large selections fall back to one archive
  download within the existing 20 GiB limit.
- **Key change.** An index is encrypted like its archive; a missing key shows the existing
  "other key" message.

## Decisions (user, 2026-12-26)

1. Order: lifecycle first (stages 1–2), then browse and item restore (stages 3–4).
2. Default rules of the recommended schedules: 7 daily + 4 weekly + 6 monthly.
3. Existing schedules stay untouched on update (30 days); the BCP shows a notice with a button to
   take over the tiers. Only newly created recommended schedules get them.
4. Manual backups are kept until deleted; expiry only when the admin sets
   `manualRetentionDays`.
5. Rules and pinning: same roles as schedules today; COMPLIANCE_MANAGEMENT may also pin.
6. Browsing shows the list only (received, sender, subject, size, attachment marker) — no message
   text, no route for it.
7. Browse and item restore: ORGANIZATION_MANAGEMENT and COMPLIANCE_MANAGEMENT only
   (`backupMailboxData`); no domain-scoped or HELP_DESK access.
8. Item restore target: no default, the admin chooses the mode every time.
9. The mailbox owner is not notified; the audit log is the record.
10. Older backups get an index on demand per backup ("Index erstellen"), no background backfill.
11. Mail only at first. Stage 5 (contacts, notes, tasks) was asked for later and is built.
12. No self-service restore in the webmail; backups stay an admin matter.
13. A backup dashboard: the figures go into the existing BCP Overview page as a widget group
    "Sicherung"; the Backup & Restore page gets a first tab "Status" with the full cards. Ships
    with stage 1.
14. The Backup & Restore page is reworked along `docs/plans/bcp-design-audit.md` (structure,
    feedback, motion, typography) as part of stage 1, not only extended.

### Open again after the rework of 2026-12-26

The user asked for a clear menu flow, said that the restore alone is too complex, and that
everything may only happen inside Backup & Restore. Three earlier decisions do not fit that and
are **not changed silently** — each needs the user's word (13 is settled, 8 and 10 are open):

- **Decision 13 — changed by the user on 2026-12-26:** no widget group on the BCP Overview page;
  everything is inside Backup & Restore, its Start view is the dashboard. (Failure notices to the
  admins' inbox stay, they exist today.)
- **Decision 8 — confirmed by the user on 2026-12-26:** the admin chooses the target every time.
  It becomes the step "Wohin?" with two plain answers and no preselection (section C).
- **Decision 10** (index on demand by a button) becomes: the index of an older backup is built
  by itself when the backup is first opened.

New question: whether "In ein anderes Postfach …" becomes a third answer of the step "Wohin?" and
whether the link "Sicherung liegt als Datei vor" is shown, or whether those two cases are left to
the API and the CLI only.

### Layout after the reference picture (2026-12-26)

The four places of the first rework (Start, Sicherungen, Zeitpläne, Protokoll) became three tabs
— Übersicht, Postfächer, Wiederherstellen — as described under "Navigation". Still open:

- "In ein anderes Postfach …" as a third answer of the step "Wohin?" (needed when the original
  mailbox is gone), or two answers only.
- The link "Sicherung liegt als Datei vor" for restoring an uploaded file, or API and CLI only.
- Decision 10: index of an older backup built by itself on first open, or by a button.

Decided (user, 2026-12-26): incremental backup with deduplication gets **a plan of its own**
(`docs/plans/backup-incremental.md`, not written yet). Until it ships, every run is a full copy;
the button reads "Sicherung starten" and the storage card shows size and number of kept backups.
That plan must keep what this one builds on: the per-backup index, the restore flow and the
retention rules by run.

Decided (user, 2026-12-26): "In ein anderes Postfach …" is the third answer of the step "Wohin?".
Still open: the link "Sicherung liegt als Datei vor", and decision 10 (index on first open or by
a button).

Decided (user, 2026-12-26): the link "Sicherung liegt als Datei vor" is shown in step 1.
Still open: decision 10 (index of an older backup on first open, or by a button).

Decided (user, 2026-12-26): decision 10 changes — the index of an older backup is built by itself
when the backup is first opened; no button. **No decision is open.** Where this section and the
list of 2026-12-26 differ, the later entry holds (8 confirmed as the step "Wohin?", 10 and 13
changed).

Decided (user, 2026-12-26): messages can be downloaded from a backup as EML (section C); ships
with stage 4. Decision 6 otherwise stands (no message view in the BCP).
